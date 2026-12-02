/**
 * 执行端守护进程。
 * 职责：注册身份 → 建立出向连接 → 接指令 → 跑任务 → 上报里程碑。
 * 它不持有任务状态真相（那在控制面），只持有「当前这一步的工作区」。
 */
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import { actionDigest, mergeActionDescriptor } from '#crypto';
import { ExecutorClient } from './client.js';
import { createRunner } from './runner.js';
import { createGuard } from './guard.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, '../../..');

async function postJson(url, body, token) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${url} -> ${res.status} ${data.error ?? ''}`);
  return data;
}

export async function startExecutor(opts = {}) {
  const dataDir = opts.dataDir ?? process.env.WB_DATA_DIR ?? join(ROOT, 'data');
  const cpUrl = (opts.cpUrl ?? process.env.WB_CP_URL ?? 'http://127.0.0.1:4320').replace(/\/$/, '');
  const log = opts.log ?? console.log;
  mkdirSync(dataDir, { recursive: true });

  const credFile = join(dataDir, 'executor.json');
  let cred;
  if (existsSync(credFile)) {
    cred = JSON.parse(readFileSync(credFile, 'utf8'));
  } else {
    cred = await postJson(`${cpUrl}/v1/pairing/register`, { name: opts.name ?? '我的电脑' });
    writeFileSync(credFile, JSON.stringify(cred, null, 2));
  }

  const { token } = await postJson(`${cpUrl}/v1/auth/token`, { deviceId: cred.deviceId, deviceSecret: cred.deviceSecret });

  const state = { current: null, signal: null, lastRun: null };
  let runner;

  const client = new ExecutorClient({
    cpUrl,
    token,
    cpPublicKey: cred.cpPublicKey,
    log,
    onMessage: async (msg) => {
      if (msg.type === 'run_task') {
        state.signal = { cancelled: false };
        state.current = { taskId: msg.task.id, stepId: 's1', scope: msg.scope };
        log(`\n  ▸ 收到任务 ${msg.task.id}`);
        log(`    ${msg.task.goal}`);
        state.lastRun = await runner.run({
          task: msg.task,
          plan: msg.plan,
          project: { repo_path: msg.projectPath, scope: msg.scope },
          signal: state.signal,
        });
        return;
      }

      if (msg.type === 'cancel') {
        if (state.signal) state.signal.cancelled = true;
        return;
      }

      if (msg.type === 'merge') {
        const ws = runner.getWorkspace(msg.taskId);
        const claims = client.verifyToken(msg.token);
        const expected = actionDigest(mergeActionDescriptor(msg.taskId));
        if (!claims || claims.ad !== expected) {
          client.send({ type: 'action_denied', taskId: msg.taskId, reason: '合并令牌与实际动作不一致', rule: 'DIGEST_MISMATCH' });
          return;
        }
        const redeemed = await client.redeem(claims.jti);
        if (!redeemed.ok) {
          client.send({ type: 'action_denied', taskId: msg.taskId, reason: `合并令牌不可用：${redeemed.reason}`, rule: 'TOKEN_UNUSABLE' });
          return;
        }
        try {
          ws.merge();
          client.send({ type: 'merged', taskId: msg.taskId, branch: ws.branch });
        } catch (err) {
          client.send({ type: 'failed', taskId: msg.taskId, error: `合并失败：${err.message}` });
        }
        return;
      }

      if (msg.type === 'rollback') {
        const ws = runner.getWorkspace(msg.taskId);
        try {
          ws?.cleanup();
        } catch {
          /* 已清理 */
        }
        client.send({ type: 'rolled_back', taskId: msg.taskId });
      }
    },
  });

  runner = createRunner({
    client,
    cpPublicKey: cred.cpPublicKey,
    config: {
      workRoot: join(dataDir, 'worktrees'),
      checkpointDir: join(dataDir, 'checkpoints'),
    },
    log,
  });

  // 本地 hook 桥：Claude Code 的 PreToolUse 打回来，复用同一套 guard
  const bridge = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/hook') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      /* ignore */
    }
    const cur = state.current;
    if (!cur) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ permissionDecision: 'deny', permissionDecisionReason: '没有正在执行的任务' }));
      return;
    }
    const g = await createGuard({ client, emit: (m) => client.send({ ...m, taskId: cur.taskId }), taskId: cur.taskId })({
      tool: body.tool,
      params: body.params ?? {},
      cwd: body.cwd ?? cur.scope?.allowedPaths?.[0] ?? process.cwd(),
      scope: cur.scope ?? { allowedPaths: [body.cwd ?? process.cwd()], readWrite: 'write', shell: 'whitelist' },
      stepId: cur.stepId ?? 's1',
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        permissionDecision: g.ok ? 'allow' : 'deny',
        permissionDecisionReason: g.reason ?? '',
      }),
    );
  });
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r));

  await client.connect();

  return {
    client,
    runner,
    bridgePort: bridge.address().port,
    deviceId: cred.deviceId,
    cpPublicKey: cred.cpPublicKey,
    state,
    async stop() {
      client.close();
      await new Promise((r) => bridge.close(r));
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ex = await startExecutor();
  console.log(`  执行端已连接（device ${ex.deviceId}），hook 桥端口 ${ex.bridgePort}`);
}
