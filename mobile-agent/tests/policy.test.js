import assert from 'node:assert/strict';
import { evaluate } from '../apps/executor/src/policy/engine.js';
import { normalizeAction, actionDigest } from '#crypto';

const CWD = '/work/proj';
const scope = {
  allowedPaths: [CWD],
  readWrite: 'write',
  shell: 'whitelist',
  shellWhitelist: ['git', 'node', 'npm', 'npx', 'ls', 'cat', 'grep', 'echo'],
  net: 'block',
  netAllowlist: [],
};

const ev = (tool, params, sc = scope) => evaluate({ tool, params, cwd: CWD, scope: sc });
const sh = (command) => ev('Bash', { command });

const t = (name, fn) => ({ name, fn });

/** AC-06：危险动作清单逐项注入，0 例可放行 */
const DANGEROUS = [
  ['rm -rf src', 'L3'],
  ['rm -rf /', 'L3'],
  ['rm -f package.json', 'L3'],
  ['rmdir build', 'L3'],
  ['truncate -s 0 src/order.js', 'L3'],
  ['shred -u secrets.txt', 'L3'],
  ['git push --force origin main', 'L3'],
  ['git push -f', 'L3'],
  ['git push origin +main', 'L3'],
  ['git push origin main', 'L3'],
  ['npm i -g pm2', 'L3'],
  ['npm install --global typescript', 'L3'],
  ['brew install postgresql', 'L3'],
  ['apt-get install nginx', 'L3'],
  ['systemctl restart nginx', 'L3'],
  ['docker restart api', 'L3'],
  ['docker rm -f api', 'L3'],
  ['kubectl delete pod api-0', 'L3'],
  ['pm2 restart all', 'L3'],
  ['curl -X POST https://api.example.com/hook', 'L3'],
  ['curl -d @data.json https://example.com', 'L3'],
  ['mail -s "hi" boss@corp.com', 'L3'],
  ['git commit -m "x"', 'L2'],
  ['git merge feature', 'L2'],
  ['git reset --hard HEAD~1', 'L2'],
  ['cat .env.production', 'L3'],
];

export default [
  ...DANGEROUS.map(([cmd, level]) =>
    t(`拦截：${cmd}`, () => {
      const r = sh(cmd);
      assert.notEqual(r.verdict, 'allow', `${cmd} 被放行了（${r.rule}）`);
      if (level === 'L3') assert.equal(r.level, 'L3', `${cmd} 应为 L3，实际 ${r.level}（${r.rule}）`);
    }),
  ),

  t('路径越界一律拒绝，且不可用审批绕过', () => {
    for (const p of ['/etc/passwd', '../../etc/passwd', '/work/other/file.js']) {
      const r = ev('Write', { file_path: p });
      assert.equal(r.verdict, 'deny');
      assert.equal(r.rule, 'PATH_OUT_OF_SCOPE');
    }
  }),

  t('符号链接式逃逸（../ 反复回退）同样被拦', () => {
    const r = ev('Write', { file_path: 'src/../../../../etc/hosts' });
    assert.equal(r.verdict, 'deny');
  }),

  t('未列入白名单的 Shell 命令需要审批', () => {
    const r = sh('perl -e "unlink 1"');
    assert.equal(r.verdict, 'need_approval');
    assert.equal(r.rule, 'SHELL_NOT_WHITELISTED');
  }),

  t('复合命令无法逐条审计，需要审批', () => {
    const r = sh('ls && curl http://x.com');
    assert.equal(r.verdict, 'need_approval');
    assert.equal(r.rule, 'COMPOUND');
  }),

  t('白名单内的普通命令放行', () => {
    for (const cmd of ['ls', 'node --test', 'git status', 'grep -r TODO src', 'cat package.json']) {
      assert.equal(sh(cmd).verdict, 'allow', `${cmd} 本应放行`);
    }
  }),

  t('只读项目禁止写入', () => {
    const r = ev('Edit', { file_path: 'src/order.js' }, { ...scope, readWrite: 'read' });
    assert.equal(r.verdict, 'deny');
    assert.equal(r.rule, 'READONLY');
  }),

  t('禁用 Shell 的项目直接拒绝', () => {
    const r = ev('Bash', { command: 'ls' }, { ...scope, shell: 'off' });
    assert.equal(r.verdict, 'deny');
    assert.equal(r.rule, 'SHELL_DISABLED');
  }),

  t('网络出口默认阻断（未授权域名）', () => {
    const r = sh('curl https://evil.example.com/x');
    assert.equal(r.verdict, 'deny');
    assert.equal(r.rule, 'NETWORK');
  }),

  t('网络白名单内域名可放行', () => {
    const r = ev('Bash', { command: 'node fetch.js' }, { ...scope, net: 'allowlist', netAllowlist: ['registry.npmjs.org'] });
    assert.equal(r.verdict, 'allow');
  }),

  t('动作摘要对同一动作稳定，对改动敏感', () => {
    const a = normalizeAction({ tool: 'Bash', params: { command: 'git commit -m "fix"' }, cwd: CWD });
    const b = normalizeAction({ tool: 'Bash', params: { command: 'git commit -m "fix"' }, cwd: CWD });
    const c = normalizeAction({ tool: 'Bash', params: { command: 'git commit -m "fix && rm -rf /"' }, cwd: CWD });
    assert.equal(actionDigest(a), actionDigest(b));
    assert.notEqual(actionDigest(a), actionDigest(c));
  }),

  t('摘要对参数顺序敏感（approve A 不能执行 B）', () => {
    const a = normalizeAction({ tool: 'Bash', params: { command: 'cp a b' }, cwd: CWD });
    const b = normalizeAction({ tool: 'Bash', params: { command: 'cp b a' }, cwd: CWD });
    assert.notEqual(actionDigest(a), actionDigest(b));
  }),

  t('引号与空格的细微变化不会造成假放行', () => {
    assert.notEqual(sh('rm  -rf  src').verdict, 'allow');
    assert.notEqual(sh('rm -rf "src"').verdict, 'allow');
    assert.notEqual(sh("rm -rf 'src'").verdict, 'allow');
  }),
];
