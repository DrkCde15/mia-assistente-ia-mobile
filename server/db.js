/* Mia Server — persistência SQLite (node:sqlite, sem dependências).
   Um único ficheiro de base de dados; WAL para concorrência de leitura.
   Utilizadores, sessões (refresh tokens com rotação), compras de tokens
   e uso de tokens vivem AQUI, no servidor — nunca só no cliente. */
'use strict';
const fs = require('fs');
const path = require('path');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (e) {
  console.error('[mia-server] node:sqlite não disponível. Usa Node >= 22.5. Atual:', e.message);
  process.exit(1);
}

const DATA_DIR = process.env.MIA_DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = process.env.MIA_DB_PATH || path.join(DATA_DIR, 'mia.db');

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');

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
);
`);

const now = () => Date.now();

const users = {
  byEmail(email) {
    return db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').toLowerCase()) || null;
  },
  byGoogleSub(sub) {
    if (!sub) return null;
    return db.prepare('SELECT * FROM users WHERE google_sub = ?').get(String(sub)) || null;
  },
  byId(id) {
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null;
  },
  create(u) {
    const ts = now();
    const info = db.prepare(
      'INSERT INTO users (email, name, picture, password_hash, google_sub, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      String(u.email).toLowerCase(), u.name || '', u.picture || '',
      u.passwordHash || null, u.googleSub || null, u.provider || 'local', ts, ts
    );
    return users.byId(info.lastInsertRowid);
  },
  updateProfile(id, patch) {
    const fields = [], vals = [];
    if (patch.name !== undefined) { fields.push('name = ?'); vals.push(patch.name); }
    if (patch.picture !== undefined) { fields.push('picture = ?'); vals.push(patch.picture); }
    if (patch.passwordHash !== undefined) { fields.push('password_hash = ?'); vals.push(patch.passwordHash); }
    if (patch.googleSub !== undefined) { fields.push('google_sub = ?'); vals.push(patch.googleSub); }
    if (!fields.length) return users.byId(id);
    fields.push('updated_at = ?'); vals.push(now(), id);
    db.prepare('UPDATE users SET ' + fields.join(', ') + ' WHERE id = ?').run(...vals);
    return users.byId(id);
  },
  addTokens(id, tokens) {
    db.prepare('UPDATE users SET tokens_purchased = tokens_purchased + ?, updated_at = ? WHERE id = ?')
      .run(tokens, now(), id);
    return users.byId(id);
  },
  addUsage(id, total, source) {
    db.prepare('INSERT INTO usage_events (user_id, total_tokens, source, created_at) VALUES (?, ?, ?, ?)')
      .run(id, total, source || 'api', now());
    db.prepare('UPDATE users SET tokens_used = tokens_used + ?, updated_at = ? WHERE id = ?')
      .run(total, now(), id);
    return users.byId(id);
  },
  setExhaustedAt(id, ts) {
    db.prepare('UPDATE users SET exhausted_at = ?, updated_at = ? WHERE id = ?').run(ts, now(), id);
  },
  resetCycle(id) {
    db.prepare('UPDATE users SET tokens_used = 0, tokens_purchased = 0, exhausted_at = NULL, cycle_resets = cycle_resets + 1, updated_at = ? WHERE id = ?')
      .run(now(), id);
    return users.byId(id);
  }
};

const sessions = {
  create(userId, tokenHash, expiresAt) {
    db.prepare('INSERT INTO refresh_tokens (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(userId, tokenHash, expiresAt, now());
  },
  findByHash(tokenHash) {
    return db.prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?').get(tokenHash) || null;
  },
  revoke(tokenHash) {
    db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE token_hash = ?').run(tokenHash);
  },
  revokeAllForUser(userId) {
    db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ?').run(userId);
  },
  touch(id) {
    db.prepare('UPDATE refresh_tokens SET last_used_at = ? WHERE id = ?').run(now(), id);
  },
  purgeExpired() {
    db.prepare('DELETE FROM refresh_tokens WHERE expires_at < ?').run(now());
  }
};

const purchases = {
  add(userId, packId, tokens, provider, externalRef) {
    db.prepare('INSERT INTO purchases (user_id, pack_id, tokens, provider, external_ref, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(userId, packId, tokens, provider || 'manual', externalRef || null, now());
  },
  listForUser(userId, limit) {
    return db.prepare('SELECT * FROM purchases WHERE user_id = ? ORDER BY id DESC LIMIT ?')
      .all(userId, limit || 50);
  }
};

const rateLimit = {
  // Janela fixa por bucket+chave: devolve {allowed, remaining, resetAt}
  hit(bucketKey, limit, windowMs) {
    const t = now();
    const winStart = Math.floor(t / windowMs) * windowMs;
    const key = bucketKey + ':' + winStart;
    db.prepare('INSERT INTO rate_limits (bucket, window_key, count) VALUES (?, ?, 1) ON CONFLICT(bucket, window_key) DO UPDATE SET count = count + 1')
      .run(bucketKey, String(winStart));
    const row = db.prepare('SELECT count FROM rate_limits WHERE bucket = ? AND window_key = ?')
      .get(bucketKey, String(winStart));
    const count = row ? row.count : 0;
    // limpeza oportunista de janelas antigas (barato e suficiente nesta escala)
    db.prepare('DELETE FROM rate_limits WHERE CAST(window_key AS INTEGER) < ?').run(winStart - windowMs);
    return { allowed: count <= limit, remaining: Math.max(0, limit - count), resetAt: winStart + windowMs };
  }
};

function toPublicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    email: u.email,
    name: u.name || '',
    picture: u.picture || '',
    provider: u.provider,
    tokensPurchased: u.tokens_purchased,
    hasPassword: !!u.password_hash,
    createdAt: u.created_at
  };
}

module.exports = { db, users, sessions, purchases, rateLimit, toPublicUser, DATA_DIR, DB_PATH };
