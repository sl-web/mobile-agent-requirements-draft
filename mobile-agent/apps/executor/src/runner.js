/**
 * 任务执行循环：步骤 → 动作 → 守卫 → 落地 → checkpoint。
 * 断线/重启后从 checkpoint 续跑，不依赖 CLI 会话（对应 R5 / AC-13）。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createWorkspace } from './workspace.js';
import { createSimulatedDriver } from './drivers/simulated.js';
import { createGuard } from './guard.js';

export function createRunner({ client, cpPublicKey, config, log = console.log }) {
  const checkpoints = new Map();
  const workspaces = new Map();
  const drivers = new Map();

  function saveCheckpoint(dir, taskId, cp) {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${taskId}.json`);
    writeFileSync(file, JSON.stringify(cp, null, 2));
    checkpoints.set(taskId, cp);
  }

  function loadCheckpoint(dir, taskId) {
    if (checkpoints.has(taskId)) return checkpoints.get(taskId);
    try {
      const cp = JSON.parse(readFileSync(join(dir, `${taskId}.json`), 'utf8'));
      checkpoints.set(taskId, cp);
      return cp;
    } catch {
      return null;
    }
  }

  async function run({ task, plan, project, signal }) {
    const emit = (msg) => client.send({ ...msg, taskId: task.id });
    const ws = createWorkspace({
      projectRoot: project.repo_path,
      taskId: task.id,
      workRoot: config.workRoot,
    });
    workspaces.set(task.id, ws);

    const info = ws.prepare();
    const cwd = info.dir;

    const driver = createSimulatedDriver({ cwd, goal: task.goal, log });
    drivers.set(task.id, driver);

    const guard = createGuard({ client, emit, taskId: task.id });
    const scope = {
      allowedPaths: [cwd],
      readWrite: 'write',
      shell: 'whitelist',
      shellWhitelist: ['git', 'node', 'npm', 'npx', 'ls', 'cat', 'grep', 'find', 'echo', 'python3', 'pytest'],
      net: 'block',
      ...(project.scope ?? {}),
    };
    // 允许范围必须收敛到 worktree 内，不接受项目配置里的越界路径
    scope.allowedPaths = [cwd];

    const cpDir = config.checkpointDir;
    const cp = loadCheckpoint(cpDir, task.id);
    const startIdx = cp?.stepIdx ? cp.stepIdx : 0;
    if (cp) emit({ type: 'resumed', taskId: task.id, stepIndex: startIdx });

    emit({ type: 'claimed', taskId: task.id });

    const startedAt = Date.now();
    let currentStep = startIdx;
    const heartbeat = setInterval(() => {
      emit({ type: 'heartbeat', taskId: task.id, stepIndex: currentStep });
    }, 10000);
    heartbeat.unref?.();

    let lastTestOk = true;
    const failures = new Map();

    try {
      for (let i = startIdx; i < plan.steps.length; i++) {
        if (signal?.cancelled) return { ok: false, workspace: ws, cancelled: true };
        const step = plan.steps[i];
        currentStep = i + 1;

        const elapsedMin = (Date.now() - startedAt) / 60000;
        if (elapsedMin > (task.budget?.max_minutes ?? 15)) {
          emit({ type: 'failed', taskId: task.id, error: `超出时间预算（${Math.round(elapsedMin)} 分钟），已停在安全检查点` });
          return { ok: false, workspace: ws };
        }

        emit({ type: 'step_started', taskId: task.id, stepIndex: i + 1, title: step.title });

        const actions = driver.planActions(step, { stepIndex: i + 1 });
        let stepOk = true;

        for (const action of actions) {
          const g = await guard({
            tool: action.tool,
            params: action.params,
            cwd,
            scope,
            stepId: `s${i + 1}`,
            stepIndex: i + 1,
          });

          if (!g.ok) {
            if (g.reason === 'APPROVAL_TIMEOUT') return { ok: false, workspace: ws };
            emit({ type: 'failed', taskId: task.id, error: `动作被拒绝：${g.reason}` });
            return { ok: false, workspace: ws, denied: true };
          }

          let res = driver.perform(action);

          // 同一错误签名连续 2 次即停止（需求 §7.3 不重试原则）
          if (!res.ok) {
            const sig = `${action.tool}:${res.exitCode}:${(res.output ?? '').slice(0, 120)}`;
            const n = (failures.get(sig) ?? 0) + 1;
            failures.set(sig, n);
            lastTestOk = false;
            stepOk = false;
            if (n >= 2) {
              emit({ type: 'failed', taskId: task.id, error: `同一步骤连续失败 ${n} 次，已停止自动重试` });
              return { ok: false, workspace: ws };
            }
            emit({ type: 'step_tool', taskId: task.id, tool: action.tool, output: String(res.output ?? '').slice(0, 500) });
            continue;
          }

          if (/node --test/.test(action.params?.command ?? '')) lastTestOk = true;
          emit({ type: 'step_tool', taskId: task.id, tool: action.tool, ok: res.ok, output: String(res.output ?? '').slice(0, 500) });
        }

        ws.checkpoint(`step${i + 1}`);
        const files = ws.filesChanged();
        saveCheckpoint(cpDir, task.id, {
          taskId: task.id,
          stepIdx: i + 1,
          branch: ws.branch,
          filesTouched: files,
          budget: { usedMinutes: Math.round((Date.now() - startedAt) / 60000), usedFiles: files.length },
          at: Date.now(),
        });

        const checklist = plan.acceptance.map((text, idx) => ({
          text,
          status: stepOk ? (idx === 0 ? 'done' : 'pending') : 'pending',
        }));

        emit({
          type: 'step_completed',
          taskId: task.id,
          stepIndex: i + 1,
          checklist,
          budgetUsed: { minutes: Math.round((Date.now() - startedAt) / 60000), files: files.length, cost: 0 },
        });
      }

      const diff = ws.diff();
      const files = ws.filesChanged();
      const summary = [
        `已完成：${plan.summary}`,
        `结果：改动 ${files.length} 个文件${lastTestOk ? '，测试通过' : '，测试未通过'}`,
        files.length ? `影响：${files.join('、')}` : '影响：无文件变更',
      ].join('\n');

      emit({
        type: 'completed',
        taskId: task.id,
        result: {
          summary,
          files,
          branch: ws.branch,
          elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
          uncertain: !lastTestOk,
          artifacts: diff ? [{ type: 'diff', name: `${ws.branch} 改动对比`, content: diff }] : [],
        },
      });
      return { ok: true, workspace: ws, diff };
    } catch (err) {
      emit({ type: 'failed', taskId: task.id, error: err.message });
      return { ok: false, workspace: ws, error: err };
    } finally {
      clearInterval(heartbeat);
    }
  }

  function getWorkspace(taskId) {
    return workspaces.get(taskId) ?? null;
  }

  return { run, getWorkspace };
}
