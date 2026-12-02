/**
 * 初始化：准备演示项目、注册执行端、走完一次完整配对（含双端确认）。
 * 直接操作数据库与应用层，不需要控制面在运行。
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { openDb } from '../apps/control-plane/src/db.js';
import { ensureCpKeys } from '../apps/control-plane/src/keys.js';
import { createPairing } from '../apps/control-plane/src/pairing.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, '..');

export function seed({ dataDir = join(ROOT, 'data'), quiet = false } = {}) {
  const log = quiet ? () => {} : console.log;
  mkdirSync(dataDir, { recursive: true });
  rmSync(join(dataDir, 'worktrees'), { recursive: true, force: true });
  rmSync(join(dataDir, 'checkpoints'), { recursive: true, force: true });

  // 1. 演示项目：从模板复制一份独立仓库，避免污染代码仓库本身
  const template = join(ROOT, 'demo-project');
  const projectDir = join(dataDir, 'project');
  rmSync(projectDir, { recursive: true, force: true });
  mkdirSync(projectDir, { recursive: true });
  for (const f of walk(template)) {
    const rel = f.slice(template.length + 1);
    const dest = join(projectDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(f));
  }
  execFileSync('git', ['init', '-q'], { cwd: projectDir });
  execFileSync('git', ['add', '-A'], { cwd: projectDir });
  execFileSync('git', ['-c', 'user.email=wb@local', '-c', 'user.name=wb', 'commit', '-qm', 'chore: baseline'], { cwd: projectDir });

  // 2. 控制面与项目注册
  const db = openDb(join(dataDir, 'control-plane.db'));
  const keys = ensureCpKeys(db);
  const pairing = createPairing(db, keys);

  db.prepare('DELETE FROM projects').run();
  db.exec('DELETE FROM devices; DELETE FROM pairing_codes;');
  db.prepare("INSERT INTO projects (id, alias, machine, repo_path, default_env, is_default, scope_json) VALUES (?,?,?,?,?,?,?)").run(
    'order-demo',
    '订单服务',
    'local',
    projectDir,
    'dev',
    1,
    JSON.stringify({
      allowedPaths: [projectDir],
      readWrite: 'write',
      shell: 'whitelist',
      shellWhitelist: ['git', 'node', 'npm', 'npx', 'ls', 'cat', 'grep', 'echo'],
      net: 'block',
      netAllowlist: [],
      allowAutoForL1: false,
    }),
  );

  // 3. 执行端注册
  const ex = pairing.registerExecutor('我的电脑');
  writeFileSync(join(dataDir, 'executor.json'), JSON.stringify(ex, null, 2));

  // 4. 配对：扫码 → 确认（电脑侧）→ 拿到手机身份
  const code = pairing.createCode(ex.deviceId);
  const claim = pairing.claim(code.code, { name: '孙立的手机' });
  pairing.confirm(ex.deviceId, claim.claimId, { role: 'primary' });
  const polled = pairing.pollClaim(claim.claimId);
  writeFileSync(
    join(dataDir, 'phone.json'),
    JSON.stringify({ deviceId: polled.deviceId, deviceSecret: polled.deviceSecret, name: '孙立的手机' }, null, 2),
  );

  log('  初始化完成');
  log(`    项目目录   ${projectDir}`);
  log(`    执行端     ${ex.deviceId}`);
  log(`    手机       ${polled.deviceId}`);
  log(`    配对码     ${code.code}（60 秒有效，仅演示）`);

  db.close();
  return { projectDir, executor: ex, phone: polled };
}

function walk(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  seed();
}
