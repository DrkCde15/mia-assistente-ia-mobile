/* Mia Server — observabilidade (etapa 14): alertas simples por webhook
   e verificação de disco/BD para /healthz detalhado.
   - Disco: % livre do volume da BD (alerta >= MIA_DISK_ALERT_PCT, predef. 90)
   - BD: integrity_check rápido apenas sob pedido admin (caro em BDs grandes)
   - Alerta: POST JSON para MIA_ALERT_WEBHOOK_URL (Slack/Discord/genérico)
     com cooldown por chave para não fazer spam.
   Sem dependências. */
'use strict';
const fs = require('fs');
const { execFileSync } = require('child_process');
const { logger } = require('./logger');

const lastSent = new Map();
const COOLDOWN_MS = 10 * 60 * 1000;

function diskUsage(targetPath) {
  try {
    // statfs não existe em node:fs de forma estável; usa df quando disponível.
    const out = execFileSync('df', ['-P', targetPath], { encoding: 'utf8', timeout: 3000 });
    const lines = String(out).trim().split('\n');
    if (lines.length >= 2) {
      const parts = lines[1].split(/\s+/);
      const pct = parseInt(parts[4], 10);
      if (!isNaN(pct)) return { usedPct: pct, filesystem: parts[0] };
    }
  } catch (e) {}
  try {
    const st = fs.statSync(targetPath);
    return { fileBytes: st.size };
  } catch (e) { return null; }
}

async function alert(key, title, detail) {
  const url = process.env.MIA_ALERT_WEBHOOK_URL || '';
  const last = lastSent.get(key) || 0;
  if (Date.now() - last < COOLDOWN_MS) return false;
  lastSent.set(key, Date.now());
  logger.warn('alerta: ' + title, { detail: detail || '' });
  if (!url) return false;
  try {
    const body = JSON.stringify({
      text: '[Mia] ' + title,
      title, detail: detail || '',
      ts: new Date().toISOString(),
      host: process.env.HOSTNAME || 'mia'
    });
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(5000)
    });
    return res.ok;
  } catch (e) {
    logger.error('falha ao enviar alerta', { key, error: String(e && e.message || e) });
    return false;
  }
}

async function diskAlertCheck(dbPath) {
  const threshold = Math.max(1, Math.min(99, Number(process.env.MIA_DISK_ALERT_PCT || 90)));
  const disk = diskUsage(dbPath);
  if (disk && typeof disk.usedPct === 'number' && disk.usedPct >= threshold) {
    await alert('disk', 'Disco quase cheio (' + disk.usedPct + '%)', 'volume=' + (disk.filesystem || ''));
    return { disk, alerting: true };
  }
  return { disk, alerting: false };
}

module.exports = { diskUsage, diskAlertCheck, alert };
