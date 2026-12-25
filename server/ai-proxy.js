/* Mia Server — Proxy da IA (etapa 2).
   A chave e o endpoint vivem SÓ no servidor (MIA_AI_ENDPOINT/MODEL/API_KEY).
   O cliente pede POST /ai/chat com a sua sessão; o servidor:
     1) exige utilizador autenticado e saldo de tokens (bloqueia aos 100%);
     2) chama o provedor OpenAI-compatível (streaming SSE repassado);
     3) pede stream_options.include_usage ao provedor e, no fim do stream,
        regista o usage REAL na BD (ai_requests + users.tokens_used);
     4) se o provedor não devolver usage, estima pelo texto (assinalado).
   Nunca confia num total enviado pelo cliente. */
'use strict';

function aiConfig() {
  return {
    endpoint: process.env.MIA_AI_ENDPOINT || '',
    model: process.env.MIA_AI_MODEL || '',
    apiKey: process.env.MIA_AI_API_KEY || ''
  };
}

function aiConfigured() {
  const c = aiConfig();
  return !!(c.endpoint && c.model);
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(String(text).length / 4));
}
function estimateMessagesTokens(messages) {
  let total = 0;
  (messages || []).forEach((m) => {
    if (typeof m.content === 'string') total += estimateTokens(m.content);
    else if (Array.isArray(m.content)) {
      m.content.forEach((part) => { if (part && part.type === 'text') total += estimateTokens(part.text); });
    }
  });
  return total;
}
function usageFromData(data) {
  if (!data) return null;
  let u = data.usage || null;
  if (!u && data.choices && data.choices[0]) u = data.choices[0].usage || null;
  if (!u) return null;
  const prompt = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : 0;
  const completion = typeof u.completion_tokens === 'number' ? u.completion_tokens : 0;
  const total = typeof u.total_tokens === 'number' ? u.total_tokens : prompt + completion;
  if (!total && !prompt && !completion) return null;
  return { prompt, completion, total };
}

/* Chama o provedor. Devolve {status, contentType, bodyStream, collectUsage}
   onde collectUsage() resolve quando o stream termina com o usage visto.
   onDeltaText (opcional) recebe o texto acumulado (para estimativa final). */
/* Catálogo de tools anunciáveis (Fase 2). Só entram aqui tools executáveis
   NO CLIENTE com confirmação; o servidor nunca as executa. */
const TOOL_CATALOG = {
  open_url: {
    scope: 'apps.open',
    description: 'Abrir um URL/app externo (YouTube, Maps, pesquisa). Requer confirmação do utilizador.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL https completa' },
        label: { type: 'string', description: 'Texto curto do que abrir' }
      },
      required: ['url']
    }
  },
  share_text: {
    scope: 'share.text',
    description: 'Partilhar um texto curto pela folha de partilha do sistema. Requer confirmação.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Texto a partilhar' },
        title: { type: 'string', description: 'Título opcional da partilha' }
      },
      required: ['text']
    }
  },
  list_today_events: {
    scope: 'calendar.read',
    description: 'Ler os eventos de HOJE do calendário do utilizador (só títulos, horas e local) na app Android. Requer confirmação.',
    parameters: { type: 'object', properties: {}, required: [] }
  }
};
function toolsForScopes(scopes) {
  const wanted = new Set(Array.isArray(scopes) ? scopes.filter((s) => typeof s === 'string') : []);
  return Object.keys(TOOL_CATALOG).filter((name) => wanted.has(TOOL_CATALOG[name].scope));
}
function openAiToolsForScopes(scopes) {
  return toolsForScopes(scopes).map((name) => ({
    type: 'function',
    function: {
      name,
      description: TOOL_CATALOG[name].description,
      parameters: TOOL_CATALOG[name].parameters
    }
  }));
}

async function callUpstream(body, signal) {
  const cfg = aiConfig();
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
  const payload = {
    model: cfg.model,
    temperature: (typeof body.temperature === 'number') ? body.temperature : 0.7,
    stream: true,
    stream_options: { include_usage: true },
    messages: body.messages
  };
  const toolDefs = body.tools && body.tools.length ? body.tools : null;
  if (toolDefs) {
    payload.tools = toolDefs;
    payload.tool_choice = 'auto';
  }
  const res = await fetch(cfg.endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal
  });
  return res;
}

module.exports = {
  aiConfig, aiConfigured, estimateTokens, estimateMessagesTokens, usageFromData, callUpstream,
  TOOL_CATALOG, toolsForScopes, openAiToolsForScopes
};
