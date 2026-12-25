/* Mia Server — email transaccional (etapa 3).
   Padrão inspirado no AutoAssist (backend/utils/email.py): Gmail OAuth2 se
   configurado, senão SMTP simples (nodemailer não é necessário: SMTP via
   net/tls escrito à mão é frágil — usa-se fetch para o endpoint Gmail API
   quando GOOGLE_CLIENT_ID/SECRET/REFRESH_TOKEN existem; caso contrário,
   SMTP por tls.connect com AUTH LOGIN, mínimo e suficiente para texto puro).
   Sem configuração: modo "console" (dev) — regista no log e devolve
   sent=false em vez de fingir entrega. */
'use strict';
const tls = require('tls');
const net = require('net');
const { logger } = require('./logger');

function mailConfig() {
  return {
    from: process.env.MIA_MAIL_FROM || '',
    fromName: process.env.MIA_MAIL_FROM_NAME || 'Mia',
    smtpHost: process.env.MIA_SMTP_HOST || '',
    smtpPort: Number(process.env.MIA_SMTP_PORT || 587),
    smtpUser: process.env.MIA_SMTP_USER || '',
    smtpPass: process.env.MIA_SMTP_PASS || '',
    // Gmail API (OAuth de refresh token obtido uma vez no Google Cloud)
    gmailClientId: process.env.GMAIL_OAUTH_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || '',
    gmailSecret: process.env.GMAIL_OAUTH_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET || '',
    gmailRefresh: process.env.GMAIL_OAUTH_REFRESH_TOKEN || '',
    gmailTokenUri: process.env.GMAIL_OAUTH_TOKEN_URI || 'https://oauth2.googleapis.com/token'
  };
}
function gmailConfigured(c) { return !!(c.gmailClientId && c.gmailSecret && c.gmailRefresh); }
function smtpConfigured(c) { return !!(c.smtpHost && c.from); }
function mailConfigured() {
  const c = mailConfig();
  return gmailConfigured(c) || smtpConfigured(c);
}

let cachedGmailToken = null;
let cachedGmailExpiry = 0;
async function gmailAccessToken(c) {
  if (cachedGmailToken && cachedGmailExpiry > Date.now() + 60000) return cachedGmailToken;
  const body = new URLSearchParams({
    client_id: c.gmailClientId,
    client_secret: c.gmailSecret,
    refresh_token: c.gmailRefresh,
    grant_type: 'refresh_token'
  });
  const res = await fetch(c.gmailTokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new Error('Gmail OAuth HTTP ' + res.status);
  const data = await res.json();
  cachedGmailToken = data.access_token;
  cachedGmailExpiry = Date.now() + ((data.expires_in || 3600) * 1000);
  return cachedGmailToken;
}
function b64url(str) {
  return Buffer.from(str).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function sendViaGmail(c, to, subject, text) {
  const token = await gmailAccessToken(c);
  const raw = [
    'From: ' + c.fromName + ' <' + c.from + '>',
    'To: ' + to,
    'Subject: ' + subject,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    text
  ].join('\r\n');
  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: b64url(raw) }),
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new Error('Gmail API HTTP ' + res.status);
  return { sent: true, via: 'gmail' };
}

// SMTP mínimo com STARTTLS + AUTH LOGIN (texto puro). Suficiente para
// códigos de verificação/reset; para produção séria, trocar por um
// cliente SMTP testado (nodemailer) — aqui mantemos zero dependências.
function smtpSend(c, to, subject, text) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { try { sock.destroy(); } catch (e) {} reject(new Error('SMTP timeout')); }, 8000);
    const sock = tls.connect({ host: c.smtpHost, port: c.smtpPort, servername: c.smtpHost }, () => {});
    let buf = '';
    let stage = 0;
    const steps = [
      () => sock.write('EHLO mia.local\r\n'),
      () => sock.write('STARTTLS\r\n'),
      () => sock.write('EHLO mia.local\r\n'),
      () => c.smtpUser && sock.write('AUTH LOGIN\r\n'),
      () => sock.write(Buffer.from(c.smtpUser).toString('base64') + '\r\n'),
      () => sock.write(Buffer.from(c.smtpPass).toString('base64') + '\r\n'),
      () => sock.write('MAIL FROM:<' + c.from + '>\r\n'),
      () => sock.write('RCPT TO:<' + to + '>\r\n'),
      () => sock.write('DATA\r\n'),
      () => {
        const msg = [
          'From: ' + c.fromName + ' <' + c.from + '>',
          'To: ' + to,
          'Subject: ' + subject,
          'MIME-Version: 1.0',
          'Content-Type: text/plain; charset="UTF-8"',
          '',
          text,
          '.'
        ].join('\r\n');
        sock.write(msg + '\r\n');
      },
      () => sock.write('QUIT\r\n')
    ];
    function next() {
      if (stage >= steps.length) { clearTimeout(timeout); resolve({ sent: true, via: 'smtp' }); return; }
      try { steps[stage](); } catch (e) { /* aguarda mais dados */ }
      stage++;
    }
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (/^\d{3}[ -]/.test(line) && !/^\d{3} /.test(line)) continue; // continuações 250-
        next();
      }
    });
    sock.on('error', (e) => { clearTimeout(timeout); reject(e); });
    setTimeout(() => { stage = 0; next(); }, 50);
  });
}

async function sendMail(to, subject, text) {
  const c = mailConfig();
  if (gmailConfigured(c)) return sendViaGmail(c, to, subject, text);
  if (smtpConfigured(c)) return smtpSend(c, to, subject, text);
  logger.warn('email nao configurado (modo dev): mensagem nao enviada', { to, subject });
  return { sent: false, via: 'console' };
}

module.exports = { sendMail, mailConfigured, mailConfig };
