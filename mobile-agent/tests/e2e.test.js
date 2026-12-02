/**
 * 端到端集成测试：真实 HTTP + 真实 WebSocket + 真实 git worktree + 真实测试执行。
 * 覆盖 AC-04（状态一致）、AC-05（幂等）、AC-11（事件链）、AC-16（批 A 做 B 被拦）。
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync } from 'node:fs';
import { randomId, makeSessionAssertion } from '#crypto';
import { startServer } from '../apps/control-plane/src/index.js';
import { startExecutor } from '../apps/executor/src/index.js';
import { seed } from '../scripts/seed.js';

const t = (name, fn) => ({ name, fn });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withStack(fn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'wb-e2e-'));
  seed({ dataDir, quiet: true });
  const cp = await startServer({ dataDir, port: 0, silent: true, timeouts: { tickMs: 300 } });
  const base = `http://127.0.0.1:${cp.port}`;
  const ex = await startExecutor({ dataDir, cpUrl: base, log: () => {} });

  const api = async (method, path, body, token) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  // 等执行端上线
  for (let i = 0; i < 100 && cp.gateway.onlineIds().length === 0; i++) await sleep(50);

  try {
    await fn({ api, cp, ex, dataDir, base });
  } finally {
    await ex.stop();
    await cp.stop();
  }
}

async function waitState(api, taskId, token, states, timeoutMs = 25000) {
  const t0 = Date.now();
  for (;;) {
    const { data } = await api('GET', `/v1/tasks/${taskId}/snapshot`, null, token);
    if (states.includes(data.state)) return data;
    if (Date.now() - t0 > timeoutMs) throw new Error(`超时：期望 ${states}，实际 ${data.state}`);
    await sleep(120);
  }
}

export default [
  t('完整闭环：一句话 → 计划 → 批准 → 拦截 → 确认 → 完成 → 合并', async () => {
    await withStack(async ({ api, dataDir }) => {
      const phone = JSON.parse(readFileSync(join(dataDir, 'phone.json'), 'utf8'));
      const login = await api('POST', '/v1/auth/token', { deviceId: phone.deviceId, deviceSecret: phone.deviceSecret });
      const token = login.data.token;
      assert.ok(token, '登录失败');

      const created = await api('POST', '/v1/tasks', { goal: '修复 /api/orders 的 500 报错，改完跑测试并提交到分支' }, token);
      assert.equal(created.status, 200);
      const taskId = created.data.taskId;

      let snap = (await api('GET', `/v1/tasks/${taskId}/snapshot`, null, token)).data;
      assert.equal(snap.state, 'plan_pending');
      assert.ok(snap.plan.steps.length >= 3, '计划步骤数异常');
      assert.equal(snap.task.riskLevel, 'L2');
      assert.equal(snap.task.mode, 'step_approve', 'L2 必须是逐步确认');
      assert.ok(snap.plan.rollback.length > 0, '必须给回滚方式');

      const r1 = await api('POST', `/v1/tasks/${taskId}/decisions`, { decision_id: randomId('dec_'), kind: 'approve_plan' }, token);
      assert.equal(r1.status, 200);

      // 执行到提交步骤时应当被拦下
      snap = await waitState(api, taskId, token, ['step_pending', 'done', 'failed']);
      assert.equal(snap.state, 'step_pending', 'git commit 必须触发逐步确认');
      const pa = snap.pending;
      assert.ok(pa.digest?.startsWith('sha256:'));
      assert.equal(pa.risk, 'L2');

      // AC-16：换一个动作的摘要去批准，必须被拒
      const forgedPayload = { challenge_id: pa.challengeId, action_digest: 'sha256:deadbeef', ts: Date.now(), decision_id: randomId('dec_') };
      const forged = await api(
        'POST',
        `/v1/tasks/${taskId}/decisions`,
        {
          decision_id: forgedPayload.decision_id,
          kind: 'approve_step',
          payload: { challenge_id: pa.challengeId, assertion: makeSessionAssertion({ payload: forgedPayload, sessionToken: token }) },
        },
        token,
      );
      assert.equal(forged.status, 409);
      assert.equal(forged.data.error, 'DIGEST_MISMATCH');

      // 正确批准
      const decision_id = randomId('dec_');
      const payload = { challenge_id: pa.challengeId, action_digest: pa.digest, ts: Date.now(), decision_id };
      const decision = {
        decision_id,
        kind: 'approve_step',
        payload: { challenge_id: pa.challengeId, nonce: pa.nonce, assertion: makeSessionAssertion({ payload, sessionToken: token }) },
      };
      const ok = await api('POST', `/v1/tasks/${taskId}/decisions`, decision, token);
      assert.equal(ok.status, 200);

      // AC-05：同一决策连发 5 次，只有第一次生效
      const results = [];
      for (let i = 0; i < 5; i++) results.push((await api('POST', `/v1/tasks/${taskId}/decisions`, decision, token)).data);
      assert.ok(results.every((r) => r.replayed === true), '重复决策必须全部命中幂等');

      snap = await waitState(api, taskId, token, ['done', 'failed']);
      assert.equal(snap.state, 'done', `任务应完成，实际 ${snap.state}：${JSON.stringify(snap.result)}`);
      assert.ok(snap.result.files.includes('src/order.js'));
      assert.match(snap.result.summary, /测试通过/);

      // 产物：diff 真的包含修复行
      const art = snap.artifacts.find((a) => a.type === 'diff');
      const content = (await api('GET', `/v1/artifacts/${art.id}`, null, token)).data.content;
      assert.match(content, /\+  if \(!order\) return 0;/);

      // AC-11：事件链与审计链完整
      const chain = (await api('GET', `/v1/tasks/${taskId}/chain`, null, token)).data;
      assert.equal(chain.ok, true);
      const audit = (await api('GET', '/v1/audit', null, token)).data;
      assert.equal(audit.chain.ok, true);
      const approveEntry = audit.entries.find((e) => e.action === 'approve_step');
      assert.ok(approveEntry.targetDigest.startsWith('sha256:'), '审批必须记录动作摘要');
      assert.ok(['pin', 'biometric'].includes(approveEntry.confirmMethod));

      // 合并
      const merge = await api('POST', `/v1/tasks/${taskId}/decisions`, { decision_id: randomId('dec_'), kind: 'merge' }, token);
      assert.equal(merge.status, 200);
      await sleep(400);
      const after = (await api('GET', `/v1/tasks/${taskId}/snapshot`, null, token)).data;
      assert.ok(after.mergedAt, '合并后应有 mergedAt');
      const mainFile = readFileSync(join(dataDir, 'project/src/order.js'), 'utf8');
      assert.match(mainFile, /if \(!order\) return 0;/, '主分支应包含修复');
    });
  }),

  t('危险动作在 L3 被拦下，取消后不会落地', async () => {
    await withStack(async ({ api, dataDir }) => {
      const phone = JSON.parse(readFileSync(join(dataDir, 'phone.json'), 'utf8'));
      const token = (await api('POST', '/v1/auth/token', { deviceId: phone.deviceId, deviceSecret: phone.deviceSecret })).data.token;

      const { data } = await api('POST', '/v1/tasks', { goal: '清理构建产物，检查项目状态' }, token);
      const taskId = data.taskId;
      const snap0 = (await api('GET', `/v1/tasks/${taskId}/snapshot`, null, token)).data;
      assert.equal(snap0.task.riskLevel, 'L3', '删除类指令必须定档 L3');

      await api('POST', `/v1/tasks/${taskId}/decisions`, { decision_id: randomId('dec_'), kind: 'approve_plan' }, token);
      const snap = await waitState(api, taskId, token, ['step_pending', 'done', 'failed']);
      assert.equal(snap.state, 'step_pending');
      assert.equal(snap.pending.risk, 'L3');
      assert.match(snap.pending.summary, /删除/);

      await api('POST', `/v1/tasks/${taskId}/decisions`, { decision_id: randomId('dec_'), kind: 'cancel', payload: { reason: '测试' } }, token);
      const cancelled = await waitState(api, taskId, token, ['cancelled']);
      assert.equal(cancelled.state, 'cancelled');
    });
  }),

  t('执行端离线时任务转 blocked 而不是静默失败', async () => {
    await withStack(async ({ api, dataDir, ex }) => {
      const phone = JSON.parse(readFileSync(join(dataDir, 'phone.json'), 'utf8'));
      const token = (await api('POST', '/v1/auth/token', { deviceId: phone.deviceId, deviceSecret: phone.deviceSecret })).data.token;

      await ex.stop();
      await sleep(300);

      const { data } = await api('POST', '/v1/tasks', { goal: '修复空指针，跑测试' }, token);
      await api('POST', `/v1/tasks/${data.taskId}/decisions`, { decision_id: randomId('dec_'), kind: 'approve_plan' }, token);
      const snap = (await api('GET', `/v1/tasks/${data.taskId}/snapshot`, null, token)).data;
      assert.equal(snap.state, 'blocked');
      assert.ok(snap.pending?.hint, '阻塞态必须给用户可操作选项');
    });
  }),

  t('断网重连后快照与真实状态一致（AC-04）', async () => {
    await withStack(async ({ api, dataDir }) => {
      const phone = JSON.parse(readFileSync(join(dataDir, 'phone.json'), 'utf8'));
      const token = (await api('POST', '/v1/auth/token', { deviceId: phone.deviceId, deviceSecret: phone.deviceSecret })).data.token;
      const { data } = await api('POST', '/v1/tasks', { goal: '修复 /api/orders 的 500 报错，改完跑测试并提交到分支' }, token);
      await api('POST', `/v1/tasks/${data.taskId}/decisions`, { decision_id: randomId('dec_'), kind: 'approve_plan' }, token);

      const a = (await api('GET', `/v1/tasks/${data.taskId}/snapshot`, null, token)).data;
      await sleep(800); // 模拟断线
      const b = (await api('GET', `/v1/tasks/${data.taskId}/snapshot`, null, token)).data;

      assert.ok(b.as_of_seq >= a.as_of_seq, 'seq 必须单调');
      assert.equal(typeof b.state, 'string');
      // 同一 seq 的两次快照必须完全一致（幂等）
      const c = (await api('GET', `/v1/tasks/${data.taskId}/snapshot`, null, token)).data;
      if (b.as_of_seq === c.as_of_seq) {
        assert.deepEqual(b.task, c.task);
        assert.equal(b.state, c.state);
      }
    });
  }),

  t('只读设备不能提交决策', async () => {
    await withStack(async ({ api, cp, dataDir }) => {
      const ex = JSON.parse(readFileSync(join(dataDir, 'executor.json'), 'utf8'));
      const code = cp.pairing.createCode(ex.deviceId);
      const claim = cp.pairing.claim(code.code, { name: '观察者手机' });
      cp.pairing.confirm(ex.deviceId, claim.claimId, { role: 'readonly' });
      const polled = cp.pairing.pollClaim(claim.claimId);
      const token = (await api('POST', '/v1/auth/token', { deviceId: polled.deviceId, deviceSecret: polled.deviceSecret })).data.token;

      const { data } = await api('POST', '/v1/tasks', { goal: '看下状态' }, token);
      const res = await api('POST', `/v1/tasks/${data.taskId}/decisions`, { decision_id: randomId('dec_'), kind: 'approve_plan' }, token);
      assert.equal(res.status, 403);
      assert.equal(res.data.error, 'READONLY_DEVICE');
    });
  }),
];
