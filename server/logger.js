/* Mia Server — logs estruturados (JSON por linha) + métricas em memória.
   Destino: stdout/stderr (capturado pelo orquestrador) e, opcionalmente,
   ficheiro com rotação simples por tamanho (MIA_LOG_FILE / MIA_LOG_MAX_MB).
   Nunca registar senhas, tokens ou corpos com dados pessoais sensíveis. */
'use strict';
const fs = require('fs');
const path = require('path');

const LOG_FILE = process.env.MIA_LOG_FILE || '';
const LOG_MAX_BYTES = Math.max(1, Number(process.env.MIA_LOG_MAX_MB || 10)) * 1024 * 1024;
const LOG_KEEP = 5;

let stream = null;
if (LOG_FILE) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    stream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
  } catch (e) {
    // segue só para stdout
  }
}

function rotateIfNeeded() {
  if (!stream || !LOG_FILE) return;
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size < LOG_MAX_BYTES) return;
    stream.end();
    for (let i = LOG_KEEP; i >= 1; i--) {
      const from = LOG_FILE + '.' + i;
      const to = LOG_FILE + '.' + (i + 1);
      if (fs.existsSync(from)) fs.renameSync(from, to);
    }
    if (fs.existsSync(LOG_FILE)) fs.renameSync(LOG_FILE, LOG_FILE + '.1');
    stream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
  } catch (e) { /* rotação falhou: continua a escrever */ }
}

function emit(level, msg, meta) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg: String(msg),
    pid: process.pid
  };
  if (meta && typeof meta === 'object') {
    for (const k of Object.keys(meta)) {
      if (/pass|secret|token|credential/i.test(k)) continue; // nunca logar segredos
      entry[k] = meta[k];
    }
  }
  const line = JSON.stringify(entry) + '\n';
  if (level === 'error') process.stderr.write(line);
  else process.stdout.write(line);
  if (stream) stream.write(line);
  rotateIfNeeded();
}

const logger = {
  info: (msg, meta) => emit('info', msg, meta),
  warn: (msg, meta) => emit('warn', msg, meta),
  error: (msg, meta) => emit('error', msg, meta)
};

// ---------- Métricas em memória (expostas em /healthz e /admin/metrics) ----------
const startedAt = Date.now();
const counters = {
  requests: 0,
  errors5xx: 0,
  byRoute: {},
  byStatus: {}
};
function recordRequest(route, status) {
  counters.requests++;
  counters.byRoute[route] = (counters.byRoute[route] || 0) + 1;
  const cls = String(status)[0] + 'xx';
  counters.byStatus[cls] = (counters.byStatus[cls] || 0) + 1;
  if (status >= 500) counters.errors5xx++;
}
function snapshot() {
  const mem = process.memoryUsage();
  return {
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    requests: counters.requests,
    errors5xx: counters.errors5xx,
    byRoute: counters.byRoute,
    byStatus: counters.byStatus,
    memoryRssMb: Math.round(mem.rss / 1024 / 1024)
  };
}

module.exports = { logger, metrics: { recordRequest, snapshot } };
