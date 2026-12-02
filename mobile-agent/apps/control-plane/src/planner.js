/**
 * 指令解析管线（需求 §3 / §5.1 三阶段）：
 *   ① 归一化 → ② 槽位抽取（LLM 或启发式）→ ③ 定档 + 置信度 → 三态分流
 *
 * 设计取舍：计划「结构」由确定性模板生成，模型只负责填槽与建议验收条件。
 * 原因：步骤的风险等级直接驱动审批档位，交给模型自由发挥等于把安全边界交给模型。
 */
import { validateTaskCard, classifyRisk, resolveMode, maxRisk } from '#protocol';
import { j } from './db.js';

const SLASH_TEMPLATES = {
  '/巡检': { intent: 'query', deliverable: 'summary', mode: 'auto' },
  '/修复': { intent: 'modify_code', deliverable: 'diff', mode: 'plan_approve' },
  '/跑测试': { intent: 'execute', deliverable: 'summary', mode: 'plan_approve' },
  '/发布': { intent: 'deploy', deliverable: 'link', mode: 'step_approve' },
  '/出报告': { intent: 'research', deliverable: 'file', mode: 'plan_approve' },
};

/**
 * 意图优先级从高到低：越具体的动作越先匹配。
 * 「修复…并跑测试」应判定为 modify_code 而不是 execute —— 跑测试只是验证手段。
 */
const INTENT_PATTERNS = [
  { intent: 'deploy', re: /(部署|上线|发布到|发版|回滚生产)/ },
  { intent: 'research', re: /(调研|研究|分析一下|出份报告|写个报告|总结一下)/ },
  { intent: 'batch', re: /(批量|生成\s*\d+\s*条|\d+\s*条草稿)/ },
  { intent: 'modify_code', re: /(修复|修一下|改成|改一下|改动|新增|重构|优化|实现|bug|报错|500|超时|空指针)/ },
  { intent: 'query', re: /(巡检|状态|活着|健康|还在跑|看一下|检查一下|有没有报错|日志)/ },
  { intent: 'execute', re: /(跑测试|跑一下|执行|运行|重启|装依赖)/ },
];

const ACCEPTANCE_BY_INTENT = {
  query: ['能拿到当前状态结论', '异常项有明确指向'],
  modify_code: ['单元测试全绿', '目标问题不再复现'],
  execute: ['命令以 0 退出', '输出符合预期'],
  deploy: ['部署后健康检查通过', '版本号已更新'],
  research: ['结论可直接引用', '来源可追溯'],
  batch: ['数量达标', '内容无明显违规'],
};

/** ① 归一化 */
export function normalize(rawGoal) {
  let goal = String(rawGoal ?? '').trim().replace(/\s+/g, ' ');
  let template = null;
  const m = /^(\/\S+)\s*(.*)$/.exec(goal);
  if (m && SLASH_TEMPLATES[m[1]]) {
    template = m[1];
    goal = m[2].trim() || m[1].replace('/', '');
  }
  return { goal, template, preset: template ? SLASH_TEMPLATES[template] : null };
}

/** 项目解析：唯一命中 / 多解 / 无解 */
export function resolveProject(db, goal) {
  const projects = db.prepare('SELECT * FROM projects').all();
  if (!projects.length) return { state: 'none', project: null, candidates: [] };

  const hits = projects.filter((p) => goal.includes(p.id) || goal.includes(p.alias));
  if (hits.length === 1) return { state: 'unique', project: hits[0], candidates: hits };
  if (hits.length > 1) return { state: 'ambiguous', project: null, candidates: hits };

  const def = projects.find((p) => p.is_default) ?? projects[0];
  return { state: 'default', project: def, candidates: projects };
}

function inferIntent(goal, preset) {
  if (preset?.intent) return { intent: preset.intent, confident: true };
  for (const p of INTENT_PATTERNS) if (p.re.test(goal)) return { intent: p.intent, confident: true };
  return { intent: 'query', confident: false };
}

