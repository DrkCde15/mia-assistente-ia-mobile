/* Mia Server — HTTP + API (Node puro, zero dependências).
   Endpoints:
     GET  /healthz
     POST /auth/register        {name,email,password} -> {user, accessToken, refreshToken}
     POST /auth/login           {email,password}
     POST /auth/google          {credential} (ID token do GIS)
     POST /auth/refresh         {refreshToken} (rotação)
     POST /auth/logout          {refreshToken}
     GET  /me                   (Bearer accessToken) -> perfil + uso de tokens
     POST /tokens/usage         {total} (Bearer) — regista consumo da IA
     POST /tokens/purchase      {packId} (Bearer) — compra manual (shop mock/produto pago)
     POST /ai/chat              {messages,temperature?} (Bearer) — proxy da IA (SSE),
                                regista o usage REAL na BD; sem MIA_AI_* devolve 503
   CORS: origens em MIA_ALLOWED_ORIGINS (lista separada por vírgula; '*' em dev).
   Segredos por env: MIA_JWT_SECRET (obrigatório em produção), GOOGLE_CLIENT_ID.
*/
'use strict';
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const store = require('./db');
const auth = require('./auth');
const harden = require('./harden');
const aiProxy = require('./ai-proxy');
const { sendMail, mailConfigured } = require('./mailer');
const observability = require('./observability');
const { logger, metrics } = require('./logger');

const CFG = harden.resolveConfig();
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
if (!CFG.jwtSecret) {
  logger.warn('MIA_JWT_SECRET não definido — segredo temporário de dev (tokens invalidam ao reiniciar). Define MIA_JWT_SECRET em produção.');
}
const SECRET = CFG.jwtSecret || crypto.randomBytes(32).toString('hex');
// Padrão do AutoAssist: GOOGLE_CLIENT_ID/SECRET vivem no ambiente do servidor.
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const ALLOWED_ORIGINS = CFG.origins;
const ACCESS_TTL = 15 * 60;                 // 15 min
const REFRESH_TTL_MS = 30 * 24 * 3600 * 1000; // 30 dias
const TOKEN_LIMIT = 1000000;
const TOKEN_RESET_AFTER_MS = 7 * 24 * 3600 * 1000;
const TOKEN_PACKS = [
  { id: 'p100k', tokens: 100000, label: '100 mil tokens' },
  { id: 'p500k', tokens: 500000, label: '500 mil tokens' },
  { id: 'p1m', tokens: 1000000, label: '1 milhão de tokens' }
];
const MAX_BODY = 64 * 1024;

// ---------- ambiente / CORS ----------
function pickOrigin(req) {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes('*')) return origin || '*';
  if (ALLOWED_ORIGINS.includes(origin)) return origin;
  return ALLOWED_ORIGINS[0] || '*';
}
function sendJson(req, res, status, obj) {
  const body = JSON.stringify(obj);
  harden.applySecurityHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': pickOrigin(req),
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Vary': 'Origin'
  });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('body-too-large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('bad-json')); }
    });
    req.on('error', reject);
  });
}
function clientIp(req) {
  const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}

// ---------- tokens do utilizador ----------
function effectiveLimit(user) { return TOKEN_LIMIT + (user.tokens_purchased || 0); }
function applyReset(user) {
  if (user.tokens_used >= effectiveLimit(user) && user.exhausted_at &&
      (Date.now() - user.exhausted_at) >= TOKEN_RESET_AFTER_MS) {
    return store.users.resetCycle(user.id);
  }
  return user;
}
function usageView(user) {
  const lim = effectiveLimit(user);
  const used = user.tokens_used || 0;
  return {
    used, limit: lim, purchased: user.tokens_purchased || 0,
    percent: lim ? Math.min(100, (used / lim) * 100) : 0,
    exhausted: used >= lim,
    exhaustedAt: user.exhausted_at || null,
    resetsAt: user.exhausted_at ? user.exhausted_at + TOKEN_RESET_AFTER_MS : null
  };
}
function issueSession(user) {
  const accessToken = auth.signJwt({ sub: user.id, email: user.email }, SECRET, ACCESS_TTL);
  const refreshToken = auth.newRefreshToken();
  store.sessions.create(user.id, auth.hashRefreshToken(refreshToken), Date.now() + REFRESH_TTL_MS);
  return {
    user: store.toPublicUser(user),
    usage: usageView(user),
    accessToken, refreshToken, expiresIn: ACCESS_TTL
  };
}
function requireUser(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  const payload = auth.verifyJwt(h.slice(7), SECRET);
  if (!payload || !payload.sub) return null;
  const user = store.users.byId(payload.sub);
  return user ? applyReset(user) : null;
}

