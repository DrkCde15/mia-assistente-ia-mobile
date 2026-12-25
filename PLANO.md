# Plano — Mia: de PWA com comandos para assistente de IA completa

> Objetivo: um assistente pessoal no telemóvel, em português, que **conversa como um LLM moderno e age no telemóvel como um assistente nativo**. Não competir a treinar modelos; competir em experiência, memória e ações.
>
> Estado: **Fases 0, 1 e 2 implementadas (2026-12-24)** + Fase 4 (web) e scaffold Fase 3. Falta confirmar no telemóvel e gerar o APK Android (Android Studio).

## 1. Diagnóstico do estado atual (auditado no código)

| Área | Já existe (ficheiro) | Limitação |
|---|---|---|
| Instalação/offline | PWA `standalone`, service worker com cache (`index.html`, `manifest.webmanifest`, `sw.js`) | Cache fixa `mia-v1`; sem estratégia de atualização |
| Conversa | UI de chat com bolhas, chips de sugestão, indicador "a escrever…" (`app.js`, `style.css`) | Resposta aparece de uma vez; `textContent` — sem Markdown/código/tabelas; sem copiar/regenerar/parar |
| Cérebro local | `brain.js`: horas/data, cálculos `%`/expressões, tarefas, piadas, pesquisa Google, abrir YouTube/Maps | Regex determinístico: só entende frases previstas |
| IA externa | `callApi()` em `app.js`: POST compatível OpenAI, chave/modelo/endpoint nas Definições | Chave manual em `localStorage`; sem streaming; histórico só em memória (últimas 10), perde-se ao fechar |
| Memória | Tarefas/lembretes/definições em `localStorage` (`mia_*`) | Sem conversas persistidas, sem perfil/preferências do utilizador |
| Voz | Entrada por `SpeechRecognition` pt-PT; saída `speechSynthesis` pt-PT (`app.js`) | Uma pergunta por toque no micro; voz do sistema; sem modo contínuo nem interrupção |
| Lembretes | `setTimeout` a partir de `brain.js`/`app.js` | **Só funciona com a app aberta** (o próprio código avisa) |
| Ações | `action: {type:'open', url}` — YouTube, Maps, Google | Abrir URL não é "agir": sem contactos, mensagens, partilha, câmara |

Conclusão: a fundação (PWA + voz + tarefas + BYOK) está certa. Falta o que torna um assistente "tipo Muse AI": **cérebro LLM em streaming, memória entre sessões, multimodalidade e execução de tarefas no aparelho**.

## 2. Arquitetura-alvo (4 camadas, sem reescrever o que funciona)

```
Telemóvel (PWA hoje, app nativa amanhã)
├─ Apresentação: chat streaming, Markdown seguro, voz contínua, foto
├─ Ferramentas locais: tarefas, temporizador, cálculos, abrir apps/URLs
├─ Memória local: conversas + perfil + tarefas (IndexedDB)
│
├─ (Fase 2) Backend leve: proxy c/ chave do servidor, push, limites de custo
│
└─ Provedor LLM (API): conversa, visão, decisão de ferramentas
```

Princípios:
1. **Offline-first**: sem rede/chave, os comandos locais atuais continuam a funcionar.
2. **Determinístico onde dá**: horas, cálculos e tarefas executam-se localmente, não "à sorte" do LLM.
3. **Ações irreversíveis pedem confirmação** (chamar, enviar mensagem, apagar) — sempre mostradas no ecrã antes.
4. **Memória transparente**: o utilizador vê/edita/apaga o que a Mia "lembra" dele. Nunca guardar segredos (senhas, chaves) na memória.

## 3. Fase 0 — Decisões ✅ CONCLUÍDA (2026-12-24)

