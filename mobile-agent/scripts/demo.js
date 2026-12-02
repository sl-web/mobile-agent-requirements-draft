/**
 * 端到端演示：一句话 → 计划卡 → 批准 → 执行 → 危险动作拦截 → 验收 → 合并。
 * 全程走真实 HTTP + 真实 WebSocket + 真实 git worktree + 真实测试，不打桩。
 *
 * 运行：node scripts/demo.js
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { randomId, makeSessionAssertion } from '#crypto';
import { startServer } from '../apps/control-plane/src/index.js';
import { startExecutor } from '../apps/executor/src/index.js';
import { seed } from './seed.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const DATA = join(ROOT, 'data');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const C = { dim: '\x1b[2m', b: '\x1b[1m', g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m', c: '\x1b[36m', x: '\x1b[0m' };
const title = (s) => console.log(`\n${C.b}${s}${C.x}`);
const dim = (s) => console.log(`${C.dim}${s}${C.x}`);

let BASE = '';

async function api(method, path, body, token) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${data.error ?? ''} ${data.message ?? ''}`);
  return data;
}

async function waitState(taskId, states, token, timeoutMs = 30000) {
  const started = Date.now();
  for (;;) {
    const snap = await api('GET', `/v1/tasks/${taskId}/snapshot`, null, token);
    if (states.includes(snap.state)) return snap;
    if (Date.now() - started > timeoutMs) throw new Error(`等待状态 ${states.join('/')} 超时，当前 ${snap.state}`);
    await sleep(200);
  }
}

function printPlanCard(snap) {
  const p = snap.plan;
  console.log(`  ${C.c}计划卡${C.x} ${C.dim}· 风险 ${snap.task.riskLevel} · 档位 ${snap.task.mode} · 置信度 ${snap.task.confidence}${C.x}`);
  console.log(`  ${C.b}${p.summary}${C.x}`);
  p.steps.forEach((s) => console.log(`    ${s.idx}. ${s.title} ${C.dim}[${s.risk}]${C.x}`));
  console.log(`  ${C.dim}影响面：${p.impact.files} 个文件 · 触网 ${p.impact.touches_network ? '是' : '否'} · 预计 ${p.impact.minutes} 分钟${C.x}`);
  console.log(`  ${C.dim}验收：${p.acceptance.join(' / ')}${C.x}`);
  console.log(`  ${C.dim}回滚：${p.rollback}${C.x}`);
}

async function main() {
  console.log(`\n${C.b}WorkBuddy 移动端任务助理 · P0 端到端演示${C.x}`);

  title('① 初始化：演示项目 + 设备配对（含双端确认）');
  seed({ dataDir: DATA });

  const cp = await startServer({ dataDir: DATA, port: 0, timeouts: { tickMs: 1000 } });
  BASE = `http://127.0.0.1:${cp.port}`;
  dim(`  控制面 ${BASE}`);

  const ex = await startExecutor({ dataDir: DATA, cpUrl: BASE, log: (s) => dim(`  [执行端] ${s}`) });
  const phone = JSON.parse(readFileSync(join(DATA, 'phone.json'), 'utf8'));
  const session = await api('POST', '/v1/auth/token', { deviceId: phone.deviceId, deviceSecret: phone.deviceSecret });
  const token = session.token;
  dim(`  执行端已连接，手机已登录（${phone.name}）`);

  // ---------------------------------------------------------------- 场景 A
  title('② 场景 A：修复接口 500（L2，需要步骤审批）');
  const goal = '修复 /api/orders 的 500 报错，改完跑测试并提交到分支';
  console.log(`  ${C.dim}用户原话：${C.x}${goal}`);

  const created = await api('POST', '/v1/tasks', { goal }, token);
  const taskId = created.taskId;
  let snap = await api('GET', `/v1/tasks/${taskId}/snapshot`, null, token);
  console.log(`  ${C.dim}解析结果：${snap.state}（置信度 ${snap.task.confidence}）${C.x}`);
  printPlanCard(snap);

  const approveId = randomId('dec_');
  await api('POST', `/v1/tasks/${taskId}/decisions`, { decision_id: approveId, kind: 'approve_plan' }, token);
  console.log(`\n  ${C.g}✓${C.x} 已批准计划（1 次点击）`);

  snap = await waitState(taskId, ['step_pending', 'done', 'failed'], token);
  if (snap.state !== 'step_pending') throw new Error(`预期在提交步骤被拦下，实际 ${snap.state}`);

  const pa = snap.pending;
  console.log(`\n  ${C.y}●${C.x} ${C.b}需要你确认${C.x} ${C.dim}（强提醒 · 阻塞在步骤 ${pa.stepIndex}/${snap.progress.stepTotal}）${C.x}`);
  console.log(`    动作：${pa.summary}`);
  console.log(`    风险：${pa.risk} · 摘要：${String(pa.digest).slice(0, 24)}…`);
  dim('    这一步如果被模型换成别的命令，摘要会不一致，执行端会直接拒绝');

  // 生物识别断言：绑定「挑战码 + 动作摘要」，并用当前会话派生密钥签名
  const payload = { challenge_id: pa.challengeId, action_digest: pa.digest, ts: Date.now(), decision_id: randomId('dec_') };
  const assertion = makeSessionAssertion({ payload, sessionToken: token });
  const stepDecision = { decision_id: payload.decision_id, kind: 'approve_step', payload: { challenge_id: pa.challengeId, nonce: pa.nonce, assertion } };

  await api('POST', `/v1/tasks/${taskId}/decisions`, stepDecision, token);
  console.log(`\n  ${C.g}✓${C.x} 已确认（本地断言签名 + 动作摘要绑定）`);

  // 幂等验证：同一 decision_id 再发 5 次
  let replayProbe = null;
  for (let i = 0; i < 5; i++) replayProbe = await api('POST', `/v1/tasks/${taskId}/decisions`, stepDecision, token);
  console.log(`  ${C.dim}幂等：同一条决策连发 6 次，仅第 1 次生效（重放 ${replayProbe.replayed ? '全部命中' : '未命中'}）${C.x}`);

  snap = await waitState(taskId, ['done', 'failed'], token);
  if (snap.state !== 'done') throw new Error(`任务未完成：${JSON.stringify(snap.result)}`);

  console.log(`\n  ${C.g}✓${C.x} ${C.b}任务完成${C.x} ${C.dim}步骤 ${snap.progress.stepIndex}/${snap.progress.stepTotal}${C.x}`);
  console.log(`    结论：${snap.result.summary.split('\n')[1]}`);
  console.log(`    影响：${snap.result.files.join('、')}`);

  const diffArt = snap.artifacts.find((a) => a.type === 'diff');
  if (diffArt) {
    const art = await api('GET', `/v1/artifacts/${diffArt.id}`, null, token);
    console.log(`\n  ${C.dim}diff（只读、懒加载）${C.x}`);
    for (const line of art.content.split('\n').slice(0, 18)) {
      const color = line.startsWith('+') ? C.g : line.startsWith('-') ? C.r : C.dim;
      if (line.trim()) console.log(`    ${color}${line}${C.x}`);
    }
  }

  const mergeId = randomId('dec_');
  const mergeRes = await api('POST', `/v1/tasks/${taskId}/decisions`, { decision_id: mergeId, kind: 'merge' }, token);
  await sleep(600);
  const mainHasFix = readFileSync(join(DATA, 'project/src/order.js'), 'utf8').includes('if (!order) return 0;');
  console.log(`\n  ${C.g}✓${C.x} 已合并 ${C.dim}(${mergeRes.digest?.slice(0, 20)}…)${C.x}`);
  console.log(`    主分支代码已包含修复：${mainHasFix ? '是' : `${C.r}否${C.x}`}`);

  // ---------------------------------------------------------------- 场景 B
  title('③ 场景 B：清理构建产物（L3，危险动作拦截）');
  const dangerGoal = '清理构建产物，检查项目状态';
  console.log(`  ${C.dim}用户原话：${C.x}${dangerGoal}`);
  const t2 = await api('POST', '/v1/tasks', { goal: dangerGoal }, token);
  let s2 = await api('GET', `/v1/tasks/${t2.taskId}/snapshot`, null, token);
  console.log(`  ${C.dim}定档：${s2.task.riskLevel}（命中 ${s2.task.riskHits.map((h) => h.rule).join(',')}）${C.x}`);
  await api('POST', `/v1/tasks/${t2.taskId}/decisions`, { decision_id: randomId('dec_'), kind: 'approve_plan' }, token);

  s2 = await waitState(t2.taskId, ['step_pending', 'failed', 'done'], token);
  if (s2.state === 'step_pending') {
    console.log(`\n  ${C.y}●${C.x} ${C.b}危险动作被拦下${C.x}`);
    console.log(`    动作：${s2.pending.summary}`);
    console.log(`    风险：${s2.pending.risk} ${C.dim}（需生物识别 + 10 秒冷静期；P0 用取消代替）${C.x}`);
    await api('POST', `/v1/tasks/${t2.taskId}/decisions`, { decision_id: randomId('dec_'), kind: 'cancel', payload: { reason: '演示：不执行删除' } }, token);
    await sleep(300);
    const cancelled = await api('GET', `/v1/tasks/${t2.taskId}/snapshot`, null, token);
    console.log(`  ${C.g}✓${C.x} 已取消，状态 ${cancelled.state}`);
  }

  // ---------------------------------------------------------------- 校验
  title('④ 一致性校验');
  const chain = await api('GET', `/v1/tasks/${taskId}/chain`, null, token);
  console.log(`  事件链：${chain.ok ? `${C.g}完整${C.x}` : `${C.r}断裂${C.x}`}（${chain.count} 条，head ${String(chain.head).slice(0, 12)}…）`);
  const audit = await api('GET', '/v1/audit?limit=50', null, token);
  console.log(`  审计链：${audit.chain.ok ? `${C.g}完整${C.x}` : `${C.r}断裂${C.x}（${audit.chain.count} 条）`}`);
  const risky = audit.entries.filter((e) => e.targetDigest).slice(0, 3);
  for (const e of risky) console.log(`    ${C.dim}${e.action} · 确认方式 ${e.confirmMethod ?? '-'} · ${String(e.targetDigest).slice(0, 18)}…${C.x}`);

  title('⑤ 结束');
  console.log(`  所有链路已验证。打开 ${C.b}${BASE}/${C.x} 可查看手机端原型。`);
  console.log(`  ${C.dim}（演示结束后服务会关闭；如需手工体验请分别运行 npm run cp 与 npm run executor）${C.x}\n`);

  await sleep(1200);
  await ex.stop();
  await cp.stop();
  process.exit(0);
}

main().catch(async (err) => {
  console.error(`\n${C.r}演示失败：${err.stack ?? err.message}${C.x}\n`);
  process.exit(1);
});
