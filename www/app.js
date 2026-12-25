/* UI da Mia — conversa, voz, configurações (com contador de tokens), conversas/
   memória persistentes, API personalizada (providers.js), visão e notificações. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var messagesEl = $('messages'), inputEl = $('textInput'), statusEl = $('statusLabel'), stopBtn = $('stopBtn');

  function load(key, fallback) {
    try { var v = JSON.parse(localStorage.getItem(key)); return v === null ? fallback : v; }
    catch (e) { return fallback; }
  }
  function save(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {} }

  // Migração: settings antigos (apiKey/model/endpoint crus) -> provider 'custom'
  var rawSettings = load('mia_settings', {});
  var settings = Object.assign(
    {
      name: 'Mia', voice: true, locale: 'pt-PT', provider: 'custom',
      apiKey: '', model: '', endpoint: '',
      proxyUrl: '', handsfree: false, ttsNeural: false, notify: false, weatherCity: '', theme: ''
    },
    rawSettings
  );
  // Sem endpoint/chave gravados de versões anteriores, quem manda é a
  // CUSTOM_API em providers.js (a API partilhada, configurada uma só vez).

  var tasks = load('mia_tasks', []);
  var reminders = load('mia_reminders', []);
  var history = []; // conversa da sessão atual (user/assistant), persistida em conversations
  var currentAbort = null;
  var lastUserText = null;
  var sending = false;
  var currentConvId = null;
  var memory = { facts: [] };
  var store = window.MiaStore || null;
  // Voz: estado de reprodução e token para ignorar callbacks de enunciados cancelados.
  var speakingNow = false;
  var speakToken = 0;


  function nowIso() { return Date.now(); }
  function newId(prefix) {
    return (prefix || 'c') + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }
  function locale() { return settings.locale === 'pt-BR' ? 'pt-BR' : 'pt-PT'; }
  function provider() {
    if (window.MiaProviders && window.MiaProviders.resolveProvider) return window.MiaProviders.resolveProvider(settings);
    return { id: 'custom-api', label: 'API personalizada', endpoint: settings.endpoint, model: settings.model, apiKey: settings.apiKey, hasKey: !!settings.apiKey };
  }
  function hasServerSession() {
    try {
      var s = JSON.parse(localStorage.getItem('mia_server_session') || 'null');
      return !!(s && (s.accessToken || s.refreshToken));
    } catch (e) { return false; }
  }
  function provReady() {
    // Com servidor + sessão, quem responde é o proxy /ai/chat (sem endpoint
    // nem chave no cliente). Sem sessão do servidor, vale a configuração
    // directa antiga; sem nenhuma das duas, caem os comandos locais.
    if (window.MiaAuth && window.MiaAuth.usingServer && window.MiaAuth.usingServer() && hasServerSession()) return true;
    var p = provider();
    return !!(p.endpoint && (p.hasKey || p.apiKey));
  }
  function useServerProxy() {
    return !!(window.MiaAuth && window.MiaAuth.usingServer && window.MiaAuth.usingServer() && hasServerSession());
  }

  // ---------- Contador de tokens (Configurações → Uso da IA) ----------
  var tokenUsage = load('mia_token_usage', { used: 0, purchased: 0, requests: 0, exhaustedAt: null, updatedAt: 0, resets: 0 });
  function tokenLimit() {
    var P = window.MiaProviders;
    return (P && P.TOKEN_LIMIT) || 1000000;
  }
  function effectiveTokenLimit() {
    return tokenLimit() + (Number(tokenUsage.purchased) || 0);
  }
  function tokensExhausted() {
    return (tokenUsage.used || 0) >= effectiveTokenLimit();
  }
  function applyTokenReset() {
    var P = window.MiaProviders;
    if (!P || !P.applyUsageReset) return;
    var before = tokenUsage.used;
    tokenUsage = P.applyUsageReset(tokenUsage, Date.now());
    if (tokenUsage.used !== before) save('mia_token_usage', tokenUsage);
  }
  function estimateTextTokens(text) {
    var P = window.MiaProviders;
    if (P && P.estimateTokens) return P.estimateTokens(text);
    return text ? Math.max(1, Math.ceil(String(text).length / 4)) : 0;
  }
  function estimateMessagesTokens(messages) {
    var total = 0;
    (messages || []).forEach(function (m) {
      if (typeof m.content === 'string') total += estimateTextTokens(m.content);
      else if (Array.isArray(m.content)) {
        m.content.forEach(function (part) { if (part && part.type === 'text') total += estimateTextTokens(part.text); });
      }
    });
    return total;
  }
  // Uso vindo do servidor (auth.js): a BD do servidor é a fonte da verdade
  // quando há sessão no servidor. null = sem sessão/servidor -> volta ao local.
  var serverUsage = null;
  function recordTokenUsage(usage, inputTokens, outputTokens) {
    applyTokenReset();
    var total = (usage && typeof usage.total === 'number')
      ? usage.total
      : Math.max(0, (inputTokens || 0) + (outputTokens || 0));
    if (window.MiaAuth && window.MiaAuth.usingServer && window.MiaAuth.usingServer()) {
      // Com proxy (/ai/chat) o servidor já contou: basta refrescar o contador.
      // Sem proxy (chamada directa), regista o auto-report como antes.
      if (window.MiaAuth.refreshUsage) window.MiaAuth.refreshUsage();
      return;
    }
    if (!total) return;
    tokenUsage.used = (tokenUsage.used || 0) + total;
    tokenUsage.requests = (tokenUsage.requests || 0) + 1;
    tokenUsage.updatedAt = Date.now();
    if (tokenUsage.used >= effectiveTokenLimit()) {
      if (!tokenUsage.exhaustedAt) tokenUsage.exhaustedAt = Date.now();
    } else {
      tokenUsage.exhaustedAt = null;
    }
    save('mia_token_usage', tokenUsage);
    renderUsage();
  }
  function tokensExhaustedServerOrLocal() {
    if (window.MiaAuth && window.MiaAuth.usingServer && window.MiaAuth.usingServer() && serverUsage) {
      return !!serverUsage.exhausted;
    }
    return tokensExhausted();
  }
  function fmtInt(n) {
    try { return new Intl.NumberFormat(locale()).format(Math.round(Number(n) || 0)); }
    catch (e) { return String(Math.round(Number(n) || 0)); }
  }
  function renderUsage() {
    var pctEl = $('usagePct');
    if (!pctEl) return;
    applyTokenReset();
    var P = window.MiaProviders;
    var onServer = !!(window.MiaAuth && window.MiaAuth.usingServer && window.MiaAuth.usingServer() && serverUsage);
    var pct = onServer ? (Number(serverUsage.percent) || 0) : (P ? P.percentUsed(tokenUsage) : 0);
    var lim = onServer ? (Number(serverUsage.limit) || effectiveTokenLimit()) : effectiveTokenLimit();
    var usedNow = onServer ? (Number(serverUsage.used) || 0) : (tokenUsage.used || 0);
    var resetsAtNow = onServer ? serverUsage.resetsAt : (tokenUsage.exhaustedAt ? tokenUsage.exhaustedAt + ((P && P.TOKEN_RESET_AFTER_MS) || 604800000) : null);
    pctEl.textContent = pct >= 99.95 ? '100%'
      : pct >= 10 ? Math.round(pct) + '%'
      : pct > 0 ? pct.toFixed(1).replace('.', ',') + '%'
      : '0%';
    var fill = $('usageFill');
    if (fill) {
      fill.style.width = pct + '%';
      fill.classList.toggle('full', usedNow >= lim);
      fill.classList.toggle('warn', usedNow < lim && pct >= 75);
    }
    var bar = $('usageBarWrap');
    if (bar) bar.setAttribute('aria-valuenow', String(Math.round(pct)));
    var note = $('usageResetNote');
    if (note) {
      if (usedNow >= lim && resetsAtNow) {
        var when = new Date(resetsAtNow);
        var whenTxt = when.toLocaleDateString(locale(), { day: 'numeric', month: 'short', year: 'numeric' });
        note.textContent = 'Limite atingido. Para continuar já, compra tokens abaixo. Sem comprar, o limite repõe-se automaticamente a ' + whenTxt + ' (7 dias depois).';
      } else {
        note.textContent = 'Quando o limite for atingido, o contador repõe-se automaticamente passados 7 dias.';
      }
    }
  }

  // ---------- Tema claro/escuro (Configurações → sol/lua) ----------
  function resolvedTheme() {
    if (settings.theme === 'dark' || settings.theme === 'light') return settings.theme;
    try {
      return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch (e) { return 'light'; }
  }
  function applyTheme(theme) {
    var t = theme === 'dark' ? 'dark' : 'light';
    var root = document.documentElement;
    if (t === 'dark') root.setAttribute('data-theme', 'dark');
    else root.removeAttribute('data-theme');
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', t === 'dark' ? '#101828' : '#ffffff');
    var btn = $('themeToggle'), state = $('themeState');
    if (btn) btn.setAttribute('aria-checked', t === 'dark' ? 'true' : 'false');
    if (state) state.textContent = t === 'dark' ? 'Escuro' : 'Claro';
  }
  function initThemeToggle() {
    applyTheme(resolvedTheme());
    var btn = $('themeToggle');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var next = resolvedTheme() === 'dark' ? 'light' : 'dark';
      settings.theme = next;
      save('mia_settings', settings);
      applyTheme(next);
    });
  }

  function persist() {
    save('mia_tasks', tasks); save('mia_reminders', reminders); save('mia_settings', settings);
    window.addEventListener('resize', function () {
    if (window.innerWidth >= 760) {
      appShell.classList.remove('sidebar-open');
      if (scrimEl) scrimEl.hidden = true;
      if (sidebarBtnEl) sidebarBtnEl.setAttribute('aria-expanded', appShell.classList.contains('sidebar-hidden') ? 'false' : 'true');
    } else {
      appShell.classList.remove('sidebar-hidden');
      if (scrimEl) scrimEl.hidden = !isSidebarOpenMobile();
    }
  });
  applyName();
  }
  function applyName() {
    $('assistantNameLabel').textContent = settings.name || 'Mia';
    // Logo é imagem (icon-192.png); a letra só volta se a imagem faltar (onerror no HTML).
    var avEl = $('avatarLetter');
    if (avEl && !avEl.querySelector('img.brand-mark')) {
      avEl.textContent = (settings.name || 'M').charAt(0).toUpperCase();
    }
  }
  function setStatus(text) {
    statusEl.textContent = text || '';
    var line = $('statusLine');
    if (line) line.hidden = !(text && String(text).trim());
  }
  function setBusy(busy) {
    stopBtn.classList.toggle('show', !!busy);
    var dot = $('statusDot');
    if (dot) dot.classList.toggle('busy', !!busy);
    if (busy) setStatus('a escrever…');
    else if (!listening) setStatus('');
  }

  // ---------- Conversas + memória (storage.js) ----------
  function convTitleFrom(messages) {
    for (var i = 0; i < messages.length; i++) {
      if (messages[i].role === 'user' && messages[i].content) {
        return String(messages[i].content).replace(/\s+/g, ' ').slice(0, 48);
      }
    }
    return 'Sem título';
  }
  function saveConversation() {
    if (!store || !currentConvId) return Promise.resolve();
    var conv = {
      id: currentConvId, title: convTitleFrom(history),
      createdAt: convCreatedAt, updatedAt: nowIso(), messages: history.slice()
    };
    return store.putConversation(conv).catch(function () {});
  }
  var convCreatedAt = nowIso();

  function loadMemory() {
    if (!store) return Promise.resolve();
    return store.getMemory().then(function (m) {
      memory = (m && m.facts) ? m : { facts: [] };
    }).catch(function () {});
  }
  function saveMemory() {
    if (!store) return Promise.resolve();
    return store.putMemory(memory).catch(function () {});
  }

  function renderConversationList(list) {
    var el = $('convList');
    if (!el) return;
    el.innerHTML = '';
    if (!list.length) {
      var empty = document.createElement('p');
      empty.className = 'hint'; empty.textContent = 'Ainda sem conversas guardadas.';
      el.appendChild(empty); return;
    }
    list.forEach(function (conv) {
      var item = document.createElement('div');
      item.className = 'conv-item' + (conv.id === currentConvId ? ' active' : '');
      var openBtn = document.createElement('button');
      openBtn.type = 'button'; openBtn.className = 'conv-open';
      openBtn.textContent = conv.title || 'Conversa';
      openBtn.addEventListener('click', function () { openConversation(conv.id); closeSidebarMobile(); });
      var delBtn = document.createElement('button');
      delBtn.type = 'button'; delBtn.className = 'conv-del'; delBtn.textContent = 'Apagar';
      delBtn.setAttribute('aria-label', 'Apagar conversa');
      delBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        if (!confirm('Apagar esta conversa?')) return;
        (store ? store.deleteConversation(conv.id) : Promise.resolve()).then(function () {
          if (conv.id === currentConvId) newConversation(true);
          refreshConvList();
        });
      });
      item.appendChild(openBtn); item.appendChild(delBtn);
      el.appendChild(item);
    });
  }
  function refreshConvList() {
    if (!store) return;
    store.listConversations().then(renderConversationList).catch(function () {});
  }
  function openConversation(id) {
    if (!store) return;
    store.getConversation(id).then(function (conv) {
      if (!conv) return;
      currentConvId = conv.id; convCreatedAt = conv.createdAt || nowIso();
      history = (conv.messages || []).slice();
      messagesEl.innerHTML = '';
      history.forEach(function (m) {
        var row = addMessage(m.content, m.role === 'user' ? 'user' : 'bot'); });
      lastUserText = null;
      for (var i = history.length - 1; i >= 0; i--) {
        if (history[i].role === 'user') { lastUserText = history[i].content; break; }
      }
      refreshConvList();
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }).catch(function () {});
  }
  function newConversation(skipSave) {
    currentConvId = newId('c'); convCreatedAt = nowIso();
    history = []; messagesEl.innerHTML = '';
    lastUserText = null;
    addMessage(welcomeText(), 'bot');
    if (!skipSave) saveConversation();
    refreshConvList();
  }
  function welcomeText() {
    return 'Olá! Sou a ' + (settings.name || 'Mia') + ', a tua assistente de IA.\n\nToca no microfone para falar, ou escreve. Posso ver as horas, o tempo, converter moeda/unidades, guardar tarefas e lembrar factos ("lembra-te que…").\n\nEscreve "Ajuda" para veres tudo.';
  }

  // ---------- Render ----------
  function renderMd(bubble, text) {
    var renderer = window.MarkdownRenderer;
    bubble.classList.add('md');
    if (renderer && typeof renderer.render === 'function') {
      try { bubble.innerHTML = renderer.render(text); return; } catch (e) {}
    }
    bubble.textContent = text;
  }
  function updateChipsVisibility() {
    var chips = $('chips');
    if (!chips) return;
    var hasUser = !!messagesEl.querySelector('.row.user');
    chips.hidden = hasUser;
  }
  function addMessage(text, who, opts) {
    opts = opts || {};
    var isUser = who === 'user';
    var row = document.createElement('div');
    row.className = 'row ' + (isUser ? 'user' : 'bot');
    if (opts.error) row.classList.add('has-error');
    var main = document.createElement('div');
    main.className = 'msg-main';
    var bubble = document.createElement('div');
    bubble.className = 'bubble';
    if (opts.error) bubble.classList.add('is-error');
    if (isUser) bubble.textContent = text;
    else renderMd(bubble, text);
    main.appendChild(bubble);
    if (!isUser) {
      var av = document.createElement('div');
      av.className = 'avatar-mini'; av.setAttribute('aria-hidden', 'true');
      av.textContent = (settings.name || 'M').charAt(0).toUpperCase();
      row.appendChild(av);
    }
    row.appendChild(main); messagesEl.appendChild(row);
    updateChipsVisibility();
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return row;
  }
  function showTyping() {
    var row = addMessage('…', 'bot');
    var bubble = row.querySelector('.bubble');
    bubble.innerHTML = '<span class="dot dot-1"></span><span class="dot dot-2"></span><span class="dot dot-3"></span>';
    bubble.classList.add('typing');
    bubble.setAttribute('aria-label', 'A Mia está a escrever');
    return row;
  }
  function hideTyping(typingRow) {
    if (!typingRow) return;
    var bubble = typingRow.querySelector('.bubble');
    if (bubble) {
      bubble.classList.remove('typing');
      bubble.innerHTML = '';
      bubble.removeAttribute('aria-label');
    }
  }

  // ---------- Voz ----------
  var listening = false;
  function pickVoice() {
    try {
      var voices = window.speechSynthesis.getVoices() || [];
      var want = locale();
      var exact = voices.filter(function (v) { return v.lang && v.lang.toLowerCase() === want.toLowerCase(); });
      if (exact.length) return exact[0];
      var base = voices.filter(function (v) { return v.lang && v.lang.toLowerCase().indexOf('pt') === 0; });
      return base[0] || null;
    } catch (e) { return null; }
  }
  if ('speechSynthesis' in window) {
    try { window.speechSynthesis.onvoiceschanged = function () {}; } catch (e) {}
  }
  // speak() simples: respeita settings.voice salvo force explícito. O token
  // (speakToken) faz com que onend/onerror de um enunciado cancelado sejam
  // ignorados, para não misturar estados de reprodução antigos com novos.
  function speak(text, opts) {
    opts = opts || {};
    var onStart = typeof opts.onstart === 'function' ? opts.onstart : function () {};
    var onEnd = typeof opts.onend === 'function' ? opts.onend : function () {};
    var onError = typeof opts.onerror === 'function' ? opts.onerror : function () {};
    if (!opts.force && !settings.voice) { onEnd(); return false; }
    if (!('speechSynthesis' in window)) { onEnd(); return false; }
    try {
      var myToken = ++speakToken;
      window.speechSynthesis.cancel();
      var clean = String(text).replace(/[*_`#>\[\]()]/g, '').replace(/\s+/g, ' ').trim();
      if (!clean) { onEnd(); return false; }
      var u = new SpeechSynthesisUtterance(clean.slice(0, 900));
      u.lang = locale(); u.rate = 1;
      if (typeof opts.volume === 'number' && isFinite(opts.volume)) u.volume = Math.max(0, Math.min(1, opts.volume));
      var v = pickVoice();
      if (v) { u.voice = v; u.lang = v.lang; }
      u.onstart = function () { if (myToken !== speakToken) return; speakingNow = true; onStart(); };
      u.onend = function () { if (myToken !== speakToken) return; speakingNow = false; onEnd(); };
      u.onerror = function (e) { if (myToken !== speakToken) return; speakingNow = false; onError(e); };
      window.speechSynthesis.speak(u);
      speakingNow = true;
      return true;
    } catch (e) { speakingNow = false; onEnd(); return false; }
  }
  function stopSpeaking() {
    speakToken++; // invalida onend/onerror do enunciado cancelado
    speakingNow = false;
    try { if ('speechSynthesis' in window) window.speechSynthesis.cancel(); } catch (e) {}
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function isAbortError(e) {
    return !!e && (e.name === 'AbortError' || /aborted/i.test(String(e.message || '')));
  }
  function httpError(status) { var err = new Error('HTTP ' + status); err.status = status; return err; }

  // ---------- Sistema / contexto ----------
  function systemPrompt() {
    var loc = locale();
    var langName = loc === 'pt-BR' ? 'português brasileiro' : 'português europeu';
    var parts = [
      'És a ' + settings.name + ', um assistente de IA amigável no telemóvel do utilizador.',
      'Responde em ' + langName + ', de forma breve e útil (máximo ~120 palavras, salvo se pedirem detalhes).',
      'Não digas que és um modelo de linguagem.',
      'Hora atual: ' + new Date().toLocaleString(loc) + '.'
    ];
    if (tasks.length) {
      var pend = tasks.filter(function (t) { return !t.done; });
      if (pend.length) parts.push('Tarefas pendentes do utilizador: ' + pend.map(function (t) { return t.text; }).join('; ') + '.');
    }
    if (memory.facts.length) {
      parts.push('Factos que o utilizador pediu para lembrares: ' + memory.facts.join('; ') + '.');
    }
    return parts.join(' ');
  }

  // ---------- API LLM (streaming SSE/OpenAI-compat) ----------
  async function callApi(text, opts) {
    opts = opts || {};
    var onDelta = opts.onDelta || function () {};
    var prov = provider();
    var messages = [{ role: 'system', content: systemPrompt() }].concat(history.slice(-14));
    if (opts.imageDataUrl) {
      var lastUserIdx = -1;
      for (var i = messages.length - 1; i >= 0; i--) { if (messages[i].role === 'user') { lastUserIdx = i; break; } }
      if (lastUserIdx >= 0) {
        var orig = messages[lastUserIdx].content;
        messages[lastUserIdx] = {
          role: 'user',
          content: [
            { type: 'text', text: String(orig || 'Descreve esta imagem.') },
            { type: 'image_url', image_url: { url: opts.imageDataUrl } }
          ]
        };
      }
    }
    var inputEstimate = estimateMessagesTokens(messages);
    var res;
    try {
      if (useServerProxy() && window.MiaAuth.fetchAiChat) {
        // Proxy do servidor: sem endpoint/chave no cliente; o servidor conta.
        // Fase 2: declara só os âmbitos ACTIVOS (nunca dados pessoais).
        var activeScopes = [];
        if (permGranted('apps.open')) activeScopes.push('apps.open');
        if (permGranted('share.text')) activeScopes.push('share.text');
        if (isNativeApp() && permGranted('calendar.read')) activeScopes.push('calendar.read');
        res = await window.MiaAuth.fetchAiChat(
          { messages: messages, temperature: 0.7, tools: { scopes: activeScopes } },
          opts.signal
        );
        if (res.status === 402) {
          var limData = null;
          try { limData = await res.clone().json(); } catch (e) {}
          if (limData && limData.usage && window.MiaApp && window.MiaApp.onServerUsage) window.MiaApp.onServerUsage(limData.usage);
          var limErr = new Error('Limite de tokens atingido. Compra tokens para continuar.');
          limErr.status = 402;
          throw limErr;
        }
      } else {
        var headers = { 'Content-Type': 'application/json' };
        if (prov.apiKey) headers.Authorization = 'Bearer ' + prov.apiKey;
        res = await fetch(prov.endpoint, {
          method: 'POST', signal: opts.signal, headers: headers,
          body: JSON.stringify({ model: prov.model, temperature: 0.7, stream: true, messages: messages })
        });
      }
    } catch (e) {
      if (isAbortError(e)) { var ae = new Error('abortado'); ae.name = 'AbortError'; ae.aborted = true; throw ae; }
      throw e;
    }
    if (!res.ok) throw httpError(res.status);
    var ctype = (res.headers.get('content-type') || '').toLowerCase();
    if (ctype.indexOf('application/json') !== -1 || !res.body) {
      var data = await res.json();
      var reply0 = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      var usage0 = (window.MiaProviders && window.MiaProviders.usageFromResponse)
        ? window.MiaProviders.usageFromResponse(data) : null;
      recordTokenUsage(usage0, inputEstimate, estimateTextTokens(reply0 || ''));
      if (!reply0) throw new Error('resposta vazia');
      onDelta(reply0);
      return reply0;
    }
    var reader = res.body.getReader();
    var decoder = new TextDecoder();
    var buffer = '', full = '', lastFlush = 0, streamUsage = null, sawToolCall = false;
    try {
      for (;;) {
        var chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        var idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          var line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line || line.indexOf('data:') !== 0) continue;
          var payload = line.slice(5).trim();
          if (payload === '[DONE]') continue;
          try {
            var json = JSON.parse(payload);
            // Fase 2: evento do servidor com tool calls propostas pela IA.
            if (json && Array.isArray(json.miaToolCalls)) {
              sawToolCall = true;
              json.miaToolCalls.forEach(function (call) { handleProposedTool(call); });
              continue;
            }
            if (!streamUsage && window.MiaProviders && window.MiaProviders.usageFromResponse) {
              streamUsage = window.MiaProviders.usageFromResponse(json);
            }
            var delta = json && json.choices && json.choices[0] && json.choices[0].delta && json.choices[0].delta.content;
            if (typeof delta === 'string' && delta) {
              full += delta;
              var now = Date.now();
              if (now - lastFlush > 60) { lastFlush = now; onDelta(full); }
            }
          } catch (e) {}
        }
      }
    } catch (e) {
      if (isAbortError(e)) {
        recordTokenUsage(streamUsage, inputEstimate, estimateTextTokens(full));
        var ae2 = new Error('abortado'); ae2.name = 'AbortError'; ae2.aborted = true; ae2.partial = full; throw ae2;
      }
      throw e;
    } finally {
      try { if (reader.releaseLock) reader.releaseLock(); } catch (e) {}
    }
    recordTokenUsage(streamUsage, inputEstimate, estimateTextTokens(full));
    if (!full) {
      // Fase 2: resposta só com tool call (sem texto) é válida — a acção é
      // a resposta; o cartão já foi mostrado pelo evento miaToolCalls.
      if (sawToolCall) return '';
      throw new Error('resposta vazia');
    }
    onDelta(full);
    return full;
  }

  function fallbackReply() {
    var needsLogin = !!(window.MiaAuth && window.MiaAuth.usingServer && window.MiaAuth.usingServer() && !hasServerSession());
    var tail = needsLogin
      ? 'Para perguntas livres, entra na tua conta (toca no perfil no topo da barra lateral) — com sessão, a IA responde. Os comandos locais acima funcionam sempre.'
      : 'Para perguntas livres, tempo e moeda, é preciso a ligação à IA estar ativa (é configurada por quem partilha a app). Os comandos locais acima funcionam sempre.';
    return 'Ainda não consigo responder a isso só com comandos locais. Experimenta:\n' +
      '• "Que horas são?"  • "Calcula 25 x 4"  • "Converte 5 km em milhas"\n• "Adiciona tarefa comprar leite"\n• "Conta-me uma piada"\n\n' + tail;
  }

  // ---------- Serviços externos (async intents) ----------
  function fmtNum(n) {
    try { return new Intl.NumberFormat(locale(), { maximumFractionDigits: 2 }).format(n); } catch (e) { return String(n); }
  }
  async function runAsyncIntent(intent, originalText) {
    var P = window.MiaProviders;
    if (!P) return null;
    stopSpeaking();
    if (intent.type === 'currency') {
      try {
        var c = await P.convertCurrency(intent.amount, intent.from, intent.to);
        return fmtNum(c.amount) + ' ' + c.from + ' = ' + fmtNum(c.value) + ' ' + c.to +
          ' (taxa ' + fmtNum(c.rate) + ', ' + (c.updatedUtc || 'sem data') + ' · ' + c.source + ').';
      } catch (e) {
        return 'Não consegui obter a taxa de câmbio (' + e.message + '). Verifica a ligação e tenta de novo.';
      }
    }
    if (intent.type === 'weather') {
      var city = intent.city || settings.weatherCity || '';
      if (!city) {
        return 'Para veres o tempo, diz-me a cidade: "tempo em Lisboa" (ou define a tua cidade nas Configurações).';
      }
      try {
        var w = await P.weather(city);
        var extra = '';
        if (typeof w.max === 'number' && typeof w.min === 'number') extra += ' Máx ' + fmtNum(w.max) + '° / mín ' + fmtNum(w.min) + '°.';
        if (typeof w.pop === 'number') extra += ' Prob. chuva ' + Math.round(w.pop) + '%.';
        return 'Tempo em ' + w.place.name + (w.place.country ? ' (' + w.place.country + ')' : '') + ': ' +
          fmtNum(w.temp) + '°C, ' + w.desc + '.' + extra + ' (Fonte: ' + w.source + (w.time ? ', ' + w.time : '') + ')';
      } catch (e) {
        return 'Não consegui obter o tempo para "' + city + '" (' + e.message + '). Verifica o nome e a ligação.';
      }
    }
    if (intent.type === 'translate') {
      try {
        var t = await P.translate(intent.text, intent.to);
        return '"' + intent.text + '" em ' + intent.to + ': ' + t.text + ' (via ' + t.source + ')';
      } catch (e) {
        return 'Não consegui traduzir agora (' + e.message + '). Só suporto inglês, espanhol, francês, alemão, italiano e português (MyMemory é limitado a ~500 caracteres).';
      }
    }
    if (intent.type === 'define') {
      try {
        var d = await P.define(intent.term, locale());
        if (d) return d.term + ': ' + d.extract + ' (Fonte: ' + d.source + ')';
        return 'Não encontrei uma definição curta para "' + intent.term + '" no Wikcionário. Tenta outra palavra ou pergunta livre com chave.';
      } catch (e) {
        return 'Não consegui consultar o dicionário (' + e.message + ').';
      }
    }
    if (intent.type === 'websearch') {
      // Com chave: pede ao LLM para responder com base em conhecimento + avisar limites.
      // Sem chave: o caller já tratou o fallback Google no caminho local.
      return null;
    }
    return null;
  }

  // ---------- Notificações locais (lembretes/timers) ----------
  function notify(title, body) {
    try {
      if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
        new Notification(title, { body: body });
      }
    } catch (e) {}
  }
  function scheduleReminder(delayMs, text, labelPrefix) {
    if (!delayMs || delayMs <= 0) return;
    setTimeout(function () {
      var msg = (labelPrefix || 'Lembrete: ') + text;
      var rr = addMessage(msg, 'bot'); history.push({ role: 'assistant', content: msg });
      saveConversation();
      speak(msg);
      notify('Mia', msg);
      if (navigator.vibrate) { try { navigator.vibrate([120, 60, 120]); } catch (e) {} }
    }, Math.min(delayMs, 2147483647));
  }

  // ---------- Responder ----------
  async function respond(text, opts) {
    opts = opts || {};
    sending = true;
    // Bolinhas a pular desde já (senão o sleep + token rápido apagam-nas
    // antes de qualquer frame); saem quando o texto começa a chegar.
    var typing = opts.typingRow || showTyping();
    try { await sleep(180); } catch (e) {}
    var ctx = {
      tasks: tasks, reminders: reminders, memory: memory,
      assistantName: settings.name, now: new Date(), locale: locale()
    };
    var local = null;
    try { local = window.AssistantBrain ? window.AssistantBrain.responderLocal(text, ctx) : null; } catch (e) { local = null; }
    var reply = null;
    var fromApi = false;
    var replyIsError = false;
    var streamedFull = '';

    function cleanupHistoryOnError() {
      for (var i = history.length - 1; i >= 0; i--) {
        if (history[i].role === 'user' && history[i].content === text) { history.splice(i, 1); return; }
      }
    }
    function finish(r, regen) {
      sending = false;
      saveConversation();
      if (r) speak(r);
      return r;
    }

    // Async intents primeiro (moeda/tempo/tradução/dicionário) — não vão para o LLM
    var intent = null;
    try { intent = window.AssistantBrain ? window.AssistantBrain.detectAsyncIntent(text) : null; } catch (e) {}
    if (intent && intent.type !== 'websearch') {
      var asyncReply = null;
      try { asyncReply = await runAsyncIntent(intent, text); } catch (e) { asyncReply = null; }
      if (asyncReply) {
        typing.remove();
        var arow = addMessage(asyncReply, 'bot'); history.push({ role: 'user', content: text });
        history.push({ role: 'assistant', content: asyncReply });
        return finish(asyncReply);
      }
    }

    var llmText = text;
    var webViaLlm = !!(intent && intent.type === 'websearch' && provReady());
    if (webViaLlm) {
      var q = window.MiaProviders ? window.MiaProviders.webSearchQuery(intent.query) : intent.query;
      llmText = 'Pesquisa e responde de forma atual e factual, citando fontes quando possível, sobre: ' + q +
        '\n\nNota: não tens browsing garantido; se não souberes de algo atual, diz isso claramente em vez de inventar.';
      // NÃO reescrever `text`: o histórico guarda a pergunta original do utilizador.
    }

    if (local && !webViaLlm) {
      tasks = ctx.tasks; reminders = ctx.reminders; persist();
      if (ctx.memoryDirty) { memory = ctx.memory; saveMemory(); }
      else memory = ctx.memory;
      if (local.timerMinutes && local.reminderDelayMs) {
        scheduleReminder(local.reminderDelayMs, local.reminderText, '');
      } else if (local.reminderDelayMs) {
        scheduleReminder(local.reminderDelayMs, local.reminderText, 'Lembrete: ');
      }
      if (local.action && local.action.type === 'open') {
        // Fase 1 (permissões): abrir links/apps só com o âmbito ligado E
        // confirmação tua neste chat. Sem permissão, fica só a resposta.
        if (permGranted('apps.open')) {
          typing.remove();
          var url = String(local.action.url || '');
          confirmToolCard({
            title: 'A Mia quer abrir isto:',
            detail: url,
            confirmLabel: 'Abrir'
          }).then(function (ok) {
            auditToolRun('open_url', 'apps.open', ok ? 'confirmed' : 'cancelled', url);
            if (ok) { try { window.open(url, '_blank'); } catch (e) {} }
          });
        } else {
          auditToolRun('open_url', 'apps.open', 'denied-scope', String(local.action.url || ''));
        }
      }
      reply = local.reply;
      history.push({ role: 'user', content: text });
      history.push({ role: 'assistant', content: reply });
      typing.remove();
      var lrow = addMessage(reply, 'bot'); return finish(reply);
    }

    if (provReady()) {
      applyTokenReset();
      if (tokensExhaustedServerOrLocal()) {
        var limitMsg = 'Limite de tokens atingido. Para continuar a falar com a IA, compra tokens nas Configurações (⚙ → Uso da IA → Comprar tokens). Os comandos locais de texto continuam a funcionar.';
        typing.remove();
        var xrow = addMessage(limitMsg, 'bot', { error: true }); history.push({ role: 'user', content: opts.displayText || text });
        history.push({ role: 'assistant', content: limitMsg });
        return finish(limitMsg);
      }
      if (!opts.skipUserPush) history.push({ role: 'user', content: opts.displayText || text });
      var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      currentAbort = controller;
      setBusy(true);
      var bubbleEl = typing.querySelector('.bubble');
      var typingCleared = false;
      try {
        reply = await callApi(opts.callText || llmText, {
          signal: controller ? controller.signal : undefined,
          imageDataUrl: opts.imageDataUrl || null,
          onDelta: function (partial) {
            if (!typingCleared) { typingCleared = true; hideTyping(typing); bubbleEl.classList.add('streaming'); }
            streamedFull = partial;
            renderMd(bubbleEl, partial);
            messagesEl.scrollTop = messagesEl.scrollHeight;
          }
        });
        fromApi = true;
      } catch (e) {
        if (e && e.aborted) {
          var partial = streamedFull || e.partial || '';
          if (partial.trim()) {
            renderMd(bubbleEl, partial); messagesEl.scrollTop = messagesEl.scrollHeight;
            history.push({ role: 'assistant', content: partial });
            lastUserText = text;
          } else {
            typing.remove();
            var erow = addMessage('Resposta parada. Escreve outra vez ou tenta de novo.', 'bot', { error: true }); cleanupHistoryOnError();
            saveConversation();
          }
          setBusy(false); sending = false;
          return partial || null;
        }
        cleanupHistoryOnError();
        replyIsError = true;
        if (e && e.status === 429) {
          reply = 'Limite da IA atingido (HTTP 429). ' +
            'Espera um pouco, ou usa os comandos locais: escreve "Ajuda".';
        } else {
          reply = 'Não consegui ligar à IA (erro ' + (e && e.message ? e.message : e) + '). Verifica a ligação e tenta outra vez, ou usa os comandos locais: escreve "Ajuda".';
        }
      } finally {
        currentAbort = null;
        setBusy(false);
      }
      if (reply && fromApi) history.push({ role: 'assistant', content: reply });
      bubbleEl.classList.remove('streaming');
      if (fromApi && reply && streamedFull) { messagesEl.scrollTop = messagesEl.scrollHeight;
      } else if (fromApi && reply === '') {
        // Só tool call (sem texto): a acção/cartão já foi tratado; não
        // deixar bolha vazia nem mensagem de erro por baixo.
        typing.remove();
      } else {
        typing.remove();
        var row = addMessage(reply, 'bot', replyIsError ? { error: true } : {}); }
      return finish(reply);
    }

    // Sem chave: websearch cai para Google (comportamento anterior preservado)
    if (intent && intent.type === 'websearch') {
      reply = 'A pesquisar "' + intent.query + '" no Google…';
      typing.remove();
      var grow = addMessage(reply, 'bot'); try { window.open('https://www.google.com/search?q=' + encodeURIComponent(intent.query), '_blank'); } catch (e) {}
      history.push({ role: 'user', content: text });
      history.push({ role: 'assistant', content: reply });
      return finish(reply);
    }

    reply = fallbackReply();
    history.push({ role: 'user', content: text });
    history.push({ role: 'assistant', content: reply });
    typing.remove();
    var frow = addMessage(reply, 'bot'); return finish(reply);
  }

  function send(text, opts) {
    opts = opts || {};
    text = (text || '').trim();
    if (!text && !opts.imageDataUrl) return Promise.resolve(null);
    if (sending || currentAbort) return Promise.resolve(null);
    lastUserText = text;
    if (opts.imageDataUrl) {
      var row = addMessage(text || '📷 Foto', 'user');
      var imgWrap = document.createElement('div');
      imgWrap.className = 'photo-wrap';
      var im = document.createElement('img');
      im.src = opts.imageDataUrl; im.alt = 'Foto enviada';
      imgWrap.appendChild(im); row.querySelector('.bubble').appendChild(imgWrap);
    } else {
      addMessage(text, 'user');
    }
    var result = respond(text || 'Descreve esta imagem e responde ao que vês nela.', {
      displayText: text || '📷 Foto',
      callText: text || 'Descreve esta imagem.',
      imageDataUrl: opts.imageDataUrl || null
    });
    inputEl.value = '';
    autosizeInput();
    return Promise.resolve(result);
  }

  stopBtn.addEventListener('click', function () {
    if (currentAbort) { try { currentAbort.abort(); } catch (e) {} setBusy(false); }
  });

  function autosizeInput() {
    if (!inputEl || inputEl.tagName !== 'TEXTAREA') return;
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(inputEl.scrollHeight, 128) + 'px';
  }
  if (inputEl) {
    inputEl.addEventListener('input', autosizeInput);
    inputEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        send(inputEl.value);
      }
    });
  }
  // Teclado virtual: mantém a última mensagem visível quando a viewport muda
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', function () {
      var nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 160;
      if (nearBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
      autosizeInput();
    });
  }
  $('composer').addEventListener('submit', function (e) { e.preventDefault(); send(inputEl.value); });
  $('chips').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-q]'); if (btn) send(btn.dataset.q);
  });

  // ---------- Voz entrada ----------
  // Fábrica de reconhecimento para o ditado de uma vez (microfone). Devolve
  // null sem suporte — nunca finge que ouviu. Uma sessão de cada vez:
  // start() ignora chamadas duplicadas.
  var micBtn = $('micBtn');
  var listening = false;
  function speechRecognitionCtor() {
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }
  function createRecognition(opts) {
    opts = opts || {};
    var SR = speechRecognitionCtor();
    if (!SR) return null;
    var rec = null, started = false, stopped = false;
    return {
      start: function () {
        if (started) return;
        started = true;
        try {
          rec = new SR();
          rec.lang = locale();
          rec.interimResults = !!opts.interimResults;
          rec.continuous = false;
          rec.maxAlternatives = 1;
          rec.onstart = function () { if (opts.onStart) opts.onStart(); };
          rec.onresult = function (ev) {
            var interim = '', finalText = '';
            for (var i = ev.resultIndex; i < ev.results.length; i++) {
              var r = ev.results[i];
              if (!r || !r[0]) continue;
              if (r.isFinal) finalText += r[0].transcript;
              else interim += r[0].transcript;
            }
            if (interim && opts.onInterim) opts.onInterim(interim);
            if (finalText && opts.onFinal) opts.onFinal(finalText.trim());
          };
          rec.onerror = function (ev) { if (opts.onError) opts.onError((ev && ev.error) || 'error'); };
          rec.onend = function () { started = false; if (opts.onEnd) opts.onEnd(); };
          rec.start();
        } catch (e) {
          started = false;
          if (opts.onError) opts.onError('start-failed');
          if (opts.onEnd) opts.onEnd();
        }
      },
      stop: function () {
        if (stopped) return; stopped = true;
        try { if (rec) rec.stop(); } catch (e) {}
      },
      abort: function () {
        if (stopped) return; stopped = true;
        try { if (rec) rec.abort(); } catch (e) {}
      }
    };
  }

  // Ditado de uma vez: interim vai para a caixa de texto; o final envia.
  var singleRec = null;
  function setMicListening(on) {
    listening = on;
    if (micBtn) {
      micBtn.classList.toggle('listening', on);
      micBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      micBtn.setAttribute('aria-label', on ? 'Parar de ouvir' : 'Falar uma mensagem');
    }
  }
  function stopSingle() {
    setMicListening(false);
    if (singleRec) { singleRec.stop(); singleRec = null; }
  }
  function startSingleListening() {
    if (listening) { stopSingle(); return; }
    if (!speechRecognitionCtor()) {
      addMessage('Este navegador não suporta voz. No Android usa o Chrome; no iPhone usa texto ou o Safari atual. Para falar, escreve a tua pergunta.', 'bot', { error: true });
      return;
    }
    stopSpeaking();
    singleRec = createRecognition({
      interimResults: true,
      onStart: function () { setMicListening(true); setStatus('a ouvir… fala agora'); },
      onInterim: function (t) { inputEl.value = t; autosizeInput(); },
      onFinal: function (t) {
        setMicListening(false); singleRec = null;
        if (t) send(t);
        else if (inputEl) inputEl.focus();
      },
      onError: function (code) {
        setMicListening(false); singleRec = null;
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          addMessage('Permissão de microfone negada. Autoriza o microfone para este site e toca no microfone outra vez.', 'bot', { error: true });
        } else if (code === 'audio-capture') {
          addMessage('Não encontrei nenhum microfone neste dispositivo.', 'bot', { error: true });
        } else if (code === 'network') {
          addMessage('Falhou a ligação do reconhecimento de voz. Verifica a internet e tenta outra vez.', 'bot', { error: true });
        } else if (code !== 'aborted') {
          setStatus('Não ouvi nada. Tenta outra vez, mais perto do microfone.');
        }
      },
      onEnd: function () {
        if (listening) setMicListening(false);
        singleRec = null;
        if (!sending) setStatus('');
      }
    });
    if (singleRec) { try { singleRec.start(); } catch (e) { setMicListening(false); } }
  }
  if (micBtn) micBtn.addEventListener('click', startSingleListening);


  // ---------- Foto / visão ----------
  var photoBtnLabel = $('photoBtn');
  if (photoBtnLabel) {
    photoBtnLabel.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); photoBtnLabel.click(); }
    });
  }
  var photoInput = $('photoInput');
  if (photoInput) {
    photoInput.addEventListener('change', function () {
      var file = photoInput.files && photoInput.files[0];
      photoInput.value = '';
      if (!file) return;
      if (!provReady()) {
        addMessage('Para analisar fotos, a IA ligada à app tem de ter visão e estar ativa. Sem ela, consigo só texto/comandos locais.', 'bot', { error: true });
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        var dataUrl = String(reader.result || '');
        // Comprime: redimensiona p/ máx 1024px antes de enviar (menos tokens/latência)
        var img = new Image();
        img.onload = function () {
          try {
            var maxSide = 1024;
            var scale = Math.min(1, maxSide / Math.max(img.width, img.height));
            if (scale < 1) {
              var canvas = document.createElement('canvas');
              canvas.width = Math.round(img.width * scale);
              canvas.height = Math.round(img.height * scale);
              canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
              dataUrl = canvas.toDataURL('image/jpeg', 0.85);
            }
          } catch (e) {}
          send(inputEl.value.trim() || 'Descreve esta imagem.', { imageDataUrl: dataUrl });
        };
        img.onerror = function () { send('Não consegui ler esta foto.', {}); };
        img.src = dataUrl;
      };
      reader.readAsDataURL(file);
    });
  }

  // ---------- Painéis ----------
  var lastPanelTrigger = null;
  function showPanel(id) {
    var p = $(id); if (!p) return;
    lastPanelTrigger = document.activeElement;
    p.hidden = false;
    var first = p.querySelector('button,input,select,[tabindex]');
    if (first) { try { first.focus({ preventScroll: true }); } catch (e) {} }
  }
  function hidePanel(id) {
    var p = $(id); if (!p) return;
    var wasOpen = !p.hidden;
    p.hidden = true;
    if (wasOpen && lastPanelTrigger && lastPanelTrigger.focus) {
      try { lastPanelTrigger.focus({ preventScroll: true }); } catch (e) {}
      lastPanelTrigger = null;
    }
  }
  function closeAllPanels() { ['settingsPanel', 'memoryPanel', 'authPanel'].forEach(hidePanel); }
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var open = ['settingsPanel', 'memoryPanel', 'authPanel'].filter(function (id) { var p = $(id); return p && !p.hidden; });
    if (open.length) hidePanel(open[open.length - 1]);
  });

  // Dropdown de idioma desenhado pela app (o popup do <select> nativo
  // ignora o tema em telas pequenas). O <select> oculto continua a ser a
  // fonte do valor para o Guardar não mudar.
  function syncLocaleDropdown() {
    var val = $('cfgLocale') ? $('cfgLocale').value : locale();
    var labels = { 'pt-PT': 'Português (pt-PT)', 'pt-BR': 'Brasil (pt-BR)' };
    var txt = $('localeBtnText');
    if (txt) txt.textContent = labels[val] || labels['pt-PT'];
    document.querySelectorAll('#localeMenu [role="option"]').forEach(function (btn) {
      var selected = btn.getAttribute('data-value') === val;
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (!btn.querySelector('.check-mark')) {
        var mark = document.createElement('span');
        mark.className = 'check-mark'; mark.setAttribute('aria-hidden', 'true'); mark.textContent = '✓';
        btn.appendChild(mark);
      }
    });
  }
  function setLocaleDropdown(open) {
    var menu = $('localeMenu'), btn = $('localeBtn');
    if (!menu || !btn) return;
    menu.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      var sel = menu.querySelector('[aria-selected="true"]') || menu.querySelector('button');
      if (sel) { try { sel.focus({ preventScroll: true }); } catch (e) {} }
    }
  }
  function initLocaleDropdown() {
    var btn = $('localeBtn'), menu = $('localeMenu'), sel = $('cfgLocale');
    if (!btn || !menu || !sel) return;
    syncLocaleDropdown();
    btn.addEventListener('click', function () { setLocaleDropdown(menu.hidden); });
    menu.addEventListener('click', function (e) {
      var opt = e.target.closest('[role="option"]');
      if (!opt) return;
      sel.value = opt.getAttribute('data-value');
      syncLocaleDropdown();
      setLocaleDropdown(false);
      btn.focus();
    });
    menu.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { setLocaleDropdown(false); btn.focus(); }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        var opts = Array.prototype.slice.call(menu.querySelectorAll('[role="option"]'));
        var i = opts.indexOf(document.activeElement);
        var nx = e.key === 'ArrowDown' ? Math.min(opts.length - 1, i + 1) : Math.max(0, i - 1);
        if (opts[nx]) opts[nx].focus();
      }
    });
    document.addEventListener('click', function (e) {
      if (!menu.hidden && !e.target.closest('#localeDropdown')) setLocaleDropdown(false);
    });
  }

  // ---------- Permissões da IA (Fase 1: âmbitos + confirmação) ----------
  var permissions = load('mia_permissions_v1', { aiActions: false, 'apps.open': false, 'share.text': false, 'calendar.read': false });
  function savePermissions() { save('mia_permissions_v1', permissions); }
  function permGranted(scope) {
    return !!(permissions.aiActions && permissions[scope]);
  }
  function auditToolRun(tool, scope, outcome, detail) {
    try {
      var runs = load('mia_tool_runs', []);
      runs.push({ tool: tool, scope: scope, outcome: outcome, detail: detail ? String(detail).slice(0, 160) : '', at: Date.now() });
      save('mia_tool_runs', runs.slice(-200));
    } catch (e) {}
  }
  function isNativeApp() {
    try { return !!(window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform() !== 'web'); }
    catch (e) { return false; }
  }
  function syncPermControls() {
    if ($('cfgAiActions')) $('cfgAiActions').checked = !!permissions.aiActions;
    if ($('cfgPermAppsOpen')) $('cfgPermAppsOpen').checked = !!permissions['apps.open'];
    if ($('cfgPermShare')) $('cfgPermShare').checked = !!permissions['share.text'];
    if ($('cfgPermCalendar')) $('cfgPermCalendar').checked = !!permissions['calendar.read'];
    var dis = !permissions.aiActions;
    ['cfgPermAppsOpen', 'cfgPermShare', 'cfgPermCalendar'].forEach(function (id) {
      var el = $(id); if (el) el.disabled = dis;
    });
    var crow = $('cfgPermCalendarRow');
    if (crow) crow.style.display = isNativeApp() ? '' : 'none';
  }
  // Cartão de confirmação no chat: a IA propõe, o utilizador decide.
  function confirmToolCard(opts) {
    return new Promise(function (resolve) {
      var row = document.createElement('div');
      row.className = 'row bot tool-confirm-row';
      var main = document.createElement('div');
      main.className = 'msg-main tool-confirm';
      main.setAttribute('role', 'group');
      main.setAttribute('aria-label', 'Confirmar acção da Mia');
      var title = document.createElement('p');
      title.className = 'tool-confirm-title';
      title.textContent = opts.title || 'A Mia quer fazer isto:';
      var detail = document.createElement('p');
      detail.className = 'tool-confirm-detail';
      detail.textContent = opts.detail || '';
      var actions = document.createElement('div');
      actions.className = 'tool-confirm-actions';
      var yes = document.createElement('button');
      yes.type = 'button'; yes.className = 'primary btn-small'; yes.textContent = opts.confirmLabel || 'Confirmar';
      var no = document.createElement('button');
      no.type = 'button'; no.className = 'secondary btn-small'; no.textContent = 'Cancelar';
      function done(v) {
        yes.disabled = true; no.disabled = true;
        main.classList.add(v ? 'tool-done-yes' : 'tool-done-no');
        resolve(v);
      }
      yes.addEventListener('click', function () { done(true); });
      no.addEventListener('click', function () { done(false); });
      actions.appendChild(yes); actions.appendChild(no);
      main.appendChild(title); main.appendChild(detail); main.appendChild(actions);
      row.appendChild(main);
      messagesEl.appendChild(row);
      messagesEl.scrollTop = messagesEl.scrollHeight;
      try { yes.focus({ preventScroll: true }); } catch (e) {}
    });
  }

  // Fase 2: executar a proposta da IA — sempre com cartão e veto por âmbito.
  var TOOL_SCOPES = { open_url: 'apps.open', share_text: 'share.text', list_today_events: 'calendar.read' };
  function capPlugin(name) {
    try {
      var reg = window.Capacitor && window.Capacitor.Plugins;
      return reg ? reg[name] : null;
    } catch (e) { return null; }
  }
  async function readTodayEvents() {
    var cal = capPlugin('Calendar');
    if (!cal) throw new Error('plugin de calendario indisponivel neste aparelho');
    var perms = await cal.checkPermissions();
    if (!perms || perms.readCalendar !== 'granted') {
      perms = await cal.requestPermissions({ permissions: ['readCalendar'] });
    }
    if (!perms || perms.readCalendar !== 'granted') throw new Error('permissao de calendario negada');
    var now = new Date();
    var start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var end = start + 24 * 3600 * 1000;
    var res = await cal.findEvents({ startDate: start, endDate: end });
    var events = ((res && res.events) || []).slice(0, 20).map(function (ev) {
      var when = ev.isAllDay ? 'todo o dia' : new Date(ev.startDate).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
      return (ev.title || '(sem titulo)') + ' — ' + when + (ev.location ? ' @ ' + ev.location : '');
    });
    return events.length ? ('Hoje tens ' + events.length + ' evento(s): ' + events.join('; ')) : 'Não tens eventos para hoje.';
  }
  function handleProposedTool(call) {
    if (!call || !call.name) return;
    var scope = TOOL_SCOPES[call.name] || '';
    var args = call.arguments || {};
    if (!scope || !permGranted(scope)) {
      auditToolRun(call.name, scope || 'unknown', 'denied-scope', JSON.stringify(args).slice(0, 160));
      return;
    }
    var title, detail, confirmLabel, run;
    if (call.name === 'open_url') {
      var url = String(args.url || '');
      if (!/^https:\/\//i.test(url)) { auditToolRun(call.name, scope, 'invalid', url); return; }
      title = 'A Mia quer abrir isto:';
      detail = args.label ? (String(args.label) + ' — ' + url) : url;
      confirmLabel = 'Abrir';
      run = function () { try { window.open(url, '_blank'); } catch (e) {} return 'aberto'; };
    } else if (call.name === 'list_today_events') {
      if (!isNativeApp()) { auditToolRun(call.name, scope, 'not-native', ''); return; }
      title = 'A Mia quer ler o calendário de hoje:';
      detail = 'Só os teus eventos de hoje (títulos, horas e local). Nada sai daqui sem confirmares.';
      confirmLabel = 'Ler calendário';
      run = function () { return readTodayEvents(); };
    } else if (call.name === 'share_text') {
      var text = String(args.text || '');
      if (!text) { auditToolRun(call.name, scope, 'invalid', ''); return; }
      title = 'A Mia quer partilhar isto:';
      detail = text;
      confirmLabel = 'Partilhar';
      run = function () {
        if (navigator.share) { navigator.share({ title: args.title || 'Mia', text: text }).catch(function () {}); return 'partilha aberta'; }
        return 'partilha indisponivel neste aparelho';
      };
    } else {
      auditToolRun(call.name, scope, 'unknown-tool', '');
      return;
    }
    confirmToolCard({ title: title, detail: detail, confirmLabel: confirmLabel }).then(function (ok) {
      auditToolRun(call.name, scope, ok ? 'confirmed' : 'cancelled', detail);
      if (!ok) return;
      Promise.resolve()
        .then(function () { return run(); })
        .then(function (result) {
          auditToolRun(call.name, scope, 'done', String(result || '').slice(0, 160));
          addMessage(result === 'aberto' ? 'Feito — aberto.' : String(result || 'Feito.'), 'bot');
        })
        .catch(function (err) {
          auditToolRun(call.name, scope, 'failed', String(err && err.message ? err.message : err));
          addMessage('Não consegui fazer isso (' + (err && err.message ? err.message : err) + ').', 'bot');
        });
    });
  }

  function openSettings() {
    $('cfgName').value = settings.name; $('cfgVoice').checked = !!settings.voice;
    $('cfgLocale').value = locale();
    syncLocaleDropdown();
    setLocaleDropdown(false);
    $('cfgNotify').checked = !!settings.notify;
    syncPermControls();
    renderUsage();
    showPanel('settingsPanel');
    renderMemoryList();
  }
  if ($('settingsBtn')) $('settingsBtn').addEventListener('click', openSettings);
  $('closeSettings').addEventListener('click', function () { hidePanel('settingsPanel'); });
  $('settingsPanel').addEventListener('click', function (e) { if (e.target === $('settingsPanel')) hidePanel('settingsPanel'); });

  function buyPack(pack) {
    if (!pack || !pack.tokens) return;
    applyTokenReset();
    tokenUsage.purchased = (tokenUsage.purchased || 0) + pack.tokens;
    tokenUsage.updatedAt = Date.now();
    if (!tokensExhausted()) tokenUsage.exhaustedAt = null;
    save('mia_token_usage', tokenUsage);
    if (pack.url) { try { window.open(pack.url, '_blank', 'noopener'); } catch (e) {} }
    var note = $('buyNote');
    if (note) {
      note.hidden = false;
      note.textContent = 'Adicionados ' + fmtInt(pack.tokens) + ' tokens (' + pack.label + ').';
    }
    renderUsage();
  }
  function renderTokenPacks() {
    var host = $('tokenPacks');
    if (!host) return;
    host.innerHTML = '';
    var P = window.MiaProviders;
    var packs = (P && P.TOKEN_PACKS) || [];
    packs.forEach(function (pack) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'secondary token-pack';
      var left = document.createElement('span');
      left.textContent = pack.label || (pack.tokens + ' tokens');
      btn.appendChild(left);
      if (pack.price) {
        var right = document.createElement('span');
        right.textContent = pack.price;
        btn.appendChild(right);
      }
      btn.addEventListener('click', function () { buyPack(pack); });
      host.appendChild(btn);
    });
  }
  if ($('buyTokensBtn')) {
    $('buyTokensBtn').addEventListener('click', function () {
      var host = $('tokenPacks');
      if (!host) return;
      var opening = host.hidden;
      host.hidden = !opening;
      $('buyTokensBtn').setAttribute('aria-expanded', opening ? 'true' : 'false');
      if (opening) renderTokenPacks();
    });
  }

  $('saveSettings').addEventListener('click', function () {
    settings.name = $('cfgName').value.trim() || 'Mia';
    settings.voice = $('cfgVoice').checked;
    settings.locale = $('cfgLocale').value === 'pt-BR' ? 'pt-BR' : 'pt-PT';
    // provider/apiKey/model/endpoint/proxyUrl NÃO são tocados aqui: sem UI
    // de provedor, ficam como estavam (CUSTOM_API em providers.js manda;
    // valores antigos gravados continuam a ser respeitados).
    settings.notify = $('cfgNotify').checked;
    permissions.aiActions = !!($('cfgAiActions') && $('cfgAiActions').checked);
    permissions['apps.open'] = !!(permissions.aiActions && $('cfgPermAppsOpen') && $('cfgPermAppsOpen').checked);
    permissions['share.text'] = !!(permissions.aiActions && $('cfgPermShare') && $('cfgPermShare').checked);
    permissions['calendar.read'] = !!(permissions.aiActions && $('cfgPermCalendar') && $('cfgPermCalendar').checked);
    savePermissions();
    persist();
    if (settings.notify && 'Notification' in window) {
      try { Notification.requestPermission(); } catch (e) {}
    }
    hidePanel('settingsPanel');
    addMessage('Configurações guardadas. Sou a ' + settings.name + '.', 'bot');
  });

  function renderMemoryList() {
    var el = $('memoryList');
    if (!el) return;
    el.innerHTML = '';
    if (!memory.facts.length) {
      var p = document.createElement('p'); p.className = 'hint';
      p.textContent = 'Sem factos guardados. Diz "lembra-te que o meu nome é Júlio".';
      el.appendChild(p); return;
    }
    memory.facts.forEach(function (fact, idx) {
      var row = document.createElement('div'); row.className = 'mem-item';
      var span = document.createElement('span'); span.textContent = fact;
      var btn = document.createElement('button'); btn.type = 'button'; btn.textContent = 'Apagar';
      btn.addEventListener('click', function () {
        memory.facts.splice(idx, 1); saveMemory(); renderMemoryList();
      });
      row.appendChild(span); row.appendChild(btn);
      el.appendChild(row);
    });
  }
  if ($('openMemoryBtn')) $('openMemoryBtn').addEventListener('click', function () { renderMemoryList(); showPanel('memoryPanel'); });
  if ($('closeMemory')) $('closeMemory').addEventListener('click', function () { hidePanel('memoryPanel'); });
  if ($('memoryPanel')) $('memoryPanel').addEventListener('click', function (e) { if (e.target === $('memoryPanel')) hidePanel('memoryPanel'); });

  // ---------- Sidebar (conversas / nova / configurações) ----------
  var appShell = $('appShell'), scrimEl = $('sidebarScrim'), sidebarBtnEl = $('sidebarBtn');
  function isSidebarOpenMobile() { return !!(appShell && appShell.classList.contains('sidebar-open')); }
  function setSidebarOpen(open) {
    if (!appShell) return;
    var desktop = window.innerWidth >= 760;
    if (!desktop) {
      appShell.classList.toggle('sidebar-open', open);
      if (scrimEl) scrimEl.hidden = !open;
    } else {
      appShell.classList.toggle('sidebar-hidden', !open);
      if (scrimEl) scrimEl.hidden = true;
    }
    if (sidebarBtnEl) sidebarBtnEl.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) refreshConvList();
  }
  function isSidebarVisible() {
    if (window.innerWidth >= 760) return !!appShell && !appShell.classList.contains('sidebar-hidden');
    return isSidebarOpenMobile();
  }
  function closeSidebarMobile() { if (window.innerWidth < 760) setSidebarOpen(false); }
  if (sidebarBtnEl) sidebarBtnEl.addEventListener('click', function () { setSidebarOpen(!isSidebarVisible()); });
  if ($('sidebarHideBtn')) $('sidebarHideBtn').addEventListener('click', function () { setSidebarOpen(false); });
  if (scrimEl) scrimEl.addEventListener('click', function () { setSidebarOpen(false); });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && isSidebarOpenMobile()) setSidebarOpen(false);
  });
  if ($('sidebarNewBtn')) $('sidebarNewBtn').addEventListener('click', function () {
    newConversation(false);
    closeSidebarMobile();
    var ti = $('textInput'); if (ti) ti.focus();
  });
  if ($('sidebarSettingsBtn')) $('sidebarSettingsBtn').addEventListener('click', function () {
    closeSidebarMobile();
    openSettings();
  });

  $('wipeBtn').addEventListener('click', function () {
    if (!confirm('Apagar tarefas, lembretes, conversas, memória e configurações deste telemóvel?')) return;
    ['mia_settings', 'mia_tasks', 'mia_reminders', 'mia_convs_v1', 'mia_memory_v1', 'mia_token_usage', 'mia_account', 'mia_session'].forEach(function (k) {
      try { localStorage.removeItem(k); } catch (e) {}
    });
    if (store) { store.clearConversations(); store.putMemory({ facts: [] }); }
    location.reload();
  });

  // Briefing matinal ao abrir (se ainda não visto hoje)
  function maybeMorningBriefing() {
    try {
      var key = 'mia_brief_' + new Date().toISOString().slice(0, 10) + '_' + locale();
      if (load(key, false)) return;
      save(key, true);
      var pend = tasks.filter(function (t) { return !t.done; });
      var h = new Date().getHours();
      if (h < 12 && pend.length) {
        var msg = 'Bom dia! Tens ' + pend.length + ' tarefa(s) pendente(s): ' +
          pend.slice(0, 3).map(function (t) { return t.text; }).join(', ') + '.';
        setTimeout(function () { var r = addMessage(msg, 'bot'); }, 600);
      }
    } catch (e) {}
  }

  // Partilha (PWA share_target): ?shared_text=...
  function handleShared() {
    try {
      var params = new URLSearchParams(location.search);
      var shared = params.get('shared_text') || params.get('shared_title') || '';
      if (shared && shared.trim()) {
        setTimeout(function () {
          send('Resume este texto que partilhei contigo: ' + shared.trim().slice(0, 4000));
        }, 400);
        history.replaceState({}, document.title, location.pathname);
      }
    } catch (e) {}
  }

  // Ponte para auth.js: mensagens no chat, fecho da gaveta e uso do servidor.
  window.MiaApp = {
    addMessage: function (text, who) { return addMessage(text, who); },
    closeSidebarMobile: function () { closeSidebarMobile(); },
    onServerUsage: function (usage) {
      serverUsage = usage || null;
      renderUsage();
    }
  };

  // ---------- Boot ----------
  applyName();
  initThemeToggle();
  initLocaleDropdown();
  applyTokenReset();
  renderUsage();
  updateChipsVisibility();
  var bootPromise = (store ? store.init().then(function () { return loadMemory(); }) : Promise.resolve())
    .then(function () { return store ? store.listConversations() : []; })
    .then(function (list) {
      if (list && list.length) {
        openConversation(list[0].id);
      } else {
        currentConvId = newId('c'); convCreatedAt = nowIso();
        addMessage(welcomeText(), 'bot');
        saveConversation();
      }
      refreshConvList();
      maybeMorningBriefing();
      handleShared();
    })
    .catch(function () {
      currentConvId = newId('c'); convCreatedAt = nowIso();
      addMessage(welcomeText(), 'bot');
    });

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').then(function (reg) {
      // Ao abrir, pergunta ja se ha versao nova (com o HTML network-first,
      // a proxima abertura usa-a logo; sem isto o cache antigo impera).
      try { reg.update(); } catch (e) {}
      var refreshing = false;
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (refreshing) return;
        refreshing = true;
        location.reload();
      });
    }).catch(function () {});
  }
})();
