/* Conta da Mia (login/cadastro) + perfil na sidebar.
   Dois modos:
   1) Servidor (server/): quando MiaProviders.SERVER_URL está preenchido,
      utilizadores/sessões/tokens vivem na base de dados do servidor.
      Access token (15 min) + refresh rotativo em mia_server_session.
   2) Local (reserva, sem servidor): conta guardada só neste aparelho.
      Senha com hash simples — NÃO é segurança real sem servidor.
   Google: Google Identity Services no cliente + verificação no servidor
   quando há SERVER_URL; sem Client ID configurado, avisa em vez de fingir. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };

  var account = null, session = null, serverSession = null;
  var authMode = 'login';

  function load(key, fallback) {
    try { var v = JSON.parse(localStorage.getItem(key)); return v === null ? fallback : v; }
    catch (e) { return fallback; }
  }
  function save(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {} }

  try {
    account = load('mia_account', null);
    session = load('mia_session', null);
    serverSession = load('mia_server_session', null);
  } catch (e) { account = null; session = null; serverSession = null; }

  function serverUrl() {
    var P = window.MiaProviders;
    var u = (P && P.SERVER_URL) || '';
    return String(u).replace(/\/+$/, '');
  }
  function usingServer() { return !!serverUrl(); }

  function hashPassword(pw) {
    var s = String(pw || ''), h = 5381;
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return 'h' + (h >>> 0).toString(36) + ':' + s.length;
  }
  function firstNameOf(name, email) {
    var n = String(name || '').trim();
    if (n) return n.split(/\s+/)[0];
    var e = String(email || '').split('@')[0] || '';
    return e ? e.charAt(0).toUpperCase() + e.slice(1) : 'Utilizador';
  }
  function emitUsage(usage) {
    try {
      var host = window.MiaApp;
      if (host && host.onServerUsage) host.onServerUsage(usage);
    } catch (e) {}
  }
  function renderProfile() {
    var nameEl = $('profileName'), subEl = $('profileSub'),
        imgEl = $('profileImg'), iconEl = $('profileIcon'),
        logoutBtn = $('logoutBtn');
    if (!nameEl) return;
    if (session) {
      nameEl.textContent = session.name || 'Utilizador';
      nameEl.title = session.email || '';
      if (subEl) subEl.textContent = session.email || 'conta Google';
      if (imgEl && session.picture) {
        imgEl.src = session.picture; imgEl.hidden = false;
        if (iconEl) iconEl.hidden = true;
      } else {
        if (imgEl) imgEl.hidden = true;
        if (iconEl) iconEl.hidden = false;
      }
    } else {
      nameEl.textContent = 'Entrar';
      nameEl.title = '';
      if (subEl) subEl.textContent = 'toca para entrar ou criar conta';
      if (imgEl) imgEl.hidden = true;
      if (iconEl) iconEl.hidden = false;
    }
    if (logoutBtn) logoutBtn.hidden = !session;
    renderManage();
  }
  function authError(msg) {
    var box = $('authError');
    if (!box) return;
    if (!msg) { box.hidden = true; box.textContent = ''; return; }
    box.textContent = msg;
    box.hidden = false;
  }
  function setAuthMode(mode) {
    authMode = mode;
    var isRegister = mode === 'register';
    var title = $('authTitle'), submit = $('authSubmit'),
        wrap = $('authNameWrap'), sw = $('authSwitch'), pw = $('authPassword');
    if (title) title.textContent = isRegister ? 'Criar conta' : 'Entrar';
    if (submit) submit.textContent = isRegister ? 'Criar conta' : 'Entrar';
    if (wrap) wrap.hidden = !isRegister;
    if (sw) sw.textContent = isRegister ? 'Já tens conta? Entrar' : 'Ainda não tens conta? Criar conta';
    if (pw) pw.setAttribute('autocomplete', isRegister ? 'new-password' : 'current-password');
    authError('');
  }
  function setFormVisible(visible) {
    var ids = ['authForm', 'googleSignInBtn', 'authModeLine'];
    for (var i = 0; i < ids.length; i++) { var el = $(ids[i]); if (el) el.hidden = !visible; }
    var div = document.querySelector('.auth-divider');
    if (div) div.hidden = !visible;
  }
  function closeAuth() {
    var p = $('authPanel');
    if (p) p.hidden = true;
  }
  var pendingPicture = null; // data URL da foto escolhida (só entra ao Guardar perfil)
  function renderManage() {
    var manage = $('accountManage');
    if (!manage) return;
    manage.hidden = !session;
    var nameInput = $('profileNameInput');
    if (session) {
      if (nameInput && document.activeElement !== nameInput) nameInput.value = session.name || '';
      var preview = $('profilePreview'), removeBtn = $('removePhotoBtn');
      var current = pendingPicture || session.picture || '';
      if (preview) {
        if (current) { preview.src = current; preview.hidden = false; }
        else preview.hidden = true;
      }
      if (removeBtn) removeBtn.hidden = !current;
    }
    if (usingServer() && session) {
      refreshUsage().then(function (data) {
        var vline = $('emailVerifyLine');
        if (vline && data && data.user) vline.hidden = !!data.user.emailVerified;
      }).catch(function () {});
    }
  }
  function hasServerSessionNow() {
    return !!(serverSession && (serverSession.accessToken || serverSession.refreshToken));
  }
  function openAuth() {
    renderProfile();
    renderManage();
    var needServerLogin = usingServer() && session && !hasServerSessionNow();
    setFormVisible(!session || needServerLogin);
    var hint = $('serverLoginHint');
    if (hint) hint.hidden = !needServerLogin;
    setAuthMode(account && !usingServer() ? 'login' : 'register');
    if (session && !needServerLogin) {
      var t = $('authTitle'); if (t) t.textContent = 'A tua conta';
    } else if (needServerLogin) {
      var t2 = $('authTitle'); if (t2) t2.textContent = 'Entrar no servidor';
    }
    authError('');
    var panel = $('authPanel');
    if (panel) panel.hidden = false;
    var first = session && !needServerLogin ? $('logoutBtn') : ($('authEmail') || $('authSubmit'));
    if (first) { try { first.focus({ preventScroll: true }); } catch (e) {} }
  }

  function applyServerSession(data) {
    serverSession = {
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
      expiresAt: Date.now() + ((data.expiresIn || 900) * 1000)
    };
    save('mia_server_session', serverSession);
    if (data.user) {
      session = {
        name: data.user.name || '', email: data.user.email || '',
        picture: data.user.picture || '', provider: data.user.provider || 'server',
        since: Date.now()
      };
      save('mia_session', session);
    }
    if (data.usage) emitUsage(data.usage);
    renderProfile();
  }
  function startLocalSession(user) {
    session = {
      name: user.name || '', email: user.email || '',
      picture: user.picture || '', provider: user.provider || 'local',
      since: Date.now()
    };
    save('mia_session', session);
    renderProfile();
  }
  function finishLogin() {
    closeAuth();
    var host = window.MiaApp;
    if (host && host.addMessage) host.addMessage('Olá, ' + firstNameOf(session.name, session.email) + '. Conta iniciada.', 'bot');
  }
  function httpJson(path, payload, token, method) {
    var headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    return fetch(serverUrl() + path, {
      method: method || 'POST', headers: headers,
      body: payload === undefined ? undefined : JSON.stringify(payload || {})
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = JSON.parse(text); } catch (e) {}
        if (!res.ok) throw (data && data.error) ? data.error : ('HTTP ' + res.status);
        return data;
      });
    });
  }
  function authedJson(path, payload, method) {
    return ensureAccessToken().then(function (token) {
      if (!token) throw new Error('sem sessao no servidor');
      return httpJson(path, payload, token, method);
    });
  }
  function serverAuth(path, payload) {
    return httpJson(path, payload).then(function (data) {
      applyServerSession(data);
      finishLogin();
    }).catch(function (err) {
      authError(String(err && err.message ? err.message : err));
    });
  }
  function refreshServerSession(showError) {
    if (!serverSession || !serverSession.refreshToken) return Promise.resolve(false);
    return httpJson('/auth/refresh', { refreshToken: serverSession.refreshToken }).then(function (data) {
      applyServerSession(data);
      return true;
    }).catch(function (err) {
      serverSession = null; save('mia_server_session', null);
      session = null; save('mia_session', null);
      renderProfile();
      if (showError) authError(String(err && err.message ? err.message : err));
      return false;
    });
  }
  function ensureAccessToken() {
    if (!serverSession) return Promise.resolve(null);
    if (serverSession.expiresAt && serverSession.expiresAt > Date.now() + 30000) {
      return Promise.resolve(serverSession.accessToken);
    }
    return refreshServerSession(false).then(function (ok) {
      return ok && serverSession ? serverSession.accessToken : null;
    });
  }
  function recordServerUsage(total, source) {
    if (!usingServer() || !total) return Promise.resolve(false);
    return ensureAccessToken().then(function (token) {
      if (!token) return false;
      return httpJson('/tokens/usage', { total: total, source: source || 'api' }, token).then(function (data) {
        if (data && data.usage) emitUsage(data.usage);
        return true;
      }).catch(function () { return false; });
    });
  }
  // Proxy da IA: chama POST /ai/chat no servidor (a chave nunca está aqui).
  // fetchAiChat(payload, signal) -> Promise<Response SSE/JSON do servidor>
  function fetchAiChat(payload, signal) {
    if (!usingServer()) return Promise.reject(new Error('servidor nao configurado'));
    return ensureAccessToken().then(function (token) {
      if (!token) throw new Error('sem sessao no servidor');
      return fetch(serverUrl() + '/ai/chat', {
        method: 'POST',
        signal: signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(payload || {})
      });
    });
  }
  function refreshUsage() {
    if (!usingServer()) return Promise.resolve(null);
    return ensureAccessToken().then(function (token) {
      if (!token) return null;
      return fetch(serverUrl() + '/me', { headers: { Authorization: 'Bearer ' + token } })
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (data) {
          if (data && data.usage) emitUsage(data.usage);
          return data;
        }).catch(function () { return null; });
    });
  }

  function handleGoogleCredentialLocal(resp) {
    try {
      var parts = String(resp.credential || '').split('.');
      if (parts.length < 2) throw new Error('credential');
      var b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      var payload = JSON.parse(atob(b64));
      if (!payload || !payload.email) throw new Error('payload');
      startLocalSession({
        name: payload.name || '', email: payload.email,
        picture: payload.picture || '', provider: 'google'
      });
      finishLogin();
    } catch (err) {
      authError('Não consegui validar a resposta do Google. Tenta outra vez.');
    }
  }

  function wire() {
    renderProfile();
    if (usingServer() && serverSession && serverSession.refreshToken) {
      refreshServerSession(false);
    }
    var profileBtn = $('profileBtn');
    if (profileBtn) profileBtn.addEventListener('click', function () {
      var host = window.MiaApp;
      if (host && host.closeSidebarMobile) host.closeSidebarMobile();
      openAuth();
    });
    var closeBtn = $('closeAuth');
    if (closeBtn) closeBtn.addEventListener('click', closeAuth);
    var panel = $('authPanel');
    if (panel) panel.addEventListener('click', function (e) { if (e.target === panel) closeAuth(); });
    var sw = $('authSwitch');
    if (sw) sw.addEventListener('click', function () {
      setAuthMode(authMode === 'register' ? 'login' : 'register');
    });
    var logoutBtn = $('logoutBtn');
    if (logoutBtn) logoutBtn.addEventListener('click', function () {
      var done = function () {
        session = null; save('mia_session', null);
        serverSession = null; save('mia_server_session', null);
        renderProfile();
        closeAuth();
        var host = window.MiaApp;
        if (host && host.addMessage) host.addMessage('Sessão terminada.', 'bot');
        if (host && host.onServerUsage) host.onServerUsage(null);
      };
      if (usingServer() && serverSession && serverSession.refreshToken) {
        httpJson('/auth/logout', { refreshToken: serverSession.refreshToken }).then(done, done);
      } else done();
    });
    var form = $('authForm');
    if (form) form.addEventListener('submit', function (e) {
      e.preventDefault();
      var emailEl = $('authEmail'), pwEl = $('authPassword'), nameEl = $('authName');
      var email = String((emailEl && emailEl.value) || '').trim().toLowerCase();
      var pw = String((pwEl && pwEl.value) || '');
      var name = String((nameEl && nameEl.value) || '').trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { authError('Escreve um email válido.'); if (emailEl) emailEl.focus(); return; }
      if (pw.length < 6) { authError('A senha precisa de pelo menos 6 caracteres.'); if (pwEl) pwEl.focus(); return; }
      if (usingServer()) {
        if (authMode === 'register') {
          if (!name) { authError('Escreve o teu nome.'); if (nameEl) nameEl.focus(); return; }
          // Se a conta já existir no servidor, entra directamente com a
          // mesma senha em vez de obrigar a trocar de modo à mão.
          httpJson('/auth/register', { name: name, email: email, password: pw }).then(function (data) {
            applyServerSession(data);
            finishLogin();
          }).catch(function (err) {
            var msg = String(err && err.message ? err.message : err);
            if (/já existe/i.test(msg)) {
              httpJson('/auth/login', { email: email, password: pw }).then(function (data) {
                applyServerSession(data);
                finishLogin();
              }).catch(function (e2) { authError(String(e2 && e2.message ? e2.message : e2)); });
            } else authError(msg);
          });
        } else {
          serverAuth('/auth/login', { email: email, password: pw });
        }
        return;
      }
      if (authMode === 'register') {
        if (!name) { authError('Escreve o teu nome.'); if (nameEl) nameEl.focus(); return; }
        if (account && account.email === email) {
          authError('Já existe uma conta local com este email. Entra em vez de criar outra.');
          setAuthMode('login');
          return;
        }
        account = { name: name, email: email, passHash: hashPassword(pw), provider: 'local', createdAt: Date.now() };
        save('mia_account', account);
        startLocalSession(account);
        finishLogin();
      } else {
        if (!account) { authError('Ainda não tens conta neste aparelho. Cria uma conta primeiro.'); setAuthMode('register'); return; }
        if (account.email !== email || account.passHash !== hashPassword(pw)) {
          authError('Email ou senha incorretos.');
          return;
        }
        startLocalSession(account);
        finishLogin();
      }
    });
    // --- Gestão de conta (etapas 3/5) ---
    var photoInput = $('profilePhotoInput');
    if (photoInput) photoInput.addEventListener('change', function () {
      var file = photoInput.files && photoInput.files[0];
      photoInput.value = '';
      if (!file) return;
      var img = new Image();
      var url = URL.createObjectURL(file);
      img.onload = function () {
        try {
          var max = 256;
          var scale = Math.min(1, max / Math.max(img.width, img.height));
          var canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          pendingPicture = canvas.toDataURL('image/jpeg', 0.85);
        } catch (e) { pendingPicture = null; }
        URL.revokeObjectURL(url);
        renderManage();
      };
      img.onerror = function () { URL.revokeObjectURL(url); authError('Não consegui ler essa imagem.'); };
      img.src = url;
    });
    var removePhotoBtn = $('removePhotoBtn');
    if (removePhotoBtn) removePhotoBtn.addEventListener('click', function () {
      pendingPicture = null;
      renderManage();
    });
    var profileForm = $('profileForm');
    if (profileForm) profileForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var name = String(($('profileNameInput') && $('profileNameInput').value) || '').trim();
      var picture = pendingPicture !== null ? pendingPicture : ((session && session.picture) || '');
      var curPw = String(($('currentPassword') && $('currentPassword').value) || '');
      var newPw = String(($('newPassword') && $('newPassword').value) || '');
      if (!name) { authError('Escreve o teu nome.'); return; }
      if (newPw && newPw.length < 6) { authError('A nova senha precisa de pelo menos 6 caracteres.'); return; }
      var saveProfile = function () {
        if (usingServer()) {
          return authedJson('/me', { name: name, picture: picture }, 'PATCH').then(function (data) {
            if (data && data.user) {
              session.name = data.user.name; session.picture = data.user.picture;
              save('mia_session', session);
            }
            pendingPicture = null;
            renderProfile();
          });
        }
        if (account) {
          account.name = name; account.picture = picture;
          pendingPicture = null;
          save('mia_account', account);
          if (session) { session.name = name; session.picture = picture; save('mia_session', session); }
          renderProfile();
        }
        return Promise.resolve();
      };
      var changePassword = function () {
        if (!newPw) return Promise.resolve();
        if (usingServer()) {
          return authedJson('/me/password', { currentPassword: curPw, newPassword: newPw }).then(function (data) {
            applyServerSession(data);
          });
        }
        if (account) {
          if (account.passHash !== hashPassword(curPw)) throw new Error('Senha atual incorreta.');
          account.passHash = hashPassword(newPw);
          save('mia_account', account);
        }
        return Promise.resolve();
      };
      saveProfile().then(changePassword).then(function () {
        authError('');
        var curEl = $('currentPassword'), newEl = $('newPassword');
        if (curEl) curEl.value = '';
        if (newEl) newEl.value = '';
        var host = window.MiaApp;
        if (host && host.addMessage) host.addMessage(newPw ? 'Alterações guardadas e senha mudada.' : 'Alterações guardadas.', 'bot');
      }).catch(function (err) { authError(String(err && err.message ? err.message : err)); });
    });
    var resendBtn = $('resendVerifyBtn');
    if (resendBtn) resendBtn.addEventListener('click', function () {
      if (!usingServer()) { authError('Sem servidor, a confirmação por email não está disponível.'); return; }
      authedJson('/auth/resend-verify', {}).then(function () {
        authError('');
        var host = window.MiaApp;
        if (host && host.addMessage) host.addMessage('Email de confirmação enviado (se o servidor tiver email configurado).', 'bot');
      }).catch(function (err) { authError(String(err && err.message ? err.message : err)); });
    });
    var forgotBtn = $('forgotBtn');
    if (forgotBtn) forgotBtn.addEventListener('click', function () {
      var email = session && session.email;
      if (!email) { var em = $('authEmail'); email = em ? String(em.value || '').trim().toLowerCase() : ''; }
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { authError('Escreve o teu email acima e toca outra vez em "Esqueci a senha".'); return; }
      if (!usingServer()) { authError('Sem servidor não há recuperação por email.'); return; }
      httpJson('/auth/forgot', { email: email }).then(function () {
        authError('Se existir uma conta com esse email, enviámos as instruções de reposição.');
      }).catch(function (err) { authError(String(err && err.message ? err.message : err)); });
    });
    // (Mudar senha faz-se no mesmo Salvar: preencher Nova senha + Salvar.)
    var revokeBtn = $('revokeSessionsBtn');
    if (revokeBtn) revokeBtn.addEventListener('click', function () {
      if (!usingServer()) { authError('Sem servidor não há sessões remotas para terminar.'); return; }
      if (!confirm('Terminar todas as sessões, incluindo este aparelho?')) return;
      authedJson('/me/sessions/revoke-all', {}).then(function () {
        serverSession = null; save('mia_server_session', null);
        session = null; save('mia_session', null);
        renderProfile();
        closeAuth();
      }).catch(function (err) { authError(String(err && err.message ? err.message : err)); });
    });
    var deleteBtn = $('deleteAccountBtn');
    if (deleteBtn) deleteBtn.addEventListener('click', function () {
      var pw = String(($('currentPassword') && $('currentPassword').value) || '');
      if (!confirm('Apagar a tua conta e todos os dados? Esta ação não tem volta.')) return;
      if (usingServer()) {
        authedJson('/me', { confirm: 'APAGAR', password: pw }, 'DELETE').then(function () {
          serverSession = null; save('mia_server_session', null);
          session = null; save('mia_session', null);
          renderProfile();
          closeAuth();
          var host = window.MiaApp;
          if (host && host.addMessage) host.addMessage('Conta apagada.', 'bot');
        }).catch(function (err) { authError(String(err && err.message ? err.message : err)); });
      } else if (session) {
        if (account && pw && account.passHash !== hashPassword(pw)) { authError('Senha incorreta.'); return; }
        account = null; save('mia_account', null);
        session = null; save('mia_session', null);
        renderProfile();
        closeAuth();
      }
    });

    // Links de email: ?token=...&mode=verify|reset (página servida na mesma origem)
    try {
      var qs = new URLSearchParams(location.search);
      var tok = qs.get('token'), mode = qs.get('mode');
      var pathOnly = location.pathname + location.hash;
      if (tok && mode === 'verify' && usingServer()) {
        httpJson('/auth/verify', { token: tok }).then(function () {
          history.replaceState({}, document.title, pathOnly);
          openAuth();
          authError('Email confirmado. Obrigado!');
        }).catch(function (err) {
          history.replaceState({}, document.title, pathOnly);
          openAuth();
          authError(String(err && err.message ? err.message : err));
        });
      } else if (tok && mode === 'reset' && usingServer()) {
        var novo = prompt('Nova senha (mín. 6 caracteres):');
        history.replaceState({}, document.title, pathOnly);
        if (novo && novo.length >= 6) {
          httpJson('/auth/reset', { token: tok, password: novo }).then(function (data) {
            applyServerSession(data);
            finishLogin();
          }).catch(function (err) { openAuth(); authError(String(err && err.message ? err.message : err)); });
        }
      }
    } catch (e) {}

    var googleBtn = $('googleSignInBtn');
    if (googleBtn) googleBtn.addEventListener('click', function () {
      var P = window.MiaProviders;
      var clientId = (P && P.GOOGLE_CLIENT_ID) || '';
      if (!clientId) {
        authError('Google ainda não configurado: falta o Client ID. Quem mantém a app tem de preencher GOOGLE_CLIENT_ID em providers.js (Google Cloud → APIs e serviços → Credenciais → OAuth).');
        return;
      }
      if (!window.google || !window.google.accounts || !window.google.accounts.id) {
        authError('A biblioteca do Google não carregou. Verifica a ligação e tenta outra vez.');
        return;
      }
      var callback = usingServer()
        ? function (resp) {
            httpJson('/auth/google', { credential: resp.credential }).then(function (data) {
              applyServerSession(data);
              finishLogin();
            }).catch(function (err) {
              authError(String(err && err.message ? err.message : err));
            });
          }
        : handleGoogleCredentialLocal;
      window.google.accounts.id.initialize({ client_id: clientId, callback: callback });
      window.google.accounts.id.prompt();
    });
  }

  window.MiaAuth = {
    openAuth: openAuth, closeAuth: closeAuth,
    getSession: function () { return session; },
    getAccount: function () { return account; },
    usingServer: usingServer,
    recordServerUsage: recordServerUsage,
    fetchAiChat: fetchAiChat,
    refreshUsage: refreshUsage,
    renderProfile: renderProfile
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
})();