/** ② 槽位抽取（启发式实现；LLM 实现见 extractWithLlm） */
export function extractHeuristic(db, rawGoal) {
  const { goal, preset } = normalize(rawGoal);
  const proj = resolveProject(db, goal);
  const { intent, confident } = inferIntent(goal, preset);

  const ambiguity = [];
  if (proj.state === 'ambiguous') {
    ambiguity.push({
      slot: 'target',
      question: '这句话可能指多个项目，是哪一个？',
      options: proj.candidates.slice(0, 4).map((p) => p.alias),
    });
  } else if (proj.state === 'none') {
    ambiguity.push({ slot: 'target', question: '还没配置任何项目，先添加一个？', options: ['去添加项目', '稍后再说'] });
  }
  if (goal.length < 6) {
    ambiguity.push({ slot: 'goal', question: '能把要做的事再说具体一点吗？', options: ['补充说明', '算了'] });
  }

  return validateTaskCard({
    goal,
    target: { project: proj.project?.id ?? null, machine: proj.project?.machine ?? 'local', env: proj.project?.default_env ?? 'dev' },
    intent,
    constraints: [],
    acceptance: ACCEPTANCE_BY_INTENT[intent] ?? [],
    deliverable: preset?.deliverable ?? (intent === 'modify_code' ? 'diff' : 'summary'),
    mode: preset?.mode ?? 'plan_approve',
    budget: {},
    notify: 'normal',
    ambiguity,
  });
}

/** ②' 槽位抽取（LLM 实现）：仅在配置了 DEEPSEEK_API_KEY 时启用 */
export async function extractWithLlm(db, rawGoal, { apiKey, model = 'deepseek-chat', baseUrl = 'https://api.deepseek.com' } = {}) {
  const projects = db.prepare('SELECT id, alias, default_env FROM projects').all();
  const sys = [
    '你是任务解析器。把用户的一句话解析成 JSON，只输出 JSON。',
    '字段：goal(原话), target{project,machine,env}, intent, constraints[], acceptance[], deliverable, mode, budget{}, notify, ambiguity[]',
    `可选项目：${JSON.stringify(projects)}`,
    'intent 枚举：query, modify_code, execute, deploy, research, batch',
    'deliverable 枚举：summary, diff, pr, file, link, screenshot',
    'mode 枚举：auto, plan_approve, step_approve',
    'ambiguity 是你不确定的地方，每项必须给 2-4 个 options；不确定时必须填，不许猜。',
  ].join('\n');

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: sys },
            { role: 'user', content: rawGoal },
          ],
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
      const data = await res.json();
      const parsed = JSON.parse(data.choices?.[0]?.message?.content ?? '{}');
      const v = validateTaskCard(parsed);
      if (v.ok) return { ...v, source: 'llm' };
    } catch {
      /* 降级到启发式 */
    }
  }
  return { ...extractHeuristic(db, rawGoal), source: 'heuristic-fallback' };
}

/**
 * ③ 置信度：确定性打分，不用模型自评（模型自评会系统性偏高）
 * ≥0.80 高 → 出计划；0.55-0.80 中 → 出计划 + 内联补缺；<0.55 低 → 只出澄清
 */
export function scoreConfidence(card, projState) {
  let score = 0;
  if (card.goal.length >= 6) score += 0.25;
  if (projState === 'unique' || projState === 'default') score += 0.3;
  if (card.intent) score += 0.1;
  if (card.ambiguity.length === 0) score += 0.25;
  if (card.acceptance.length >= 1) score += 0.1;
  return Math.min(1, Number(score.toFixed(2)));
}

export function confidenceTier(score) {
  if (score >= 0.8) return 'high';
  if (score >= 0.55) return 'medium';
  return 'low';
}

const ROLLBACK_TEXT = '改动在隔离 worktree 分支上进行，删除该分支即可完整回退，不影响主分支';

