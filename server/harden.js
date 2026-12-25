/* Mia Server — endurecimento HTTP delegável (etapa 7):
   - Origens CORS reais por omissão (sem '*' em produção)
   - MIC_JWT_SECRET obrigatório quando NODE_ENV=production
   - Headers de segurança (equivalente mínimo a helmet, sem dependências)
   - Timeout de pedido e limite global por IP (além dos limites por rota)
   - Recusa de X-Forwarded-For falso quando MIME_TRUST_PROXY não está ligado */
'use strict';

function isProduction() {
  return process.env.NODE_ENV === 'production';
}

function resolveConfig() {
  const jwtSecret = process.env.MIA_JWT_SECRET || '';
  if (isProduction() && !jwtSecret) {
    console.error('[mia-server] FATAL: MIA_JWT_SECRET é obrigatório em produção (NODE_ENV=production).');
    process.exit(1);
  }
  let origins = (process.env.MIA_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!origins.length) {
    if (isProduction()) {
      console.error('[mia-server] FATAL: MIA_ALLOWED_ORIGINS é obrigatório em produção (sem "*" por omissão).');
      process.exit(1);
    }
    origins = ['*']; // dev local
  }
  if (isProduction() && origins.includes('*')) {
    console.error('[mia-server] FATAL: "*" não é permitido em MIA_ALLOWED_ORIGINS em produção.');
    process.exit(1);
  }
  return {
    production: isProduction(),
    jwtSecret,
    origins,
    trustProxy: process.env.MIA_TRUST_PROXY === '1',
    requestTimeoutMs: Math.max(1000, Number(process.env.MIA_REQUEST_TIMEOUT_MS || 30000)),
    globalLimitPerMin: Math.max(10, Number(process.env.MIA_GLOBAL_LIMIT_PER_MIN || 300))
  };
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
};

function applySecurityHeaders(res) {
  for (const k of Object.keys(SECURITY_HEADERS)) {
    if (!res.getHeader(k)) res.setHeader(k, SECURITY_HEADERS[k]);
  }
}

function clientIp(req, trustProxy) {
  if (trustProxy) {
    const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress || 'unknown';
}

module.exports = { resolveConfig, applySecurityHeaders, clientIp, SECURITY_HEADERS };
