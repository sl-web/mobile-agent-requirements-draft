/**
 * 零依赖校验层（替代 zod）。
 * 关键点：ambiguity[].options 强制 2–4 项 —— 让「澄清卡必须带选项」由 schema 保证，
 * 而不是靠 prompt 求模型（需求 §7.2 的技术落地）。
 */

const INTENTS = ['query', 'modify_code', 'execute', 'deploy', 'research', 'batch'];
const DELIVERABLES = ['summary', 'diff', 'pr', 'file', 'link', 'screenshot'];
const MODES = ['auto', 'plan_approve', 'step_approve'];
const NOTIFY = ['silent', 'normal', 'urgent'];
const ENVS = ['dev', 'staging', 'prod'];
const RISKS = ['L0', 'L1', 'L2', 'L3'];

export const RISK_ORDER = { L0: 0, L1: 1, L2: 2, L3: 3 };

export function maxRisk(a, b) {
  return (RISK_ORDER[a] ?? 0) >= (RISK_ORDER[b] ?? 0) ? a : b;
}

function isStr(v, min = 1, max = Infinity) {
  return typeof v === 'string' && v.trim().length >= min && v.length <= max;
}
function isStrArray(v, maxItems = 20) {
  return Array.isArray(v) && v.length <= maxItems && v.every((x) => typeof x === 'string');
}

export function validateTaskCard(raw) {
  const errors = [];
  const v = raw && typeof raw === 'object' ? raw : {};

  if (!isStr(v.goal, 1, 500)) errors.push('goal 必须是 1–500 字字符串');

  const t = v.target && typeof v.target === 'object' ? v.target : {};
  const target = {
    project: typeof t.project === 'string' && t.project ? t.project : null,
    machine: typeof t.machine === 'string' && t.machine ? t.machine : 'local',
    env: ENVS.includes(t.env) ? t.env : 'dev',
  };

  const intent = INTENTS.includes(v.intent) ? v.intent : 'query';
  const deliverable = DELIVERABLES.includes(v.deliverable) ? v.deliverable : 'summary';
  const mode = MODES.includes(v.mode) ? v.mode : 'plan_approve';
  const notify = NOTIFY.includes(v.notify) ? v.notify : 'normal';

  const constraints = isStrArray(v.constraints, 10) ? v.constraints : [];
  const acceptance = isStrArray(v.acceptance, 5) ? v.acceptance : [];

  const b = v.budget && typeof v.budget === 'object' ? v.budget : {};
  const budget = {
    max_minutes: Number.isFinite(b.max_minutes) ? Math.min(240, Math.max(1, Math.round(b.max_minutes))) : 15,
    max_files: Number.isFinite(b.max_files) ? Math.min(50, Math.max(1, Math.round(b.max_files))) : 10,
    max_cost_cny: Number.isFinite(b.max_cost_cny) ? Math.min(100, Math.max(0, b.max_cost_cny)) : 5,
  };

  const ambiguity = [];
  if (Array.isArray(v.ambiguity)) {
    for (const a of v.ambiguity.slice(0, 3)) {
      const opts = Array.isArray(a?.options) ? a.options.filter((o) => typeof o === 'string' && o).slice(0, 4) : [];
      if (opts.length < 2) {
        errors.push(`ambiguity[${a?.slot ?? '?'}] 的 options 少于 2 项`);
        continue;
      }
      ambiguity.push({ slot: String(a.slot ?? 'unknown'), question: String(a.question ?? ''), options: opts });
    }
  }

  const ok = errors.length === 0;
  return {
    ok,
    errors,
    value: ok ? { goal: v.goal.trim(), target, intent, constraints, acceptance, deliverable, mode, budget, notify, ambiguity } : null,
  };
}

export function validatePlan(raw) {
  const errors = [];
  const p = raw && typeof raw === 'object' ? raw : {};

  if (!isStr(p.summary, 1, 60)) errors.push('summary 必须是 1–60 字');
  if (!isStr(p.rollback, 1, 200)) errors.push('rollback 必填');

  const steps = [];
  if (!Array.isArray(p.steps) || p.steps.length < 1 || p.steps.length > 7) {
    errors.push('steps 必须是 1–7 步');
  } else {
    p.steps.forEach((s, i) => {
      if (!isStr(s?.title, 1, 40)) errors.push(`steps[${i}].title 非法`);
      else steps.push({ idx: i + 1, title: s.title.trim(), risk: RISKS.includes(s.risk) ? s.risk : 'L1' });
    });
  }

  if (!steps.length) return { ok: false, errors, value: null };

  const planRisk = steps.reduce((acc, s) => maxRisk(acc, s.risk), 'L0');
  const imp = p.impact && typeof p.impact === 'object' ? p.impact : {};
  const impact = {
    files: Number.isFinite(imp.files) ? imp.files : 0,
    touches_network: !!imp.touches_network,
    spends_money: !!imp.spends_money,
    minutes: Number.isFinite(imp.minutes) ? imp.minutes : 10,
    risk_level: planRisk, // 计划档位由最危险的一步决定，不允许模型自定义
  };

  const acceptance = isStrArray(p.acceptance, 5) ? p.acceptance : [];

  return {
    ok: errors.length === 0,
    errors,
    value: errors.length === 0
      ? { summary: p.summary.trim(), steps, impact, acceptance, rollback: p.rollback.trim() }
      : null,
  };
}

export const DECISION_KINDS = [
  'approve_plan',
  'reject_plan',
  'approve_step',
  'skip_step',
  'reject_step',
  'cancel',
  'pause',
  'resume',
  'retarget',
  'rollback',
  'merge',
  'retry',
  'clarify_answer',
];

export function validateDecision(raw) {
  const errors = [];
  if (!isStr(raw?.decision_id, 8, 64)) errors.push('decision_id 必须是客户端生成的 8–64 位字符串');
  if (!DECISION_KINDS.includes(raw?.kind)) errors.push(`kind 必须是 ${DECISION_KINDS.join('|')} 之一`);
  return { ok: errors.length === 0, errors };
}

export { INTENTS, DELIVERABLES, MODES, NOTIFY, ENVS, RISKS };
