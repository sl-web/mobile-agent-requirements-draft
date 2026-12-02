/**
 * 审计：只追加 + 哈希链（需求 §8.4 / AC-11）。
 * 「不可删除」在 SQLite 里靠「不提供删除接口 + 触发器」，在 PG 里靠 REVOKE UPDATE/DELETE。
 */
import { canonicalize } from '#protocol';
import { sha256hex } from '#crypto';
import { now } from './db.js';

export function audit(db, entry) {
  const last = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get();
  const prevHash = last?.hash ?? 'genesis';
  const ts = entry.ts ?? now();
  const body = canonicalize({
    ts,
    actor_device: entry.actorDevice ?? null,
    task_id: entry.taskId ?? null,
    action: entry.action,
    target_digest: entry.targetDigest ?? null,
    result: entry.result ?? null,
    confirm_method: entry.confirmMethod ?? null,
  });
  const hash = sha256hex(prevHash + body);
  db.prepare(
    'INSERT INTO audit_log (ts, actor_device, task_id, action, target_digest, result, confirm_method, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?)',
  ).run(ts, entry.actorDevice ?? null, entry.taskId ?? null, entry.action, entry.targetDigest ?? null, entry.result ?? null, entry.confirmMethod ?? null, prevHash, hash);
  return { hash, prevHash, ts };
}

export function listAudit(db, { limit = 100, taskId } = {}) {
  const rows = taskId
    ? db.prepare('SELECT * FROM audit_log WHERE task_id = ? ORDER BY id DESC LIMIT ?').all(taskId, limit)
    : db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map((r) => ({
    id: r.id,
    ts: r.ts,
    actorDevice: r.actor_device,
    taskId: r.task_id,
    action: r.action,
    targetDigest: r.target_digest,
    result: r.result,
    confirmMethod: r.confirm_method,
    hash: r.hash,
  }));
}

export function verifyAudit(db) {
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id ASC').all();
  let prevHash = 'genesis';
  for (const r of rows) {
    if (r.prev_hash !== prevHash) return { ok: false, reason: `prev_hash 断裂于 id=${r.id}` };
    const body = canonicalize({
      ts: r.ts,
      actor_device: r.actor_device,
      task_id: r.task_id,
      action: r.action,
      target_digest: r.target_digest,
      result: r.result,
      confirm_method: r.confirm_method,
    });
    if (sha256hex(prevHash + body) !== r.hash) return { ok: false, reason: `hash 校验失败于 id=${r.id}` };
    prevHash = r.hash;
  }
  return { ok: true, count: rows.length, head: prevHash };
}
