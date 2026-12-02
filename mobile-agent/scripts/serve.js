/**
 * 一键启动：控制面 + 执行端（同一进程内起两个服务，Ctrl+C 一起退出）。
 * 首次运行会自动初始化演示项目并完成设备配对。
 *
 * 运行：npm run serve
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { startServer } from '../apps/control-plane/src/index.js';
import { startExecutor } from '../apps/executor/src/index.js';
import { seed } from './seed.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.WB_DATA_DIR ?? join(ROOT, 'data');
const C = { dim: '\x1b[2m', b: '\x1b[1m', g: '\x1b[32m', x: '\x1b[0m' };

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list ?? []) {
      if (n.family === 'IPv4' && !n.internal) return n.address;
    }
  }
  return null;
}

if (!existsSync(join(DATA, 'control-plane.db')) || !existsSync(join(DATA, 'project'))) {
  console.log(`${C.dim}  首次启动，初始化演示环境…${C.x}`);
  seed({ dataDir: DATA, quiet: true });
}

const cp = await startServer({ dataDir: DATA, https: true });
const base = `http://127.0.0.1:${cp.port}`;

const ex = await startExecutor({
  dataDir: DATA,
  cpUrl: base,
  log: (s) => console.log(`${C.dim}${s}${C.x}`),
});

console.log('');
console.log(`  ${C.b}移动端原型${C.x}  ${base}/`);
console.log(`  ${C.dim}执行端已连接（device ${ex.deviceId}），hook 桥 ${ex.bridgePort}${C.x}`);
console.log(`  ${C.dim}数据目录 ${DATA}${C.x}`);
console.log('');
if (cp.httpsPort) {
  console.log(`  ${C.b}手机安装地址${C.x}  https://${lanIp() ?? '<本机IP>'}:${cp.httpsPort}/`);
  console.log(`  ${C.dim}需先让手机信任 ${join(DATA, 'certs', 'ca.crt')}，然后浏览器菜单里「添加到主屏幕」${C.x}`);
  console.log('');
} else {
  console.log(`  ${C.dim}未启用 HTTPS，PWA 只能在 localhost 安装。需要手机安装请先运行：npm run cert${C.x}`);
  console.log('');
}

let closing = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (closing) process.exit(0);
    closing = true;
    console.log('\n  正在停止…');
    await ex.stop().catch(() => {});
    await cp.stop().catch(() => {});
    process.exit(0);
  });
}
