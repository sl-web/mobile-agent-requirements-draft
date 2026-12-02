/**
 * HTTP 接口层（需求 §8.3 的 14 个接口 + 原型静态页）。
 * 约定：所有写操作都必须带幂等键或本身幂等；所有响应都带最新状态，客户端不做业务态推断。
 */
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { validateDecision } from '#protocol';
import { listEvents, verifyChain } from './events.js';
import { listAudit, verifyAudit } from './audit.js';
import { listNotifications } from './notify.js';
import { listArtifacts, readArtifact } from './artifacts.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, '../../../apps/mobile-web');

class HttpError extends Error {
  constructor(status, code, message) {
    super(message ?? code);
    this.status = status;
    this.code = code;
  }
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 2 * 1024 * 1024) throw new HttpError(413, 'BODY_TOO_LARGE');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'BAD_JSON');
  }
}

export function createHttpServer(app) {
  const { db, keys, pairing, approvals, tasks, notifier, gateway, dataDir, tls } = app;
  const routes = [];

  const add = (method, pattern, handler, opts = {}) => {
    routes.push({ method, parts: pattern.split('/').filter(Boolean), handler, auth: opts.auth ?? true, kind: opts.kind });
  };

  function matchRoute(method, pathname) {
    const parts = pathname.split('/').filter(Boolean);
    for (const r of routes) {
      if (r.method !== method) continue;
      if (r.parts.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < r.parts.length; i++) {
        const p = r.parts[i];
        if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(parts[i]);
        else if (p !== parts[i]) { ok = false; break; }
      }
      if (ok) return { route: r, params };
    }
    return null;
  }

  function auth(req) {
    const h = req.headers.authorization ?? '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!token) throw new HttpError(401, 'NO_TOKEN');
    const a = pairing.authenticate(token);
    if (!a) throw new HttpError(401, 'BAD_TOKEN');
    return { ...a, rawToken: token };
  }

  // ---------- 配对与身份 ----------
  add('POST', '/v1/pairing/register', async (ctx) => {
    const body = await readJson(ctx.req);
    return pairing.registerExecutor(body.name);
  }, { auth: false });

  add('POST', '/v1/pairing/codes', async (ctx) => {
    if (ctx.auth.device.kind !== 'executor') throw new HttpError(403, 'EXECUTOR_ONLY');
    return pairing.createCode(ctx.auth.device.id);
  }, { auth: true });

  add('POST', '/v1/pairing/claim', async (ctx) => {
    const body = await readJson(ctx.req);
    const r = pairing.claim(body.code, { name: body.name, pubkey: body.pubkey });
    if (!r.ok) throw new HttpError(400, r.error, '配对码不可用');
    return r;
  }, { auth: false });

  add('POST', '/v1/pairing/confirm', async (ctx) => {
    if (ctx.auth.device.kind !== 'executor') throw new HttpError(403, 'EXECUTOR_ONLY');
    const body = await readJson(ctx.req);
    const r = pairing.confirm(ctx.auth.device.id, body.claimId, { role: body.role });
    if (!r.ok) throw new HttpError(400, r.error, '确认失败');
    return r;
  }, { auth: true });

  add('GET', '/v1/pairing/claim/:id', async (ctx) => pairing.pollClaim(ctx.params.id), { auth: false });

  /**
   * 仅开发环境：把「生成码 → 扫码 → 电脑确认」三步合成一次调用，方便浏览器原型一键配对。
   * 生产必须关闭（WB_DEV=0），否则等于绕过了双端确认。
   */
  if (process.env.WB_DEV !== '0') {
    add('POST', '/v1/dev/pair', async () => {
      const ex = db.prepare("SELECT * FROM devices WHERE kind = 'executor' AND status = 'active' ORDER BY paired_at DESC LIMIT 1").get();
      if (!ex) throw new HttpError(400, 'NO_EXECUTOR', '还没有执行端，先启动 executor');
      const code = pairing.createCode(ex.id);
      const claim = pairing.claim(code.code, { name: '演示手机' });
      if (!claim.ok) throw new HttpError(400, claim.error);
      pairing.confirm(ex.id, claim.claimId);
      const polled = pairing.pollClaim(claim.claimId);
      return { deviceId: polled.deviceId, deviceSecret: polled.deviceSecret };
    }, { auth: false });
  }

  add('POST', '/v1/auth/token', async (ctx) => {
    const body = await readJson(ctx.req);
    const r = pairing.issueSession(body.deviceId, body.deviceSecret);
    if (!r.ok) throw new HttpError(401, r.error, '设备认证失败');
    return r;
  }, { auth: false });

  add('GET', '/v1/devices', async () =>
    db.prepare('SELECT id, kind, name, role, status, paired_at, last_seen_at FROM devices ORDER BY paired_at ASC').all()
      .map((d) => ({ ...d, online: d.kind === 'executor' ? gateway.isOnline(d.id) : undefined })),
  );

  add('DELETE', '/v1/devices/:id', async (ctx) => {
    const r = pairing.revoke(ctx.params.id, ctx.auth.device.id);
    const conn = gateway.sockets.get(ctx.params.id);
    if (conn) conn.close();
    if (!r.ok) throw new HttpError(404, 'DEVICE_NOT_FOUND');
    return r;
  });

  // ---------- 任务 ----------
  add('POST', '/v1/tasks', async (ctx) => {
    const body = await readJson(ctx.req);
    if (typeof body.goal !== 'string' || !body.goal.trim()) throw new HttpError(400, 'GOAL_REQUIRED', '请说一句要做什么');
    const task = await tasks.create(body.goal.trim(), ctx.auth.device.id);
    return { taskId: task.id, state: task.state };
  });

  add('GET', '/v1/tasks/:id/snapshot', async (ctx) => {
    const snap = tasks.snapshot(ctx.params.id);
    if (!snap) throw new HttpError(404, 'TASK_NOT_FOUND');
    snap.artifacts = listArtifacts(db, ctx.params.id);
    return snap;
  });

  add('GET', '/v1/tasks/:id/events', async (ctx) => {
    const after = Number(ctx.url.searchParams.get('after_seq') ?? 0);
    return { events: listEvents(db, ctx.params.id, { afterSeq: after }) };
  });

  add('GET', '/v1/tasks/:id/chain', async (ctx) => verifyChain(db, ctx.params.id));

  add('POST', '/v1/tasks/:id/decisions', async (ctx) => {
    const body = await readJson(ctx.req);
    body.client_ts = body.client_ts ?? Date.now();
    const v = validateDecision(body);
    if (!v.ok) throw new HttpError(400, 'BAD_DECISION', v.errors.join('; '));
    if (ctx.auth.device.role === 'readonly') throw new HttpError(403, 'READONLY_DEVICE', '只读设备不能做决策');
    const r = await tasks.applyDecision(ctx.params.id, body, {
      deviceId: ctx.auth.device.id,
      sessionToken: ctx.auth.rawToken,
    });
    if (!r.ok) throw new HttpError(409, r.error, r.message);
    return r;
  });

  add('GET', '/v1/inbox', async () => tasks.inbox());

  add('GET', '/v1/notifications', async (ctx) => {
    const since = Number(ctx.url.searchParams.get('since_id') ?? 0);
    return { notifications: listNotifications(db, since) };
  });

  add('GET', '/v1/artifacts/:id', async (ctx) => {
    const r = readArtifact(db, join(dataDir, 'artifacts'), ctx.params.id);
    if (!r) throw new HttpError(404, 'ARTIFACT_NOT_FOUND');
    return r;
  });

  // ---------- 审批令牌核销 ----------
  add('POST', '/v1/approvals/:jti/redeem', async (ctx) => {
    const r = approvals.redeem(ctx.params.jti);
    if (!r.ok) throw new HttpError(409, r.reason, '审批令牌无效或已被使用');
    return { ok: true, digest: r.row.action_digest };
  });

  // ---------- 审计 ----------
  add('GET', '/v1/audit', async (ctx) => {
    const limit = Math.min(500, Number(ctx.url.searchParams.get('limit') ?? 100));
    return { entries: listAudit(db, { limit }), chain: verifyAudit(db) };
  });

  add('GET', '/v1/health', async () => ({
    ok: true,
    executorOnline: gateway.onlineIds().length,
    cpPublicKey: keys.publicKey,
  }), { auth: false });

  // ---------- 原型静态页 ----------
  const staticFiles = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
    '/phone': ['phone.html', 'text/html; charset=utf-8'],
    // 别名：手输地址时很容易带上 .html，别让它掉进 JSON 404
    '/phone.html': ['phone.html', 'text/html; charset=utf-8'],
    // PWA：manifest 与 service worker
    '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
    '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
    '/icon.svg': ['icon.svg', 'image/svg+xml'],
    '/icon-192.png': ['icon-192.png', 'image/png'],
    '/icon-512.png': ['icon-512.png', 'image/png'],
    '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'],
  };

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'authorization,content-type',
        'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && staticFiles[url.pathname]) {
      const [file, type] = staticFiles[url.pathname];
      try {
        const body = readFileSync(join(WEB_ROOT, file));
        const isAsset = url.pathname.endsWith('.png') || url.pathname.endsWith('.svg');
        const headers = {
          'content-type': type,
          // 图标可长缓存；HTML/JS/CSS 必须 no-store，否则改了前端看不到效果
          'cache-control': isAsset ? 'public, max-age=604800' : 'no-store',
        };
        // sw.js 位于根路径，显式声明作用域，避免部署到子路径时被收窄
        if (url.pathname === '/sw.js') headers['service-worker-allowed'] = '/';
        res.writeHead(200, headers);
        res.end(body);
      } catch {
        res.writeHead(404);
        res.end('not found');
      }
      return;
    }

    const found = matchRoute(req.method, url.pathname);
    if (!found) return json(res, 404, { error: 'NOT_FOUND', path: url.pathname });

    const ctx = { req, res, url, params: found.params, auth: null };
    try {
      if (found.route.auth) ctx.auth = auth(req);
      const out = await found.route.handler(ctx);
      json(res, 200, out ?? { ok: true });
    } catch (err) {
      if (err instanceof HttpError) return json(res, err.status, { error: err.code, message: err.message });
      console.error('[cp] 未处理异常:', err);
      json(res, 500, { error: 'INTERNAL', message: err.message });
    }
  };

  // 有证书就走 HTTPS：service worker 只在安全上下文里注册，
  // 手机通过局域网 IP 访问时必须 HTTPS，否则「添加到主屏」不可用。
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);

  // 暴露 handler，便于同一份路由再挂一个 HTTPS 监听（双端口共存）
  server.wbHandler = handler;

  return server;
}
