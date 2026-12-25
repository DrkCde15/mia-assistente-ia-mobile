/* Persistência da Mia — IndexedDB com fallback para localStorage.
   Guarda: conversas (id, título, mensagens) e memória do utilizador (factos).
   Sem DOM. Em Node/testes usa só o fallback em memória. */
(function (global) {
  'use strict';

  var DB_NAME = 'mia-db';
  var DB_VERSION = 1;
  var idb = null;
  var idbOk = false;
  var memFallback = { conversations: {}, memory: null };

  function lsGet(key, fallback) {
    try {
      var raw = (typeof localStorage !== 'undefined') ? localStorage.getItem(key) : null;
      if (raw === null) return fallback;
      var v = JSON.parse(raw);
      return v === null ? fallback : v;
    } catch (e) { return fallback; }
  }
  function lsSet(key, value) {
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }

  function openDb() {
    return new Promise(function (resolve) {
      if (typeof indexedDB === 'undefined') { resolve(null); return; }
      var req;
      try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch (e) { resolve(null); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('conversations')) db.createObjectStore('conversations', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('memory')) db.createObjectStore('memory', { keyPath: 'id' });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { resolve(null); };
    });
  }

  function txDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { if (tx.error) reject(tx.error); else reject(new Error('tx')); };
      tx.onabort = function () { reject(new Error('abort')); };
    });
  }
  function reqToPromise(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('idb')); };
    });
  }

  function init() {
    return openDb().then(function (db) {
      idb = db; idbOk = !!db;
      if (idbOk) {
        // Migração suave: se existirem conversas no fallback antigo, ficam lá acessíveis via fallback reads.
      }
      return idbOk;
    });
  }

  function fallbackList() {
    var map = lsGet('mia_convs_v1', null);
    if (map && typeof map === 'object') return Object.keys(map).map(function (k) { return map[k]; });
    return Object.keys(memFallback.conversations).map(function (k) { return memFallback.conversations[k]; });
  }
  function fallbackPut(conv) {
    memFallback.conversations[conv.id] = conv;
    var map = lsGet('mia_convs_v1', {}) || {};
    map[conv.id] = conv;
    lsSet('mia_convs_v1', map);
  }
  function fallbackDelete(id) {
    delete memFallback.conversations[id];
    var map = lsGet('mia_convs_v1', {}) || {};
    delete map[id];
    lsSet('mia_convs_v1', map);
  }

  function listConversations() {
    if (!idbOk || !idb) return Promise.resolve(fallbackList().sort(byUpdated));
    return reqToPromise(idb.transaction('conversations', 'readonly').objectStore('conversations').getAll())
      .then(function (all) {
        var fb = fallbackList().filter(function (c) {
          return !all.some(function (x) { return x.id === c.id; });
        });
        return all.concat(fb).sort(byUpdated);
      })
      .catch(function () { return fallbackList().sort(byUpdated); });
  }
  function byUpdated(a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); }

  function getConversation(id) {
    if (!idbOk || !idb) return Promise.resolve(memFallback.conversations[id] || (lsGet('mia_convs_v1', {}) || {})[id] || null);
    return reqToPromise(idb.transaction('conversations', 'readonly').objectStore('conversations').get(id))
      .then(function (c) { return c || memFallback.conversations[id] || null; })
      .catch(function () { return memFallback.conversations[id] || null; });
  }

  function putConversation(conv) {
    var copy = JSON.parse(JSON.stringify(conv));
    if (!idbOk || !idb) { fallbackPut(copy); return Promise.resolve(); }
    try {
      var tx = idb.transaction('conversations', 'readwrite');
      tx.objectStore('conversations').put(copy);
      return txDone(tx).catch(function () { fallbackPut(copy); });
    } catch (e) { fallbackPut(copy); return Promise.resolve(); }
  }

  function deleteConversation(id) {
    fallbackDelete(id);
    if (!idbOk || !idb) return Promise.resolve();
    try {
      var tx = idb.transaction('conversations', 'readwrite');
      tx.objectStore('conversations').delete(id);
      return txDone(tx).catch(function () {});
    } catch (e) { return Promise.resolve(); }
  }

  function clearConversations() {
    memFallback.conversations = {};
    lsSet('mia_convs_v1', {});
    if (!idbOk || !idb) return Promise.resolve();
    try {
      var tx = idb.transaction('conversations', 'readwrite');
      tx.objectStore('conversations').clear();
      return txDone(tx).catch(function () {});
    } catch (e) { return Promise.resolve(); }
  }

  function getMemory() {
    if (!idbOk || !idb) {
      var m = lsGet('mia_memory_v1', null);
      return Promise.resolve(m && m.facts ? m : (memFallback.memory || { facts: [] }));
    }
    return reqToPromise(idb.transaction('memory', 'readonly').objectStore('memory').get('main'))
      .then(function (row) {
        if (row && row.facts) return row;
        var m = lsGet('mia_memory_v1', null);
        return m && m.facts ? m : { facts: [] };
      })
      .catch(function () { return { facts: [] }; });
  }

  function putMemory(memory) {
    var copy = { id: 'main', facts: (memory.facts || []).slice() };
    memFallback.memory = { facts: copy.facts };
    lsSet('mia_memory_v1', { facts: copy.facts });
    if (!idbOk || !idb) return Promise.resolve();
    try {
      var tx = idb.transaction('memory', 'readwrite');
      tx.objectStore('memory').put(copy);
      return txDone(tx).catch(function () {});
    } catch (e) { return Promise.resolve(); }
  }

  function available() { return idbOk; }

  var api = {
    init: init, listConversations: listConversations, getConversation: getConversation,
    putConversation: putConversation, deleteConversation: deleteConversation,
    clearConversations: clearConversations, getMemory: getMemory, putMemory: putMemory,
    available: available
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.MiaStore = api;
})(typeof window !== 'undefined' ? window : globalThis);
