/* API personalizada da Mia + serviços externos gratuitos.
   Sem DOM. A API que alimenta a IA para todos os utilizadores configura-se
   SÓ aqui (CUSTOM_API): endpoint OpenAI-compatível e modelo. A chave deve
   viver no servidor (proxy próprio, ver backend/) — o cliente não guarda
   nenhuma chave por omissão. Configurações antigas gravadas neste aparelho
   (chave/URL de proxy das versões anteriores) continuam a ter precedência
   para não partir quem já as tinha. */
(function (global) {
  'use strict';

  var PRESETS = {
    gemini: {
      id: 'gemini', label: 'Google Gemini (grátis)', endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      model: 'gemini-2.5-flash-lite', note: 'Chave gratuita: Google AI Studio (aistudio.google.com).'
    },
    groq: {
      id: 'groq', label: 'Groq (grátis)', endpoint: 'https://api.groq.com/openai/v1/chat/completions',
      model: 'openai/gpt-oss-20b', note: 'Chave gratuita: console.groq.com.'
    },
    openrouter: {
      id: 'openrouter', label: 'OpenRouter :free (grátis)', endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      model: 'openai/gpt-oss-20b:free', note: 'Variantes :free; teto típico 50 req/dia a 0 €.'
    },
    openai: {
      id: 'openai', label: 'OpenAI (pago, opcional)', endpoint: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o-mini', note: 'Fora do teto de 0 €: só entra com a tua chave paga.'
    },
    proxy: {
      id: 'proxy', label: 'Proxy próprio (Fase 2)', endpoint: '', model: '',
      note: 'Endpoint do teu backend (ver backend/). Sem chave no cliente.'
    },
    custom: {
      id: 'custom', label: 'Personalizado (endpoint OpenAI-compatível)', endpoint: '', model: '',
      note: 'Cola endpoint e modelo no Avançado.'
    }
  };

  // ---- API personalizada (a que alimenta a Mia para todos) ---------------
  // COLOCAR AQUI o endpoint/modelo da tua API. Ex.:
  //   endpoint: 'https://a-tua-api/v1/chat/completions', model: 'o-modelo'
  // apiKey: deixar '' quando a chave vive no servidor/proxy (recomendado).
  var CUSTOM_API = {
    endpoint: '',
    model: '',
    apiKey: ''
  };

  // Google Sign-In (opcional): colar o Client ID OAuth da tua aplicação
  // Google (ex.: '123456.apps.googleusercontent.com'). Vazio = botão avisa
  // que ainda não está configurado (nada é simulado).
  var GOOGLE_CLIENT_ID = '561509031286-alviuafcqeh427u5klqci2cfnn2238vr.apps.googleusercontent.com';

  // Servidor da Mia (server/): utilizadores, sessões e tokens no servidor.
  // Ex.: 'https://a-tua-api.com' (sem barra final). Vazio = conta local
  // neste aparelho (auth.js usa o fallback local).
  // Pode também vir de window.MIA_SERVER_URL (definido antes dos scripts,
  // p.ex. pela página que serve a app ou em testes).
  var SERVER_URL = (typeof window !== 'undefined' && window.MIA_SERVER_URL) || '';

  // Limite total de tokens do contador (%). Repõe automaticamente 7 dias
  // depois de o limite ser atingido.
  var TOKEN_LIMIT = 1000000;
  var TOKEN_RESET_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

  // Pacotes de compra (valores diferentes = quantidades diferentes).
  // PREENCHER quando houver página de pagamento: price (texto livre, ex.:
  // 'R$ 9,90') e url (link de checkout). Sem url, o botão só credita os
  // tokens neste aparelho (contagem local, sem verificação de pagamento —
  // pagamento confirmado no servidor exige backend/webhook próprio).
  var TOKEN_PACKS = [
    { id: 'p100k', tokens: 100000, label: '100 mil tokens', price: '', url: '' },
    { id: 'p500k', tokens: 500000, label: '500 mil tokens', price: '', url: '' },
    { id: 'p1m', tokens: 1000000, label: '1 milhão de tokens', price: '', url: '' }
  ];

  function resolveProvider(settings) {
    settings = settings || {};
    var savedKey = settings.apiKey || '';
    // Configuração anterior gravada neste aparelho (chave própria ou proxy):
    // continua válida se existir chave ou URL de proxy.
    if (savedKey || settings.proxyUrl) {
      var lp = PRESETS[settings.provider] || PRESETS.custom;
      var lEndpoint = settings.proxyUrl || settings.endpoint || lp.endpoint;
      var lModel = settings.model || lp.model;
      var lKey = lp.id === 'proxy' ? '' : savedKey; // proxy: chave no servidor
      return {
        id: lp.id, label: lp.label, endpoint: lEndpoint, model: lModel, apiKey: lKey,
        hasKey: lp.id === 'proxy' ? !!lEndpoint : !!lKey
      };
    }
    if (CUSTOM_API.endpoint) {
      return {
        id: 'custom-api', label: 'API personalizada',
        endpoint: CUSTOM_API.endpoint,
        model: CUSTOM_API.model || settings.model || '',
        apiKey: CUSTOM_API.apiKey || '',
        hasKey: true // endpoint próprio: a chave (se houver) vive no servidor
      };
    }
    return {
      id: 'custom-api', label: 'API personalizada', endpoint: '',
      model: CUSTOM_API.model || settings.model || '', apiKey: CUSTOM_API.apiKey || '',
      hasKey: false
    };
  }

  // ---- Contador de tokens --------------------------------------------------
  // Estimativa quando a API não devolve usage: ~4 caracteres/token (texto
  // em português aproxima isto razoavelmente; é uma estimativa assinalada).
  function estimateTokens(text) {
    if (!text) return 0;
    return Math.max(1, Math.ceil(String(text).length / 4));
  }

  // Extrai usage de uma resposta JSON ou de um chunk SSE final, se vier.
  function usageFromResponse(data) {
    if (!data) return null;
    var u = data.usage || null;
    if (!u && data.choices && data.choices[0]) u = data.choices[0].usage || null;
    if (!u) return null;
    var prompt = (typeof u.prompt_tokens === 'number') ? u.prompt_tokens : 0;
    var completion = (typeof u.completion_tokens === 'number') ? u.completion_tokens : 0;
    var total = (typeof u.total_tokens === 'number') ? u.total_tokens : prompt + completion;
    if (!total && !prompt && !completion) return null;
    return { prompt: prompt, completion: completion, total: total };
  }

  function normalizeUsageState(state) {
    var s = state || {};
    return {
      used: Math.max(0, Math.floor(Number(s.used) || 0)),
      purchased: Math.max(0, Math.floor(Number(s.purchased) || 0)),
      requests: Math.max(0, Math.floor(Number(s.requests) || 0)),
      exhaustedAt: (typeof s.exhaustedAt === 'number') ? s.exhaustedAt : null,
      updatedAt: (typeof s.updatedAt === 'number') ? s.updatedAt : 0,
      resets: Math.max(0, Math.floor(Number(s.resets) || 0))
    };
  }

  // Limite efetivo = limite base + tokens comprados (packs).
  function effectiveLimit(state) {
    var s = normalizeUsageState(state);
    return TOKEN_LIMIT + s.purchased;
  }

  // Reinício automático: 7 dias depois de o limite efetivo ser atingido.
  // Novo ciclo = used e purchased a zero (a allowance base renova-se).
  function applyUsageReset(state, now) {
    var s = normalizeUsageState(state);
    if (s.used >= effectiveLimit(s) && s.exhaustedAt &&
        (now - s.exhaustedAt) >= TOKEN_RESET_AFTER_MS) {
      return { used: 0, purchased: 0, requests: 0, exhaustedAt: null, updatedAt: now, resets: s.resets + 1 };
    }
    return s;
  }

  function percentUsed(state) {
    var s = normalizeUsageState(state);
    var lim = effectiveLimit(s);
    if (!lim) return 0;
    return Math.max(0, Math.min(100, (s.used / lim) * 100));
  }

  // ---- Serviços gratuitos sem chave -------------------------------------
  // Open-Meteo (geocoding + forecast, sem chave p/ uso não-comercial) e
  // ExchangeRate-API Open Access (GET https://open.er-api.com/v6/latest/{BASE}, sem chave).

  var WMO = {
    0: 'céu limpo', 1: 'quase limpo', 2: 'parcialmente nublado', 3: 'nublado',
    45: 'nevoeiro', 48: 'nevoeiro', 51: 'chuvisco leve', 53: 'chuvisco', 55: 'chuvisco forte',
    56: 'chuvisco gelado', 57: 'chuvisco gelado', 61: 'chuva leve', 63: 'chuva', 65: 'chuva forte',
    66: 'chuva gelada', 67: 'chuva gelada', 71: 'neve leve', 73: 'neve', 75: 'neve forte', 77: 'granizo fino',
    80: 'aguaceiros leves', 81: 'aguaceiros', 82: 'aguaceiros fortes', 85: 'nevada', 86: 'nevada forte',
    95: 'trovoada', 96: 'trovoada com granizo', 99: 'trovoada com granizo forte'
  };

  function fetchJson(url, timeoutMs) {
    var ms = timeoutMs || 12000;
    if (typeof fetch === 'undefined') return Promise.reject(new Error('fetch indisponível'));
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms) : null;
    var opts = ctrl ? { signal: ctrl.signal } : {};
    return fetch(url, opts).then(function (res) {
      if (timer) clearTimeout(timer);
      if (!res.ok) { var e = new Error('HTTP ' + res.status); e.status = res.status; throw e; }
      return res.json();
    }).catch(function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  function geocode(city) {
    var url = 'https://geocoding-api.open-meteo.com/v1/search?name=' + encodeURIComponent(city) + '&count=1&language=pt&format=json';
    return fetchJson(url).then(function (data) {
      var r = data && data.results && data.results[0];
      if (!r) throw new Error('cidade não encontrada: ' + city);
      return { name: r.name, country: r.country || '', latitude: r.latitude, longitude: r.longitude, timezone: r.timezone || '' };
    });
  }

  function weather(city) {
    return geocode(city).then(function (place) {
      var url = 'https://api.open-meteo.com/v1/forecast?latitude=' + place.latitude + '&longitude=' + place.longitude +
        '&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m' +
        '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
        '&timezone=auto&forecast_days=3';
      return fetchJson(url).then(function (data) {
        var cur = data.current || {};
        var daily = data.daily || {};
        var desc = WMO[cur.weather_code] || ('código ' + cur.weather_code);
        var when = cur.time ? new Date(cur.time).toLocaleString('pt-PT') : '';
        var max = daily.temperature_2m_max && daily.temperature_2m_max[0];
        var min = daily.temperature_2m_min && daily.temperature_2m_min[0];
        var pop = daily.precipitation_probability_max && daily.precipitation_probability_max[0];
        return {
          place: place, desc: desc, temp: cur.temperature_2m, humidity: cur.relative_humidity_2m,
          wind: cur.wind_speed_10m, max: max, min: min, pop: pop, time: when,
          source: 'Open-Meteo'
        };
      });
    });
  }

  function rates() {
    return fetchJson('https://open.er-api.com/v6/latest/USD').then(function (data) {
      if (!data || data.result !== 'success' || !data.rates) throw new Error('taxas indisponíveis');
      return { rates: data.rates, updatedUtc: data.time_last_update_utc || '', nextUtc: data.time_next_update_utc || '' };
    });
  }

  function convertCurrency(amount, from, to) {
    return rates().then(function (r) {
      var rf = r.rates[from], rt = r.rates[to];
      if (!rf || !rt) throw new Error('moeda não suportada: ' + from + '/' + to);
      var value = amount * (rt / rf);
      return { amount: amount, from: from, to: to, value: value, rate: rt / rf, updatedUtc: r.updatedUtc, source: 'ExchangeRate-API (open access)' };
    });
  }

  // Dicionário gratuito (Wiktionary API, sem chave). Best-effort: pode falhar -> caller mostra fallback.
  function define(term, lang) {
    var l = lang === 'pt-BR' ? 'pt' : 'pt';
    var url = 'https://pt.wiktionary.org/w/api.php?action=query&prop=extracts|pageprops&explaintext=1&exintro=1&redirects=1&format=json&origin=*&titles=' + encodeURIComponent(term);
    return fetchJson(url).then(function (data) {
      var pages = data && data.query && data.query.pages;
      if (!pages) return null;
      var keys = Object.keys(pages);
      for (var i = 0; i < keys.length; i++) {
        var p = pages[keys[i]];
        if (p.extract && p.extract.trim()) {
          var text = p.extract.replace(/\s+/g, ' ').trim();
          return { term: term, extract: text.slice(0, 600), source: 'Wikcionário (Wikimedia)' };
        }
      }
      return null;
    });
  }

  // Tradutor gratuito MyMemory (sem chave p/ uso leve). Best-effort.
  function translate(text, toName) {
    var LANGS = {
      'inglês': 'en', 'ingles': 'en', english: 'en', 'espanhol': 'es', espanol: 'es', spanish: 'es',
      'francês': 'fr', frances: 'fr', french: 'fr', 'alemão': 'de', alemao: 'de', german: 'de',
      'italiano': 'it', italian: 'it', 'português': 'pt', portugues: 'pt', portuguese: 'pt'
    };
    var key = String(toName || '').toLowerCase();
    var langpair = LANGS[key] ? ('pt|' + LANGS[key]) : null;
    if (!langpair) return Promise.reject(new Error('idioma de destino não suportado: ' + toName));
    if (text.length > 450) text = text.slice(0, 450);
    var url = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text) + '&langpair=' + encodeURIComponent(langpair);
    return fetchJson(url).then(function (data) {
      var t = data && data.responseData && data.responseData.translatedText;
      if (!t || /MYMEMORY WARNING|INVALID/i.test(t)) throw new Error('tradução indisponível');
      return { text: t, source: 'MyMemory (gratuito)' };
    });
  }

  // Pesquisa web: usa o provedor LLM com prompt de "pesquisa" quando houver chave;
  // sem chave, devolve null e o caller cai para abrir o Google (comportamento atual).
  function webSearchQuery(query) { return String(query || '').trim(); }

  var api = {
    PRESETS: PRESETS, CUSTOM_API: CUSTOM_API, GOOGLE_CLIENT_ID: GOOGLE_CLIENT_ID, SERVER_URL: SERVER_URL,
    TOKEN_LIMIT: TOKEN_LIMIT, TOKEN_RESET_AFTER_MS: TOKEN_RESET_AFTER_MS,
    TOKEN_PACKS: TOKEN_PACKS,
    resolveProvider: resolveProvider,
    estimateTokens: estimateTokens, usageFromResponse: usageFromResponse,
    normalizeUsageState: normalizeUsageState, applyUsageReset: applyUsageReset,
    effectiveLimit: effectiveLimit, percentUsed: percentUsed,
    weather: weather, geocode: geocode, convertCurrency: convertCurrency, rates: rates,
    define: define, translate: translate, webSearchQuery: webSearchQuery, fetchJson: fetchJson, WMO: WMO
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.MiaProviders = api;
})(typeof window !== 'undefined' ? window : globalThis);
