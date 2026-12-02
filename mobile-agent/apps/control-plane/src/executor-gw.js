/**
 * 执行端网关：出向 WebSocket 长连接（执行端主动拨号，自解 NAT —— 对应 R2）。
 * 控制面只按 deviceId 寻址，不做任何内容解析。
 */
import { attachWsServer } from '#channel';
import { now } from './db.js';

export function createGateway({ db, pairing, onMessage }) {
  const sockets = new Map();

  function attach(httpServer) {
    attachWsServer(httpServer, {
      path: '/v1/executor/stream',
      authenticate: (req, url) => {
        const token = url.searchParams.get('token');
        if (!token) return null;
        const auth = pairing.authenticate(token);
        if (!auth || auth.device.kind !== 'executor') return null;
        return auth;
      },
    }).on('connection', (conn, ctx) => {
      const deviceId = ctx.device.id;
      sockets.set(deviceId, conn);
      db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(now(), deviceId);
      conn.send({ type: 'hello_ack', deviceId, serverTime: now() });

      conn.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        try {
          onMessage(deviceId, msg);
        } catch (err) {
          conn.send({ type: 'error', error: err.message, ref: msg?.type });
        }
      });

      conn.on('close', () => {
        if (sockets.get(deviceId) === conn) sockets.delete(deviceId);
      });
    });
  }

  function send(deviceId, msg) {
    const c = sockets.get(deviceId);
    if (!c || c.closed) return false;
    return c.send(msg);
  }

  function isOnline(deviceId) {
    return sockets.has(deviceId);
  }

  function onlineIds() {
    return [...sockets.keys()];
  }

  return { attach, send, isOnline, onlineIds, sockets };
}
