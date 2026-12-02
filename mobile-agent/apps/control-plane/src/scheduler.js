/**
 * 超时扫描（需求 §4.4）。
 * 刻意不用 per-task 定时器：多实例部署时定时器必失，扫表 + 状态校验才是幂等的。
 */
import { appendEvent } from './events.js';

export function startScheduler({ db, tasks, notifier, config = {} }) {
  const planTimeout = config.planTimeoutMs ?? 30 * 60 * 1000;
  const stepTimeout = config.stepTimeoutMs ?? 10 * 60 * 1000;
  const clarifyTimeout = config.clarifyTimeoutMs ?? 2 * 60 * 60 * 1000;
  const heartbeatStale = config.heartbeatStaleMs ?? 90 * 1000;
  const tickMs = config.tickMs ?? 5000;

  const warned = new Set();

  function tick() {
    const nowTs = Date.now();

    const stalePlan = db
      .prepare("SELECT id FROM tasks WHERE state = 'plan_pending' AND updated_at < ?")
      .all(nowTs - planTimeout);
    for (const r of stalePlan) {
      try {
        tasks.transition(r.id, 'paused', 'timeout.plan', { actor: 'system', payload: { timeoutMs: planTimeout } });
      } catch {
        /* 状态已变化，忽略 */
      }
    }

    const staleStep = db
      .prepare("SELECT id FROM tasks WHERE state = 'step_pending' AND updated_at < ?")
      .all(nowTs - stepTimeout);
    for (const r of staleStep) {
      try {
        tasks.transition(r.id, 'paused', 'timeout.step', { actor: 'system', payload: { timeoutMs: stepTimeout } });
      } catch {
        /* ignore */
      }
    }

    const staleClarify = db
      .prepare("SELECT * FROM tasks WHERE state = 'clarifying' AND updated_at < ?")
      .all(nowTs - clarifyTimeout);
    for (const r of staleClarify) {
      try {
        const t = tasks.transition(r.id, 'blocked', 'timeout.clarify', { actor: 'system', payload: {} });
        notifier.pushForTask(t, null, 'clarify_needed');
      } catch {
        /* ignore */
      }
    }

    // 心跳停摆：只提示，不改变状态（执行端可能只是休眠，误判会导致任务被无谓暂停）
    const running = db.prepare("SELECT id FROM tasks WHERE state = 'running'").all();
    for (const r of running) {
      const beat = db.prepare('SELECT last_beat_at FROM heartbeats WHERE task_id = ?').get(r.id);
      if (!beat || nowTs - beat.last_beat_at < heartbeatStale) continue;
      const key = r.id;
      if (warned.has(key)) continue;
      warned.add(key);
      appendEvent(db, { taskId: r.id, type: 'timeout.heartbeat_stale', actor: 'system', payload: { silentSeconds: Math.round((nowTs - beat.last_beat_at) / 1000) } });
    }
    // 心跳恢复后允许再次告警
    for (const key of [...warned]) {
      const beat = db.prepare('SELECT last_beat_at FROM heartbeats WHERE task_id = ?').get(key);
      if (beat && nowTs - beat.last_beat_at < heartbeatStale) warned.delete(key);
    }
  }

  const timer = setInterval(tick, tickMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer), tick };
}
