import {
  createHash,
  createHmac,
  randomBytes,
  generateKeyPairSync,
  sign as edSign,
  verify as edVerify,
  timingSafeEqual,
  createPublicKey,
  createPrivateKey,
} from 'node:crypto';
import { canonicalize } from '#protocol';

export const b64u = {
  encode: (buf) => Buffer.from(buf).toString('base64url'),
  decode: (s) => Buffer.from(s, 'base64url'),
};

export function sha256hex(input) {
  return createHash('sha256').update(typeof input === 'string' ? input : Buffer.from(input)).digest('hex');
}

export function hmacHex(secret, data) {
  return createHmac('sha256', secret).update(data).digest('hex');
}

export function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export function randomId(prefix = '') {
  const ts = Date.now();
  let time = '';
  let t = ts;
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let rand = '';
  const bytes = randomBytes(10);
  for (let i = 0; i < 10; i++) rand += ALPHABET[bytes[i] % 32];
  return `${prefix}${time}${rand}`;
}

export function randomSecret(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

// ---------- Ed25519 ----------

export function generateKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}

function pubKeyObject(publicKeyB64) {
  return createPublicKey({ key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki' });
}
function privKeyObject(privateKeyB64) {
  return createPrivateKey({ key: Buffer.from(privateKeyB64, 'base64'), format: 'der', type: 'pkcs8' });
}

export function signData(data, privateKeyB64) {
  const msg = typeof data === 'string' ? data : canonicalize(data);
  return edSign(null, Buffer.from(msg), privKeyObject(privateKeyB64)).toString('base64url');
}

export function verifyData(data, signature, publicKeyB64) {
  const msg = typeof data === 'string' ? data : canonicalize(data);
  try {
    return edVerify(null, Buffer.from(msg), pubKeyObject(publicKeyB64), Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

// ---------- 紧凑 JWS（EdDSA） ----------

export function issueJws(payload, privateKeyB64, ttlSeconds) {
  const now = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat: now, exp: now + ttlSeconds };
  const header = b64u.encode(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' }));
  const claims = b64u.encode(canonicalize(body));
  const sig = signData(`${header}.${claims}`, privateKeyB64);
  return `${header}.${claims}.${sig}`;
}

export function verifyJws(token, publicKeyB64) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, c, s] = parts;
  if (!verifyData(`${h}.${c}`, s, publicKeyB64)) return null;
  let body;
  try {
    body = JSON.parse(b64u.decode(c).toString());
  } catch {
    return null;
  }
  if (typeof body.exp === 'number' && body.exp * 1000 < Date.now()) return null;
  return body;
}

// ---------- 动作摘要 ----------

/**
 * 把任意工具调用规范化成可摘要的动作描述。
 * 这是「批准的是这个动作」的物理载体（需求 §6.3 / AC-16）。
 */
export function normalizeAction({ tool, params = {}, cwd = '' }) {
  const t = String(tool || '').toLowerCase();
  const p = params || {};

  if (t === 'bash' || t === 'shell') {
    const argv = splitArgv(String(p.command ?? ''));
    return {
      kind: 'shell',
      argv,
      paths: extractPaths(argv, cwd),
      domains: extractDomains(argv),
      cwd: rel(cwd),
    };
  }
  if (t === 'write' || t === 'edit' || t === 'multiedit') {
    return { kind: 'write', argv: [t], paths: [rel(String(p.file_path ?? p.path ?? ''))], cwd: rel(cwd) };
  }
  if (t === 'read' || t === 'grep' || t === 'glob') {
    return { kind: 'read', argv: [t], paths: [rel(String(p.file_path ?? p.path ?? p.pattern ?? ''))], cwd: rel(cwd) };
  }
  if (t.startsWith('mcp__') || /mail|message|send|publish/.test(t)) {
    return { kind: 'net', argv: [t], domains: [t], cwd: rel(cwd) };
  }
  return { kind: 'shell', argv: [t], paths: [], cwd: rel(cwd) };
}

function rel(p) {
  return String(p).replace(/\/+$/, '');
}

/** 极简 argv 切分（不执行 shell，不做变量展开 —— 求值会让摘要失去意义） */
export function splitArgv(command) {
  const out = [];
  let cur = '';
  let quote = null;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = ''; } continue; }
    if (ch === ';' || ch === '|' || ch === '&') { if (cur) { out.push(cur); cur = ''; } out.push(ch); continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * 路径抽取：只要是「带分隔符、点开头、或带扩展名」的参数就当路径处理。
 * 早期版本只看 / 与少数扩展名，导致 `.env.production` 既没被当成路径、又被当成域名，
 * 最后被网络规则误判 —— 这类误判会同时造成漏拦和误拦，必须按语义而不是按字符白名单判断。
 */
function extractPaths(argv, cwd) {
  const paths = [];
  for (const a of argv) {
    if (a.startsWith('-')) continue;
    const looksLikePath = /[\/~]/.test(a) || a.startsWith('.') || /\.[a-z0-9]{1,10}$/i.test(a);
    if (!looksLikePath) continue;
    paths.push(rel(a.startsWith('/') ? a : `${cwd}/${a}`));
  }
  return paths;
}

/**
 * 域名抽取：只认「带 scheme 的 URL」，以及网络工具的直接主机参数。
 * 不能对所有参数跑域名正则 —— 否则 package.json、fetch.js 都会被当成主机名。
 */
function extractDomains(argv) {
  const out = [];
  const netTools = new Set(['curl', 'wget', 'http', 'https', 'nc', 'ncat']);
  const isNetTool = netTools.has(String(argv[0] ?? '').toLowerCase());

  for (const a of argv) {
    if (/^https?:\/\//i.test(a)) {
      try {
        out.push(new URL(a).hostname.toLowerCase());
      } catch {
        /* 非法 URL 忽略 */
      }
      continue;
    }
    if (!isNetTool || a.startsWith('-') || a.startsWith('.')) continue;
    const m = /^([a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+)(?::\d+)?(?:\/|$)/i.exec(a);
    if (m) out.push(m[1].toLowerCase());
  }
  return out;
}

export function actionDigest(descriptor) {
  return `sha256:${sha256hex(canonicalize(descriptor))}`;
}

/**
 * 「合并」也是一次外部副作用动作，必须和普通动作走同一套摘要机制。
 * 控制面签发令牌、执行端校验摘要，两侧共用这一个构造函数，避免字段漂移。
 */
export function mergeActionDescriptor(taskId) {
  return {
    kind: 'git',
    argv: ['merge', `wb/${taskId}`],
    branch: `wb/${taskId}`,
    taskId,
    stepId: 'merge',
    paths: [],
    domains: [],
    cwd: '.',
  };
}

// ---------- 设备断言（证明「本地真的确认过」） ----------

/**
 * 两种实现：
 *  - EdDSA：原生 App 持有设备私钥，签 challenge + 摘要（推荐）
 *  - HS256：以当前会话令牌派生密钥（Web 容器无 Ed25519 时的降级），
 *           好处是控制面无需存储任何共享密钥即可验签。
 */
export function makeAssertion({ payload, privateKey }) {
  return { alg: 'EdDSA', payload, sig: signData(payload, privateKey) };
}

export function makeSessionAssertion({ payload, sessionToken }) {
  const key = sha256hex(`wb:assert:${sessionToken}`);
  return { alg: 'HS256', payload, sig: hmacHex(key, canonicalize(payload)) };
}

export function verifyAssertion(assertion, { device, sessionToken } = {}) {
  if (!assertion || !assertion.payload || !assertion.sig) return false;
  const p = assertion.payload;
  if (typeof p.ts !== 'number' || Math.abs(Date.now() - p.ts) > 5 * 60 * 1000) return false;

  if (assertion.alg === 'EdDSA') {
    if (!device?.pubkey) return false;
    return verifyData(p, assertion.sig, device.pubkey);
  }
  if (assertion.alg === 'HS256') {
    if (!sessionToken) return false;
    const key = sha256hex(`wb:assert:${sessionToken}`);
    return safeEqual(hmacHex(key, canonicalize(p)), assertion.sig);
  }
  return false;
}

export function hashSecret(secret) {
  return sha256hex(`wb:v1:${secret}`);
}
