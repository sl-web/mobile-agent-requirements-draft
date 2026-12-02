/**
 * 配对与设备身份（需求 §8.1）：一次性码 60 秒 + 双端确认 + 短期会话令牌。
 * 双端确认是刻意的：只扫码不给权限，必须在电脑侧再确认一次并配置作用域。
 */
import { randomId, randomSecret, issueJws, verifyJws, hashSecret, safeEqual } from '#crypto';
import { now } from './db.js';
import { audit } from './audit.js';

const CODE_TTL_MS = 60_000;
const SESSION_TTL = 24 * 3600;

export function createPairing(db, keys) {
  function registerExecutor(name) {
    const id = randomId('dev_');
    const secret = randomSecret();
    db.prepare("INSERT INTO devices (id, kind, name, secret_hash, role, status, paired_at) VALUES (?,?,?,?,?,?,?)").run(
      id,
      'executor',
      name || '我的电脑',
      hashSecret(secret),
      'primary',
      'active',
      now(),
    );
    audit(db, { actorDevice: id, action: 'device.register', result: 'executor' });
    return { deviceId: id, deviceSecret: secret, cpPublicKey: keys.publicKey };
  }

  function createCode(executorDeviceId) {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    db.prepare('INSERT INTO pairing_codes (code, executor_device, expires_at) VALUES (?,?,?)').run(code, executorDeviceId, now() + CODE_TTL_MS);
    return { code, expiresAt: now() + CODE_TTL_MS, ttlSeconds: CODE_TTL_MS / 1000 };
  }

  function claim(code, { name, pubkey }) {
    const row = db.prepare('SELECT * FROM pairing_codes WHERE code = ?').get(String(code));
    if (!row) return { ok: false, error: 'CODE_NOT_FOUND' };
    if (row.used_at) return { ok: false, error: 'CODE_USED' };
    if (row.expires_at < now()) return { ok: false, error: 'CODE_EXPIRED' };

    const claimId = randomId('clm_');
    db.prepare('UPDATE pairing_codes SET used_at = ?, claim_id = ?, claim_name = ?, claim_pubkey = ? WHERE code = ?').run(
      now(),
      claimId,
      String(name ?? '手机').slice(0, 40),
      pubkey ?? null,
      String(code),
    );
    return { ok: true, claimId };
  }

  /** 电脑侧确认：这一步才真正授予权限（作用域在项目配置里维护，不在这里覆盖） */
  function confirm(executorDeviceId, claimId, { role = 'primary' } = {}) {
    const row = db.prepare('SELECT * FROM pairing_codes WHERE claim_id = ?').get(claimId);
    if (!row) return { ok: false, error: 'CLAIM_NOT_FOUND' };
    if (row.executor_device !== executorDeviceId) return { ok: false, error: 'CLAIM_NOT_YOURS' };
    if (row.confirmed_at) return { ok: false, error: 'ALREADY_CONFIRMED' };

    const appId = randomId('dev_');
    const secret = randomSecret();
    db.prepare("INSERT INTO devices (id, kind, name, pubkey, secret_hash, role, status, paired_at) VALUES (?,?,?,?,?,?,?,?)").run(
      appId,
      'phone',
      row.claim_name,
      row.claim_pubkey,
      hashSecret(secret),
      role === 'readonly' ? 'readonly' : 'primary',
      'active',
      now(),
    );
    db.prepare('UPDATE pairing_codes SET confirmed_at = ?, issued_secret = ?, issued_device_id = ? WHERE claim_id = ?').run(now(), secret, appId, claimId);
    audit(db, { actorDevice: executorDeviceId, action: 'pair.confirm', result: `phone:${appId}` });
    return { ok: true, appDeviceId: appId };
  }

  /** 手机侧轮询配对结果（拿到自己的密钥与控制面公钥） */
  function pollClaim(claimId) {
    const row = db.prepare('SELECT * FROM pairing_codes WHERE claim_id = ?').get(claimId);
    if (!row) return { status: 'not_found' };
    if (!row.confirmed_at) return { status: 'pending', expiresAt: row.expires_at };
    return {
      status: 'confirmed',
      deviceId: row.issued_device_id,
      deviceSecret: row.issued_secret,
      cpPublicKey: keys.publicKey,
    };
  }

  function issueSession(deviceId, deviceSecret) {
    const d = db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId);
    if (!d) return { ok: false, error: 'DEVICE_NOT_FOUND' };
    if (d.status !== 'active') return { ok: false, error: 'DEVICE_REVOKED' };
    if (!safeEqual(d.secret_hash, hashSecret(deviceSecret))) return { ok: false, error: 'BAD_SECRET' };
    db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(now(), deviceId);
    const token = issueJws({ typ: 'session', dev: deviceId, kind: d.kind, role: d.role }, keys.privateKey, SESSION_TTL);
    return { ok: true, token, expiresIn: SESSION_TTL, device: { id: d.id, kind: d.kind, name: d.name, role: d.role } };
  }

  /** 认证中间件用：验签 + 验设备状态（吊销后 0 秒生效，不做缓存） */
  function authenticate(token) {
    const claims = verifyJws(token, keys.publicKey);
    if (!claims || claims.typ !== 'session') return null;
    const d = db.prepare('SELECT * FROM devices WHERE id = ?').get(claims.dev);
    if (!d || d.status !== 'active') return null;
    return { device: d, claims, token };
  }

  function revoke(deviceId, byDeviceId) {
    const info = db.prepare("UPDATE devices SET status = 'revoked', revoked_at = ? WHERE id = ? AND status = 'active'").run(now(), deviceId);
    appendRevokeAudit(db, deviceId, byDeviceId, info.changes === 1);
    return { ok: info.changes === 1 };
  }

  return { registerExecutor, createCode, claim, confirm, pollClaim, issueSession, authenticate, revoke };
}

function appendRevokeAudit(db, deviceId, byDeviceId, ok) {
  audit(db, { actorDevice: byDeviceId, action: 'device.revoke', result: ok ? `revoked:${deviceId}` : 'not_found' });
}