function emailRequired() { return process.env.MIA_EMAIL_REQUIRED === '1'; }
function newToken() { return crypto.randomBytes(32).toString('hex'); }
function tokenHash(t) { return crypto.createHash('sha256').update(String(t)).digest('hex'); }
async function sendVerifyEmail(user) {
  const raw = newToken();
  store.users.setVerifyToken(user.id, tokenHash(raw), Date.now() + 24 * 3600 * 1000);
  const base = (process.env.MIA_PUBLIC_URL || '').replace(/\/+$/, '');
  const link = base ? base + '/auth/verify?token=' + raw : ('(servidor sem MIA_PUBLIC_URL) token=' + raw);
  const mail = await sendMail(user.email, 'Confirma o teu email na Mia',
    'Olá ' + (user.name || '') + ',\n\nConfirma o teu email na Mia (válido 24h):\n' + link + '\n\nSe não foste tu, ignora este email.\n— Mia');
  return { raw, mail };
}
async function sendResetEmail(user) {
  const raw = newToken();
  store.users.setResetToken(user.id, tokenHash(raw), Date.now() + 3600 * 1000);
  const base = (process.env.MIA_PUBLIC_URL || '').replace(/\/+$/, '');
  const link = base ? base + '/auth/reset?token=' + raw : ('(servidor sem MIA_PUBLIC_URL) token=' + raw);
  const mail = await sendMail(user.email, 'Repõe a tua senha da Mia',
    'Olá ' + (user.name || '') + ',\n\nPara repor a senha (válido 1h), abre:\n' + link + '\n\nSe não pediste isto, ignora — a tua senha fica igual.\n— Mia');
  return { raw, mail };
}

