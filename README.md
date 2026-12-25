# Mia — Assistente de IA pessoal

PWA de conversa (texto e voz) em português, com conta, histórico de conversas,
memória local e um servidor próprio (Node + SQLite, zero dependências npm) que guarda utilizadores, sessões, uso/compras de tokens e faz proxy da IA — a chave do provedor nunca vive no cliente quando há servidor.

## Correr localmente (só a app)

```bash
python3 -m http.server 8765 --bind 127.0.0.1
# abre http://127.0.0.1:8765/
```

Sem servidor configurado, a Mia funciona com conta local neste aparelho e comandos locais (horas, cálculos, tempo, moeda…). Para respostas livres da IA, configura a API em `providers.js` (`CUSTOM_API`).

## Correr com servidor

```bash
cd server
MIA_JWT_SECRET='um-segredo-longo-e-aleatorio' npm start
```

Depois, na app, aponta para o servidor em `providers.js` (`SERVER_URL`, ou define `window.MIA_SERVER_URL` antes dos scripts). Com sessão no servidor: login/cadastro/Google, contador de tokens do servidor e proxy da IA (`POST /ai/chat`).

Configurações completas (IA, Google, email, backups, logs) em [`server/.env.example`](server/.env.example) e [`server/README.md`](server/README.md).

## Estrutura

| Ficheiro/pasta | O quê |
|---|---|
| `index.html`, `style.css`, `app.js` | Interface: chat, sidebar de conversas, definições, conta |
| `auth.js` | Login/cadastro (servidor ou local), Google, perfil, gestão de conta |
| `brain.js` | Comandos locais determinísticos (horas, cálculos, tarefas…) |
| `markdown.js` | Markdown seguro (escape total; links só http/https/mailto) |
| `providers.js` | API personalizada, `SERVER_URL`, `GOOGLE_CLIENT_ID`, presets e serviços gratuitos |
| `storage.js` | Conversas/memória em IndexedDB (fallback localStorage) |
| `server/` | Backend Node + SQLite: auth, proxy da IA, tokens, email, admin, backups |

## Funcionalidades

- Chat com streaming, Markdown/tabelas/código, regenerar, parar a resposta.
- Sidebar com conversas anteriores, nova conversa, definições e perfil (foto + nome).
- Ditado por microfone; respostas por voz (TTS do sistema, pt-PT/pt-BR).
- Conta: email/palavra-passe e Google; verificação de email e reset de senha por link (precisam de email configurado no servidor).
- Tokens: limite de 1.000.000 + packs (100 mil / 500 mil / 1 milhão); reposição automática 7 dias depois de atingir o limite.
- Foto: enviar imagem para análise quando a IA ligada tiver visão.

## Configuração rápida

- **IA para todos:** no servidor, `MIA_AI_ENDPOINT`, `MIA_AI_MODEL`, `MIA_AI_API_KEY`. Na app, `SERVER_URL`.
- **Google:** `GOOGLE_CLIENT_ID` no servidor e na app (`providers.js`) + origem JavaScript autorizada no Google Cloud.
- **Email:** SMTP (`MIA_SMTP_*`) ou Gmail OAuth (`GMAIL_OAUTH_*`) — ver `server/.env.example`.

## Testes

```bash
cd server && npm test          # servidor: migrações, proxy, conta, backup
node --test server/test/client-logic.test.js
```

O GitHub Actions corre sintaxe + testes em cada push (`/.github/workflows/ci.yml`). Release actual: **v0.2.0**.

## Estado / limitações honestas

- Pagamentos reais ainda não estão ligados: `/tokens/purchase` devolve 503 até haver provedor com webhook (o desenho já está em `server/README.md`).
- Base SQLite de processo único — suficiente para uso pequeno; caminho para Postgres em `server/SCALING.md`.
- Voz: reconhecimento depende da Web Speech API (Chrome/Android e desktop funcionam melhor; iOS é limitado) — sem suporte, a Mia avisa em vez de fingir.
- Backups: `node server/backup.js` (verificado com restore); agenda e cópia para fora da máquina são configuração de infra sua.
