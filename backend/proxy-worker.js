/**
 * Proxy Fase 2 da Mia — Cloudflare Worker (grátis no plano free).
 *
 * Guarda a chave do provedor no servidor (secret), aplica teto diário por IP
 * e repassa pedidos OpenAI-compatíveis (incl. streaming SSE) para o upstream.
 * O cliente usa preset "proxy" e NUNCA envia a chave.
 *
 * Deploy (uma vez):
 *   npm i -g wrangler && wrangler login
 *   wrangler secret put MIA_UPSTREAM_KEY   # chave Gemini/Groq/OpenRouter
 *   wrangler secret put MIA_ALLOWED_ORIGINS # ex.: https://teu-dominio (opcional)
 *   wrangler deploy
 * Depois, na Mia: Definições → provedor "Proxy próprio" → cola a URL
 * https://<worker>/v1/chat/completions
 *
 * Limites (teto 0 €): MAX_PER_DAY requests/dia/IP (predefinido 60).
 * Sem KV/DO: contagem em memória do isolate (aproximada, suficiente p/ uso pessoal).
 * Para uso partilhado a sério, migrar contagem para KV/Durable Object.
 */
const UPSTREAM = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const UPSTREAM_MODEL = 'gemini-2.5-flash-lite';
const MAX_PER_DAY = 60;
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB (texto; foto comprimida cabe, mas aperta)
const counts = new Map(); // ip -> {day, n}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}
function allowedOrigin(req, env) {
  const origin = req.headers.get('Origin') || '*';
  const allow = (env.MIA_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!allow.length) return '*';
  return allow.includes(origin) ? origin : allow[0];
}
function cors(res, origin) {
  res.headers.set('Access-Control-Allow-Origin', origin);
  res.headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.headers.set('Vary', 'Origin');
  return res;
}
function jsonError(status, msg, origin) {
  return cors(new Response(JSON.stringify({ error: { message: msg, status } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }), origin);
}

export default {
  async fetch(request, env) {
    const origin = allowedOrigin(request, env);
    if (request.method === 'OPTIONS') {
      return cors(new Response(null, { status: 204 }), origin);
    }
    const url = new URL(request.url);
    if (url.pathname !== '/v1/chat/completions' && url.pathname !== '/') {
      return jsonError(404, 'not found', origin);
    }
    if (request.method !== 'POST') return jsonError(405, 'method not allowed', origin);
    if (!env.MIA_UPSTREAM_KEY) return jsonError(500, 'proxy sem chave configurada (MIA_UPSTREAM_KEY)', origin);

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const day = todayKey();
    const rec = counts.get(ip);
    if (rec && rec.day === day && rec.n >= MAX_PER_DAY) {
      return jsonError(429, 'limite diário do proxy atingido (' + MAX_PER_DAY + '/dia). Tenta amanhã ou usa comandos locais.', origin);
    }
    counts.set(ip, { day, n: (rec && rec.day === day ? rec.n : 0) + 1 });

    const len = Number(request.headers.get('content-length') || 0);
    if (len > MAX_BODY_BYTES) return jsonError(413, 'pedido demasiado grande', origin);

    let body;
    try { body = await request.clone().json(); } catch { return jsonError(400, 'JSON inválido', origin); }
    if (!Array.isArray(body.messages) || !body.messages.length) return jsonError(400, 'messages em falta', origin);
    body.model = body.model && body.model !== 'mia-proxy' ? body.model : UPSTREAM_MODEL;
    if (body.stream !== true) body.stream = true;

    const upstreamRes = await fetch(UPSTREAM, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + env.MIA_UPSTREAM_KEY,
      },
      body: JSON.stringify(body),
    });
    const out = new Response(upstreamRes.body, {
      status: upstreamRes.status,
      headers: {
        'Content-Type': upstreamRes.headers.get('content-type') || 'text/event-stream',
        'Cache-Control': 'no-cache',
      },
    });
    return cors(out, origin);
  },
};
