# Plano — Microserviço Python de IA/Funcionalidades (implementação futura)

> Estado: **proposta, não implementada.** A Mia continua 100% JavaScript (PWA + servidor Node/SQLite) até existir uma funcionalidade concreta que justifique Python. Este documento é o desenho pronto a executar quando esse momento chegar — sem código a correr em paralelo “só por precaução”.

## 1. Princípio

- **Front (JS, intacto):** PWA — chat, sidebar, perfil, tema, voz. Só fala HTTP com o backend Node. Nunca chama Python directamente.
- **Backend (JS/Node, intacto):** auth/sessões, SQLite, tokens/packs, email, admin, e o proxy público `POST /ai/chat`. É o único ponto de entrada.
- **IA/Funcionalidades (Python, novo `ai-service/`):** microserviço interno, acessível **só pelo servidor Node** (rede privada/docker-compose), nunca exposto ao browser. Contém o que só faz sentido em Python.

O cliente e o Node **não mudam de contrato público**: `POST /ai/chat` continua a existir com o mesmo pedido/resposta (SSE). O que muda é quem está do outro lado dentro do servidor.

## 2. Quando vale a pena (critérios de entrada)

Migrar/criar em Python **só** quando pelo menos uma destas for real:

1. **RAG/embeddings** sobre documentos/ficheiros do utilizador (ex.: “pergunta sobre os meus PDFs”) — ecossistema Python (langchain/lama-index, sentence-transformers) não tem equivalente JS maduro.
2. **Visão/áudio pesado** que não caiba num modelo externo (transcrição local, OCR, classificação de imagem).
3. **Pipelines de dados/NLP** próprios (resumos longos, extracção de entidades, sentimento) com bibliotecas Python.
4. **Ferramentas (tools) do agente** escritas em Python por reutilização de código existente (ex.: scripts do AutoAssist).

Se nenhuma destas acontecer, **não** se cria o serviço. Comandos determinísticos (`brain.js` no cliente: horas, cálculos, tarefas, briefing) ficam em JS: são instantâneos, offline e sem custo.

## 3. Arquitectura-alvo

```
PWA (JS) ──HTTPS──> Node (server/) ──rede privada──> Python (ai-service/)
  chat UI            auth, SQLite, tokens,          POST /v1/chat (SSE)
                     proxy público /ai/chat         POST /v1/tools/*
                     conta usage na BD              embeddings/RAG/tools
```

- O Node chama o Python com um **segredo partilhado** (`MIA_AI_SERVICE_TOKEN`, header `X-Mia-Service-Token`) e o `user_id` já autenticado. O Python nunca recebe cookies nem tokens de utilizador.
- O Python **não escreve na BD da Mia**. Devolve texto/usage; o Node regista `ai_requests` + `tokens_used` como hoje (fonte única de verdade).
- Streaming: o Python emite SSE no mesmo formato OpenAI-compatível (`data: {...}` + `[DONE]`, com chunk final de `usage`); o Node repassa bytes e observa o mesmo stream para contar — exactamente como o `handleAiChat` actual faz com o provedor externo.

## 4. Contrato (interno Node ↔ Python)

### `POST /v1/chat`
Pedido (do Node):
```json
{
  "messages": [{"role": "system", "content": "..."}, {"role": "user", "content": "..."}],
  "temperature": 0.7,
  "stream": true,
  "user_id": 42,
  "request_id": "uuid"
}
```
Resposta: `text/event-stream` com chunks OpenAI-compatíveis; último chunk com `usage: {prompt_tokens, completion_tokens, total_tokens}` (real, medido no Python/provedor) ou, na sua ausência, o Node estima como hoje e assinala `(estimado)` na auditoria.

Erros: JSON `{error}` com status (400 pedido inválido, 413 demasiado grande, 429 rate-limit interno, 502 provedor falhou, 503 não configurado). Sem `stack trace` para o cliente.

### `POST /v1/tools/{nome}` (futuro)
Mesmo envelope: `{user_id, request_id, input}` → `{output, usage?}`. Cada tool regista a sua auditoria no Node (`ai.tool.<nome>`), nunca no Python.

### Saúde
`GET /healthz` → `{ok, service:"mia-ai", model, version}` (sem segredos). O Node usa-o para decidir fallback (ver §7).

## 5. Estrutura proposta (`ai-service/`)

```
ai-service/
  app.py            # FastAPI: POST /v1/chat, GET /healthz, tools/*
  config.py         # env: AI_SERVICE_TOKEN, provedor/modelo, limites
  providers/
    gemini.py       # chamado actual (OpenAI-compat) — reutiliza a mesma chave via env do Python
    company.py      # (futuro) RAG/embeddings
  tools/
    __init__.py
  requirements.txt  # fastapi, uvicorn, httpx (só o necessário)
  Dockerfile        # python:3.12-slim, user não-root, read-only
  tests/            # pytest: contrato SSE, auth por token, usage
```

