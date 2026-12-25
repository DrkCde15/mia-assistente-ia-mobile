/* Etapa 1: migrações versionadas + backup/restore + endurecimento. */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-test-'));
  return path.join(dir, 'mia.db');
}

test('migrações aplicam v1..v3 e registam _migrations', () => {
  const { DatabaseSync } = require('node:sqlite');
  const { applyMigrations, currentVersion } = require('../migrations');
  const db = new DatabaseSync(tmpDb());
  const v = applyMigrations(db, () => {});
  assert.equal(v, 3);
  assert.equal(currentVersion(db), 3);
  const rows = db.prepare('SELECT version, name FROM _migrations ORDER BY version').all();
  assert.deepEqual(rows.map((r) => r.version), [1, 2, 3]);
  const cols = db.prepare("SELECT name FROM pragma_table_info('users')").all().map((r) => r.name);
  for (const c of ['email_verified', 'password_reset_token_hash', 'role']) assert.ok(cols.includes(c), c);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const t of ['ai_requests', 'audit_log', 'users', 'purchases']) assert.ok(tables.includes(t), t);
  // idempotente: segunda vez não falha nem duplica
  assert.equal(applyMigrations(db, () => {}), 3);
  db.close();
});

test('backup cria cópia verificável e restore repõe os dados', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-bak-'));
  const dbPath = path.join(dir, 'mia.db');
  const bakDir = path.join(dir, 'backups');
  const run = (args, extraEnv) => spawnSync('node', args, {
    cwd: path.join(__dirname, '..'),
    env: Object.assign({}, process.env, { MIA_DB_PATH: dbPath, MIA_BACKUP_DIR: bakDir }, extraEnv || {}),
    encoding: 'utf8'
  });
  // cria BD via servidor db.js (migrações) e insere um utilizador
  const seed = run(['-e',
    "const s=require('./db'); s.users.create({name:'T',email:'t@e.pt',passwordHash:'x'}); s.db.close();"]);
  assert.equal(seed.status, 0, seed.stderr);
  const bak = run(['backup.js']);
  assert.equal(bak.status, 0, bak.stderr + bak.stdout);
  const files = fs.readdirSync(bakDir).filter((f) => f.endsWith('.db'));
  assert.equal(files.length, 1);
  // apaga a BD e restaura
  fs.unlinkSync(dbPath);
  const res = run(['backup.js', '--restore', path.join(bakDir, files[0])]);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const check = run(['-e',
    "const s=require('./db'); const u=s.users.byEmail('t@e.pt'); console.log(u?u.email:'MISSING'); s.db.close();"]);
  assert.match(check.stdout, /t@e\.pt/);
});

test('harden: produção sem segredos falha; dev com * funciona', () => {
  const run = (env) => spawnSync('node', ['-e',
    "const h=require('./harden'); const c=h.resolveConfig(); console.log(JSON.stringify(c));"],
    { cwd: path.join(__dirname, '..'), env: Object.assign({}, process.env, env), encoding: 'utf8' });
  let r = run({ NODE_ENV: 'production', MIA_JWT_SECRET: '', MIA_ALLOWED_ORIGINS: 'https://x.pt' });
  assert.notEqual(r.status, 0);
  r = run({ NODE_ENV: 'production', MIA_JWT_SECRET: 's3', MIA_ALLOWED_ORIGINS: '*' });
  assert.notEqual(r.status, 0);
  r = run({ NODE_ENV: 'production', MIA_JWT_SECRET: 's3', MIA_ALLOWED_ORIGINS: 'https://x.pt' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /x\.pt/);
});
