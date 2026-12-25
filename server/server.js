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
const { logger, metrics } = require('./logger');

const CFG = harden.resolveConfig();
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
if (!CFG.jwtSecret) {
  logger.warn('MIA_JWT_SECRET não definido — segredo temporário de dev (tokens invalidam ao reiniciar). Define MIA_JWT_SECRET em produção.');
}
const SECRET = CFG.jwtSecret || crypto.randomBytes(32).toString('hex');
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

// ---------- rotas ----------
async function handleAuthRegister(req, res, body) {
  const rl = store.rateLimit.hit('reg:' + clientIp(req), 10, 3600 * 1000);
  if (!rl.allowed) return sendJson(req, res, 429, { error: 'Muitas tentativas. Tenta mais tarde.' });
  const name = String(body.name || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!name) return sendJson(req, res, 400, { error: 'Falta o nome.' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return sendJson(req, res, 400, { error: 'Email inválido.' });
  if (password.length < 6) return sendJson(req, res, 400, { error: 'A palavra-passe precisa de pelo menos 6 caracteres.' });
  if (store.users.byEmail(email)) return sendJson(req, res, 409, { error: 'Já existe uma conta com este email. Entra em vez de criar outra.' });
  const user = store.users.create({
    name, email, passwordHash: auth.hashPassword(password), provider: 'local'
  });
  return sendJson(req, res, 201, issueSession(user));
}

async function handleAuthLogin(req, res, body) {
  const rl = store.rateLimit.hit('login:' + clientIp(req), 20, 600 * 1000);
  if (!rl.allowed) return sendJson(req, res, 429, { error: 'Muitas tentativas. Espera um pouco e tenta outra vez.' });
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const user = store.users.byEmail(email);
  if (!user || !user.password_hash || !auth.verifyPassword(password, user.password_hash)) {
    return sendJson(req, res, 401, { error: 'Email ou palavra-passe incorretos.' });
  }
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
    if (Object.keys(patch).length) user = store.users.updateProfile(user.id, patch);
  }
  return sendJson(req, res, 200, issueSession(applyReset(user)));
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
      let disk = null;
      try { disk = Math.round((fs.statSync(store.DB_PATH).size || 0) / 1024); } catch (e) {}
      return sendJson(req, res, 200, {
        ok: true, service: 'mia-server', google: !!GOOGLE_CLIENT_ID,
        schemaVersion: store.SCHEMA_VERSION, production: CFG.production,
        dbSizeKb: disk, metrics: metrics.snapshot()
      });
    }
    if (route === 'GET /me') return handleMe(req, res);
    if (req.method !== 'POST') return sendJson(req, res, 404, { error: 'Não encontrado.' });
    const body = await readBody(req);
    if (route === 'POST /auth/register') return handleAuthRegister(req, res, body);
    if (route === 'POST /auth/login') return handleAuthLogin(req, res, body);
    if (route === 'POST /auth/google') return handleAuthGoogle(req, res, body);
    if (route === 'POST /auth/refresh') return handleAuthRefresh(req, res, body);
    if (route === 'POST /auth/logout') return handleAuthLogout(req, res, body);
    if (route === 'POST /tokens/usage') return handleUsage(req, res, body);
    if (route === 'POST /tokens/purchase') return handlePurchase(req, res, body);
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
