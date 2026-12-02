/**
 * 闸门 A：计划级风险定档。
 * 规则表是硬的，模型分类只能「往上抬」，不能往下压 —— final = max(rule, model)。
 */

import { maxRisk } from './schema.js';

/**
 * 规则表（需求 §4.1 的判定标准 + §8.3 的危险动作清单）。
 * 匹配的是「用户怎么说的」，因此只能定档，不能作为拦截依据。
 */
export const RISK_RULES = [
  { id: 'R-01', level: 'L3', re: /(删除|删掉|清理|清空|移除|\brm\b|drop\s+table)/i, reason: '涉及删除操作' },
  { id: 'R-02', level: 'L3', re: /(上线|部署|发布到|生产环境|\bprod\b|production|回滚生产)/i, reason: '涉及生产环境变更' },
  { id: 'R-03', level: 'L2', re: /(提交|commit|push|推送|合并|merge)/i, reason: '涉及版本库写入' },
  { id: 'R-04', level: 'L2', re: /(安装|装个|依赖|install|npm\s+i|pip\s+install)/i, reason: '涉及依赖变更' },
  { id: 'R-05', level: 'L3', re: /(发消息|发邮件|通知客户|群发|publish)/i, reason: '涉及对外发送' },
  { id: 'R-06', level: 'L2', re: /(重启|扩容|restart|scale)/i, reason: '涉及服务运行状态' },
  { id: 'R-07', level: 'L3', re: /(force\s*push|强推|--force)/i, reason: '涉及强制推送' },
];

const INTENT_BASE = {
  query: 'L0',
  research: 'L0',
  modify_code: 'L1',
  execute: 'L1',
  batch: 'L1',
  deploy: 'L3',
};

/**
 * @param {{goal:string, intent:string, target:{env:string}}} card
 * @param {string} [modelLevel] 模型给出的等级，只允许抬高
 */
export function classifyRisk(card, modelLevel) {
  let level = INTENT_BASE[card.intent] ?? 'L1';
  const hits = [];

  for (const r of RISK_RULES) {
    if (r.re.test(card.goal)) {
      level = maxRisk(level, r.level);
      hits.push({ rule: r.id, level: r.level, reason: r.reason });
    }
  }
  if (card.target?.env === 'prod') {
    level = maxRisk(level, 'L3');
    hits.push({ rule: 'R-ENV', level: 'L3', reason: '目标是生产环境' });
  }
  if (['L0', 'L1', 'L2', 'L3'].includes(modelLevel)) {
    const merged = maxRisk(level, modelLevel);
    if (merged !== level) hits.push({ rule: 'MODEL', level: merged, reason: '模型判定风险更高' });
    level = merged;
  }
  return { level, hits };
}

/**
 * 档位映射（需求 §4.1）：
 * L0 auto；L1 plan_approve（项目开启降档则 auto）；L2/L3 step_approve（不可降）。
 */
export function resolveMode(riskLevel, requestedMode, projectScope = {}) {
  if (riskLevel === 'L0') return 'auto';
  if (riskLevel === 'L1') {
    if (projectScope.allowAutoForL1 && requestedMode === 'auto') return 'auto';
    return 'plan_approve';
  }
  return 'step_approve';
}
