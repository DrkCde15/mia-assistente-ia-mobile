/* Mia Server — migrações versionadas (PRAGMA user_version + tabela _migrations).
   Cada migração corre UMA vez, numa transação. Nunca editar uma migração
   já aplicada: criar a seguinte. Backup antes de aplicar (ver backup.js). */
'use strict';

const MIGRATIONS = [
  {
    version: 1,
    name: 'schema-base',
    up(db) {
      db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name          TEXT NOT NULL DEFAULT '',
  picture       TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  google_sub    TEXT UNIQUE,
  provider      TEXT NOT NULL DEFAULT 'local',
  tokens_purchased INTEGER NOT NULL DEFAULT 0,
  tokens_used   INTEGER NOT NULL DEFAULT 0,
  exhausted_at  INTEGER,
  cycle_resets  INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS refresh_tokens (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,
  expires_at  INTEGER NOT NULL,
  revoked     INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens(user_id);
CREATE TABLE IF NOT EXISTS purchases (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pack_id    TEXT NOT NULL,
  tokens     INTEGER NOT NULL,
  provider   TEXT NOT NULL DEFAULT 'manual',
  external_ref TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  total_tokens INTEGER NOT NULL,
  source     TEXT NOT NULL DEFAULT 'api',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_events(user_id, created_at);
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket     TEXT NOT NULL,
  window_key TEXT NOT NULL,
  count      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, window_key)
);`);
    }
  },
  {
    version: 2,
    name: 'conta-email-admin',
    up(db) {
      const cols = db.prepare("SELECT name FROM pragma_table_info('users')").all().map((r) => r.name);
      const add = (name, ddl) => { if (!cols.includes(name)) db.exec('ALTER TABLE users ADD COLUMN ' + ddl); };
      // Verificação de email (item 4) + reset de senha (item 3)
      add('email_verified', "email_verified INTEGER NOT NULL DEFAULT 0");
      add('email_verify_token_hash', "email_verify_token_hash TEXT");
      add('email_verify_expires_at', "email_verify_expires_at INTEGER");
      add('password_reset_token_hash', "password_reset_token_hash TEXT");
      add('password_reset_expires_at', "password_reset_expires_at INTEGER");
      // Papel/admin (item 8)
      add('role', "role TEXT NOT NULL DEFAULT 'user'");
      add('last_login_at', "last_login_at INTEGER");
      // Idempotência de pagamentos (item 1 do passo anterior): a mesma
      // confirmação do provedor nunca credita duas vezes.
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_external ON purchases(provider, external_ref) WHERE external_ref IS NOT NULL;');
      // Auditoria: quem fez o quê e quando (item 8)
      db.exec(`CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER,
  actor      TEXT NOT NULL DEFAULT 'system',
  action     TEXT NOT NULL,
  detail     TEXT,
  ip         TEXT,
  created_at INTEGER NOT NULL
);`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id, created_at);');
    }
  },
  {
    version: 3,
    name: 'proxy-ia',
    up(db) {
      // Contagem de uso pelo proxy da IA (item 2), por modelo/provedor.
      db.exec(`CREATE TABLE IF NOT EXISTS ai_requests (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  model         TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens  INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_ai_user ON ai_requests(user_id, created_at);');
    }
  }
];

function currentVersion(db) {
  const row = db.prepare('PRAGMA user_version').get();
  return row ? Number(row.user_version) || 0 : 0;
}

function applyMigrations(db, log) {
  const logger = log || function () {};
  db.exec(`CREATE TABLE IF NOT EXISTS _migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);`);
  let version = currentVersion(db);
  const applied = db.prepare('SELECT version FROM _migrations ORDER BY version').all().map((r) => r.version);
  for (const m of MIGRATIONS) {
    if (m.version <= version && applied.includes(m.version)) continue;
    if (m.version <= version && !applied.includes(m.version)) {
      db.prepare('INSERT OR IGNORE INTO _migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(m.version, m.name, Date.now());
      continue;
    }
    db.exec('BEGIN');
    try {
      m.up(db);
      db.prepare('INSERT OR IGNORE INTO _migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(m.version, m.name, Date.now());
      db.exec('PRAGMA user_version = ' + Number(m.version));
      db.exec('COMMIT');
      logger('[mia-server] migração v' + m.version + ' (' + m.name + ') aplicada');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw new Error('Migração v' + m.version + ' falhou: ' + e.message);
    }
    version = m.version;
  }
  return version;
}

module.exports = { MIGRATIONS, currentVersion, applyMigrations };
