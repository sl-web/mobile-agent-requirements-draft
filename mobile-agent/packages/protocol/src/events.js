/**
 * 事件类型与「里程碑折叠」规则。
 * 关键设计：手机只收到 6 类里程碑，原始命令输出一律不发（需求 §5.2）。
 */

export const EVENT_TYPES = /** @type {const} */ ([
  // 解析阶段
  'task.created',
  'parse.ok',
  'parse.low_confidence',
  // 决策阶段
  'decision.clarify_answer',
  'decision.approve_plan',
  'decision.reject_plan',
  'decision.approve_step',
  'decision.skip_step',
  'decision.reject_step',
  'decision.cancel',
  'decision.pause',
  'decision.resume',
  'decision.retarget',
  'decision.rollback',
  'decision.merge',
  'decision.retry',
  // 执行阶段
  'executor.claimed',
  'executor.offline',
  'executor.step_started',
  'executor.step_completed',
  'executor.approval_required',
  'executor.approval_granted',
  'executor.action_denied',
  'executor.blocked',
  'executor.resumed',
  'executor.completed',
  'executor.failed',
  'executor.merged',
  'executor.rolled_back',
  'executor.budget_warning',
  // 超时
  'timeout.plan',
  'timeout.step',
  'timeout.clarify',
  'timeout.heartbeat_stale',
]);

/**
 * 里程碑分类 —— 手机端只认这 6 类（需求 §5.2）。
 * card: 对应的卡片类型；notify: 通知级别。
 */
export const MILESTONE = {
  'parse.ok': { milestone: 'plan_ready', card: 'plan', notify: 'normal' },
  'parse.low_confidence': { milestone: 'clarify', card: 'clarify', notify: 'normal' },
  'decision.clarify_answer': { milestone: 'clarify', card: 'clarify', notify: 'silent' },
  'executor.step_started': { milestone: 'step', card: null, notify: 'silent' },
  'executor.step_completed': { milestone: 'step', card: null, notify: 'silent' },
  'executor.approval_required': { milestone: 'approval', card: 'approval', notify: 'urgent' },
  'executor.action_denied': { milestone: 'blocked', card: 'blocked', notify: 'urgent' },
  'executor.blocked': { milestone: 'blocked', card: 'blocked', notify: 'urgent' },
  'executor.budget_warning': { milestone: 'step', card: null, notify: 'normal' },
  'executor.completed': { milestone: 'result', card: 'result', notify: 'normal' },
  'executor.failed': { milestone: 'result', card: 'result', notify: 'urgent' },
  'timeout.heartbeat_stale': { milestone: 'blocked', card: 'blocked', notify: 'urgent' },
  'timeout.plan': { milestone: 'plan_ready', card: 'plan', notify: 'silent' },
  'timeout.step': { milestone: 'approval', card: 'approval', notify: 'silent' },
  'timeout.clarify': { milestone: 'clarify', card: 'clarify', notify: 'normal' },
};

export function milestoneOf(type) {
  return MILESTONE[type] ?? { milestone: 'step', card: null, notify: 'silent' };
}

export function isKnownEvent(type) {
  return EVENT_TYPES.includes(type);
}
