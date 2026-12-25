/* Cérebro local do assistente — sem DOM, testável no Node e no browser. */
(function (global) {
  'use strict';

  var PIADAS = [
    'Porque é que o computador foi ao médico? Porque tinha um vírus.',
    'O que é que um pato disse para a pata? Vem cá, minha pata!',
    'Porque é que o livro de matemática se suicidou? Porque tinha muitos problemas.',
    'Qual é o cúmulo da paciência? Um anão a fazer sabonetes para o exército.'
  ];

  var MOTIVACAO = [
    'Um passo pequeno todos os dias vale mais do que um grande passo de vez em quando.',
    'Não precisas de fazer tudo hoje. Começa pelo próximo passo pequeno.',
    'O progresso conta mais do que a perfeição. Continua.'
  ];

  function normalize(s) {
    return String(s || '').toLowerCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '') // remove marcas de acento (U+0300–U+036F)
      .replace(/÷/g, '/').trim();
  }

  function localeOf(ctx) {
    var l = (ctx && ctx.locale) || 'pt-PT';
    return l === 'pt-BR' ? 'pt-BR' : 'pt-PT';
  }
  function fmt(n, locale) {
    return new Intl.NumberFormat(locale === 'pt-BR' ? 'pt-BR' : 'pt-PT', { maximumFractionDigits: 2 }).format(n);
  }
  function fmtDateTime(d, locale, opts) {
    return d.toLocaleString(locale === 'pt-BR' ? 'pt-BR' : 'pt-PT', opts);
  }

  function num(txt) { return parseFloat(String(txt).replace(',', '.')); }

  function safeCalc(expr) {
    var clean = String(expr).replace(/\s+/g, '');
    if (!clean || !/^[0-9+\-*/().]+$/.test(clean)) return null;
    try {
      var result = Function('"use strict"; return (' + clean + ');')();
      return (typeof result === 'number' && isFinite(result)) ? result : null;
    } catch (e) { return null; }
  }

  function extractTime(n, now) {
    var m = n.match(/(\d{1,2})h(?:(\d{2}))?/);
    if (!m) return null;
    var target = new Date(now);
    target.setHours(parseInt(m[1], 10), m[2] ? parseInt(m[2], 10) : 0, 0, 0);
    if (n.indexOf('amanha') >= 0 || target <= now) target.setDate(target.getDate() + 1);
    return target;
  }

  var UNITS = {
    // unidade normalizada -> [família, fator para a unidade base, símbolo]
    km: ['dist', 1000, 'km'], m: ['dist', 1, 'm'], cm: ['dist', 0.01, 'cm'], mm: ['dist', 0.001, 'mm'],
    mi: ['dist', 1609.344, 'mi'], milhas: ['dist', 1609.344, 'mi'], milha: ['dist', 1609.344, 'mi'],
    kg: ['mass', 1000, 'kg'], g: ['mass', 1, 'g'], gramas: ['mass', 1, 'g'], grama: ['mass', 1, 'g'],
    t: ['mass', 1000000, 't'], toneladas: ['mass', 1000000, 't'], tonelada: ['mass', 1000000, 't'],
    l: ['vol', 1, 'L'], litros: ['vol', 1, 'L'], litro: ['vol', 1, 'L'], ml: ['vol', 0.001, 'mL'],
    h: ['time', 3600, 'h'], horas: ['time', 3600, 'h'], hora: ['time', 3600, 'h'],
    min: ['time', 60, 'min'], minutos: ['time', 60, 'min'], minuto: ['time', 60, 'min'],
    s: ['time', 1, 's'], segundos: ['time', 1, 's'], segundo: ['time', 1, 's'],
    c: ['tempC', 1, '°C'], celsius: ['tempC', 1, '°C'], centigrados: ['tempC', 1, '°C'],
    f: ['tempF', 1, '°F'], fahrenheit: ['tempF', 1, '°F']
  };
  var TEMP_UNITS = { c: 'celsius', celsius: 'celsius', centigrados: 'celsius', f: 'fahrenheit', fahrenheit: 'fahrenheit' };

  function convertUnits(value, fromRaw, toRaw) {
    var from = normalize(fromRaw), to = normalize(toRaw);
    from = from.replace(/.$/, function (ch) { return ch; });
    var fa = UNITS[from], ta = UNITS[to];
    if (!fa || !ta) return null;
    if (TEMP_UNITS[from] || TEMP_UNITS[to]) {
      if (!TEMP_UNITS[from] || !TEMP_UNITS[to]) return null;
      var inC = TEMP_UNITS[from] === 'fahrenheit' ? (value - 32) * 5 / 9 : value;
      var out = TEMP_UNITS[to] === 'fahrenheit' ? (inC * 9 / 5 + 32) : inC;
      return { value: out, fromSym: fa[2], toSym: ta[2] };
    }
    if (fa[0] !== ta[0]) return null;
    var base = value * fa[1];
    return { value: base / ta[1], fromSym: fa[2], toSym: ta[2] };
  }

  function summariseText(text) {
    var clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    var sentences = clean.match(/[^.!?]+[.!?]+/g) || [clean];
    var words = clean.split(/\s+/);
    if (words.length <= 40) return 'Resumo: ' + clean;
    var freq = {};
    clean.toLowerCase().split(/[^a-zà-ÿ0-9]+/i).forEach(function (w) {
      if (w.length >= 4) freq[w] = (freq[w] || 0) + 1;
    });
    var scored = sentences.map(function (s, i) {
      var score = 0;
      s.toLowerCase().split(/[^a-zà-ÿ0-9]+/i).forEach(function (w) { if (freq[w]) score += freq[w]; });
      return { s: s.trim(), score: score - i * 0.01, i: i };
    }).sort(function (a, b) { return b.score - a.score; });
    var top = scored.slice(0, 3).sort(function (a, b) { return a.i - b.i; }).map(function (x) { return x.s; });
    return 'Resumo (' + fmt(words.length) + ' palavras):\n' + top.join(' ');
  }

  function extractTimerMinutes(n) {
    var m = n.match(/temporizador|timer|cronometro/);
    if (!m) return null;
    var numM = n.match(/(\d+(?:[.,]\d+)?)\s*(minutos|min|h|horas|segundos|s)?/);
    if (!numM) return null;
    var v = num(numM[1]); var u = numM[2] || 'min';
    if (u === 'h' || u === 'horas') return v * 60;
    if (u === 's' || u === 'segundos') return v / 60;
    return v;
  }

  function isBareUnitConversion(n) {
    return /^\s*(converte|converter|quanto|calcula)?\s*\d+(?:[.,]\d+)?\s*(km|cm|mm|m|mi|milhas?|kg|g|gramas?|toneladas?|litros?|ml|l|horas?|minutos?|segundos?|celsius|fahrenheit|°c|°f)\s+(em|para)\s+[a-zÀ-ÿ°]+\s*$/.test(n);
  }

  function responderLocal(rawInput, ctx) {
    var raw = String(rawInput || '').trim();
    if (!raw) return null;
    var n = normalize(raw);
    var now = (ctx && ctx.now) || new Date();
    var nome = (ctx && ctx.assistantName) || 'Mia';
    var locale = localeOf(ctx);
    ctx.tasks = (ctx && ctx.tasks) || [];
    ctx.reminders = (ctx && ctx.reminders) || [];
    ctx.memory = (ctx && ctx.memory) || { facts: [] };

    // Percentagem: "15% de 250"
    var pct = n.match(/(\d+(?:[.,]\d+)?)\s*%\s*de\s*(\d+(?:[.,]\d+)?)/);
    if (pct) {
      var p = num(pct[1]), base = num(pct[2]);
      return { reply: fmt(p, locale) + '% de ' + fmt(base, locale) + ' = ' + fmt(base * p / 100, locale) + '.' };
    }

    // Memória explícita: "lembra-te que ...", "o meu nome é ...", "esquece ...", "o que lembras de mim?"
    var memSet = raw.match(/^\s*(?:lembra-te que|guarda que|anota que|decora que)\s+(.+)$/i) ||
      raw.match(/^\s*(?:o meu nome (?:e|é)|chamo-me|meu nome (?:e|é))\s+(.+)$/i);
    if (memSet && memSet[1]) {
      var fact = memSet[1].trim().replace(/\.$/, '');
      if (fact && ctx.memory.facts.indexOf(fact) === -1) ctx.memory.facts.push(fact);
      ctx.memoryDirty = true;
      return { reply: 'Guardado na memória: "' + fact + '". Podes ver/apagar nas Configurações → Memória.' };
    }
    if (/(esquece|apaga da memoria|remove da memoria)/.test(n)) {
      var del = raw.match(/(?:esquece|apaga da memoria|remove da memoria)\s+(?:que\s+)?(.+)$/i);
      if (del) {
        var alvo = del[1].trim().replace(/\.$/, '');
        var idx = ctx.memory.facts.indexOf(alvo);
        if (idx >= 0) { ctx.memory.facts.splice(idx, 1); ctx.memoryDirty = true; return { reply: 'Esquecido: "' + alvo + '".' }; }
        var removed = ctx.memory.facts.filter(function (f) { return normalize(f).indexOf(normalize(alvo)) === -1; });
        if (removed.length !== ctx.memory.facts.length) { ctx.memory.facts = removed; ctx.memoryDirty = true; return { reply: 'Esquecido o que correspondia a "' + alvo + '".' }; }
        return { reply: 'Não encontrei esse facto na memória. Diz "o que lembras de mim?" para veres a lista.' };
      }
    }
    if (/o que lembras de mim|o que sabes sobre mim|minha memoria/.test(n)) {
      if (!ctx.memory.facts.length) return { reply: 'Ainda não guardei nada sobre ti. Diz-me, por exemplo: "lembra-te que o meu nome é Júlio".' };
      return { reply: 'O que lembro de ti:\n' + ctx.memory.facts.map(function (f, i) { return (i + 1) + '. ' + f; }).join('\n') };
    }
    if (/como me chamo|qual e o meu nome|meu nome/.test(n)) {
      for (var fi = 0; fi < ctx.memory.facts.length; fi++) {
        var mm = ctx.memory.facts[fi].match(/meu nome (?:e|é)\s+(.+)$/i) || ctx.memory.facts[fi].match(/chamo-me\s+(.+)$/i) || ctx.memory.facts[fi].match(/nome (?:e|é)\s+(.+)$/i);
        if (mm) return { reply: 'Chamas-te ' + mm[1].trim() + '.' };
      }
    }

    // Temporizador / timer: "temporizador 5 minutos", "timer de 2h"
    var timerMin = extractTimerMinutes(n);
    if (timerMin !== null && timerMin > 0) {
      var delayMs = Math.round(timerMin * 60000);
      var label = fmt(timerMin, locale) + ' min';
      return {
        reply: 'Temporizador de ' + label + ' iniciado. Aviso-te quando acabar (enquanto esta app estiver aberta).',
        reminderDelayMs: delayMs, reminderText: 'Timer de ' + label + ' terminou.', timerMinutes: timerMin
      };
    }

    // Conversão de unidades: "converte 5 km em milhas", "100 celsius em fahrenheit"
    if (isBareUnitConversion(n) || /(converte|converter)/.test(n)) {
      var cu = n.match(/(\d+(?:[.,]\d+)?)\s*([a-zà-ÿ°]+)\s+(?:em|para)\s+([a-zà-ÿ°]+)/);
      if (cu) {
        var cv = convertUnits(num(cu[1]), cu[2], cu[3]);
        if (cv) return { reply: fmt(num(cu[1]), locale) + ' ' + cv.fromSym + ' = ' + fmt(cv.value, locale) + ' ' + cv.toSym + '.' };
        if (/(converte|converter)/.test(n)) return { reply: 'Não consegui converter essas unidades. Ex.: "converte 5 km em milhas" ou "100 celsius em fahrenheit".' };
      }
    }

    // Resumir texto colado: "resume este texto: ..." ou texto longo colado com "resume:"
    var sum = raw.match(/(?:resume|resumir|summarise|summarize)(?:\s+(?:este texto|o texto))?\s*[:\-]\s*([\s\S]{40,})$/i);
    if (sum) {
      return { reply: summariseText(sum[1]) };
    }
    if (/(resume|resumo)/.test(n) && raw.length > 200 && !/^(resume|resumir)\s+(este texto|o texto)\s*[:.]?\s*$/.test(n.trim())) {
      var body = raw.replace(/^\s*(resume|resumir)[^:]*:\s*/i, '');
      if (body.length >= 40) return { reply: summariseText(body) };
    }

    // Cálculo: palavras ("vezes", "mais") ou expressão pura ("25+10")
    var expr = n
      .replace(/(calcula|calcular|quanto e|quanto custa|resolve|por favor)/g, '')
      .replace(/dividido por/g, '/').replace(/vezes/g, '*')
      .replace(/mais/g, '+').replace(/menos/g, '-')
      .replace(/(\d)\s*x\s*(\d)/g, '$1*$2').replace(/,/g, '.');
    var isCalc = /(calcula|calcular|quanto e|quanto custa|resolve)/.test(n) ||
      (/^[0-9+\-*/().\s]+$/.test(expr.trim()) && /[+\-*/]/.test(expr));
    if (isCalc) {
      var r = safeCalc(expr);
      if (r !== null) return { reply: 'O resultado é ' + fmt(r, locale) + '.' };
    }

    // Hora e data
    if (/que horas/.test(n)) {
      return { reply: 'Agora são ' + now.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) + '.' };
    }
    if (/que dia e hoje|data de hoje|que dia.*hoje/.test(n)) {
      return { reply: 'Hoje é ' + now.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) + '.' };
    }
    if (/briefing|resumo do dia|bom dia.*agenda|o que tenho hoje/.test(n)) {
      var pend = ctx.tasks.filter(function (t) { return !t.done; });
      var linhasB = pend.length ? pend.map(function (t, i) { return (i + 1) + '. ' + t.text; }).join('\n') : '(sem tarefas pendentes)';
      return { reply: 'Briefing de hoje (' + now.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long' }) + '):\n• Tarefas pendentes (' + pend.length + '):\n' + linhasB + '\n• Para o tempo, pergunta "tempo em Lisboa" (requer chave/API de clima nas Configurações).' };
    }

    // Adicionar tarefa / lembrete: "adiciona tarefa comprar pão", "lembra-me de ligar amanhã às 9h"
    var add = raw.match(/(?:adiciona(?:r)?|nova tarefa|lembra-me de|lembra-me|anota(?:r)?)\s+(?:tarefa\s+)?(.+)$/i);
    if (add && !/que horas|quem/.test(n)) {
      var texto = add[1]
        .replace(/^\s*(de|a)\s+/i, '')
        .replace(/\s+(amanh[aã]|hoje)?\s*(a|às|as)?\s*\d{1,2}h(\d{2})?.*$/i, '')
        .trim();
      if (texto) {
        ctx.tasks.push({ text: texto, done: false });
        var alvo = extractTime(n, now);
        var delay = (alvo && alvo > now) ? (alvo - now) : null;
        if (delay) ctx.reminders.push({ text: texto, at: alvo.toISOString() });
        return {
          reply: 'Anotado: "' + texto + '".' + (delay ? ' Vou avisar-te às ' +
            alvo.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) +
            ' (enquanto esta app estiver aberta; notificações com app fechada chegam na Fase Android).' : ''),
          reminderDelayMs: delay, reminderText: texto
        };
      }
    }

    // Concluir / apagar tarefa N
    var act = n.match(/(conclui|concluir|marca como feita|apaga|apagar|remove|elimina|remover).*?(\d+)/);
    if (act && /tarefa/.test(n)) {
      var idx = parseInt(act[2], 10) - 1;
      if (ctx.tasks[idx]) {
        var t = ctx.tasks[idx];
        if (/conclui|marca/.test(act[1])) { t.done = true; return { reply: 'Feito! Marquei "' + t.text + '" como concluída.' }; }
        ctx.tasks.splice(idx, 1);
        return { reply: 'Apaguei a tarefa "' + t.text + '".' };
      }
      return { reply: 'Não encontro a tarefa nº ' + act[2] + '. Diz "mostra as minhas tarefas" para veres a lista.' };
    }

    if (/limpa|limpar/.test(n) && /conclui/.test(n)) {
      var antes = ctx.tasks.length;
      ctx.tasks = ctx.tasks.filter(function (t) { return !t.done; });
      return { reply: 'Limpei as tarefas concluídas (' + (antes - ctx.tasks.length) + ' removida(s)).' };
    }

    if (/(lista|mostra|ver|quais)/.test(n) && /(tarefa|lembrete)/.test(n)) {
      if (!ctx.tasks.length) return { reply: 'Ainda não tens tarefas. Diz-me, por exemplo: "adiciona tarefa comprar pão".' };
      var linhas = ctx.tasks.map(function (t, i) {
        return (i + 1) + '. ' + (t.done ? '[feita] ' : '[ ] ') + t.text;
      }).join('\n');
      return { reply: 'As tuas tarefas:\n' + linhas };
    }

    // Abrir / pesquisar
    if (/(abre|abrir|vai para).*(youtube)/.test(n)) return { reply: 'A abrir o YouTube…', action: { type: 'open', url: 'https://www.youtube.com' } };
    if (/(abre|abrir|vai para).*(mapa|maps)/.test(n)) return { reply: 'A abrir o Google Maps…', action: { type: 'open', url: 'https://www.google.com/maps' } };
    var pesquisa = raw.match(/(?:pesquisa|procura|pesquisa no google)\s+(.+)$/i);
    if (pesquisa) {
      return { reply: 'A pesquisar "' + pesquisa[1].trim() + '" no Google…',
        action: { type: 'open', url: 'https://www.google.com/search?q=' + encodeURIComponent(pesquisa[1].trim()) } };
    }

    // Repetir
    var diz = raw.match(/^\s*(diz|repete)\s+(.+)$/i);
    if (diz) return { reply: diz[2] };

    // Piadas e motivação
    if (/piada/.test(n)) return { reply: PIADAS[Math.floor(Math.random() * PIADAS.length)] };
    if (/motiva|frase do dia|inspira/.test(n)) return { reply: MOTIVACAO[Math.floor(Math.random() * MOTIVACAO.length)] };

    // Saudação
    if (/^(ola|olá|bom dia|boa tarde|boa noite|oi)\b/.test(n)) {
      var h = now.getHours();
      var saud = h < 12 ? 'Bom dia' : (h < 19 ? 'Boa tarde' : 'Boa noite');
      return { reply: saud + '! Sou a ' + nome + '. Como posso ajudar-te?' };
    }

    // Identidade e ajuda
    if (/teu nome|quem es tu|quem e voce|o que es/.test(n)) {
      return { reply: 'O meu nome é ' + nome + ' e sou o teu assistente de IA no telemóvel.' };
    }
    if (/ajuda|o que sabes fazer|comandos/.test(n)) {
      return { reply: 'Consigo ajudar-te com:\n• "Que horas são?" / "Que dia é hoje?"\n• "Calcula 12 x 8" ou "15% de 250"\n• "Converte 5 km em milhas"\n• "Temporizador 5 minutos"\n• "Adiciona tarefa comprar pão" / "Mostra as minhas tarefas"\n• "Lembra-te que o meu nome é Júlio" / "O que lembras de mim?"\n• "Briefing" (resumo do dia)\n• "Conta-me uma piada" · "Pesquisa receitas de bolo"\n• Com chave nas Configurações: perguntas livres, "tempo em Lisboa", "100 euros em dólares", traduzir e pesquisar com fontes.' };
    }
    if (/obrigad/.test(n)) return { reply: 'De nada! Estou aqui se precisares.' };
    if (/(tchau|adeus|ate ja|ate logo)/.test(n)) return { reply: 'Até já! Fala comigo quando quiseres.' };

    return null;
  }

  function detectAsyncIntent(rawInput) {
    var raw = String(rawInput || '').trim();
    var n = normalize(raw);
    // Moeda: "100 euros em dólares", "50 USD para EUR", "10€ em USD"
    var CODES = { euro: 'EUR', euros: 'EUR', eur: 'EUR', '€': 'EUR', dolar: 'USD', dolares: 'USD', usd: 'USD', '$': 'USD', libra: 'GBP', libras: 'GBP', gbp: 'GBP', '£': 'GBP', real: 'BRL', reais: 'BRL', brl: 'BRL' };
    function codeOf(tok) {
      var k = normalize(tok);
      if (CODES[k]) return CODES[k];
      var up = String(tok).toUpperCase();
      return /^[A-Z]{3}$/.test(up) ? up : null;
    }
    var cur = raw.match(/(\d+(?:[.,]\d+)?)\s*([^\s]+(?:\s+[^\s]+)?)\s+(?:em|para|to|in)\s+([^\s?.,;]+)/i);
    if (cur) {
      var fromC = codeOf(cur[2]) || codeOf(cur[2].split(/\s+/).pop());
      var toC = codeOf(cur[3]);
      if (fromC && toC) return { type: 'currency', amount: num(cur[1]), from: fromC, to: toC };
    }
    // Tempo/clima: "tempo em Lisboa", "clima no Porto", "vai chover?"
    var wx = raw.match(/(?:tempo|clima|previsao|previsão)\s+(?:em|no|na|para)\s+(.+)$/i) ||
      raw.match(/(?:vai chover|esta frio|está frio|esta calor|está calor|temperatura)\s+(?:em|no|na|para)?\s*(.+)?$/i);
    if (/(tempo|clima)/.test(n) && !/temporizador|timer/.test(n)) {
      var city = wx && wx[1] ? wx[1].trim().replace(/\?$/, '') : '';
      return { type: 'weather', city: city };
    }
    // Tradução: "traduz X para inglês", "como se diz oi em espanhol"
    var tr = raw.match(/(?:traduz(?:ir)?|translate)\s+(.+?)\s+(?:para|to)\s+([a-zA-ZÀ-ÿ ]+)$/i) ||
      raw.match(/como se diz\s+(.+?)\s+em\s+([a-zA-ZÀ-ÿ ]+)$/i);
    if (tr) return { type: 'translate', text: tr[1].trim(), to: tr[2].trim() };
    // Dicionário: "o que significa sinergia", "definição de ..."
    var def = raw.match(/(?:o que significa|significado de|definicao de|definição de|dicionario|dicionário)\s+(.+)$/i);
    if (def) return { type: 'define', term: def[1].trim().replace(/\?$/, '') };
    // Pesquisa com fontes: "pesquisa X na web", "procura notícias sobre X" (sem forçar Google direto)
    var web = raw.match(/(?:pesquisa|procura|busca)(?:\s+na web|\s+noticias|\s+notícias)?\s+(?:sobre\s+)?(.+)$/i);
    if (web && /web|noticias|notícias|fontes|atual|hoje/.test(n)) return { type: 'websearch', query: web[1].trim() };
    return null;
  }

  var api = {
    responderLocal: responderLocal, normalize: normalize, safeCalc: safeCalc,
    fmt: fmt, localeOf: localeOf, convertUnits: convertUnits, summariseText: summariseText,
    detectAsyncIntent: detectAsyncIntent, extractTimerMinutes: extractTimerMinutes
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.AssistantBrain = api;
})(typeof window !== 'undefined' ? window : globalThis);
