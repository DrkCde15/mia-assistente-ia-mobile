/* Etapa 2: proxy da IA — chave só no servidor, usage contado no servidor,
   bloqueio aos 100%, streaming repassado. Provedor falso local em SSE. */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

function freePort() {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function waitHealth(port, tries) {
  for (let i = 0; i < (tries || 40); i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/healthz');
      if (r.ok) return true;
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}
function fakeProvider(port) {
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => body += c);
    req.on('end', () => {
      srv.lastAuth = req.headers.authorization;
      srv.lastBody = JSON.parse(body || '{}');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"Ola "}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"mundo"}}]}\n\n');
      res.write('data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":12,"total_tokens":52}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

test('proxy conta usage no servidor e bloqueia aos 100%', async () => {
  const provPort = await freePort();
  const srvPort = await freePort();
  const prov = await fakeProvider(provPort);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-e2-'));
  const dbPath = path.join(dir, 'mia.db');
  const proc = spawn('node', ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: Object.assign({}, process.env, {
      PORT: String(srvPort), MIA_DB_PATH: dbPath, MIA_JWT_SECRET: 'teste-etapa2',
      MIA_AI_ENDPOINT: 'http://127.0.0.1:' + provPort + '/v1/chat/completions',
      MIA_AI_MODEL: 'modelo-falso', MIA_AI_API_KEY: 'chave-secreta-servidor'
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  try {
    const ok = await waitHealth(srvPort);
    assert.ok(ok, 'servidor nao subiu');
    const base = 'http://127.0.0.1:' + srvPort;
    let r = await fetch(base + '/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'T', email: 't@e.pt', password: 'segredo123' })
    });
    assert.equal(r.status, 201);
    const sess = await r.json();
    const auth = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sess.accessToken };

    // 1) sem sessao -> 401
    r = await fetch(base + '/ai/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'oi' }] }) });
    assert.equal(r.status, 401);

    // 2) com sessao -> stream repassado + usage contado no servidor
    r = await fetch(base + '/ai/chat', { method: 'POST', headers: auth, body: JSON.stringify({ messages: [{ role: 'user', content: 'oi' }] }) });
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.match(text, /Ola/);
    assert.equal(prov.lastAuth, 'Bearer chave-secreta-servidor', 'chave do servidor enviada ao provedor');
    r = await fetch(base + '/me', { headers: { Authorization: 'Bearer ' + sess.accessToken } });
    let me = await r.json();
    assert.equal(me.usage.used, 52, 'usage real do provedor contado no servidor');

    // 3) cliente nao consegue falsificar: /tokens/usage continua a existir
    //    (legado), mas o proxy nao aceita total do cliente.
    r = await fetch(base + '/ai/chat', { method: 'POST', headers: auth, body: JSON.stringify({ messages: [{ role: 'user', content: 'oi' }], total: 999999 }) });
    assert.equal(r.status, 200);
    r = await fetch(base + '/me', { headers: { Authorization: 'Bearer ' + sess.accessToken } });
    me = await r.json();
    assert.equal(me.usage.used, 104, 'total do cliente ignorado; uso vem do provedor');

    // 4) leva o utilizador ao limite e confirma 402 no servidor
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE users SET tokens_used = 1000000 WHERE email = ?').run('t@e.pt');
    db.close();
    // token continua valido; /ai/chat deve recusar no servidor (402)
    r = await fetch(base + '/ai/chat', { method: 'POST', headers: auth, body: JSON.stringify({ messages: [{ role: 'user', content: 'oi' }] }) });
    assert.equal(r.status, 402);
    const lim = await r.json();
    assert.equal(lim.usage.exhausted, true);
  } finally {
    proc.kill();
    prov.close();
  }
});

test('sem MIA_AI_* configurado devolve 503 honesto', async () => {
  const srvPort = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-e2b-'));
  const proc = spawn('node', ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: Object.assign({}, process.env, {
      PORT: String(srvPort), MIA_DB_PATH: path.join(dir, 'mia.db'),
      MIA_JWT_SECRET: 'teste', MIA_AI_ENDPOINT: '', MIA_AI_MODEL: ''
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  try {
    assert.ok(await waitHealth(srvPort));
    const base = 'http://127.0.0.1:' + srvPort;
    let r = await fetch(base + '/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'T', email: 't@e.pt', password: 'segredo123' })
    });
    const sess = await r.json();
    r = await fetch(base + '/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sess.accessToken },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'oi' }] })
    });
    assert.equal(r.status, 503);
  } finally { proc.kill(); }
});
