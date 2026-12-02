/**
 * 产物存储：P0 落本地磁盘（生产换成对象存储 + 客户端加密）。
 * 控制面只存密文/文本，不解析内容 —— 对应设计文档 §2「控制面不是内容的真相源」。
 */
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomId } from '#crypto';
import { now } from './db.js';

export function saveArtifact(db, dir, { taskId, type, name, content }) {
  mkdirSync(dir, { recursive: true });
  const id = randomId('art_');
  const key = `${id}.${type === 'diff' ? 'diff' : 'txt'}`;
  writeFileSync(join(dir, key), content, 'utf8');
  db.prepare('INSERT INTO artifacts (id, task_id, type, name, size_bytes, storage_key, enc_algo, created_at) VALUES (?,?,?,?,?,?,?,?)').run(
    id,
    taskId,
    type,
    name,
    Buffer.byteLength(content),
    key,
    'none',
    now(),
  );
  return { id, type, name, size: Buffer.byteLength(content), storageKey: key };
}

export function listArtifacts(db, taskId) {
  return db
    .prepare('SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at ASC')
    .all(taskId)
    .map((a) => ({ id: a.id, type: a.type, name: a.name, size: a.size_bytes, storageKey: a.storage_key }));
}

export function readArtifact(db, dir, id) {
  const a = db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id);
  if (!a) return null;
  try {
    return { meta: { id: a.id, type: a.type, name: a.name, size: a.size_bytes }, content: readFileSync(join(dir, a.storage_key), 'utf8') };
  } catch {
    return { meta: { id: a.id, type: a.type, name: a.name, size: a.size_bytes }, content: null };
  }
}
