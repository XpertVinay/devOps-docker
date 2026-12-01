import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type DbInstance = Database.Database;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'approver', 'operator', 'viewer')),
    password_hash TEXT NOT NULL,
    totp_secret_enc TEXT,
    totp_enabled INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    refresh_token_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    ip TEXT,
    user_agent TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    secret_enc TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    project_scope TEXT,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    last_used_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS used_nonces (
    nonce TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_used_nonces_expires ON used_nonces(expires_at);

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    prod_domain TEXT,
    preprod_domain TEXT,
    prod_port INTEGER NOT NULL,
    preprod_port INTEGER NOT NULL,
    container_port INTEGER NOT NULL DEFAULT 80,
    healthcheck_path TEXT NOT NULL DEFAULT '/',
    smoke_cmd TEXT,
    env_json TEXT NOT NULL DEFAULT '{}',
    volumes_json TEXT NOT NULL DEFAULT '[]',
    network_name TEXT NOT NULL DEFAULT 'apps_proxy_net',
    active_slot TEXT CHECK (active_slot IN ('blue', 'green') OR active_slot IS NULL),
    warm_slot TEXT CHECK (warm_slot IN ('blue', 'green') OR warm_slot IS NULL),
    active_deployment_id TEXT,
    warm_deployment_id TEXT,
    source TEXT NOT NULL DEFAULT 'manual',
    config_path TEXT,
    detected_files_json TEXT NOT NULL DEFAULT '[]',
    auto_detected INTEGER NOT NULL DEFAULT 0,
    build_context TEXT,
    build_dockerfile TEXT,
    build_args_json TEXT NOT NULL DEFAULT '{}',
    default_image TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS deployments (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    image_ref TEXT NOT NULL,
    git_sha TEXT,
    triggered_by TEXT NOT NULL,
    trigger_channel TEXT NOT NULL CHECK (trigger_channel IN ('https', 'tcp', 'ui')),
    status TEXT NOT NULL CHECK (status IN (
      'queued',
      'building',
      'preprod_starting',
      'validating',
      'awaiting_approval',
      'promoting',
      'deployed',
      'rolled_back',
      'rejected',
      'failed'
    )),
    target_slot TEXT CHECK (target_slot IN ('blue', 'green')),
    build_context TEXT,
    preprod_container_id TEXT,
    preprod_container_name TEXT,
    prod_container_id TEXT,
    previous_container_id TEXT,
    preview_url TEXT,
    health_summary_json TEXT,
    test_summary_json TEXT,
    error_message TEXT,
    approved_by TEXT,
    approved_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_deployments_project ON deployments(project_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_deployments_status ON deployments(status);

  CREATE TABLE IF NOT EXISTS deployment_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_deployment_events_dep ON deployment_events(deployment_id, id);

  CREATE TABLE IF NOT EXISTS crash_reports (
    id TEXT PRIMARY KEY,
    deployment_id TEXT REFERENCES deployments(id) ON DELETE SET NULL,
    container_id TEXT NOT NULL,
    container_name TEXT NOT NULL,
    exit_code INTEGER,
    oom_killed INTEGER NOT NULL DEFAULT 0,
    signal TEXT,
    reason TEXT NOT NULL,
    log_tail TEXT NOT NULL,
    inspect_snapshot_json TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_crash_reports_created ON crash_reports(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_crash_reports_dep ON crash_reports(deployment_id);

  CREATE TABLE IF NOT EXISTS container_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    container_id TEXT NOT NULL,
    container_name TEXT NOT NULL,
    stream TEXT NOT NULL CHECK (stream IN ('stdout', 'stderr', 'system')),
    level TEXT NOT NULL DEFAULT 'info',
    message TEXT NOT NULL,
    ts TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_container_logs_cid_id ON container_logs(container_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_container_logs_ts ON container_logs(ts DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS container_logs_fts USING fts5(
    message,
    container_name,
    stream,
    content='container_logs',
    content_rowid='id'
  );

  CREATE TRIGGER IF NOT EXISTS container_logs_ai AFTER INSERT ON container_logs BEGIN
    INSERT INTO container_logs_fts(rowid, message, container_name, stream)
    VALUES (new.id, new.message, new.container_name, new.stream);
  END;

  CREATE TRIGGER IF NOT EXISTS container_logs_ad AFTER DELETE ON container_logs BEGIN
    INSERT INTO container_logs_fts(container_logs_fts, rowid, message, container_name, stream)
    VALUES ('delete', old.id, old.message, old.container_name, old.stream);
  END;

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'ci_token', 'system')),
    actor_id TEXT NOT NULL,
    actor_label TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    metadata_json TEXT,
    ip TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
  `,
];

export function initDatabase(dbPath: string): DbInstance {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');

  for (const sql of MIGRATIONS) {
    db.exec(sql);
  }

  // Idempotent column upgrades for existing SQLite databases
  const projectCols = db.prepare(`PRAGMA table_info(projects)`).all() as Array<{ name: string }>;
  const colNames = new Set(projectCols.map((c) => c.name));
  if (!colNames.has('source')) {
    db.exec(`ALTER TABLE projects ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'`);
  }
  if (!colNames.has('config_path')) {
    db.exec(`ALTER TABLE projects ADD COLUMN config_path TEXT`);
  }
  if (!colNames.has('detected_files_json')) {
    db.exec(`ALTER TABLE projects ADD COLUMN detected_files_json TEXT NOT NULL DEFAULT '[]'`);
  }
  if (!colNames.has('auto_detected')) {
    db.exec(`ALTER TABLE projects ADD COLUMN auto_detected INTEGER NOT NULL DEFAULT 0`);
  }
  if (!colNames.has('build_context')) {
    db.exec(`ALTER TABLE projects ADD COLUMN build_context TEXT`);
  }
  if (!colNames.has('build_dockerfile')) {
    db.exec(`ALTER TABLE projects ADD COLUMN build_dockerfile TEXT`);
  }
  if (!colNames.has('build_args_json')) {
    db.exec(`ALTER TABLE projects ADD COLUMN build_args_json TEXT NOT NULL DEFAULT '{}'`);
  }
  if (!colNames.has('default_image')) {
    db.exec(`ALTER TABLE projects ADD COLUMN default_image TEXT`);
  }

  const deploymentCols = db.prepare(`PRAGMA table_info(deployments)`).all() as Array<{ name: string }>;
  const depColNames = new Set(deploymentCols.map((c) => c.name));
  if (!depColNames.has('build_context')) {
    db.exec(`ALTER TABLE deployments ADD COLUMN build_context TEXT`);
  }

  return db;
}

export function writeAuditLog(
  db: DbInstance,
  entry: {
    actorType: 'user' | 'ci_token' | 'system';
    actorId: string;
    actorLabel: string;
    action: string;
    target: string;
    metadata?: unknown;
    ip?: string;
  },
): void {
  db.prepare(
    `INSERT INTO audit_logs (actor_type, actor_id, actor_label, action, target, metadata_json, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.actorType,
    entry.actorId,
    entry.actorLabel,
    entry.action,
    entry.target,
    entry.metadata ? JSON.stringify(entry.metadata) : null,
    entry.ip || null,
  );
}
