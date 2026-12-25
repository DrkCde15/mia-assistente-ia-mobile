# Mia — Assistente de IA Mobile

PWA de conversa (texto e voz) em português, com conta, histórico, memória local e um servidor próprio (Node + SQLite, zero dependências npm) que guarda utilizadores, sessões, uso/compras de tokens e faz **proxy da IA** — a chave do provedor vive só no servidor. Tema claro/escuro, logo própria e experiência separada para telemóvel e desktop.

## Correr localmente

Só a app (comandos locais + conta local neste aparelho):

```bash
python3 -m http.server 8765 --bind 127.0.0.1
# abre http://127.0.0.1:8765/
```

Com servidor (conta no servidor + IA pelo proxy):

```bash
cd server
cp .env.example .env   # preencher MIA_JWT_SECRET, MIA_AI_*, GOOGLE_CLIENT_ID…
npm start              # ou: node server.js com as variáveis no ambiente
```

Depois serve a app (acima) e entra na tua conta: a app detecta o servidor nas portas de dev 8000/8765 e liga a `http://<host>:8080` sozinha (`window.MIA_SERVER_URL`); em produção serve a app e a API na mesma origem ou define essa variável no hosting.

Configuração completa em [`server/.env.example`](server/.env.example) e [`server/README.md`](server/README.md).

## Estrutura

| Ficheiro/pasta | O quê |
|---|---|
| `index.html`, `style.css`, `app.js` | Interface: chat com bolinhas a “escrever”, sidebar, Configurações (tema sol/lua), conta |
| `auth.js` | Login/cadastro (servidor ou local), Google, perfil (foto por upload ou do email), gestão de conta |
| `brain.js` | Comandos locais determinísticos (horas, cálculos, tarefas, briefing…) |
| `markdown.js` | Markdown seguro (escape total; links só http/https/mailto) |
| `providers.js` | `SERVER_URL`, `CUSTOM_API`, `GOOGLE_CLIENT_ID`, presets e serviços gratuitos |
| `storage.js` | Conversas/memória em IndexedDB (fallback localStorage) |
| `icon.svg`, `icon-192.png`, `icon-512.png`, `mia-logo-*.png` | Ícone instalável e logo do app (a “M” neon) |
| `server/` | Backend Node + SQLite: auth/JWT, proxy da IA, tokens, email, admin, auditoria, backups, migrações |
| `docs/` | Planos futuros — ex.: [`plano-microservico-python.md`](docs/plano-microservico-python.md) |

## Funcionalidades

- **Chat** com streaming SSE, Markdown/tabelas/código com destaque, indicador “a escrever…” com bolinhas a pular, cursor de streaming, parar a resposta. Sem botões Copiar/Ouvir/Regenerar nas mensagens.
- **Sidebar** (fixa no desktop, gaveta no telemóvel; ícone para esconder/revelar): **+ Nova conversa** centrada, conversas anteriores com título centrado (“Sem título” nas vazias) e apagar por conversa, **Configurações**, **Apagar conversas** só dentro da conversa.
- **Tema claro/escuro** em Configurações (sol/lua): escala neutra em pretos no escuro, guardada neste aparelho e a partir da preferência do sistema; dropdowns desenhados pela app (o popup do `<select>` nativo ignorava o tema).
- **Voz:** ditado por microfone (Web Speech API) e respostas faladas (TTS do sistema, pt-PT/pt-BR por idioma configurado).
- **Conta:** email/senha e Google; com servidor, verificar email e reset de senha por link (precisam de `SMTP`/`Gmail` configurados). Foto por **upload** (ou a foto da conta Google), nome, mudar senha e **Salvar único**; sessões noutros aparelhos e apagar conta no grupo “Sessões e conta”.
- **Tokens no servidor:** limite de 1.000.000 + packs (100 mil / 500 mil / 1 milhão); o proxy conta o consumo real e bloqueia aos 100%; reposição automática 7 dias depois de atingir o limite.
- **Foto:** enviar imagem para análise quando a IA ligada tiver visão.

## Configuração rápida

- **IA (Gemini no servidor):** `MIA_AI_ENDPOINT=https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`, `MIA_AI_MODEL` (ex.: o modelo actual indicado pelo Google para a tua chave), `MIA_AI_API_KEY` — **só no `.env` do servidor, nunca no git**.
- **App → servidor:** `SERVER_URL` em `providers.js` ou `window.MIA_SERVER_URL` (dev local nas portas 8000/8765 é automático).
- **Google:** `GOOGLE_CLIENT_ID` no servidor e na app + origem JavaScript autorizada no Google Cloud (o Client ID da app está em `providers.js`; o secret nunca sai do servidor).
- **Email:** SMTP (`MIA_SMTP_*`) ou Gmail OAuth (`GMAIL_OAUTH_*`) — ver `server/.env.example`.
- **Em produção:** `NODE_ENV=production` exige `MIA_JWT_SECRET` e origens reais (sem `*`).

## Testes

```bash
cd server && npm test                                  # migrações · backup/restore · endurecimento · proxy IA · conta/email
node --test server/test/client-logic.test.js           # markdown · cérebro · tokens · provedores (sem browser)
```

O GitHub Actions (`.github/workflows/ci.yml`) corre sintaxe de todos os JS + estas suites em cada push. Releases marcadas no GitHub (actual: **v0.2.0**, com correcções posteriores no `main`).

## Estado / limitações honestas

- **Pagamentos reais ainda não estão ligados:** `/tokens/purchase` devolve 503 até haver provedor com webhook (desenho pronto em `server/README.md`); os packs já existem na UI e na BD como `manual` só com `MIA_ALLOW_MANUAL_PURCHASES=1` em dev.
- **Sem sessão do servidor, sem IA:** perguntas livres caem nos comandos locais (com convite a entrar). Com sessão, respondem pelo proxy (`/ai/chat`) e são contadas no servidor.
- **Base SQLite de processo único** — suficiente para uso pequeno; caminho para Postgres em [`server/SCALING.md`](server/SCALING.md). Backups com `node server/backup.js` (verificado com restore); agenda/cópia externa são infra tua.
- **Voz:** depende da Web Speech API (Chrome/Android e desktop funcionam melhor; iOS é limitado) — sem suporte, a Mia avisa em vez de fingir.
- **Segredos:** nenhuma chave está no repo nem no histórico; `server/.env` é local e ignorado pelo git.
