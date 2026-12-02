/**
 * 状态机的唯一来源。
 * 控制面用它做校验，App 用它做渲染分支，执行端用它做上报 —— 三端共用同一张表。
 */

export const STATES = /** @type {const} */ ([
  'draft',
  'clarifying',
  'plan_pending',
  'queued',
  'running',
  'step_pending',
  'paused',
  'blocked',
  'done',
  'failed',
  'cancelled',
  'rolled_back',
]);

/** @typedef {typeof STATES[number]} State */

/**
 * from -> to -> 允许触发该转移的事件类型列表。
 * 任何不在此表中的转移都会被 assertTransition 拒绝 —— 这是防止状态机腐化的硬边界。
 */
export const TRANSITIONS = /** @type {Record<State, Partial<Record<State, string[]>>>} */ ({
  draft: {
    clarifying: ['parse.low_confidence'],
    plan_pending: ['parse.ok'],
    cancelled: ['decision.cancel'],
  },
  clarifying: {
    plan_pending: ['decision.clarify_answer'],
    blocked: ['timeout.clarify'],
    cancelled: ['decision.cancel'],
  },
  plan_pending: {
    queued: ['decision.approve_plan'],
    paused: ['decision.reject_plan', 'timeout.plan'],
    cancelled: ['decision.cancel'],
  },
  queued: {
    running: ['executor.claimed'],
    blocked: ['executor.offline'],
    cancelled: ['decision.cancel'],
  },
  running: {
    step_pending: ['executor.approval_required'],
    done: ['executor.completed'],
    failed: ['executor.failed'],
    paused: ['decision.pause', 'timeout.heartbeat_stale'],
    cancelled: ['decision.cancel'],
  },
  step_pending: {
    running: ['decision.approve_step', 'decision.skip_step'],
    paused: ['timeout.step'],
    failed: ['decision.reject_step'],
    cancelled: ['decision.cancel'],
  },
  paused: {
    running: ['decision.resume'],
    queued: ['decision.retry'],
    cancelled: ['decision.cancel'],
  },
  blocked: {
    queued: ['decision.retarget', 'decision.resume'],
    cancelled: ['decision.cancel'],
  },
  done: {
    rolled_back: ['decision.rollback'],
  },
  failed: {
    rolled_back: ['decision.rollback'],
    queued: ['decision.retry'],
  },
  cancelled: {},
  rolled_back: {},
});

export const TERMINAL_STATES = ['cancelled', 'rolled_back'];

export function isState(s) {
  return STATES.includes(s);
}

export function canTransition(from, to, eventType) {
  const allowed = TRANSITIONS[from]?.[to];
  return Array.isArray(allowed) && allowed.includes(eventType);
}

export class StateTransitionError extends Error {
  constructor(from, to, eventType) {
    super(`非法状态转移: ${from} --[${eventType}]--> ${to}`);
    this.name = 'StateTransitionError';
    this.from = from;
    this.to = to;
    this.eventType = eventType;
  }
}

export function assertTransition(from, to, eventType) {
  if (!canTransition(from, to, eventType)) throw new StateTransitionError(from, to, eventType);
}

/** 供前端渲染的维度：一个状态属于哪个「桶」 */
export function stateBucket(state) {
  if (state === 'running') return 'running';
  if (state === 'step_pending' || state === 'plan_pending' || state === 'clarifying') return 'pending';
  if (state === 'done') return 'done';
  if (state === 'failed' || state === 'cancelled' || state === 'rolled_back') return 'failed';
  return 'paused';
}

export function stateLabel(state) {
  return {
    draft: '解析中',
    clarifying: '待澄清',
    plan_pending: '待你确认',
    queued: '已排队',
    running: '执行中',
    step_pending: '待你确认',
    paused: '已暂停',
    blocked: '已阻塞',
    done: '已完成',
    failed: '未完成',
    cancelled: '已取消',
    rolled_back: '已回滚',
  }[state] ?? state;
}

/** 颜色 + 图标 + 文案三重编码（色盲友好），App 与原型共用 */
export function stateVisual(state) {
  const bucket = stateBucket(state);
  return {
    bucket,
    color: { running: '#2563EB', pending: '#D97706', done: '#059669', failed: '#DC2626', paused: '#6B7280' }[bucket],
    icon: { running: 'play', pending: 'alert', done: 'check', failed: 'cross', paused: 'pause' }[bucket],
    label: stateLabel(state),
  };
}
