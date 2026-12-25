/* Mia Server — backup/restore da base SQLite (etapa 9).
   Uso:
     node backup.js              -> cria backup datado em MIA_BACKUP_DIR (ou server/backups)
     node backup.js --restore FICHEIRO   -> repõe (pára o servidor antes!)
   Retenção: mantém os últimos MIA_BACKUP_KEEP (predefinição 14) ficheiros.
   A cópia para fora da máquina (object storage/rsync) é configuração de
   infra: define MIA_BACKUP_REMOTE_DIR para copiar também para lá. */
'use strict';
const fs = require('fs');
const path = require('path');

const DB_PATH = process.env.MIA_DB_PATH || path.join(__dirname, 'data', 'mia.db');
const BACKUP_DIR = process.env.MIA_BACKUP_DIR || path.join(__dirname, 'backups');
const KEEP = Math.max(1, Number(process.env.MIA_BACKUP_KEEP || 14));
const REMOTE_DIR = process.env.MIA_BACKUP_REMOTE_DIR || '';

function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function createBackup() {
  if (!fs.existsSync(DB_PATH)) throw new Error('BD não encontrada: ' + DB_PATH);
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const name = 'mia-' + stamp(new Date()) + '.db';
  const dest = path.join(BACKUP_DIR, name);
  // Cópia consistente: usa a API de backup do SQLite via node:sqlite.
  const { DatabaseSync } = require('node:sqlite');
  const src = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    src.exec("VACUUM INTO '" + dest.replace(/'/g, "''") + "'");
  } finally { src.close(); }
  if (REMOTE_DIR) {
    try {
      fs.mkdirSync(REMOTE_DIR, { recursive: true });
      fs.copyFileSync(dest, path.join(REMOTE_DIR, name));
    } catch (e) {
      console.error('[backup] cópia remota falhou:', e.message);
    }
  }
  pruneBackups();
  verifyBackup(dest);
  return dest;
}

function pruneBackups() {
  let files;
  try { files = fs.readdirSync(BACKUP_DIR).filter((f) => /^mia-.*\.db$/.test(f)).sort(); }
  catch (e) { return; }
  while (files.length > KEEP) {
    const f = files.shift();
    try { fs.unlinkSync(path.join(BACKUP_DIR, f)); } catch (e) {}
  }
}

function verifyBackup(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get();
    if (!integrity || Object.values(integrity)[0] !== 'ok') throw new Error('integrity_check falhou');
    const v = db.prepare('PRAGMA user_version').get();
    return { ok: true, schemaVersion: v ? v.user_version : 0 };
  } finally { db.close(); }
}

function restoreBackup(file) {
  if (!fs.existsSync(file)) throw new Error('Ficheiro não encontrado: ' + file);
  verifyBackup(file);
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  // Segurança: guarda a BD atual antes de substituir.
  const safeguard = DB_PATH + '.pre-restore-' + stamp(new Date());
  if (fs.existsSync(DB_PATH)) fs.copyFileSync(DB_PATH, safeguard);
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(DB_PATH + suffix); } catch (e) {}
  }
  fs.copyFileSync(file, DB_PATH);
  const check = verifyBackup(DB_PATH);
  console.log('[backup] restaurado de', file, '· schema v' + check.schemaVersion + ' · salvaguarda:', safeguard);
  return check;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === '--restore') {
      if (!args[1]) { console.error('Uso: node backup.js --restore FICHEIRO'); process.exit(2); }
      restoreBackup(args[1]);
    } else if (args[0] === '--verify' && args[1]) {
      console.log(JSON.stringify(verifyBackup(args[1])));
    } else {
      const dest = createBackup();
      console.log('[backup] criado:', dest);
    }
  } catch (e) {
    console.error('[backup] ERRO:', e.message);
    process.exit(1);
  }
}

module.exports = { createBackup, restoreBackup, verifyBackup, pruneBackups, DB_PATH, BACKUP_DIR };
