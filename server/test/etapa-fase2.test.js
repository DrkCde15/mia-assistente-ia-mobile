/* Fase 2 (permissões/plugins): o proxy anuncia tools por âmbito activo,
   monta tool_calls dos deltas SSE e devolve evento miaToolCalls ao cliente.
   Provedor falso local — nunca executa nada no servidor. */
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
async function waitHealth(port) {
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch('http://127.0.0.1:' + port + '/healthz'); if (r.ok) return true; } catch (e) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}
function fakeToolProvider(port) {
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => body += c);
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch (e) {}
      srv.lastPayload = parsed;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"open_","arguments":""}}]}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"url","arguments":"{\\"url\\":\\"https:/\\/\\/www.youtube.com\\"}"}}]}}]}\n\n');
      res.write('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

test('tools anunciadas por ambito; miaToolCalls devolvido; sem ambito nao anuncia', async () => {
  const provPort = await freePort();
  const srvPort = await freePort();
  const prov = await fakeToolProvider(provPort);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-f2-'));
  const proc = spawn('node', ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: Object.assign({}, process.env, {
      PORT: String(srvPort), MIA_DB_PATH: path.join(dir, 'mia.db'),
      MIA_JWT_SECRET: 'teste-fase2',
      MIA_AI_ENDPOINT: 'http://127.0.0.1:' + provPort + '/v1/chat/completions',
      MIA_AI_MODEL: 'fake-model', MIA_AI_API_KEY: 'x'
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
    const auth = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sess.accessToken };

    // COM ambito: provedor recebe tools; stream traz miaToolCalls montado
    r = await fetch(base + '/ai/chat', {
      method: 'POST', headers: auth,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'abre youtube' }], tools: { scopes: ['apps.open'] } })
    });
    assert.equal(r.status, 200);
    const text1 = await r.text();
    assert.ok(Array.isArray(prov.lastPayload.tools), 'tools enviadas ao provedor');
    assert.equal(prov.lastPayload.tools[0].function.name, 'open_url');
    assert.match(text1, /miaToolCalls/);
    assert.match(text1, /open_url/);
    assert.match(text1, /youtube\.com/);

    // SEM ambito: nao anuncia tools (payload sem tools)
    r = await fetch(base + '/ai/chat', {
      method: 'POST', headers: auth,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'abre youtube' }] })
    });
    assert.equal(r.status, 200);
    await r.text();
    assert.ok(!prov.lastPayload.tools, 'sem ambito nao anuncia tools');
  } finally {
    proc.kill();
    prov.close();
  }
});
