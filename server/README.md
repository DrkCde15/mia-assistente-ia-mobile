# Mia Server

Backend da Mia: utilizadores (email/palavra-passe e Google), sessões JWT com refresh rotativo, e contador/compras de tokens — tudo numa base SQLite (`node:sqlite`, **zero dependências npm**; requer Node ≥ 22.5).

## Correr

```bash
cd server
MIA_JWT_SECRET='um-segredo-longo-e-aleatorio' npm start
# ou: PORT=8080 MIA_JWT_SECRET=... node server.js
```

Variáveis de ambiente:

| Variável | Para quê |
|---|---|
| `MIA_JWT_SECRET` | Segredo dos access tokens (**obrigatório em produção**) |
| `GOOGLE_CLIENT_ID` | Client ID OAuth Google (`...apps.googleusercontent.com`) para login com Google |
| `MIA_ALLOWED_ORIGINS` | Origens CORS separadas por vírgula (`*` em dev) |
| `MIA_DATA_DIR` / `MIA_DB_PATH` | Onde guardar a BD (por omissão `server/data/mia.db`) |
| `MIA_ALLOW_MANUAL_PURCHASES=1` | **Só dev**: permite creditar packs sem pagador externo |
| `PORT` / `HOST` | Escuta (predefinições 8080 / 0.0.0.0) |

Não commites `data/` nem segredos. Faz backup do ficheiro `.db` (e do WAL) regularmente.

## Endpoints

| Método | Rota | Auth | Descrição |
|---|---|---|---|
| GET | `/healthz` | — | estado + se o Google está configurado |
| POST | `/auth/register` | — | `{name, email, password}` → `{user, usage, accessToken, refreshToken}` |
| POST | `/auth/login` | — | `{email, password}` |
| POST | `/auth/google` | — | `{credential}` (ID token do Google Identity Services, verificado no servidor) |
| POST | `/auth/refresh` | refresh | `{refreshToken}` → nova sessão (rotação: o anterior é revogado) |
| POST | `/auth/logout` | — | `{refreshToken}` revoga a sessão |
| GET | `/me` | Bearer | perfil + `usage` (usado/limite/percentagem) |
| POST | `/tokens/usage` | Bearer | `{total, source}` regista consumo da IA |
| POST | `/tokens/purchase` | Bearer | `{packId}` compra de pack (ver abaixo) |

Erros devolvem `{error: "mensagem"}` com o código certo (400/401/404/409/413/429/503).

## Tokens e compras

- Limite base: **1.000.000 tokens** + `tokens_purchased`. Aos 100%, a app pede compra; sem comprar, o ciclo repõe-se **7 dias depois** de `exhausted_at`.
- Packs: `p100k` (100 mil), `p500k` (500 mil), `p1m` (1 milhão) — definidos em `server.js` (`TOKEN_PACKS`) e espelhados nas Definições da app.
- `/tokens/purchase` **não credita sem confirmação de pagamento**: com `MIA_ALLOW_MANUAL_PURCHASES` desligado devolve 503. Para produção, liga o webhook do provedor (Stripe etc.): ao confirmar o pagamento, chama internamente `purchases.add(...)` + `users.addTokens(...)` exatamente como o endpoint faz em modo manual/dev.

## Google

1. Google Cloud Console → APIs e serviços → Credenciais → ID do cliente OAuth 2.0 (tipo: Aplicação Web).
2. Origens JavaScript autorizadas: o domínio/origem onde a Mia é servida (ex.: `https://o-teu-dominio`) — **e** `http://localhost:8765` para dev local.
3. Cola o Client ID no servidor (`GOOGLE_CLIENT_ID=...`) **e** na app (`providers.js` → `GOOGLE_CLIENT_ID`) para o botão “Continuar com o Google” aparecer funcional.

## Cliente (app)

`auth.js` fala com este servidor quando `MiaProviders.SERVER_URL` (em `providers.js`) está preenchido; sem servidor configurado, usa a conta local deste aparelho (comportamento anterior). Access token de curta duração (15 min) + refresh rotativo guardados em `localStorage` (`mia_server_session`).

## Segurança (notas)

- Senhas: `scrypt` com salt aleatório (nunca texto limpo).
- Refresh tokens: opacos, guardados como SHA-256 na BD, com rotação e revogação no logout.
- Rate limit por IP em login (20/10min) e registo (10/hora), guardado na própria BD.
- JWT assinado com `MIA_JWT_SECRET`; em produção define-o e serve por HTTPS (atrás de proxy/CDN).