/** 计划生成：结构确定性，风险逐步标注 */
export function buildPlan(card, { riskLevel }) {
  const steps = [];
  const g = card.goal;

  if (card.intent === 'query') {
    steps.push({ title: '读取项目当前状态', risk: 'L0' });
    steps.push({ title: '汇总异常项与结论', risk: 'L0' });
  } else if (card.intent === 'modify_code') {
    steps.push({ title: '复现问题并定位到具体代码', risk: 'L0' });
    steps.push({ title: '修改代码', risk: 'L1' });
    steps.push({ title: '运行测试验证', risk: 'L1' });
    if (/(提交|commit|push)/.test(g)) steps.push({ title: '提交到临时分支', risk: 'L2' });
  } else if (card.intent === 'execute') {
    steps.push({ title: '检查环境与前置条件', risk: 'L0' });
    steps.push({ title: '执行目标命令', risk: 'L1' });
    steps.push({ title: '校验输出', risk: 'L0' });
  } else if (card.intent === 'deploy') {
    steps.push({ title: '检查构建产物', risk: 'L0' });
    steps.push({ title: '部署到目标环境', risk: 'L3' });
    steps.push({ title: '健康检查', risk: 'L0' });
  } else if (card.intent === 'research') {
    steps.push({ title: '收集资料', risk: 'L0' });
    steps.push({ title: '整理结论与出处', risk: 'L1' });
  } else {
    steps.push({ title: '确认批量参数', risk: 'L0' });
    steps.push({ title: '生成内容', risk: 'L1' });
    steps.push({ title: '自检并汇总', risk: 'L0' });
  }

  // 计划整体风险不能低于定档结果：把差额补到最后一步，避免「定档 L2 但计划全 L1」
  const planMax = steps.reduce((a, x) => maxRisk(a, x.risk), 'L0');
  if (maxRisk(planMax, riskLevel) !== planMax) steps[steps.length - 1].risk = riskLevel;

  return {
    summary: `${card.intent === 'query' ? '检查' : '处理'}：${card.goal}`.slice(0, 40),
    steps: steps.map((x, i) => ({ idx: i + 1, ...x })),
    impact: {
      files: card.intent === 'modify_code' ? 2 : 0,
      touches_network: card.intent !== 'query',
      spends_money: true,
      minutes: card.budget.max_minutes,
      risk_level: maxRisk(planMax, riskLevel),
    },
    acceptance: card.acceptance.length ? card.acceptance : ACCEPTANCE_BY_INTENT[card.intent] ?? [],
    rollback: ROLLBACK_TEXT,
  };
}

/** 编排入口：返回 {kind:'plan'|'clarify', ...} */
export async function parseInstruction(db, rawGoal, { llm } = {}) {
  const extracted = llm?.apiKey
    ? await extractWithLlm(db, rawGoal, llm)
    : { ...extractHeuristic(db, rawGoal), source: 'heuristic' };

  const card = extracted.value;
  const proj = resolveProject(db, card.goal);
  const confidence = scoreConfidence(card, proj.state);
  const tier = confidenceTier(confidence);

  const project = card.target.project
    ? db.prepare('SELECT * FROM projects WHERE id = ?').get(card.target.project)
    : proj.project;
  const scope = project ? j(project.scope_json, {}) : {};

  const { level: riskLevel, hits } = classifyRisk(card, extracted.modelLevel);
  const mode = resolveMode(riskLevel, card.mode, scope);

  // 硬规则：置信度低时禁止「猜着执行」，只允许「猜着提问」（需求 §3.3 / AC-08）
  if (tier === 'low') {
    return {
      kind: 'clarify',
      card,
      project,
      confidence,
      tier,
      riskLevel,
      mode,
      riskHits: hits,
      clarification: { questions: card.ambiguity.slice(0, 3) },
    };
  }

  return {
    kind: 'plan',
    card,
    project,
    confidence,
    tier,
    riskLevel,
    mode,
    riskHits: hits,
    plan: buildPlan(card, { riskLevel }),
  };
}
