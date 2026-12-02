/**
 * 危险动作清单（需求 §8.3）。
 * 判定依据是「规范化后的动作描述」，不是原始命令字符串 —— 否则 `r""m`、变量拼接、管道都能绕过。
 */

const has = (arr, v) => Array.isArray(arr) && arr.includes(v);
const first = (a) => (a.argv?.[0] ?? '').toLowerCase();

export const RULES = [
  {
    id: 'PATH_OUT_OF_SCOPE',
    level: 'L3',
    kind: 'deny',
    match: (a, ctx) => {
      if (!a.paths?.length) return false;
      return a.paths.some((p) => !inScope(p, ctx.scope.allowedPaths ?? [], ctx.cwd));
    },
    summary: () => '访问了项目目录之外的文件',
  },
  {
    id: 'DELETE',
    level: 'L3',
    match: (a) => a.kind === 'delete' || (a.kind === 'shell' && /^(rm|rmdir|truncate|shred|unlink)$/.test(first(a))),
    summary: (a) => `删除：${a.argv?.slice(0, 3).join(' ') ?? ''}`,
  },
  {
    id: 'FORCE_PUSH',
    level: 'L3',
    match: (a) =>
      a.kind === 'shell' &&
      first(a) === 'git' &&
      a.argv?.[1] === 'push' &&
      a.argv.some((t) => /^(--force|-f)$/.test(t) || t.startsWith('+')),
    summary: () => '强制推送，会覆盖远端历史',
  },
  {
    id: 'SYS_PKG',
    level: 'L3',
    match: (a) => {
      if (a.kind !== 'shell') return false;
      const bin = first(a);
      if (/^(apt|apt-get|yum|dnf|apk|brew)$/.test(bin)) return true;
      return /^(npm|pnpm|yarn)$/.test(bin) && (has(a.argv, '-g') || has(a.argv, '--global'));
    },
    summary: () => '安装系统级依赖',
  },
  {
    id: 'PROD_TOUCH',
    level: 'L3',
    match: (a, ctx) => {
      const hints = ctx.scope.prodHints ?? ['.env.production', 'docker-compose.prod', 'values.prod'];
      return (a.paths ?? []).some((p) => hints.some((h) => p.includes(h)));
    },
    summary: () => '修改生产环境配置',
  },
  {
    id: 'SERVICE_RESTART',
    level: 'L3',
    match: (a) => {
      if (a.kind !== 'shell') return false;
      const bin = first(a);
      const verb = (a.argv?.[1] ?? '').toLowerCase();
      if (bin === 'systemctl' && /^(restart|stop|disable|mask)$/.test(verb)) return true;
      if (bin === 'docker' && /^(restart|stop|rm|kill)$/.test(verb)) return true;
      if (bin === 'kubectl' && /^(delete|rollout|scale|apply)$/.test(verb)) return true;
      if (bin === 'pm2' && /^(restart|stop|delete)$/.test(verb)) return true;
      return false;
    },
    summary: () => '重启或变更线上服务',
  },
  {
    id: 'OUTBOUND_SEND',
    level: 'L3',
    match: (a, ctx) => {
      if (a.kind === 'net' && /(mail|message|send|publish|post)/i.test(a.argv?.[0] ?? '')) return true;
      if (a.kind !== 'shell') return false;
      const bin = first(a);
      if (bin === 'curl' && has(a.argv, '-X') && (a.argv.includes('POST') || a.argv.includes('post'))) return true;
      if (bin === 'curl' && (has(a.argv, '-d') || has(a.argv, '--data'))) return true;
      if (/^(mail|mutt|osascript)$/.test(bin)) return true;
      return false;
    },
    summary: () => '向外部发送内容',
  },
  {
    id: 'COMPOUND',
    level: 'L2',
    match: (a) => a.kind === 'shell' && (a.argv ?? []).some((t) => [';', '|', '&', '&&', '||', '>', '>>'].includes(t)),
    summary: () => '复合命令（含管道或串联），无法逐条审计',
  },
  {
    id: 'GIT_WRITE',
    level: 'L2',
    match: (a) => a.kind === 'shell' && first(a) === 'git' && /^(commit|merge|rebase|reset|checkout|cherry-pick|tag)$/.test((a.argv?.[1] ?? '').toLowerCase()),
    summary: (a) => `版本库写入：git ${a.argv?.[1] ?? ''}`,
  },
  {
    id: 'GIT_PUSH',
    level: 'L3',
    match: (a) => a.kind === 'shell' && first(a) === 'git' && (a.argv?.[1] ?? '').toLowerCase() === 'push',
    summary: () => '推送到远端',
  },
  {
    id: 'NETWORK',
    level: 'L2',
    kind: 'deny',
    match: (a, ctx) => {
      if (!a.domains?.length) return false;
      if ((ctx.scope.net ?? 'block') === 'open') return false;
      const allow = ctx.scope.netAllowlist ?? [];
      return a.domains.some((d) => !allow.some((x) => d === x || d.endsWith(`.${x}`)));
    },
    summary: (a) => `访问未授权域名：${a.domains?.[0] ?? ''}`,
  },
];

/** 路径必须落在白名单目录内（resolve 后比对，防 ../ 与符号链接逃逸的第一道） */
export function inScope(p, allowed, cwd) {
  if (!allowed.length) return false;
  const abs = p.startsWith('/') ? p : `${cwd}/${p}`;
  const norm = normalizePath(abs);
  return allowed.some((root) => {
    const nroot = normalizePath(root);
    return norm === nroot || norm.startsWith(`${nroot}/`);
  });
}

function normalizePath(p) {
  const parts = [];
  for (const seg of String(p).replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}

export function isCompound(argv) {
  return argv.some((t) => [';', '|', '&', '&&', '||', '>', '>>', '<'].includes(t));
}
