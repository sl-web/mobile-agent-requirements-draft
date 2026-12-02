/**
 * 模拟驱动：在没有 claude CLI 的环境下走完整链路（也用于自动化测试）。
 * 它会真的改文件、真的跑测试、真的打 commit —— 不是打桩。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { splitArgv } from '#crypto';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'workbuddy',
  GIT_AUTHOR_EMAIL: 'wb@local',
  GIT_COMMITTER_NAME: 'workbuddy',
  GIT_COMMITTER_EMAIL: 'wb@local',
};

const ORDER_FILE = 'src/order.js';
const BUGGY = 'return order.total;';
const FIXED = 'if (!order) return 0;\n  return order.total;';

export function createSimulatedDriver({ cwd, goal, log = () => {} }) {
  const dangerous = /(清理|删除|清空|移除)/.test(goal);

  function planActions(step, { stepIndex }) {
    const t = step.title;
    const actions = [];

    if (stepIndex === 1 && dangerous) {
      actions.push({ tool: 'Bash', params: { command: 'rm -rf build' }, note: '清理构建产物（这一步会触发 L3 二次确认）' });
    }

    if (/读取|复现|检查|收集|确认|汇总|定位/.test(t)) {
      if (existsSync(join(cwd, ORDER_FILE))) actions.push({ tool: 'Read', params: { file_path: ORDER_FILE } });
      else actions.push({ tool: 'Bash', params: { command: 'ls' } });
    } else if (/修改|改动|实现|生成/.test(t)) {
      actions.push({ tool: 'Edit', params: { file_path: ORDER_FILE } });
    } else if (/测试|验证|校验|自检/.test(t)) {
      actions.push({ tool: 'Bash', params: { command: 'node --test' } });
    } else if (/提交/.test(t)) {
      actions.push({ tool: 'Bash', params: { command: 'git add -A' } });
      actions.push({ tool: 'Bash', params: { command: `git commit -m "fix: 修复空订单导致的 500"` } });
    } else if (/部署/.test(t)) {
      actions.push({ tool: 'Bash', params: { command: 'docker restart demo-api' } });
    } else {
      actions.push({ tool: 'Read', params: { file_path: ORDER_FILE } });
    }
    return actions;
  }

  function perform(action) {
    const tool = action.tool;
    const p = action.params ?? {};

    if (tool === 'Read') {
      const file = join(cwd, p.file_path);
      if (!existsSync(file)) return { output: `(文件不存在: ${p.file_path})`, ok: true };
      const content = readFileSync(file, 'utf8');
      return { output: content.split('\n').slice(0, 6).join('\n'), ok: true };
    }

    if (tool === 'Edit') {
      const file = join(cwd, p.file_path);
      const before = readFileSync(file, 'utf8');
      if (!before.includes(BUGGY)) return { output: '文件已是修复后状态', ok: true };
      writeFileSync(file, before.replace(BUGGY, FIXED), 'utf8');
      return { output: `已修改 ${p.file_path}`, ok: true };
    }

    if (tool === 'Bash') {
      const argv = splitArgv(String(p.command ?? ''));
      if (!argv.length) return { output: '', ok: true };
      try {
        const out = execFileSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
        return { output: out.trim().slice(-2000), ok: true };
      } catch (err) {
        const out = `${err.stdout ?? ''}${err.stderr ?? ''}`.trim();
        return { output: out.slice(-2000), ok: false, exitCode: err.status ?? 1 };
      }
    }

    return { output: '', ok: true };
  }

  return { name: 'simulated', planActions, perform };
}