Decisões fixas:
- **Zero escrita em disco/BD** no Python (só leitura de config por env).
- **Timeouts curtos e limites de tamanho** iguais aos do Node (≤ 64 KB no pedido público; mensagens cortadas com `history.slice(-14)` como hoje).
- **Sem logs com conteúdo**: só `request_id`, modelo, tokens, tempos. Nunca prompts/respostas completos.
- **Uma dependência de cada vez**: só entra biblioteca nova quando a funcionalidade a exigir.

## 6. Integração no servidor Node (passo a passo de implementação)

1. **Config:** novas envs no Node — `MIA_AI_SERVICE_URL` (vazio = desligado) e `MIA_AI_SERVICE_TOKEN`. Documentar em `server/.env.example`.
2. **Cliente interno** (`server/ai-client.js`): função única que hoje encapsula `aiProxy.callUpstream` passa a escolher destino: se `MIA_AI_SERVICE_URL` definido → chama o Python; senão → provedor directo actual (comportamento idêntico ao de hoje).
3. **Fallback:** se o Python devolver 502/503 ou falhar o `/healthz`, o Node cai para o provedor directo e regista `ai.fallback` na auditoria. O utilizador nunca vê diferença.
4. **Contagem:** inalterada — o Node conta o `usage` do stream (real ou estimado) em `ai_requests`/`tokens_used` e bloqueia aos 100% antes de chamar quem quer que seja.
5. **Testes do Node:** os testes actuais de proxy continuam verdes (provedor falso); novo teste com serviço Python falso (SSE com usage) prova a contagem e o fallback.

## 7. Fases (cada uma com teste + commit próprio)

| Fase | Entrega | Critério de saída |
|---|---|---|
| 0 | Este plano (`docs/`). Sem código novo. | — (está aqui) |
| 1 | `ai-service/` mínimo: `POST /v1/chat` a repassar para o Gemini (mesma chave/modelo), `/healthz`, token partilhado, `pytest` do contrato SSE | Responde “ok” em SSE com usage; sem token → 401 |
| 2 | Node: `ai-client.js` + envs + fallback; testes Node com serviço falso | `npm test` verde; com serviço desligado, comportamento idêntico ao actual |
| 3 | Deploy interno: `docker-compose` (Node + Python na mesma rede privada) ou systemd dois serviços; Python sem porta pública | `curl` externo ao Python falha; via Node funciona |
| 4 | Primeira funcionalidade Python nova (ex.: RAG sobre documentos) atrás de flag | Limite de tokens continua a aplicar-se; auditoria regista a tool |
| 5 | (Opcional) Migrar comando a comando só onde ganhar: ex. sumarização longa | Mantém-se JS onde já está rápido/offline |

## 8. Segurança

- Token partilhado obrigatório em todas as chamadas internas; sem token → 401.
- Python nunca exposto à Internet (só rede do compose/VPC); CORS não se aplica (não há browser).
- Chave do provedor só no Python (env), nunca no Node nem no cliente — o Node deixa então de precisar de `MIA_AI_API_KEY` quando o serviço está activo.
- Limites: tamanho de pedido, nº de mensagens e timeouts iguais nos dois lados; rate-limit por utilizador continua no Node.
- Logs sem conteúdo (só ids/tokens/tempos) — regra já seguida em `logger.js`.

## 9. Observabilidade e operação

- `/healthz` do Node passa a incluir `aiService: {configured, healthy}`.
- Métricas existentes (`ai_requests`, auditoria) ganham a origem (`direct` vs `python`) para comparar latência/erro.
- Alertas de disco/servidor (etapa 14) continuam no Node; o Python entra no mesmo `/healthz` agregado.

## 10. Riscos e quando NÃO fazer

- **Dois runtimes = o dobro da operação** (imagens, patches, arranque, debug). Só compensa com funcionalidade Python real.
- **Latência extra** de um salto interno (desprezável face à latência do provedor, mas existe).
- **Divergência de contratos**: mitigado com testes de contrato SSE nos dois lados (Fase 1).
- **Rollback simples:** desligar `MIA_AI_SERVICE_URL` volta ao proxy actual sem deploy de código — manter essa chave até a Fase 4 estar estável.

## 11. Alternativa considerada (e rejeitada por agora)

Migrar **todo** o backend para Python (auth+SQLite+proxy). Rejeitada: o servidor Node actual está testado de ponta a ponta (auth, tokens, email, admin, proxy) e a app fala com ele sem alterações; reescrevê-lo em Python gastaria o esforço onde não há ganho. O desenho acima mantém o Node como fachada e só traz o Python onde ele acrescenta valor.
