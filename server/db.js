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

const migrations = require('./migrations');
const SCHEMA_VERSION = migrations.applyMigrations(db, (m) => console.log(m));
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
    if (patch.emailVerified !== undefined) { fields.push('email_verified = ?'); vals.push(patch.emailVerified ? 1 : 0); }
    if (patch.role !== undefined) { fields.push('role = ?'); vals.push(patch.role); }
    if (!fields.length) return users.byId(id);
    fields.push('updated_at = ?'); vals.push(now(), id);
    db.prepare('UPDATE users SET ' + fields.join(', ') + ' WHERE id = ?').run(...vals);
    return users.byId(id);
  },
  setVerifyToken(id, hash, expiresAt) {
    db.prepare('UPDATE users SET email_verify_token_hash = ?, email_verify_expires_at = ?, updated_at = ? WHERE id = ?')
      .run(hash, expiresAt, now(), id);
  },
  consumeVerifyToken(hash) {
    const u = db.prepare('SELECT * FROM users WHERE email_verify_token_hash = ?').get(hash) || null;
    if (!u) return null;
    if (!u.email_verify_expires_at || u.email_verify_expires_at < now()) return null;
    db.prepare('UPDATE users SET email_verified = 1, email_verify_token_hash = NULL, email_verify_expires_at = NULL, updated_at = ? WHERE id = ?')
      .run(now(), u.id);
    return users.byId(u.id);
  },
  setResetToken(id, hash, expiresAt) {
    db.prepare('UPDATE users SET password_reset_token_hash = ?, password_reset_expires_at = ?, updated_at = ? WHERE id = ?')
      .run(hash, expiresAt, now(), id);
  },
  consumeResetToken(hash, newPasswordHash) {
    const u = db.prepare('SELECT * FROM users WHERE password_reset_token_hash = ?').get(hash) || null;
    if (!u) return null;
    if (!u.password_reset_expires_at || u.password_reset_expires_at < now()) return null;
    db.prepare('UPDATE users SET password_hash = ?, password_reset_token_hash = NULL, password_reset_expires_at = NULL, updated_at = ? WHERE id = ?')
      .run(newPasswordHash, now(), u.id);
    return users.byId(u.id);
  },
  deleteById(id) {
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
  },
  listAdmin(limit, offset) {
    const total = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    const rows = db.prepare('SELECT id, email, name, picture, provider, role, email_verified, tokens_used, tokens_purchased, exhausted_at, created_at, last_login_at FROM users ORDER BY id DESC LIMIT ? OFFSET ?')
      .all(limit || 50, offset || 0);
    return { total, rows };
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
  recordAiUsage(id, model, promptTokens, completionTokens, totalTokens) {
    db.prepare('INSERT INTO ai_requests (user_id, model, prompt_tokens, completion_tokens, total_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, model || null, promptTokens || 0, completionTokens || 0, totalTokens || 0, now());
    db.prepare('INSERT INTO usage_events (user_id, total_tokens, source, created_at) VALUES (?, ?, ?, ?)')
      .run(id, totalTokens || 0, 'ai-proxy', now());
    db.prepare('UPDATE users SET tokens_used = tokens_used + ?, updated_at = ? WHERE id = ?')
      .run(totalTokens || 0, now(), id);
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
    emailVerified: !!u.email_verified,
    role: u.role || 'user',
    createdAt: u.created_at
  };
}

const audit = {
  log(userId, actor, action, detail, ip) {
    try {
      db.prepare('INSERT INTO audit_log (user_id, actor, action, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(userId || null, actor || 'system', action, detail ? String(detail).slice(0, 500) : null, ip || null, Date.now());
    } catch (e) { /* auditoria nunca derruba o pedido */ }
  },
  listForUser(userId, limit) {
    return db.prepare('SELECT * FROM audit_log WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(userId, limit || 50);
  },
  recent(limit) {
    return db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit || 50);
  }
};

module.exports = { db, users, sessions, purchases, rateLimit, audit, toPublicUser, DATA_DIR, DB_PATH, SCHEMA_VERSION };
