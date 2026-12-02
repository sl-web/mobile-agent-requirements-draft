import { generateKeyPair } from '#crypto';

export function getMeta(db, key) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
}

/** 控制面签名密钥：首次启动生成，之后持久化复用（重启后旧令牌仍可验证） */
export function ensureCpKeys(db) {
  let pub = getMeta(db, 'cp_pub');
  let priv = getMeta(db, 'cp_priv');
  if (!pub || !priv) {
    const kp = generateKeyPair();
    pub = kp.publicKey;
    priv = kp.privateKey;
    setMeta(db, 'cp_pub', pub);
    setMeta(db, 'cp_priv', priv);
  }
  return { publicKey: pub, privateKey: priv };
}
