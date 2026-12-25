/* Lógica do cliente testável no Node (sem DOM): markdown seguro,
   cérebro local, provedores/tokens. Corre em CI sem browser. */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const root = path.join(__dirname, '..', '..');

const md = require(path.join(root, 'markdown.js'));
const brain = require(path.join(root, 'brain.js'));
const prov = require(path.join(root, 'providers.js'));

test('markdown escapa HTML e bloqueia javascript:', () => {
  const html = md.render('Olá **Mia**\n\n<script>alert(1)</script>');
  assert.ok(!html.includes('<script>alert'));
  assert.ok(html.includes('<strong>Mia</strong>'));
  const bad = md.render('[x](javascript:alert(1))');
  assert.ok(!bad.includes('href="javascript:'));
});

test('markdown: tabela, autolink e código escapado', () => {
  const t = md.render('| A | B |\n|---|---|\n| 1 | 2 |');
  assert.ok(t.includes('<th>A</th>') && t.includes('<td>1</td>'));
  const c = md.render('```\nif (a<b) {}\n```');
  assert.ok(c.includes('&lt;'));
});

test('cérebro local responde a comandos determinísticos', () => {
  const api = brain.AssistantBrain || brain;
  const ctx = { tasks: [], reminders: [], memory: { facts: [] }, assistantName: 'Mia', now: new Date(), locale: 'pt-PT' };
  assert.ok(api.responderLocal('Que horas são?', ctx));
  assert.ok(api.responderLocal('Calcula 25 x 4', ctx));
});

test('tokens: limite, percentagem e reset aos 7 dias', () => {
  assert.equal(prov.TOKEN_LIMIT, 1000000);
  assert.equal(prov.percentUsed({ used: 500000 }), 50);
  assert.equal(prov.percentUsed({ used: 1000000, purchased: 1000000 }), 50);
  const t0 = 1000000000000;
  const before = prov.applyUsageReset({ used: 1000000, exhaustedAt: t0 }, t0 + 6 * 24 * 3600 * 1000);
  assert.equal(before.used, 1000000);
  const after = prov.applyUsageReset({ used: 1000000, exhaustedAt: t0 }, t0 + 7 * 24 * 3600 * 1000);
  assert.equal(after.used, 0);
});

test('resolveProvider: config antiga tem precedência; CUSTOM_API manda sem ela', () => {
  const saved = prov.CUSTOM_API.endpoint;
  prov.CUSTOM_API.endpoint = 'https://api.exemplo.com/v1/chat/completions';
  prov.CUSTOM_API.model = 'm-x';
  const a = prov.resolveProvider({});
  assert.equal(a.endpoint, 'https://api.exemplo.com/v1/chat/completions');
  const b = prov.resolveProvider({ provider: 'gemini', apiKey: 'k', endpoint: 'https://gw/', model: 'm1' });
  assert.equal(b.endpoint, 'https://gw/');
  prov.CUSTOM_API.endpoint = saved;
});
