/* Ponte Fase 3 (Capacitor/Android) — deteta contexto nativo e expõe ações seguras.
   Na PWA/browser, tudo degrada para "indisponível" e a Mia continua a funcionar.
   Ações irreversíveis (chamar/enviar) SEMPRE pedem confirmação no ecrã antes. */
(function (global) {
  'use strict';

  function cap() {
    return global.Capacitor || null;
  }
  function isNative() {
    var c = cap();
    return !!(c && typeof c.isNativePlatform === 'function' && c.isNativePlatform());
  }
  function platform() {
    var c = cap();
    return c && c.getPlatform ? c.getPlatform() : 'web';
  }

  function confirmAction(message) {
    return Promise.resolve(typeof confirm !== 'undefined' ? confirm(message) : false);
  }

  // Abre WhatsApp com texto pré-preenchido (NÃO envia sozinho). Requer plugin ou fallback wa.me.
  function openWhatsApp(phone, text) {
    var clean = String(phone || '').replace(/[^\d+]/g, '');
    var url = 'https://wa.me/' + encodeURIComponent(clean) + (text ? '?text=' + encodeURIComponent(text) : '');
    if (isNative()) {
      var c = cap();
      // Sem plugin de contactos na v1: cai para o navegador/wa.me, que abre a app WhatsApp.
      if (c && c.Plugins && c.Plugins.Browser) {
        return c.Plugins.Browser.open({ url: url }).then(function () { return true; });
      }
    }
    try { window.open(url, '_blank'); return Promise.resolve(true); }
    catch (e) { return Promise.resolve(false); }
  }

  function callPhone(number) {
    var clean = String(number || '').replace(/[^\d+]/g, '');
    return confirmAction('Ligar para ' + clean + '?').then(function (ok) {
      if (!ok) return false;
      try {
        if (isNative()) {
          var c = cap();
          if (c && c.Plugins && c.Plugins.App) {
            // Tel: URL handler — melhor esforço; sem plugin telefónico, abre via location.
          }
        }
        window.location.href = 'tel:' + clean;
        return true;
      } catch (e) { return false; }
    });
  }

  function shareText(title, text, url) {
    if (navigator.share) {
      return navigator.share({ title: title, text: text, url: url }).then(function () { return true; }).catch(function () { return false; });
    }
    return Promise.resolve(false);
  }

  var api = {
    isNative: isNative, platform: platform,
    openWhatsApp: openWhatsApp, callPhone: callPhone, shareText: shareText,
    confirmAction: confirmAction
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.MiaNative = api;
})(typeof window !== 'undefined' ? window : globalThis);