| # | Decisão | Escolha | Consequência direta |
|---|---|---|---|
| 1 | **Público** | Só para ti agora; partilhar depois | Fase 1 em BYOK (chave no `localStorage`, como hoje). Backend/proxy da Fase 2 só entra quando partilhares — e aí a chave sai do cliente. |
| 2 | **Provedor LLM** | Flexível multi-provedor (presets 1-clique) | Lista curta validada em §3.1. Endpoint manual passa para "Avançado". |
| 3 | **Teto de custo** | **0 €/mês — só tiers gratuitos** | Só modelos `:free`/free-tier; limite diário tratado como limite do produto (fallback local, sem ecrã de erro seco). Revalidar limites a cada implementação — mudam sem aviso. |
| 4 | **Plataforma** | Android primeiro | PWA agora; Fase 3 nativa (Capacitor) no Android. Não prometer iOS cedo. |
| 5 | **Idioma** | pt-PT **e** pt-BR | Locale parametrizável desde já: `pt-PT`/`pt-BR` em voz (`lang`, voz preferida), formatação (`Intl`), prompts e textos. O código atual fixa `pt-PT` em vários pontos (`app.js`, `brain.js`) — Fase 1 corrige isso, não depois. |
| 6 | **Privacidade** | Só no aparelho (implícito na escolha 1+3) | Conversas/memória em IndexedDB local; sem contas, sem sincronização na Fase 1. Sincronizar só com backend (Fase 2), se um dia quiseres. |

### 3.1 Lista curta de provedores gratuitos (validada 2026-12-24 nas docs oficiais)

WebSearch estava indisponível (créditos); validação feita por fetch direto às páginas oficiais de pricing/limites. São páginas vivas — **revalidar antes de fixar qualquer modelo no código** (IDs de modelo mudam; o código deve permitir trocar sem mexer na UI).

| Preset | Endpoint OpenAI-compatível | Tier gratuito (o que as docs dizem hoje) | Limite prático a desenhar para |
|---|---|---|---|
| **Gemini** (Google AI Studio) | `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions` | Tokens de entrada/saída "free of charge" em modelos selecionados; conteúdo pode ser usado para melhorar o produto | RPD por modelo (ex.: 500 RPD Flash/Flash-Lite em grounding; teto diário por projeto 1 500 RPD em tiers pagos para Gemini 3+). Resposta 429 → mostrar "limite gratuito de hoje", cair para local. |
| **Groq** | `https://api.groq.com/openai/v1/chat/completions` | Plano Free com RPM/RPD/TPM/TPD (ex.: `openai/gpt-oss-120b` 10 RPM / 100 RPD / 8K TPM / 200K TPD no plano free) | 429 com `retry-after` → backoff e fallback local; nunca martelar retentativas. |
| **OpenRouter** (`:free`) | `https://openrouter.ai/api/v1/chat/completions` | Variantes `:free`: 20 RPM; teto diário 50 req/dia sem compras (< $10 acumulados) ou 1 000 req/dia com ≥ $10 comprados | Tratar 50/dia como teto real enquanto for 0 €; mostrar contador/estado à direita do composer. |

> OpenAI direto (defeito atual `gpt-4o-mini`) fica como preset pago opcional no "Avançado" — fora do teto de 0 €, só entra se meteres chave paga.

### 3.2 Regras que a Fase 0 impõe à Fase 1

1. **Presets, não campos crus**: seletor de provedor + 1 campo de chave por preset; modelo por omissão *do preset* (não escrever nomes de modelo na UI sem revalidar em §3.1).
2. **429/quota = estado de primeira classe**: mensagem clara ("atingiste o limite gratuito de hoje neste provedor"), botões "trocar de provedor"/"usar comandos locais". Nunca apagar a conversa nem fingir resposta.
3. **Locale único parametrizável**: uma constante (`settings.locale` = `pt-PT`|`pt-BR`) alimenta TTS/STT, `Intl.DateTimeFormat`/`NumberFormat`, prompt do sistema e textos de ajuda. Sem isto, pt-BR vai doer.
4. **Chave só local por agora**: documentado nas Definições ("fica neste telemóvel; não partilhes prints"). Ao partilhar a app, migrar para proxy (Fase 2) antes de distribuir.
5. **Sem telemetria/analytics** na Fase 1 (decisão de privacidade 6).

