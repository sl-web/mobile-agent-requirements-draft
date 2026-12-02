/**
 * 通知网关：模板渲染 + 脱敏 + 落库（P0 用「拉取模拟推送」，接 APNs/FCM 时替换 transport）。
 * 保证点：文案只能由白名单模板生成；模板渲染失败时抛错 → 宁可漏推，不可泄露。
 */
import { renderNotification, durationBucket, riskWord } from '#protocol';
import { now, j, s } from './db.js';

export const LEVEL = { silent: 0, normal: 1, urgent: 2 };

export function createNotifier(db, { transport = defaultTransport } = {}) {
  function push({ taskId, template, vars = {}, level = 'normal', deepLink = null, actions = null }) {
    let body;
    try {
      body = renderNotification(template, vars);
    } catch (err) {
      // 脱敏失败必须显式中断，不允许降级为「去掉变量照发」
      return { ok: false, error: err.message };
    }

    // P0：通知只带「查看」；P1 在这里追加 {type:'approve', ...}，App 侧才需要实现 action 回调
    const payload = actions ?? (deepLink ? [{ type: 'view', url: deepLink }] : []);

    const info = db
      .prepare('INSERT INTO notifications (task_id, type, title, body, level, deep_link, actions_json, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(taskId ?? null, template, templateName(template), body, level, deepLink, s(payload), now());

    transport({ id: Number(info.lastInsertRowid), taskId, template, body, level, deepLink, actions: payload });
    return { ok: true, id: Number(info.lastInsertRowid), body };
  }

  /** 按任务自动解析项目代号，避免调用方把项目名/路径塞进文案 */
  function pushForTask(task, project, template, extra = {}) {
    const level = template === 'approval_required' || template === 'task_failed' || template === 'task_blocked' ? 'urgent' : 'normal';
    return push({
      taskId: task.id,
      template,
      level,
      vars: {
        projectAlias: project?.alias ?? '项目',
        stepIndex: task.stepIndex ?? 0,
        stepTotal: task.stepTotal ?? 0,
        durationBucket: extra.durationBucket ?? durationBucket(extra.elapsedSeconds),
        riskWord: riskWord(task.riskLevel),
      },
      deepLink: `workbuddy://task/${task.id}`,
    });
  }

  return { push, pushForTask };
}

function templateName(t) {
  return (
    {
      plan_ready: '计划已就绪',
      approval_required: '需要你确认',
      task_completed: '任务已完成',
      task_failed: '任务未完成',
      task_blocked: '任务被阻塞',
      clarify_needed: '需要补充信息',
    }[t] ?? '通知'
  );
}

function defaultTransport(n) {
  const mark = { silent: '·', normal: '◦', urgent: '●' }[n.level] ?? '·';
  console.log(`  ${mark} [通知] ${n.body}`);
}

export function listNotifications(db, sinceId = 0) {
  return db
    .prepare('SELECT * FROM notifications WHERE id > ? ORDER BY id ASC LIMIT 50')
    .all(sinceId)
    .map((r) => ({
      id: r.id,
      taskId: r.task_id,
      type: r.type,
      title: r.title,
      body: r.body,
      level: r.level,
      deepLink: r.deep_link,
      actions: j(r.actions_json, []),
      at: r.created_at,
    }));
}
