/**
 * 闸门 B：动作级策略引擎。
 * 纯函数、无 IO —— 这样它可以被单测穷举，也能被 hook 子进程直接复用。
 * 判定结果只有三种：allow / need_approval / deny。
 */
import { normalizeAction, actionDigest } from '#crypto';
import { RULES } from './rules.js';

const DEFAULT_SCOPE = {
  allowedPaths: [],
  readWrite: 'read',
  shell: 'whitelist',
  shellWhitelist: ['git', 'node', 'npm', 'npx', 'ls', 'cat', 'grep', 'find', 'echo', 'python3', 'pytest'],
  net: 'block',
  netAllowlist: [],
};

export function evaluate({ tool, params = {}, cwd, scope = {} }) {
  const sc = { ...DEFAULT_SCOPE, ...scope };
  const action = normalizeAction({ tool, params, cwd });
  const digest = actionDigest(action);
  const ctx = { scope: sc, cwd };

  for (const rule of RULES) {
    let hit = false;
    try {
      hit = rule.match(action, ctx);
    } catch {
      hit = false;
    }
    if (!hit) continue;
    return {
      verdict: rule.kind === 'deny' ? 'deny' : 'need_approval',
      rule: rule.id,
      level: rule.level,
      summary: rule.summary(action, ctx),
      action,
      digest,
    };
  }

  // 写权限（只在没有命中危险规则时检查，避免降级危险动作）
  if ((action.kind === 'write' || action.kind === 'delete') && sc.readWrite === 'read') {
    return { verdict: 'deny', rule: 'READONLY', level: 'L1', summary: '项目为只读，不允许写入', action, digest };
  }

  if (action.kind === 'shell') {
    if (sc.shell === 'off') {
      return { verdict: 'deny', rule: 'SHELL_DISABLED', level: 'L1', summary: '项目禁用了 Shell', action, digest };
    }
    if (sc.shell === 'whitelist') {
      const bin = String(action.argv?.[0] ?? '').toLowerCase();
      const ok = sc.shellWhitelist.some((w) => w.toLowerCase() === bin);
      if (!ok) {
        return {
          verdict: 'need_approval',
          rule: 'SHELL_NOT_WHITELISTED',
          level: 'L2',
          summary: `执行未列入白名单的命令：${bin || '(空)'}`,
          action,
          digest,
        };
      }
    }
  }

  return { verdict: 'allow', rule: null, level: 'L1', summary: '允许', action, digest };
}

export { DEFAULT_SCOPE };