// ---------- rotas ----------
async function handleAuthRegister(req, res, body) {
  const rl = store.rateLimit.hit('reg:' + clientIp(req), 10, 3600 * 1000);
  if (!rl.allowed) return sendJson(req, res, 429, { error: 'Muitas tentativas. Tenta mais tarde.' });
  const name = String(body.name || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!name) return sendJson(req, res, 400, { error: 'Falta o nome.' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return sendJson(req, res, 400, { error: 'Email inválido.' });
  if (password.length < 6) return sendJson(req, res, 400, { error: 'A senha precisa de pelo menos 6 caracteres.' });
  if (store.users.byEmail(email)) return sendJson(req, res, 409, { error: 'Já existe uma conta com este email. Entra em vez de criar outra.' });
  const user = store.users.create({
    name, email, passwordHash: auth.hashPassword(password), provider: 'local'
  });
  store.audit.log(user.id, 'auth', 'user.register', email, clientIp(req));
  const v = await sendVerifyEmail(user);
  const session = issueSession(user);
  session.emailVerification = { required: emailRequired(), sent: !!(v.mail && v.mail.sent), via: v.mail && v.mail.via };
  return sendJson(req, res, 201, session);
}

async function handleAuthLogin(req, res, body) {
  const rl = store.rateLimit.hit('login:' + clientIp(req), 20, 600 * 1000);
  if (!rl.allowed) return sendJson(req, res, 429, { error: 'Muitas tentativas. Espera um pouco e tenta outra vez.' });
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const user = store.users.byEmail(email);
  if (!user || !user.password_hash || !auth.verifyPassword(password, user.password_hash)) {
    return sendJson(req, res, 401, { error: 'Email ou senha incorretos.' });
  }
  if (emailRequired() && !user.email_verified) {
    return sendJson(req, res, 403, { error: 'Confirma o teu email antes de entrar. Verifica a caixa de entrada (ou pede o reenvio).' });
  }
  store.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(Date.now(), user.id);
  return sendJson(req, res, 200, issueSession(applyReset(user)));
}

async function handleAuthGoogle(req, res, body) {
  if (!GOOGLE_CLIENT_ID) {
    return sendJson(req, res, 503, { error: 'Login com Google não configurado no servidor (falta GOOGLE_CLIENT_ID).' });
  }
  const credential = String(body.credential || '');
  if (!credential) return sendJson(req, res, 400, { error: 'Falta a credencial do Google.' });
  let g;
  try { g = await auth.verifyGoogleIdToken(credential, GOOGLE_CLIENT_ID); }
  catch (e) { return sendJson(req, res, 401, { error: 'Credencial do Google inválida (' + e.message + ').' }); }
  if (!g.emailVerified) return sendJson(req, res, 401, { error: 'Email do Google não verificado.' });
  let user = store.users.byGoogleSub(g.sub) || store.users.byEmail(g.email);
  if (!user) {
    user = store.users.create({ name: g.name, email: g.email, picture: g.picture, googleSub: g.sub, provider: 'google' });
  } else {
    const patch = {};
    if (!user.google_sub) patch.googleSub = g.sub;
    if (g.picture && g.picture !== user.picture) patch.picture = g.picture;
    if (g.name && !user.name) patch.name = g.name;
    // Email vindo do Google já verificado: marca como verificado (item 6/autoassist).
    if (g.emailVerified && !user.email_verified) patch.emailVerified = true;
    if (Object.keys(patch).length) user = store.users.updateProfile(user.id, patch);
  }
  store.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(Date.now(), user.id);
  return sendJson(req, res, 200, issueSession(applyReset(user)));
}

async function handleAuthVerify(req, res, body) {
  const token = String(body.token || '');
  if (!token) return sendJson(req, res, 400, { error: 'Falta o token.' });
  const user = store.users.consumeVerifyToken(tokenHash(token));
  if (!user) return sendJson(req, res, 400, { error: 'Link expirado ou inválido. Pede um novo nas Definições da conta.' });
  store.audit.log(user.id, 'auth', 'email.verified', user.email, clientIp(req));
  return sendJson(req, res, 200, { ok: true, user: store.toPublicUser(user) });
}
async function handleAuthResendVerify(req, res, body) {
  const user = requireUser(req);
  if (!user) return sendJson(req, res, 401, { error: 'Não autenticado.' });
  if (user.email_verified) return sendJson(req, res, 200, { ok: true, alreadyVerified: true });
  const v = await sendVerifyEmail(user);
  return sendJson(req, res, 200, { ok: true, sent: !!(v.mail && v.mail.sent), via: v.mail && v.mail.via });
}
async function handleAuthForgot(req, res, body) {
  const rl = store.rateLimit.hit('forgot:' + clientIp(req), 5, 3600 * 1000);
  if (!rl.allowed) return sendJson(req, res, 429, { error: 'Muitas tentativas. Tenta mais tarde.' });
  const email = String(body.email || '').trim().toLowerCase();
  // Resposta sempre igual (não revelar se o email existe).
  const generic = { ok: true, message: 'Se existir uma conta com esse email, enviámos as instruções.' };
  const user = email ? store.users.byEmail(email) : null;
  if (user && user.password_hash) {
    await sendResetEmail(user);
    store.audit.log(user.id, 'auth', 'password.reset.requested', email, clientIp(req));
  }
  return sendJson(req, res, 200, generic);
}
async function handleAuthReset(req, res, body) {
  const token = String(body.token || '');
  const password = String(body.password || '');
  if (!token) return sendJson(req, res, 400, { error: 'Falta o token.' });
  if (password.length < 6) return sendJson(req, res, 400, { error: 'A senha precisa de pelo menos 6 caracteres.' });
  const user = store.users.consumeResetToken(tokenHash(token), auth.hashPassword(password));
  if (!user) return sendJson(req, res, 400, { error: 'Link expirado ou inválido. Pede um novo em "Esqueci a senha".' });
  // Segurança: reset revoga todas as sessões antigas.
  store.sessions.revokeAllForUser(user.id);
  store.audit.log(user.id, 'auth', 'password.reset.done', user.email, clientIp(req));
  return sendJson(req, res, 200, issueSession(user));
}

async function handleAuthRefresh(req, res, body) {
  const token = String(body.refreshToken || '');
  if (!token) return sendJson(req, res, 400, { error: 'Falta o refresh token.' });
  const hash = auth.hashRefreshToken(token);
  const row = store.sessions.findByHash(hash);
  if (!row || row.revoked || row.expires_at < Date.now()) {
    return sendJson(req, res, 401, { error: 'Sessão expirada ou revogada. Entra outra vez.' });
  }
  store.sessions.revoke(hash); // rotação: cada refresh só serve uma vez
  store.sessions.touch(row.id);
  const user = store.users.byId(row.user_id);
  if (!user) return sendJson(req, res, 401, { error: 'Utilizador não encontrado.' });
  return sendJson(req, res, 200, issueSession(applyReset(user)));
}

function handleAuthLogout(req, res, body) {
  const token = String(body.refreshToken || '');
  if (token) store.sessions.revoke(auth.hashRefreshToken(token));
  return sendJson(req, res, 200, { ok: true });
}

async function handleMePatch(req, res, body) {
  const user = requireUser(req);
  if (!user) return sendJson(req, res, 401, { error: 'Não autenticado.' });
  const patch = {};
  if (body.name !== undefined) {
    const name = String(body.name || '').trim();
    if (!name || name.length > 80) return sendJson(req, res, 400, { error: 'Nome inválido.' });
    patch.name = name;
  }
  if (body.picture !== undefined) {
    const pic = String(body.picture || '');
    // Aceita URL https (foto do Google/email) ou data URL de imagem do upload.
    const isHttps = /^https:\/\//i.test(pic);
    const isDataImage = /^data:image\/(png|jpe?g|webp);base64,/i.test(pic);
    if (pic && !isHttps && !isDataImage) return sendJson(req, res, 400, { error: 'Foto inválida (envia uma imagem ou usa uma foto do Google).' });
    if (pic.length > 200000) return sendJson(req, res, 400, { error: 'Foto demasiado grande.' });
    patch.picture = pic;
  }
  const updated = Object.keys(patch).length ? store.users.updateProfile(user.id, patch) : user;
  store.audit.log(user.id, 'account', 'profile.update', Object.keys(patch).join(','), clientIp(req));
  return sendJson(req, res, 200, { user: store.toPublicUser(updated), usage: usageView(updated) });
}
async function handleMePassword(req, res, body) {
  const user = requireUser(req);
  if (!user) return sendJson(req, res, 401, { error: 'Não autenticado.' });
  if (!user.password_hash) return sendJson(req, res, 400, { error: 'Esta conta entrou com Google; não tem senha local.' });
  const current = String(body.currentPassword || '');
  const next = String(body.newPassword || '');
  if (!auth.verifyPassword(current, user.password_hash)) return sendJson(req, res, 401, { error: 'Senha atual incorreta.' });
  if (next.length < 6) return sendJson(req, res, 400, { error: 'A nova senha precisa de pelo menos 6 caracteres.' });
  store.users.updateProfile(user.id, { passwordHash: auth.hashPassword(next) });
  store.sessions.revokeAllForUser(user.id); // as outras sessões caem; esta volta a entrar
  store.audit.log(user.id, 'account', 'password.change', user.email, clientIp(req));
  return sendJson(req, res, 200, issueSession(store.users.byId(user.id)));
}
async function handleMeSessionsRevokeAll(req, res) {
  const user = requireUser(req);
  if (!user) return sendJson(req, res, 401, { error: 'Não autenticado.' });
  store.sessions.revokeAllForUser(user.id);
  store.audit.log(user.id, 'account', 'sessions.revokeAll', user.email, clientIp(req));
  return sendJson(req, res, 200, { ok: true });
}
async function handleMeDelete(req, res, body) {
  const user = requireUser(req);
  if (!user) return sendJson(req, res, 401, { error: 'Não autenticado.' });
  if (String(body.confirm || '') !== 'APAGAR') {
    return sendJson(req, res, 400, { error: 'Confirma com confirm="APAGAR" para apagar a conta.' });
  }
  // Contas com senha local exigem a senha atual.
  if (user.password_hash && String(body.password || '')) {
    if (!auth.verifyPassword(String(body.password), user.password_hash)) {
      return sendJson(req, res, 401, { error: 'Senha incorreta.' });
    }
  } else if (user.password_hash && !body.password) {
    return sendJson(req, res, 400, { error: 'Indica a tua senha para apagar a conta.' });
  }
  store.audit.log(user.id, 'account', 'user.delete', user.email, clientIp(req));
  store.users.deleteById(user.id); // CASCADE apaga sessões, compras e uso
  return sendJson(req, res, 200, { ok: true, deleted: true });
}

function requireAdmin(req) {
  const user = requireUser(req);
  if (!user) return null;
  if (user.role !== 'admin') return null;
  return user;
}
async function handleAdminUsers(req, res, url) {
  const admin = requireAdmin(req);
  if (!admin) return sendJson(req, res, admin === null && !requireUser(req) ? 401 : 403, { error: 'Só administradores.' });
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
  const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
  const { total, rows } = store.users.listAdmin(limit, offset);
  return sendJson(req, res, 200, { total, users: rows.map((u) => Object.assign({}, u, { email_verified: !!u.email_verified })) });
}
async function handleAdminMetrics(req, res) {
  const admin = requireAdmin(req);
  if (!admin) return sendJson(req, res, 403, { error: 'Só administradores.' });
  const totals = store.db.prepare('SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM purchases) AS purchases, (SELECT COALESCE(SUM(total_tokens),0) FROM ai_requests) AS ai_tokens, (SELECT COUNT(*) FROM ai_requests) AS ai_requests').get();
  return sendJson(req, res, 200, { totals, metrics: metrics.snapshot(), audit: store.audit.recent(20) });
}

function handleMe(req, res) {
  const user = requireUser(req);
  if (!user) return sendJson(req, res, 401, { error: 'Não autenticado.' });
  return sendJson(req, res, 200, { user: store.toPublicUser(user), usage: usageView(user) });
}

function handleUsage(req, res, body) {
  const user = requireUser(req);
  if (!user) return sendJson(req, res, 401, { error: 'Não autenticado.' });
  const total = Math.max(0, Math.floor(Number(body.total) || 0));
  if (!total) return sendJson(req, res, 200, { user: store.toPublicUser(user), usage: usageView(user) });
  const updated = store.users.addUsage(user.id, total, String(body.source || 'api').slice(0, 32));
  const lim = effectiveLimit(updated);
  if (updated.tokens_used >= lim && !updated.exhausted_at) {
    store.users.setExhaustedAt(user.id, Date.now());
    const fresh = store.users.byId(user.id);
    return sendJson(req, res, 200, { user: store.toPublicUser(fresh), usage: usageView(fresh) });
  }
  return sendJson(req, res, 200, { user: store.toPublicUser(updated), usage: usageView(updated) });
}

function handlePurchase(req, res, body) {
  const user = requireUser(req);
  if (!user) return sendJson(req, res, 401, { error: 'Não autenticado.' });
  const pack = TOKEN_PACKS.find((p) => p.id === String(body.packId || ''));
  if (!pack) return sendJson(req, res, 400, { error: 'Pack desconhecido.' });
  // Mock de pagamento: só credita após confirmação externa real (webhook do
  // provedor, ex.: Stripe). Enquanto não há provedor ligado, este endpoint
  // existe para o fluxo completo e regista a compra como 'manual' apenas
  // quando MIA_ALLOW_MANUAL_PURCHASES=1 (dev/admin). Sem isso, recusa.
  if (process.env.MIA_ALLOW_MANUAL_PURCHASES !== '1') {
    return sendJson(req, res, 503, { error: 'Pagamentos ainda não ligados. Liga um provedor (webhook) ou ativa MIA_ALLOW_MANUAL_PURCHASES em dev.' });
  }
  store.purchases.add(user.id, pack.id, pack.tokens, 'manual', String(body.externalRef || '').slice(0, 128) || null);
  const updated = store.users.addTokens(user.id, pack.tokens);
  return sendJson(req, res, 200, { user: store.toPublicUser(updated), usage: usageView(updated), pack });
}

/* POST /ai/chat — proxy da IA (a chave vive só aqui). */
async function handleAiChat(req, res, body) {
  if (!aiProxy.aiConfigured()) {
    return sendJson(req, res, 503, { error: 'IA ainda não configurada no servidor (MIA_AI_ENDPOINT/MIA_AI_MODEL).' });
  }
  const user = requireUser(req);
  if (!user) return sendJson(req, res, 401, { error: 'Não autenticado.' });
  const rl = store.rateLimit.hit('ai:' + user.id, 30, 60 * 1000);
  if (!rl.allowed) return sendJson(req, res, 429, { error: 'Muitas mensagens por minuto. Espera um pouco.' });
  const fresh = applyReset(user);
  const lim = effectiveLimit(fresh);
  if ((fresh.tokens_used || 0) >= lim) {
    return sendJson(req, res, 402, { error: 'Limite de tokens atingido. Compra tokens para continuar.', usage: usageView(fresh) });
  }
  const messages = Array.isArray(body.messages) ? body.messages : null;
  if (!messages || !messages.length) return sendJson(req, res, 400, { error: 'messages em falta.' });
  // Fase 2: annuncia as tools activas no system prompt (senao o modelo
  // responde "nao consigo abrir sites" mesmo com tools declaradas).
  const announcedNames = aiProxy.toolsForScopes(body.tools && body.tools.scopes);
  if (announcedNames.length) {
    const hint = '\n\nTens ferramentas disponíveis NESTE aparelho, que o utilizador já autorizou: ' +
      announcedNames.map((n) => {
        const def = aiProxy.TOOL_CATALOG[n];
        return n + ' (' + def.description + ')';
      }).join('; ') +
      '. Quando o utilizador pede para abrir um site/app ou partilhar algo, USA a função correspondente em vez de dizeres que não consegues. Não inventes outras ferramentas.';
    if (messages[0] && messages[0].role === 'system' && typeof messages[0].content === 'string') {
      messages[0] = Object.assign({}, messages[0], { content: messages[0].content + hint });
    } else {
      messages.unshift({ role: 'system', content: hint.trim() });
    }
  }
  const inputEstimate = aiProxy.estimateMessagesTokens(messages);

  const ac = new AbortController();
  const onAbort = () => { try { ac.abort(); } catch (e) {} };
  req.on('close', onAbort);

  // Fase 2: o cliente declara os âmbitos activos; só essas tools são anunciadas.
  const announcedTools = aiProxy.openAiToolsForScopes(body.tools && body.tools.scopes);

  let upstream;
  try {
    upstream = await aiProxy.callUpstream(
      { messages, temperature: body.temperature, tools: announcedTools.length ? announcedTools : null },
      ac.signal
    );
  } catch (e) {
    req.off('close', onAbort);
    if (e && e.name === 'AbortError') return;
    logger.error('ai upstream falhou', { userId: user.id, error: String(e && e.message || e) });
    return sendJson(req, res, 502, { error: 'Não consegui ligar à IA (servidor).' });
  }

  if (!upstream.ok) {
    try { await upstream.body && upstream.body.cancel(); } catch (e) {}
    req.off('close', onAbort);
    return sendJson(req, res, 502, { error: 'O provedor de IA respondeu HTTP ' + upstream.status + '.' });
  }

  const ctype = (upstream.headers.get('content-type') || '').toLowerCase();
  harden.applySecurityHeaders(res);
  if (ctype.indexOf('application/json') !== -1 || !upstream.body) {
    const data = await upstream.json().catch(() => null);
    req.off('close', onAbort);
    const usage = aiProxy.usageFromData(data);
    const reply = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    const total = usage ? usage.total : inputEstimate + aiProxy.estimateTokens(reply || '');
    const updated = store.users.recordAiUsage(user.id, aiProxy.aiConfig().model, usage ? usage.prompt : inputEstimate, usage ? usage.completion : aiProxy.estimateTokens(reply || ''), total);
    if (updated.tokens_used >= effectiveLimit(updated) && !updated.exhausted_at) store.users.setExhaustedAt(user.id, Date.now());
    store.audit.log(user.id, 'ai-proxy', 'ai.request', 'model=' + aiProxy.aiConfig().model + ' total=' + total + (usage ? '' : ' (estimado)'), clientIp(req));
    const outUser = store.users.byId(user.id);
    return sendJson(req, res, 200, { data, usage: usageView(outUser) });
  }

  // Streaming SSE: repassa bytes e observa usage/texto em paralelo.
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': pickOrigin(req),
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Vary': 'Origin',
    'X-Mia-Usage-Url': '/me'
  });
  let seenUsage = null;
  let fullText = '';
  let streamToolCalls = []; // tool calls montados dos deltas (Fase 2)
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const text = decoder.decode(chunk.value, { stream: true });
      buffer += text;
      res.write(Buffer.from(text, 'utf8'));
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line || line.indexOf('data:') !== 0) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const json = JSON.parse(payload);
          if (!seenUsage) seenUsage = aiProxy.usageFromData(json);
          const ch = json && json.choices && json.choices[0];
          const delta = ch && ch.delta && ch.delta.content;
          if (typeof delta === 'string') fullText += delta;
          // Fase 2: montar tool calls dos deltas (sem os repassar como texto)
          const tcs = (ch && ch.delta && ch.delta.tool_calls) || [];
          tcs.forEach((tc) => {
            const i = (typeof tc.index === 'number') ? tc.index : streamToolCalls.length;
            if (!streamToolCalls[i]) streamToolCalls[i] = { id: tc.id || '', name: '', args: '' };
            if (tc.id) streamToolCalls[i].id = tc.id;
            if (tc.function) {
              if (tc.function.name) streamToolCalls[i].name += tc.function.name;
              if (typeof tc.function.arguments === 'string') streamToolCalls[i].args += tc.function.arguments;
            }
          });
        } catch (e) {}
      }
    }
  } catch (e) {
    if (e && e.name !== 'AbortError') logger.warn('ai stream interrompido', { userId: user.id, error: String(e && e.message || e) });
  } finally {
    try { reader.releaseLock(); } catch (e) {}
    req.off('close', onAbort);
  }
  const total = seenUsage ? seenUsage.total : inputEstimate + aiProxy.estimateTokens(fullText);
  const updated = store.users.recordAiUsage(
    user.id, aiProxy.aiConfig().model,
    seenUsage ? seenUsage.prompt : inputEstimate,
    seenUsage ? seenUsage.completion : aiProxy.estimateTokens(fullText),
    total
  );
  if (updated.tokens_used >= effectiveLimit(updated) && !updated.exhausted_at) store.users.setExhaustedAt(user.id, Date.now());
  store.audit.log(user.id, 'ai-proxy', 'ai.request', 'model=' + aiProxy.aiConfig().model + ' total=' + total + (seenUsage ? '' : ' (estimado)'), clientIp(req));
  // Fase 2: se o provedor propôs tool calls, entrega-os ao cliente como
  // evento próprio (o cliente confirma e executa; o servidor nunca executa).
  try {
    const calls = streamToolCalls.filter((c) => c && c.name).map((c) => {
      let args = {};
      try { args = JSON.parse(c.args || '{}'); } catch (e) { args = {}; }
      return { id: c.id, name: c.name, arguments: args };
    });
    if (calls.length) {
      res.write('data: ' + JSON.stringify({ miaToolCalls: calls }) + '\n\n');
      calls.forEach((c) => store.audit.log(user.id, 'ai-proxy', 'ai.tool.proposed', c.name, clientIp(req)));
    }
  } catch (e) {}
  try { res.end(); } catch (e) {}
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = req.method + ' ' + url.pathname;
  const ip = harden.clientIp(req, CFG.trustProxy);
  const globalRl = store.rateLimit.hit('global:' + ip, CFG.globalLimitPerMin, 60 * 1000);
  metrics.recordRequest(route, globalRl.allowed ? 200 : 429);
  try {
    if (!globalRl.allowed) {
      return sendJson(req, res, 429, { error: 'Muitas pedidos. Tenta de novo dentro de um minuto.' });
    }
    if (req.method === 'OPTIONS') {
      harden.applySecurityHeaders(res);
      res.writeHead(204, {
        'Access-Control-Allow-Origin': pickOrigin(req),
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Vary': 'Origin'
      });
      return res.end();
    }
    if (route === 'GET /healthz') {
      let dbSizeKb = null;
      try { dbSizeKb = Math.round((fs.statSync(store.DB_PATH).size || 0) / 1024); } catch (e) {}
      const disk = observability.diskUsage(store.DB_PATH);
      const diskCheck = await observability.diskAlertCheck(store.DB_PATH);
      return sendJson(req, res, 200, {
        ok: true, service: 'mia-server', google: !!GOOGLE_CLIENT_ID, ai: aiProxy.aiConfigured(),
        mail: mailConfigured(),
        schemaVersion: store.SCHEMA_VERSION, production: CFG.production,
        dbSizeKb, disk, diskAlerting: diskCheck.alerting,
        metrics: metrics.snapshot()
      });
    }
    if (route === 'GET /me') return handleMe(req, res);
    if (route === 'GET /admin/users') return handleAdminUsers(req, res, url);
    if (route === 'GET /admin/metrics') return handleAdminMetrics(req, res);
    if (req.method !== 'POST' && req.method !== 'PATCH' && req.method !== 'DELETE') return sendJson(req, res, 404, { error: 'Não encontrado.' });
    const body = await readBody(req);
    if (route === 'POST /auth/register') return handleAuthRegister(req, res, body);
    if (route === 'POST /auth/login') return handleAuthLogin(req, res, body);
    if (route === 'POST /auth/google') return handleAuthGoogle(req, res, body);
    if (route === 'POST /auth/refresh') return handleAuthRefresh(req, res, body);
    if (route === 'POST /auth/logout') return handleAuthLogout(req, res, body);
    if (route === 'POST /auth/verify') return handleAuthVerify(req, res, body);
    if (route === 'POST /auth/resend-verify') return handleAuthResendVerify(req, res, body);
    if (route === 'POST /auth/forgot') return handleAuthForgot(req, res, body);
    if (route === 'POST /auth/reset') return handleAuthReset(req, res, body);
    if (route === 'POST /tokens/usage') return handleUsage(req, res, body);
    if (route === 'POST /tokens/purchase') return handlePurchase(req, res, body);
    if (route === 'POST /ai/chat') return handleAiChat(req, res, body);
    if (route === 'PATCH /me') return handleMePatch(req, res, body);
    if (route === 'POST /me/password') return handleMePassword(req, res, body);
    if (route === 'POST /me/sessions/revoke-all') return handleMeSessionsRevokeAll(req, res, body);
    if (route === 'DELETE /me') return handleMeDelete(req, res, body);
    return sendJson(req, res, 404, { error: 'Não encontrado.' });
  } catch (e) {
    if (e && e.message === 'body-too-large') return sendJson(req, res, 413, { error: 'Pedido demasiado grande.' });
    if (e && e.message === 'bad-json') return sendJson(req, res, 400, { error: 'JSON inválido.' });
    logger.error('erro interno', { route, error: String(e && e.message || e) });
    return sendJson(req, res, 500, { error: 'Erro interno do servidor.' });
  }
});

server.requestTimeout = CFG.requestTimeoutMs;
server.headersTimeout = CFG.requestTimeoutMs;

store.sessions.purgeExpired();
server.listen(PORT, HOST, () => {
  logger.info('servidor a correr', { host: HOST, port: PORT, db: store.DB_PATH, origins: ALLOWED_ORIGINS.join(', '), google: !!GOOGLE_CLIENT_ID, schemaVersion: store.SCHEMA_VERSION });
});
