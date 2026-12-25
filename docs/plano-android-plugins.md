# Android (Capacitor) + Fases 3–4 dos plugins

> Estado verificado nesta máquina (2026-12-25): projecto Capacitor gerado e sincronizado; **build do APK bloqueado por SDK vazio** (sem plataformas instaladas). Nada disto altera a PWA nem o servidor web.

## O que já está no repo

- `capacitor.config.js` — `appId: pt.mia.assistente`, `webDir: www` (cópia enxuta da PWA, sem `server/`/`docs/`).
- `www/` — a mesma PWA (`index.html`, `app.js`, `auth.js`, …) que o `cap sync` copia para `android/app/src/main/assets/public/`.
- `android/` — projecto gerado por `npx cap add android` (Capacitor 9.2.1) com `@capacitor/calendar@2.0.0` registado em `capacitor.plugins.json` (`com.capacitorjs.plugins.calendar.CalendarPlugin`).
- `native-bridge.js` — ponte segura (WhatsApp/ligar/partilhar com confirmação) que degrada na web.

## Fase 3 — Calendário (leitura) — **implementada no código, por compilar**

- Âmbitos: interruptor mestre “IA pode mexer em apps” + `calendar.read` em Configurações (a linha só aparece na app Android).
- Tool `list_today_events`: o servidor só a anuncia quando o cliente declara `calendar.read` **e** está em contexto nativo; a execução pede permissão do SO (`readCalendar`, `requestPermissions`) e devolve **resumo filtrado** (título, hora, local — máx. 20 eventos de hoje).
- Confirmação no chat antes de ler, auditoria local (`mia_tool_runs`) e no servidor (`ai.tool.proposed`).
- **Bloqueio de build nesta máquina:** `~/android-sdk` está sem `platforms/` nem `build-tools/` (o Gradle falha com “SDK location not found” mesmo com `local.properties`). Para compilar: instalar pelo sdkmanager/Android Studio a plataforma API que o `android/variables.gradle` pede + build-tools, depois:
  ```bash
  cp <ficheiros da PWA para www/>   # ou manter www/ sincronizada
  npx cap sync android
  cd android && ./gradlew assembleDebug
  ```
- Sem dispositivo/emulador ligado (`adb devices` vazio) não foi possível testar a leitura real de eventos — o caminho web está provado (a tool nem é anunciada fora do nativo).

## Fase 4 — Instagram via MCP (servidor) — **desenhada, não implementada**

Decisão de desenho (pronta a executar quando for a altura):

1. **Um único plugin de servidor primeiro:** `instagram.send_dm` (e, se fizer sentido, `instagram.list_conversations` em leitura resumida), atrás do âmbito `social.send` (nova permissão em Configurações, separada de `apps.open`).
2. **Credenciais:** OAuth do utilizador guardado **só no servidor** (tabela `integrations` nova: `provider, user_id, access_token_cifrado, scopes, expires_at`), nunca no cliente nem no prompt. Refresh/rotação no servidor.
3. **Manifesto:** registado no catálogo do servidor (`server/ai-proxy.js` → `TOOL_CATALOG`) com `requires_confirmation: true`, `reversible: false`, dados lidos/nunca lidos — sem manifesto, a tool não é anunciada.
4. **Execução:** o Node chama o MCP/API do Instagram **depois** de o cliente confirmar no cartão (o resultado volta filtrado: “DM enviada para @utilizador”); cada chamada fica em `audit_log` (`ai.tool.*`) e conta para o rate-limit por utilizador.
5. **Revogação:** desligar o âmbito apaga/revoga o token no servidor no momento; “Terminar sessões” não basta (é outra coisa) — o apagar da integração é explícito em Configurações → Integrações.

Pré-requisitos antes de escrever código: conta Instagram/meta do utilizador para OAuth, política de dados da Meta aprovada para a app, e decisão de ficar só em DM (sem ler feed/conteúdo além do necessário).

## O que NÃO fazer

- Não commitar `android/local.properties`, keystores nem `node_modules/` (já no `.gitignore`).
- Não expor o serviço Python/MCP ao browser: só o Node fala com integrações de servidor.
- Não anunciar tools de calendário/contactos/ficheiros na web (só no nativo, com o plugin presente).
