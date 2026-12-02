/**
 * 通知脱敏（需求 §5.3 / AC-07）。
 * 保证方式不是「写文案时小心」，而是：模板只允许引用白名单变量，
 * 变量值必须通过白名单校验，否则抛错（宁可漏推，不可泄露）。
 */

export const ALLOWED_VARS = /** @type {const} */ (['projectAlias', 'stepIndex', 'stepTotal', 'durationBucket', 'riskWord']);

export const TEMPLATES = {
  plan_ready: '{projectAlias} · 执行计划已就绪',
  approval_required: '{projectAlias} · 第 {stepIndex}/{stepTotal} 步需要你确认',
  task_completed: '{projectAlias} · 任务已完成',
  task_failed: '{projectAlias} · 任务未完成，需要你处理',
  task_blocked: '{projectAlias} · 任务被阻塞，需要你处理',
  clarify_needed: '{projectAlias} · 需要你补充一句',
};

/** 变量值本身也要过白名单：不允许出现路径分隔符、反引号、代码符号 */
const SAFE_VALUE = /^[\w\u4e00-\u9fa5 ·\-—]{1,32}$/;

export function durationBucket(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '数分钟';
  if (seconds < 60) return '不到 1 分钟';
  if (seconds < 300) return '几分钟';
  if (seconds < 1800) return '约十几分钟';
  return '较长时间';
}

export function riskWord(level) {
  return { L0: '只读', L1: '可回退', L2: '有外部影响', L3: '高风险' }[level] ?? '需确认';
}

/**
 * @param {keyof typeof TEMPLATES} type
 * @param {Record<string, string|number>} vars
 * @returns {string}
 */
export function renderNotification(type, vars) {
  const tpl = TEMPLATES[type];
  if (!tpl) throw new Error(`未知通知模板: ${type}`);

  return tpl.replace(/\{(\w+)\}/g, (_, name) => {
    if (!ALLOWED_VARS.includes(name)) {
      throw new Error(`通知模板 ${type} 引用了非白名单变量 {${name}} —— 已阻止发送`);
    }
    const v = vars?.[name];
    if (v === undefined || v === null) return '—';
    const s = String(v);
    if (!SAFE_VALUE.test(s)) {
      throw new Error(`通知变量 ${name} 的值不安全: ${s.slice(0, 20)}…`);
    }
    return s;
  });
}

/** 静态检查：CI 里对所有模板跑一遍，模板里出现非法变量直接失败 */
export function lintTemplates() {
  const errors = [];
  for (const [type, tpl] of Object.entries(TEMPLATES)) {
    for (const m of tpl.matchAll(/\{(\w+)\}/g)) {
      if (!ALLOWED_VARS.includes(m[1])) errors.push(`${type} 引用了非白名单变量 {${m[1]}}`);
    }
  }
  return errors;
}
