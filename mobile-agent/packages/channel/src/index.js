/**
 * 最小可用 WebSocket（RFC 6455 子集）：文本帧 / ping-pong / close / 单帧消息。
 * 只为实现「执行端出向长连」这一条架构约束，不追求通用性。
 * 生产环境可直接替换为 `ws` 包，接口保持一致。
 */
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

function encodeFrame(payload, opcode, mask) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, (mask ? 0x80 : 0) | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = (mask ? 0x80 : 0) | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = (mask ? 0x80 : 0) | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!mask) return Buffer.concat([header, payload]);
  const key = randomBytes(4);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= key[i % 4];
  return Buffer.concat([header, key, masked]);
}

export class WsConn extends EventEmitter {
  constructor(socket, { maskOutgoing }) {
    super();
    this.socket = socket;
    this.maskOutgoing = maskOutgoing;
    this.buf = Buffer.alloc(0);
    this.closed = false;
    this.alive = true;
    this.ctx = null;

    socket.on('data', (chunk) => this.#feed(chunk));
    socket.on('error', () => this.#shutdown());
    socket.on('close', () => this.#shutdown());
  }

  #feed(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        len = Number(b.readBigUInt64BE(2));
        offset = 10;
      }
      let maskKey = null;
      if (masked) {
        if (b.length < offset + 4) return;
        maskKey = b.subarray(offset, offset + 4);
        offset += 4;
      }
      if (b.length < offset + len) return;

      let payload = Buffer.from(b.subarray(offset, offset + len));
      if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
      this.buf = b.subarray(offset + len);

      this.#frame(opcode, payload);
      if (this.closed) return;
    }
  }

  #frame(opcode, payload) {
    if (opcode === OP.TEXT) {
      this.emit('message', payload.toString('utf8'));
    } else if (opcode === OP.PING) {
      this.socket.write(encodeFrame(payload, OP.PONG, this.maskOutgoing));
    } else if (opcode === OP.PONG) {
      this.alive = true;
    } else if (opcode === OP.CLOSE) {
      this.#shutdown(true);
    }
  }

  send(data) {
    if (this.closed) return false;
    const payload = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
    try {
      this.socket.write(encodeFrame(payload, OP.TEXT, this.maskOutgoing));
      return true;
    } catch {
      this.#shutdown();
      return false;
    }
  }

  ping() {
    if (this.closed) return;
    try {
      this.socket.write(encodeFrame(Buffer.alloc(0), OP.PING, this.maskOutgoing));
    } catch {
      this.#shutdown();
    }
  }

  close() {
    this.#shutdown(true);
  }

  #shutdown(sendClose = false) {
    if (this.closed) return;
    if (sendClose) {
      try {
        this.socket.write(encodeFrame(Buffer.from([0x03, 0xe8]), OP.CLOSE, this.maskOutgoing));
      } catch {
        /* ignore */
      }
    }
    this.closed = true;
    try {
      this.socket.end();
    } catch {
      /* ignore */
    }
    this.emit('close');
  }
}

/**
 * @param {import('node:http').Server} httpServer
 * @param {{path?: string, authenticate: (req: any, url: URL) => any}} opts
 */
export function attachWsServer(httpServer, { path = '/v1/executor/stream', authenticate, pingMs = 20000 }) {
  const hub = new EventEmitter();

  httpServer.on('upgrade', (req, socket) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== path) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    let ctx = null;
    try {
      ctx = authenticate(req, url);
    } catch {
      ctx = null;
    }
    if (!ctx) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.setNoDelay(true);

    const conn = new WsConn(socket, { maskOutgoing: false });
    conn.ctx = ctx;

    const timer = setInterval(() => {
      conn.ping();
      if (!conn.alive) conn.close();
      conn.alive = false;
    }, pingMs);
    timer.unref?.();

    conn.on('close', () => clearInterval(timer));
    hub.emit('connection', conn, ctx);
  });

  return {
    on: (evt, fn) => hub.on(evt, fn),
  };
}

/** 客户端：调用方负责重连 */
export function connectWs(url, { headers = {}, timeoutMs = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const key = randomBytes(16).toString('base64');
    const req = http.request({
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname + u.search,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    });

    const timer = setTimeout(() => {
      req.destroy(new Error('WS 握手超时'));
    }, timeoutMs);

    req.on('upgrade', (res, socket, head) => {
      clearTimeout(timer);
      const conn = new WsConn(socket, { maskOutgoing: true });
      if (head && head.length) conn['buf'] = Buffer.from(head);
      resolve(conn);
    });

    req.on('response', (res) => {
      clearTimeout(timer);
      reject(new Error(`WS 握手被拒绝: HTTP ${res.statusCode}`));
    });

    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    req.end();
  });
}
