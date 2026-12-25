/* Etapas 3/5: verificação de email, reset de senha (sem SMTP real: modo
   consola devolve sent=false mas guarda o token na BD) e gestão de conta. */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const crypto = require('crypto');

function freePort() {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function waitHealth(port) {
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch('http://127.0.0.1:' + port + '/healthz'); if (r.ok) return true; } catch (e) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}
function hashTok(t) { return crypto.createHash('sha256').update(String(t)).digest('hex'); }

test('verify + reset + gestao de conta', async () => {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-e3-'));
  const dbPath = path.join(dir, 'mia.db');
  const proc = spawn('node', ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: Object.assign({}, process.env, {
      PORT: String(port), MIA_DB_PATH: dbPath, MIA_JWT_SECRET: 'teste-e3',
      MIA_EMAIL_REQUIRED: '0'
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  try {
    assert.ok(await waitHealth(port));
    const base = 'http://127.0.0.1:' + port;
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const verifyHashOf = (email) => {
      const row = db.prepare('SELECT email_verify_token_hash AS h, password_reset_token_hash AS r FROM users WHERE email = ?').get(email);
      return row;
    };
    let r = await fetch(base + '/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'T', email: 't@e.pt', password: 'segredo123' })
    });
    assert.equal(r.status, 201);
    let sess = await r.json();
    assert.ok(sess.accessToken);
    const auth = () => ({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + sess.accessToken });

    // token de verificação foi gerado (hash na BD, email modo consola)
    let row = verifyHashOf('t@e.pt');
    assert.ok(row.h, 'hash de verificacao guardado');
    // sem token cru conhecido não dá para confirmar via API sem o email;
    // simulamos a receção lendo… não: usamos o endpoint com token errado -> 400
    r = await fetch(base + '/auth/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'errado' }) });
    assert.equal(r.status, 400);
    // reenviar verificação (autenticado)
    r = await fetch(base + '/auth/resend-verify', { method: 'POST', headers: auth(), body: '{}' });
    assert.equal(r.status, 200);
    // esqueci a senha: resposta genérica mesmo para email inexistente
    r = await fetch(base + '/auth/forgot', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'ninguem@e.pt' }) });
    assert.equal(r.status, 200);
    r = await fetch(base + '/auth/forgot', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 't@e.pt' }) });
    assert.equal(r.status, 200);
    row = verifyHashOf('t@e.pt');
    assert.ok(row.r, 'hash de reset guardado');
    // reset com token errado -> 400
    r = await fetch(base + '/auth/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'errado', password: 'nova123' }) });
    assert.equal(r.status, 400);

    // gestão: PATCH /me
    r = await fetch(base + '/me', { method: 'PATCH', headers: auth(), body: JSON.stringify({ name: 'Novo Nome', picture: 'https://x.pt/a.png' }) });
    assert.equal(r.status, 200);
    let me = await r.json();
    assert.equal(me.user.name, 'Novo Nome');
    // mudar senha com a atual errada -> 401; certa -> 200 e novas sessões
    r = await fetch(base + '/me/password', { method: 'POST', headers: auth(), body: JSON.stringify({ currentPassword: 'errada', newPassword: 'outrasenha1' }) });
    assert.equal(r.status, 401);
    r = await fetch(base + '/me/password', { method: 'POST', headers: auth(), body: JSON.stringify({ currentPassword: 'segredo123', newPassword: 'outrasenha1' }) });
    assert.equal(r.status, 200);
    sess = await r.json();
    // login com a senha antiga falha, com a nova funciona
    r = await fetch(base + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 't@e.pt', password: 'segredo123' }) });
    assert.equal(r.status, 401);
    r = await fetch(base + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 't@e.pt', password: 'outrasenha1' }) });
    assert.equal(r.status, 200);
    sess = await r.json();
    // revogar todas as sessões -> refresh antigo morre
    const oldRefresh = sess.refreshToken;
    r = await fetch(base + '/me/sessions/revoke-all', { method: 'POST', headers: auth(), body: '{}' });
    assert.equal(r.status, 200);
    r = await fetch(base + '/auth/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: oldRefresh }) });
    assert.equal(r.status, 401);
    // admin endpoints negam a utilizador normal
    r = await fetch(base + '/admin/users', { headers: { Authorization: 'Bearer ' + sess.accessToken } });
    assert.equal(r.status, 403);
    // apagar conta: sem confirm -> 400; com confirm+senha -> 200 e login falha
    r = await fetch(base + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 't@e.pt', password: 'outrasenha1' }) });
    sess = await r.json();
    r = await fetch(base + '/me', { method: 'DELETE', headers: auth(), body: JSON.stringify({ password: 'outrasenha1' }) });
    assert.equal(r.status, 400);
    r = await fetch(base + '/me', { method: 'DELETE', headers: auth(), body: JSON.stringify({ confirm: 'APAGAR', password: 'outrasenha1' }) });
    assert.equal(r.status, 200);
    r = await fetch(base + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 't@e.pt', password: 'outrasenha1' }) });
    assert.equal(r.status, 401);
    db.close();
  } finally { proc.kill(); }
});