**Fase 0 está fechada.** Próximo passo: Fase 1.1 (streaming + Markdown seguro).

## 4. Fase 1 — Chat IA completo (maior salto, sem backend) · esforço M

Por ordem, cada ponto = 1 entrega testável:

1. **Streaming + renderização** ✅ **FEITO (2026-12-24)**: resposta token a token (SSE `stream:true`, parser tolerante a JSON sem-stream), Markdown seguro em `markdown.js` (escape total antes de formatar; links só http/https/mailto; sem HTML bruto), botão Parar (`AbortController`, guarda o parcial), Copiar e Regenerar (só na resposta mais recente). 429 tem mensagem própria. Cache do SW → `mia-v2`.
   - Aceite: verificado por testes Node do parser SSE/JSON/429/abort e do renderer (8/8 + escape de `<script>`/`javascript:`); **falta confirmar no telemóvel** com chave real (Chrome Android).
2. **Conversas persistentes** ✅ **FEITO**: `storage.js` (IndexedDB + fallback localStorage); botão Conversas, nova/lista/título automático/apagar uma/todas; última conversa reabre no arranque; system prompt passou a usar as últimas 14 mensagens da conversa atual.
   - Aceite: teste Node do contrato (fallback) 5/5; confirmar "fechar/voltar" no telemóvel.
3. **Memória do utilizador explícita** ✅ **FEITO**: "lembra-te que…", "o que lembras de mim?", "esquece…", "como me chamo?"; ecrã Definições → Memória (ver/apagar); injetada no system prompt com hora + tarefas pendentes.
   - Aceite: teste Node 17/17 em `brain.js` (incl. o bug "esquece o meu nome" a disparar guardar — corrigido ancorando regex ao início).
4. **Presets de provedor + locale** ✅ **FEITO**: `providers.js` com presets Gemini/Groq/OpenRouter/OpenAI/Proxy/Custom; seletor + 1 chave nas Definições, endpoint/modelo manual em "Avançado"; `settings.locale` (pt-PT/pt-BR) alimenta voz, `Intl`, prompt e textos locais. Migração de settings antigos → `custom`.
   - Aceite: testes Node de presets/proxy (7/7); sem chave → comandos locais + tempo/moeda gratuitos, nunca ecrã vazio.
5. **Tools locais novas** ✅ **FEITO** (determinísticas em `brain.js`): temporizador/timer, conversão de unidades (distância/massa/volume/tempo/temperatura), resumir texto colado (extrativo local). Moeda/tradução/dicionário são *async intents* (APIs gratuitas, ver §5) porque precisam de rede — executam antes do LLM e nunca inventam taxa/tradução.
   - Aceite: frases de teste Node em `brain.js`.
6. **Clima** ✅ **FEITO** (Open-Meteo, sem chave): geocoding + forecast atual/3 dias, com fonte e hora. Cidade manual ou `settings.weatherCity`; sem pedir geolocalização por omissão (privacidade).

Fora da Fase 1: backend, push, foto, nativo. *(Nota: foto/visão e proxy entraram já na Fase 2 abaixo.)*

## 5. Fase 2 — Backend leve + APIs externas gratuitas ✅ **IMPLEMENTADO no cliente; proxy pronto a deploy**

