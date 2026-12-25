# Escala (etapa 11) — quando sair do SQLite

Hoje: **um processo, um ficheiro SQLite** (`server/data/mia.db`, WAL).
Serve uso pessoal/pequeno com folga (milhares de utilizadores, centenas de pedidos/min).

## Sinais de que precisas de escalar para fora do SQLite

- Vários processos/workers a escrever ao mesmo tempo (`SQLITE_BUSY` frequente).
- Mais do que uma máquina a servir a app.
- Backups/restores que já não cabem numa cópia de ficheiro.
- Utilizadores/uso na casa das centenas de milhares.

## Caminho para Postgres (sem reescrever a app)

1. **Abstrair `db.js`** — hoje cada função usa `node:sqlite` directamente. Migrar para uma camada com as mesmas assinaturas (`users.*`, `sessions.*`, `purchases.*`, `rateLimit.*`, `audit.*`) sobre `pg` (ou Drizzle/Prisma). A API HTTP e o cliente não mudam.
2. **Portar o schema** — as migrações em `migrations.js` já são SQL versionado; traduzir tipos (SQLite → Postgres: `INTEGER`→`BIGINT/INTEGER`, ` COLLATE NOCASE` → `CITEXT`/índice `LOWER(email)`, `pragma_table_info` → `information_schema`).
3. **Sessões/rate-limit** — continuam em tabelas (já estão); com várias instâncias, o rate-limit por IP passa a ser partilhado na BD (hoje já é em `rate_limits`, não em memória — bom).
4. **Deploy** — uma instância só (Fly.io/Render/VPS) muitas vezes chega antes de Postgres; só quando houver concorrência real é que compensa.

## O que NÃO fazer ainda

- Não migrar "por precaução": SQLite com WAL + backup testado (`backup.js`) é mais simples e fiável para este tamanho do que Postgres mal operado.
- Não guardar estado de sessão em memória do processo (hoje JWT+refresh na BD — correcto para escalar).
