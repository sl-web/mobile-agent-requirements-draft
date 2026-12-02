import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import { openDb } from './db.js';
import { ensureCpKeys } from './keys.js';
import { createApprovals } from './approvals.js';
import { createNotifier } from './notify.js';
import { createPairing } from './pairing.js';
import { createTaskService } from './tasks.js';
import { createGateway } from './executor-gw.js';
import { createHttpServer } from './routes.js';
import { startScheduler } from './scheduler.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, '../../..');

/** data/certs/ 下同时有 server.crt 与 server.key 时启用 HTTPS */
function loadTls(dir) {
  const cert = join(dir, 'server.crt');
  const key = join(dir, 'server.key');
  if (!existsSync(cert) || !existsSync(key)) return null;
  return { cert: readFileSync(cert), key: readFileSync(key) };
}

export async function startServer(opts = {}) {
  const dataDir = opts.dataDir ?? process.env.WB_DATA_DIR ?? join(ROOT, 'data');
  const db = openDb(opts.dbFile ?? join(dataDir, 'control-plane.db'));
  const keys = ensureCpKeys(db);

  const approvals = createApprovals(db, keys);
  const notifier = createNotifier(db, { transport: opts.silent ? () => {} : undefined });
  const pairing = createPairing(db, keys);

  let taskService;
  const gateway = createGateway({
    db,
    pairing,
    onMessage: (deviceId, msg) => taskService.onExecutorEvent(deviceId, msg),
  });

  taskService = createTaskService({
    db,
    approvals,
    notifier,
    getGateway: () => gateway,
    llm: opts.llm ?? (process.env.DEEPSEEK_API_KEY ? { apiKey: process.env.DEEPSEEK_API_KEY } : null),
    artifactDir: join(dataDir, 'artifacts'),
  });

  // 证书：放在 data/ 之外，重置演示数据不会连信任一起丢
  const tlsDir = opts.tlsDir ?? process.env.WB_TLS_DIR ?? join(ROOT, 'certs');
  const tls = opts.tls ?? loadTls(tlsDir);
  // HTTPS 默认关闭，由 CLI / serve 显式开启，避免测试里多个实例抢同一端口
  const wantHttps = opts.https === true || opts.httpsPort !== undefined;

  const server = createHttpServer({
    db,
    keys,
    pairing,
    approvals,
    tasks: taskService,
    notifier,
    gateway,
    dataDir,
    tls: opts.tlsOnly ? tls : null,
  });
  gateway.attach(server);

  const scheduler = startScheduler({
    db,
    tasks: taskService,
    notifier,
    config: opts.timeouts,
  });

  const port = opts.port ?? Number(process.env.WB_PORT ?? 4320);
  // 主监听只绑回环：执行端、本地测试、桌面浏览器都走这里
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

  // 额外的 HTTPS 监听，绑到 0.0.0.0 供手机访问。与主监听共享同一份路由，
  // 状态仍只有一份，不存在两个真相源。
  let httpsServer = null;
  let httpsPort = null;
  if (tls && wantHttps) {
    const wantPort = opts.httpsPort ?? Number(process.env.WB_HTTPS_PORT ?? 4443);
    httpsServer = https.createServer(tls, server.wbHandler);
    httpsPort = await new Promise((resolve, reject) => {
      httpsServer.once('error', reject);
      httpsServer.listen(wantPort, '0.0.0.0', () => resolve(httpsServer.address().port));
    });
    gateway.attach(httpsServer);
  }

  return {
    server,
    httpsServer,
    httpsPort,
    db,
    keys,
    taskService,
    gateway,
    notifier,
    pairing,
    approvals,
    port: server.address().port,
    async stop() {
      scheduler.stop();
      for (const c of gateway.sockets.values()) c.close();
      await new Promise((resolve) => server.close(resolve));
      if (httpsServer) await new Promise((resolve) => httpsServer.close(resolve));
      db.close();
    },
  };
}

/** 取第一个非回环 IPv4，用于打印手机访问地址 */
function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list ?? []) {
      if (n.family === 'IPv4' && !n.internal) return n.address;
    }
  }
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const s = await startServer({ https: true });
  console.log('');
  console.log('  控制面已启动');
  console.log(`  接口   http://127.0.0.1:${s.port}`);
  console.log(`  原型   http://127.0.0.1:${s.port}/`);
  console.log('');
  if (s.httpsPort) {
    console.log(`  手机   https://${lanIp() ?? '<本机IP>'}:${s.httpsPort}/`);
    console.log('         （PWA 安装必须走这个 HTTPS 地址）');
  } else {
    console.log('  提示   未检测到证书，PWA 只能在 localhost 安装');
    console.log('        执行 npm run cert 生成局域网证书');
  }
  console.log('');
}