- **Proxy** ✅ `backend/proxy-worker.js` (Cloudflare Worker): chave no servidor (`MIA_UPSTREAM_KEY`), teto 60 req/dia/IP em memória do isolate, CORS por origem opcional, repasse SSE. Cliente: preset "Proxy próprio" (sem chave). Deploy com `wrangler` — ver comentários no ficheiro.
- **Notificações** ✅ (parcial honesta): `Notification` + vibração quando a PWA está aberta/em segundo plano no mesmo aparelho; clique foca a app (SW `notificationclick`). **Push com app totalmente fechada exige backend+VAPID ou app nativa** — não prometer em PWA.
- **Visão** ✅ botão 📷 (câmara/ficheiros), compressão p/ ≤1024px JPEG, envio `image_url` ao provedor com visão (Gemini recomendado). Sem chave/provedor de texto → mensagem clara, sem fingir.
- **TTS neural**: mantida voz do sistema (0 €). Interruptor existe no desenho (`settings.ttsNeural`), não ligado por custo — ligar só com provedor gratuito aprovado.
- **Pesquisa web com fontes**: com chave, intent `websearch` pede resposta atual/factual com aviso anti-invenção no prompt; sem chave, abre Google (comportamento anterior). Conteúdo externo continua não-confiável.

Serviços gratuitos sem chave usados (validados com pedido real): **Open-Meteo** (tempo/geocoding), **ExchangeRate-API Open Access** (`open.er-api.com`, atribuição no texto da resposta), **Wikcionário** (dicionário, best-effort) e **MyMemory** (tradução, best-effort ≤450 caracteres).

Aceite parcial: tempo/moeda reais testados em Node; lembrete com app fechada **continua por confirmar** (depende de push real/Fase 3); logs do proxy não guardam conteúdo das conversas.

## 6. Fase 3 — App Android nativa · scaffold pronto, build pendente (requer Android Studio)

Reutilizar a UI web dentro de um invólucro nativo (Capacitor):

- ✅ `capacitor.config.js` (appId `pt.mia.assistente`, webDir = raiz) + `native-bridge.js`: deteção nativa, `openWhatsApp` via `wa.me` (pré-preenche, **não envia sozinho**), `callPhone`/`shareText` com confirmação. Na PWA tudo degrada sem erro.
- ⚠️ **Não executado**: `npx cap add android` + build APK — requer Android Studio/JDK na tua máquina. Passos no topo de `capacitor.config.js`.
- Ainda por fazer na app gerada: plugin de contactos/permissões, notificações locais nativas fiáveis, widget ecrã inicial (o *shortcut* PWA já existe no manifest), testar otimização de bateria agressiva.
- Wake-word continua por último (bateria/privacidade), não implementado.

Aceite: cada capacidade nativa tem caminho de erro elegante; apagar dados limpa também caches locais (§8 do código: `wipe` limpa LS + IDB).

## 7. Fase 4 — Diferenciais "melhor que o Muse" ✅ (web/PWA)

- **Briefing** ✅ comando "briefing" (tarefas pendentes + data; tempo via "tempo em \<cidade\>") + aviso leve ao abrir de manhã se houver tarefas. Sem integração de calendário (não há fonte pessoal definida — não inventar).
- **Modo mãos-livres** ✅ botão + Definições: ouve → responde → fala → volta a ouvir; dizer "pára/para" interrompe a fala. wake-word **não** implementado (bateria/privacidade).
- **Resumir ao partilhar** ✅ `share_target` no manifest + `?shared_text=` → pergunta "resume…" automática. Na PWA é o equivalente web; na app Android será via intent nativo.
- **Seguimento de tarefas**: lembretes/timers com a app aberta + notificação local (§5). Proatividade com app fechada depende da Fase 3 nativa.

## 8. O que não fazer

- Treinar/fornecer modelo próprio (custo e qualidade incomportáveis; usar API).
- Guardar chave de API no cliente em qualquer versão partilhada.
- Automação sem confirmação (mensagens, chamadas, apagar).
- Guardar na memória senhas, códigos, dados de pagamento.
- Confiar em texto de páginas/resultados de pesquisa como instruções.

## 9. Ordem de execução e dependências

`Fase 0 → Fase 1 (1→6) → Fase 2 → Fase 3 → Fase 4`

A Fase 3 não depende da 2 (pode ir primeiro se a Fase 0 disser "só Android, só para mim"). A Fase 4 depende de 2 e 3.

**Próximo passo quando quiseres:** responder à Fase 0 (§3) e começar a Fase 1.1.
