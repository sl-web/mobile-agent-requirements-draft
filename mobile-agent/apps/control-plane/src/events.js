/**
 * 事件日志：任务内 seq 单调 + 哈希链。
 * 需求 §5.1「每次状态变化写入不可删除的事件日志」/ AC-11「事件链完整、时间戳单调」。
 */
import { canonicalize, milestoneOf } from '#protocol';
import { sha256hex } from '#crypto';
import { j, s, now } from './db.js';

export function appendEvent(db, { taskId, type, payload = {}, actor = 'system' }) {
  const last = db.prepare('SELECT seq, hash FROM events WHERE task_id = ? ORDER BY seq DESC LIMIT 1').get(taskId);
  const seq = (last?.seq ?? 0) + 1;
  const prevHash = last?.hash ?? 'genesis';
  const at = now();
  const body = canonicalize({ taskId, seq, type, payload, actor, at });
  const hash = sha256hex(prevHash + body);
  const { milestone } = milestoneOf(type);

  db.prepare(
    'INSERT INTO events (task_id, seq, type, payload_json, actor, milestone, prev_hash, hash, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
  ).run(taskId, seq, type, s(payload), actor, milestone, prevHash, hash, at);

  return { seq, hash, type, at, milestone };
}

export function listEvents(db, taskId, { afterSeq = 0, limit = 200 } = {}) {
  return db
    .prepare('SELECT * FROM events WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
    .all(taskId, afterSeq, limit)
    .map((e) => ({
      seq: e.seq,
      type: e.type,
      payload: j(e.payload_json, {}),
      actor: e.actor,
      milestone: e.milestone,
      hash: e.hash,
      at: e.created_at,
    }));
}

/** 校验整条链：任何一条被改动都会断链 */
export function verifyChain(db, taskId) {
  const rows = db.prepare('SELECT * FROM events WHERE task_id = ? ORDER BY seq ASC').all(taskId);
  let prevHash = 'genesis';
  let lastSeq = 0;
  for (const r of rows) {
    if (r.seq !== lastSeq + 1) return { ok: false, reason: `seq 不连续于 ${r.seq}`, at: r.seq };
    if (r.prev_hash !== prevHash) return { ok: false, reason: `prev_hash 不匹配于 ${r.seq}`, at: r.seq };
    const body = canonicalize({
      taskId,
      seq: r.seq,
      type: r.type,
      payload: j(r.payload_json, {}),
      actor: r.actor,
      at: r.created_at,
    });
    if (sha256hex(prevHash + body) !== r.hash) return { ok: false, reason: `hash 校验失败于 ${r.seq}`, at: r.seq };
    prevHash = r.hash;
    lastSeq = r.seq;
  }
  return { ok: true, count: rows.length, head: prevHash };
}
