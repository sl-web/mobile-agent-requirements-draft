/**
 * 数据层：SQLite（node:sqlite，零依赖）。
 * 设计文档里的 PostgreSQL DDL 语义在这里 1:1 落地：
 *  - decisions.decision_id 主键  → 幂等
 *  - approvals.used_at 条件更新  → 单次核销
 *  - events (task_id, seq) 主键  → 事件链单调
 *  - audit_log 只追加 + 哈希链
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const now = () => Date.now();

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('phone','executor')),
  name TEXT NOT NULL,
  pubkey TEXT,
  secret_hash TEXT,
  role TEXT NOT NULL DEFAULT 'primary',
  channel TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  paired_at INTEGER,
  revoked_at INTEGER,
  last_seen_at INTEGER
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  alias TEXT NOT NULL,
  machine TEXT NOT NULL DEFAULT 'local',
  repo_path TEXT,
  default_env TEXT NOT NULL DEFAULT 'dev',
  is_default INTEGER NOT NULL DEFAULT 0,
  scope_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  goal TEXT NOT NULL,
  target_json TEXT NOT NULL,
  intent TEXT NOT NULL,
  constraints_json TEXT NOT NULL DEFAULT '[]',
  acceptance_json TEXT NOT NULL DEFAULT '[]',
  deliverable TEXT,
  mode TEXT,
  notify TEXT,
  budget_json TEXT NOT NULL DEFAULT '{}',
  budget_used_json TEXT NOT NULL DEFAULT '{}',
  risk_level TEXT NOT NULL DEFAULT 'L1',
  risk_hits_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL,
  review_required INTEGER NOT NULL DEFAULT 0,
  approved_plan_version INTEGER,
  plan_id TEXT,
  executor_id TEXT,
  created_by TEXT,
  confidence REAL,
  step_index INTEGER NOT NULL DEFAULT 0,
  step_total INTEGER NOT NULL DEFAULT 0,
  checklist_json TEXT NOT NULL DEFAULT '[]',
  pending_action_json TEXT,
  result_json TEXT,
  merged_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state, updated_at);

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  summary TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  impact_json TEXT NOT NULL,
  rollback TEXT NOT NULL,
  acceptance_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  UNIQUE (task_id, version)
);

CREATE TABLE IF NOT EXISTS decisions (
  decision_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  device_id TEXT,
  client_ts INTEGER NOT NULL,
  server_ts INTEGER NOT NULL,
  result_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_decisions_task ON decisions(task_id, client_ts);

CREATE TABLE IF NOT EXISTS events (
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  actor TEXT NOT NULL,
  milestone TEXT,
  prev_hash TEXT,
  hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, seq)
);

CREATE TABLE IF NOT EXISTS approvals (
  jti TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  step_id TEXT,
  action_digest TEXT NOT NULL,
  confirm_method TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'act_once',
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  size_bytes INTEGER,
  storage_key TEXT NOT NULL,
  enc_algo TEXT NOT NULL DEFAULT 'none',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor_device TEXT,
  task_id TEXT,
  action TEXT NOT NULL,
  target_digest TEXT,
  result TEXT,
  confirm_method TEXT,
  prev_hash TEXT,
  hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pairing_codes (
  code TEXT PRIMARY KEY,
  executor_device TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  claim_id TEXT,
  claim_name TEXT,
  claim_pubkey TEXT,
  confirmed_at INTEGER,
  issued_secret TEXT,
  issued_device_id TEXT
);

CREATE TABLE IF NOT EXISTS challenges (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  step_id TEXT,
  action_digest TEXT,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  level TEXT NOT NULL,
  deep_link TEXT,
  actions_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS heartbeats (
  task_id TEXT PRIMARY KEY,
  step_index INTEGER,
  last_beat_at INTEGER NOT NULL,
  executor_id TEXT
);
`;

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

/** 事务：同步回调，异常回滚 */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw e;
  }
}

export function j(v, fallback = null) {
  if (v === null || v === undefined) return fallback;
  try {
    return JSON.parse(v);
  } catch {
    return fallback;
  }
}

export function s(v) {
  return JSON.stringify(v ?? null);
}
