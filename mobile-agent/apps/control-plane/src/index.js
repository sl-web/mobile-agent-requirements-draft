import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

  const server = createHttpServer({ db, keys, pairing, approvals, tasks: taskService, notifier, gateway, dataDir });
  gateway.attach(server);

  const scheduler = startScheduler({
    db,
    tasks: taskService,
    notifier,
    config: opts.timeouts,
  });

  const port = opts.port ?? Number(process.env.WB_PORT ?? 4320);
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

  return {
    server,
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
      db.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const s = await startServer();
  console.log('');
  console.log('  控制面已启动');
  console.log(`  接口   http://127.0.0.1:${s.port}`);
  console.log(`  原型   http://127.0.0.1:${s.port}/`);
  console.log('');
}
