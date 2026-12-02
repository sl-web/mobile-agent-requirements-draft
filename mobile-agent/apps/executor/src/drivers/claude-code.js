/**
 * Claude Code 驱动（真实执行路径）。
 *
 * 三个刻意的选择（对应设计文档 §7.2）：
 *  1. 用 `-p` 无头模式，不用交互式 TUI —— TUI 无法被可靠驱动与中断
 *  2. 用 `--output-format stream-json`，才能实时拿到 tool_use 生成里程碑
 *  3. 不依赖 `--resume` 恢复会话 —— 恢复靠任务级 checkpoint + 结构化重放
 *
 * 安全：本驱动不在进程内拦截工具调用（模型自己跑工具），拦截由 PreToolUse hook 完成，
 * hook 再把请求打回守护进程的本地桥，走同一套 guard。
 */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export function createClaudeCodeDriver({ cwd, plan, hookScript, bridgePort, log = console.log }) {
  function installHooks() {
    const dir = join(cwd, '.claude');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `node "${hookScript}"` }] }],
          },
        },
        null,
        2,
      ),
    );
  }

  function promptFor(step) {
    return [
      `你正在继续一个已批准的任务，当前是第 ${step.idx} 步：${step.title}。`,
      `不要重复已完成步骤，只做这一步，做完就停。`,
      `如果这一步需要危险操作，直接尝试即可 —— 系统会自动请求人工确认。`,
    ].join('\n');
  }

  async function runStep(step, { emit, bridgePortEnv }) {
    installHooks();
    return new Promise((resolve) => {
      const proc = spawn(
        'claude',
        ['-p', promptFor(step), '--output-format', 'stream-json', '--permission-mode', 'default', '--max-turns', '20'],
        {
          cwd,
          env: { ...process.env, ...bridgePortEnv },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      let toolCalls = 0;
      const rl = createInterface({ input: proc.stdout });
      rl.on('line', (line) => {
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          return;
        }
        if (evt.type === 'assistant' && evt.message?.content) {
          for (const block of evt.message.content) {
            if (block.type === 'tool_use') {
              toolCalls++;
              emit({ type: 'step_tool', tool: block.name, count: toolCalls });
            }
          }
        }
      });

      proc.stderr.on('data', (d) => log(`  [claude] ${String(d).slice(0, 400)}`));
      proc.on('close', (code) => resolve({ ok: code === 0, toolCalls, exitCode: code }));
    });
  }

  return { name: 'claude-code', mode: 'agent', runStep };
}
