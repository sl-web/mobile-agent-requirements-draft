/**
 * 执行端 → 控制面的出向连接。
 * 关键：永远是执行端主动拨号（NAT 后面无法被连），断线指数退避重连，不丢任务（任务状态在控制面）。
 */
import { connectWs } from '#channel';
import { verifyJws } from '#crypto';

export class ExecutorClient {
  constructor({ cpUrl, token, cpPublicKey, onMessage, log = console.log }) {
    this.cpUrl = cpUrl.replace(/\/$/, '');
    this.token = token;
    this.cpPublicKey = cpPublicKey;
    this.onMessage = onMessage;
    this.log = log;
    this.conn = null;
    this.connected = false;
    this.closing = false;
    this.waiters = new Map();
    this.backoff = 500;
  }

  async connect() {
    this.closing = false;
    const wsUrl = this.cpUrl.replace(/^http/, 'ws') + `/v1/executor/stream?token=${encodeURIComponent(this.token)}`;
    try {
      this.conn = await connectWs(wsUrl);
      this.connected = true;
      this.backoff = 500;
      this.conn.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        this.#dispatch(msg);
      });
      this.conn.on('close', () => {
        this.connected = false;
        this.conn = null;
        if (!this.closing) this.#retry();
      });
      return true;
    } catch (err) {
      this.connected = false;
      this.#retry();
      return false;
    }
  }

  #retry() {
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 15000);
    setTimeout(() => this.connect(), wait).unref?.();
  }

  #dispatch(msg) {
    if (msg.type === 'approval_granted') {
      const w = this.waiters.get(msg.stepId);
      if (w) {
        this.waiters.delete(msg.stepId);
        w.resolve(msg.token);
      }
      return;
    }
    this.onMessage?.(msg);
  }

  send(msg) {
    if (!this.conn || !this.connected) return false;
    return this.conn.send(msg);
  }

  waitApproval(stepId, timeoutMs = 10 * 60 * 1000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(stepId);
        reject(new Error('APPROVAL_TIMEOUT'));
      }, timeoutMs);
      timer.unref?.();
      this.waiters.set(stepId, {
        resolve: (token) => {
          clearTimeout(timer);
          resolve(token);
        },
      });
    });
  }

  verifyToken(token) {
    return verifyJws(token, this.cpPublicKey);
  }

  /** 原子核销：服务端保证同一个 jti 只成功一次 */
  async redeem(jti) {
    try {
      const res = await fetch(`${this.cpUrl}/v1/approvals/${encodeURIComponent(jti)}/redeem`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.token}` },
      });
      const body = await res.json().catch(() => ({}));
      return res.ok ? body : { ok: false, reason: body.error ?? 'REDEEM_FAILED' };
    } catch (err) {
      return { ok: false, reason: `REDEEM_UNREACHABLE:${err.message}` };
    }
  }

  close() {
    this.closing = true;
    this.conn?.close();
  }
}
