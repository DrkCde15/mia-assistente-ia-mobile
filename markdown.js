/* Renderizador Markdown seguro (subconjunto) — sem DOM, testável no Node.
   Segurança: todo o texto é escapado antes de qualquer formatação;
   não há passagem de HTML bruto do provedor/utilizador.
   Links só http/https/mailto. Código em blocos é escapado, nunca executado. */
(function (global) {
  'use strict';

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  var PH_OPEN = '\uE000';
  var PH_CLOSE = '\uE001';

  function inline(escaped) {
    var codes = [];
    // Código inline primeiro, protegido por placeholders (sem formatação dentro).
    escaped = escaped.replace(/`([^`\n]+)`/g, function (m, c) {
      codes.push(c);
      return PH_OPEN + (codes.length - 1) + PH_CLOSE;
    });
    escaped = escaped.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    escaped = escaped.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    escaped = escaped.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    escaped = escaped.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
    );
    // Autolink de URLs soltas (texto já escapado: & vira &amp;, válido em href).
    escaped = escaped.replace(/(^|[\s(])((?:https?:\/\/)[^\s<>"']+)/g, function (m, pre, url) {
      var trail = '';
      // Para antes de uma entidade que era um < > " ' literal no texto original.
      var cut = url.search(/&(?:lt|gt|quot);|&#39;/);
      if (cut >= 0) { trail = url.slice(cut); url = url.slice(0, cut); }
      if (!/&[a-z]+;$/.test(url)) {
        var clean = url.replace(/([.,;:!?]+)$/, '');
        if (clean !== url) { trail = url.slice(clean.length) + trail; url = clean; }
      }
      return pre + '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>' + trail;
    });
    var phRe = new RegExp(PH_OPEN + '(\\d+)' + PH_CLOSE, 'g');
    escaped = escaped.replace(phRe, function (m, i) {
      return '<code>' + codes[parseInt(i, 10)] + '</code>';
    });
    return escaped;
  }

  function inlineText(raw) { return inline(escapeHtml(raw)); }

  function splitRow(line) {
    var t = line.trim();
    if (t.charAt(0) === '|') t = t.slice(1);
    if (t.charAt(t.length - 1) === '|') t = t.slice(0, -1);
    return t.split('|').map(function (c) { return c.trim(); });
  }
  function isTableSep(line) {
    return /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.indexOf('-') >= 0 && line.indexOf('|') >= 0;
  }

  function render(text) {
    var clean = String(text == null ? '' : text).split(PH_OPEN).join('').split(PH_CLOSE).join('');
    var lines = clean.replace(/\r\n?/g, '\n').split('\n');
    var html = '';
    var para = [];
    var listType = null;
    var inFence = false;
    var fenceBuf = [];

    function flushPara() {
      if (para.length) { html += '<p>' + para.join(' ') + '</p>'; para = []; }
    }
    function closeList() {
      if (listType) { html += '</' + listType + '>'; listType = null; }
    }
    function flushAll() { flushPara(); closeList(); }

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var fence = line.match(/^\s*```/);
      if (fence) {
        if (inFence) {
          html += '<pre><code>' + escapeHtml(fenceBuf.join('\n')) + '</code></pre>';
          fenceBuf = []; inFence = false;
        } else {
          flushAll(); inFence = true; fenceBuf = [];
        }
        continue;
      }
      if (inFence) { fenceBuf.push(line); continue; }

      var trimmed = line.trim();
      if (!trimmed) { flushAll(); continue; }

      // Tabela: linha seguida de separador |---|
      if (line.indexOf('|') >= 0 && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        flushAll();
        var head = splitRow(line);
        html += '<div class="md-table-wrap"><table><thead><tr>';
        head.forEach(function (c) { html += '<th>' + inlineText(c) + '</th>'; });
        html += '</tr></thead><tbody>';
        i += 2; // saltar cabeçalho + separador
        while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') >= 0 && lines[i].indexOf('---') < 0) {
          var cells = splitRow(lines[i]);
          html += '<tr>';
          for (var c = 0; c < head.length; c++) html += '<td>' + inlineText(cells[c] || '') + '</td>';
          html += '</tr>';
          i++;
        }
        i--; // o for volta a avançar
        html += '</tbody></table></div>';
        continue;
      }

      var h = trimmed.match(/^(#{1,6})\s+(.*)$/);
      if (h) {
        flushAll();
        var lvl = Math.min(h[1].length + 2, 6); // h1->h3 dentro da bolha, sem saltos de hierarquia
        html += '<h' + lvl + '>' + inlineText(h[2]) + '</h' + lvl + '>';
        continue;
      }
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        flushAll(); html += '<hr>'; continue;
      }
      var bq = trimmed.match(/^>\s?(.*)$/);
      if (bq) {
        flushAll();
        html += '<blockquote>' + inlineText(bq[1]) + '</blockquote>';
        continue;
      }
      var ul = trimmed.match(/^[-*•]\s+(.*)$/);
      if (ul) {
        flushPara();
        if (listType !== 'ul') { closeList(); html += '<ul>'; listType = 'ul'; }
        html += '<li>' + inlineText(ul[1]) + '</li>';
        continue;
      }
      var ol = trimmed.match(/^\d+[.)]\s+(.*)$/);
      if (ol) {
        flushPara();
        if (listType !== 'ol') { closeList(); html += '<ol>'; listType = 'ol'; }
        html += '<li>' + inlineText(ol[1]) + '</li>';
        continue;
      }
      closeList();
      para.push(inlineText(trimmed));
    }
    if (inFence && fenceBuf.length) {
      html += '<pre><code>' + escapeHtml(fenceBuf.join('\n')) + '</code></pre>';
    }
    flushAll();
    return html;
  }

  var api = { render: render, escapeHtml: escapeHtml, inline: inline };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.MarkdownRenderer = api;
})(typeof window !== 'undefined' ? window : globalThis);
