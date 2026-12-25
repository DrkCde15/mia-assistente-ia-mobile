/* Mia Server — autenticação: senhas (scrypt), JWT de acesso (HS256),
   refresh tokens opacos com rotação, e verificação de ID tokens Google. */
'use strict';
const crypto = require('crypto');

// ---------- Senhas: scrypt com salt aleatório ----------
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');
}
function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(String(password), salt, expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch (e) { return false; }
}

// ---------- JWT HS256 (sem dependências) ----------
function b64url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}
function signJwt(payload, secret, ttlSeconds) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const nowSec = Math.floor(Date.now() / 1000);
  const body = b64url(JSON.stringify(Object.assign({}, payload, { iat: nowSec, exp: nowSec + ttlSeconds })));
  const data = header + '.' + body;
  const sig = b64url(crypto.createHmac('sha256', secret).update(data).digest());
  return data + '.' + sig;
}
function verifyJwt(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const data = parts[0] + '.' + parts[1];
  const expected = crypto.createHmac('sha256', secret).update(data).digest();
  let actual;
  try { actual = b64urlDecode(parts[2]); } catch (e) { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch (e) { return null; }
}

// ---------- Refresh tokens opacos (hash guardado na BD) ----------
function newRefreshToken() {
  return crypto.randomBytes(32).toString('hex');
}
function hashRefreshToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// ---------- Google ID token ----------
async function fetchGoogleKeys() {
  const res = await fetch('https://www.googleapis.com/oauth2/v3/certs', {
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new Error('google certs HTTP ' + res.status);
  const data = await res.json();
  return (data && data.keys) || [];
}
function verifyGoogleIdToken(token, clientId) {
  return fetchGoogleKeys().then((keys) => {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) throw new Error('token inválido');
    let header;
    try { header = JSON.parse(b64urlDecode(parts[0]).toString('utf8')); } catch (e) { throw new Error('header inválido'); }
    const key = keys.find((k) => k.kid === header.kid && k.alg === 'RS256');
    if (!key) throw new Error('chave Google não encontrada');
    const ok = crypto.verify(
      'RSA-SHA256',
      Buffer.from(parts[0] + '.' + parts[1]),
      { key: crypto.createPublicKey({ key, format: 'jwk' }), padding: crypto.constants.RSA_PKCS1_PADDING },
      b64urlDecode(parts[2])
    );
    if (!ok) throw new Error('assinatura inválida');
    let payload;
    try { payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8')); } catch (e) { throw new Error('payload inválido'); }
    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp < nowSec) throw new Error('token expirado');
    if (payload.aud !== clientId) throw new Error('audiência inválida');
    if (payload.iss !== 'accounts.google.com' && payload.iss !== 'https://accounts.google.com') throw new Error('emissor inválido');
    if (!payload.email) throw new Error('sem email');
    return {
      sub: payload.sub, email: payload.email,
      name: payload.name || '', picture: payload.picture || '',
      emailVerified: payload.email_verified === true || payload.email_verified === 'true'
    };
  });
}

module.exports = {
  hashPassword, verifyPassword,
  signJwt, verifyJwt,
  newRefreshToken, hashRefreshToken,
  verifyGoogleIdToken
};
