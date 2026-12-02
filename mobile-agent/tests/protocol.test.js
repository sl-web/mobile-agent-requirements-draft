import assert from 'node:assert/strict';
import {
  STATES,
  TRANSITIONS,
  assertTransition,
  canTransition,
  StateTransitionError,
  validateTaskCard,
  validatePlan,
  classifyRisk,
  resolveMode,
  canonicalize,
  lintTemplates,
  renderNotification,
  maxRisk,
  stateVisual,
} from '#protocol';

const t = (name, fn) => ({ name, fn });

export default [
  t('每个状态都在转移表里有条目', () => {
    for (const s of STATES) assert.ok(TRANSITIONS[s], `缺少 ${s}`);
  }),

  t('合法转移可以通过，非法转移抛错', () => {
    assert.ok(canTransition('plan_pending', 'queued', 'decision.approve_plan'));
    assert.throws(() => assertTransition('done', 'running', 'decision.resume'), StateTransitionError);
  }),

  t('终态不可再进入执行态', () => {
    for (const evt of ['decision.resume', 'decision.retry', 'executor.claimed']) {
      assert.equal(canTransition('cancelled', 'running', evt), false);
      assert.equal(canTransition('rolled_back', 'queued', evt), false);
    }
  }),

  t('同一转移必须由指定事件触发（防越权跳转）', () => {
    assert.equal(canTransition('plan_pending', 'queued', 'executor.claimed'), false);
    assert.equal(canTransition('step_pending', 'running', 'decision.approve_plan'), false);
  }),

  t('canonicalize 对 key 顺序不敏感', () => {
    assert.equal(canonicalize({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
    assert.equal(canonicalize({ a: 1 }), canonicalize({ a: 1 }));
  }),

  t('TaskCard：ambiguity 缺选项必须报错（澄清卡必须带选项）', () => {
    const bad = validateTaskCard({ goal: '改一下那个接口', ambiguity: [{ slot: 'target', question: '哪个？', options: [] }] });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => e.includes('options')));

    const good = validateTaskCard({ goal: '改一下那个接口', ambiguity: [{ slot: 'target', question: '哪个？', options: ['A', 'B'] }] });
    assert.equal(good.ok, true);
  }),

  t('TaskCard：默认值填充且预算被夹紧', () => {
    const v = validateTaskCard({ goal: '看看状态' });
    assert.equal(v.ok, true);
    assert.equal(v.value.mode, 'plan_approve');
    assert.equal(v.value.budget.max_minutes, 15);

    const v2 = validateTaskCard({ goal: '看看状态', budget: { max_minutes: 9999 } });
    assert.equal(v2.value.budget.max_minutes, 240);
  }),

  t('Plan：步骤数超上限被拒，风险取最危险一步', () => {
    const tooMany = validatePlan({ summary: 'x', rollback: 'y', steps: Array.from({ length: 9 }, (_, i) => ({ title: `s${i}`, risk: 'L1' })) });
    assert.equal(tooMany.ok, false);

    const ok = validatePlan({
      summary: '修复空指针',
      rollback: '删分支',
      steps: [
        { title: 'a', risk: 'L0' },
        { title: 'b', risk: 'L3' },
      ],
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.value.impact.risk_level, 'L3');
  }),

  t('计划风险不允许低于步骤风险', () => {
    assert.equal(maxRisk('L1', 'L3'), 'L3');
    assert.equal(maxRisk('L3', 'L0'), 'L3');
  }),

  t('风险定档：删除/强推/生产一律 L3', () => {
    assert.equal(classifyRisk({ goal: '把这个目录删掉', intent: 'modify_code', target: { env: 'dev' } }).level, 'L3');
    assert.equal(classifyRisk({ goal: 'git push --force', intent: 'execute', target: { env: 'dev' } }).level, 'L3');
    assert.equal(classifyRisk({ goal: '改个文案', intent: 'modify_code', target: { env: 'prod' } }).level, 'L3');
  }),

  t('风险定档：模型只能抬高不能压低', () => {
    const low = classifyRisk({ goal: '修复空指针', intent: 'modify_code', target: { env: 'dev' } }, 'L0');
    assert.equal(low.level, 'L1', '模型给 L0 不能把规则下压');

    const high = classifyRisk({ goal: '修复空指针', intent: 'modify_code', target: { env: 'dev' } }, 'L3');
    assert.equal(high.level, 'L3');
  }),

  t('档位映射：L2/L3 不可降为 auto', () => {
    assert.equal(resolveMode('L0', 'plan_approve'), 'auto');
    assert.equal(resolveMode('L1', 'plan_approve'), 'plan_approve');
    assert.equal(resolveMode('L1', 'auto', { allowAutoForL1: true }), 'auto');
    assert.equal(resolveMode('L2', 'auto', { allowAutoForL1: true }), 'step_approve');
    assert.equal(resolveMode('L3', 'auto'), 'step_approve');
  }),

  t('通知模板：全部通过白名单检查', () => {
    assert.deepEqual(lintTemplates(), []);
  }),

  t('通知脱敏：路径类内容会被拦截，而不是被渲染出去', () => {
    assert.throws(() => renderNotification('plan_ready', { projectAlias: '/Users/me/projects/secret' }), /不安全/);
    assert.equal(renderNotification('plan_ready', { projectAlias: '项目 A' }), '项目 A · 执行计划已就绪');
  }),

  t('状态三重编码：颜色 + 图标 + 文案齐全', () => {
    const v = stateVisual('step_pending');
    assert.equal(v.bucket, 'pending');
    assert.ok(v.color && v.icon && v.label);
  }),
];
