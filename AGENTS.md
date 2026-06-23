# LionClaw

Assistente pessoal de IA rodando como app desktop Electron. Single-user, single-machine. O agente tem acesso completo ao terminal, filesystem e internet via Claude Agent SDK, com runtimes alternativos (Codex CLI, modelos locais via Ollama, externos via HTTP).

## 1. Quick Context

App Electron (main + renderer). Main process: orquestrador Node.js com Agent SDK, SQLite, scheduler, MCP manager, Telegram bot, knowledge engine, pipeline-engine multi-fase (security, feature, dev, architecture-review, development-v2) e harness loop coder/evaluator. Renderer process: React + Vite (chat, pipeline, harness, enrich, knowledge, settings). Comunicacao via Electron IPC. Sem servidor web, sem portas expostas.

## 2. Stack

| Componente | Tecnologia |
|-----------|-----------|
| Desktop runtime | Electron 33+ |
| Frontend | React 19 + Vite + TailwindCSS |
| State management | Zustand |
| Backend (main process) | Node.js + TypeScript |
| AI engine principal | @anthropic-ai/claude-agent-sdk |
| Claude-compat presets | Z.ai (GLM) e MiniMax TokenPlan (MiniMax-M2.7) consumidos via claude-compat-sdk (mesmo executor que Claude SDK oficial, com env override do endpoint) |
| Runtimes alternativos | Codex CLI bridge, Ollama local, HTTP external |
| Database | better-sqlite3 + sqlite-vec |
| Embeddings | @anthropic-ai/sdk (Anthropic Embeddings API) |
| Alt LLMs | @google/genai (Gemini), cohere-ai, ollama-client (local) |
| Scheduler | cron-parser |
| Logger | pino |
| Secrets | node-keytar (OS keychain) |
| Auth | bcrypt + otplib (TOTP) |
| Telegram | node-telegram-bot-api |
| Doc parsing | pdf-parse, mammoth (DOCX), csv-parse |
| Terminal UI | xterm.js |
| Markdown | react-markdown + remark-gfm |
| Icons | lucide-react |

## 3. Architecture

Mapa em nivel de pasta. Para detalhe arquivo-a-arquivo, simbolo, ou relacao entre
modulos, use o knowledge graph em vez de navegar source na mao:
`graphify query "<pergunta>"`, `graphify explain "<X>"`, `graphify path "<A>" "<B>"`
(grafo em `graphify-out/`, escopo `electron + src + mcp-servers`; vendor fica de fora).

```
electron/main/            -> Main process (Node.js). Orquestrador, DB, scheduler, MCP, runtimes.
  index.ts                -> Entry point + boot sequence (ver abaixo)
  orchestrator.ts         -> Chat: message queue + SDK sessions (usa query() direto - excecao D6)
  message-queue.ts        -> Fila de mensagens do chat
  db.ts                   -> SQLite schema + toda a CRUD (~5k linhas). NUNCA SQL fora daqui
  db-migrations/          -> Migrations isoladas vNN-*.ts (atualmente ate V78)
  permission-guard.ts     -> canUseTool, deteccao de acoes destrutivas
  prompt-builder.ts       -> System prompt (rules + memory + agent rules)
  harness-engine.ts       -> Harness loop standalone (+harness-planner/evaluator/prompts)
  knowledge-engine.ts     -> Knowledge base: ingest/chunk/embed/search (+knowledge-ipc-bridge)
  memory-pipeline.ts      -> Compactacao, sumarizacao, embedding
  scheduler.ts            -> Cron task runner
  mcp-manager.ts          -> Lifecycle MCP (+mcp-discovery, mcp-tool-bridge)
  telegram-bridge.ts, secrets-vault.ts, vault-registry.ts, auth.ts, google-auth.ts
  pricing.ts, logger.ts, paths.ts, pipeline-paths.ts, onboarding.ts
  voice-engine.ts, image-engine.ts, graph-ingest.ts, mgraph-engine.ts, ollama-client.ts
  artifact-detector.ts, stream-processor.ts, ask-question.ts, smoke-test-runner.ts
  repo-profiler.ts, security-audit-runner.ts (+security-findings-parser, json-extractor)
  architecture-review-paths.ts -> runId/context/manifest helpers do architecture-review

  agent-runtime/          -> Abstracao de runtime: executeAgent despacha cloud/codex/local/external (sec 4)
  pipeline-engine/        -> Pipeline multi-fase. index.ts despacha por pipelineType;
                             handlers/ = um arquivo por familia (architecture-review, dev-feature,
                             development-v2, security, context). Irmaos: lifecycle, message-router,
                             metrics, registry, reset, stream, phase-helpers, dev-v2-*
  pipeline-shared/        -> Helpers compartilhados (pipeline+harness+enrich): persist, lock,
                             status, project-mapper, ipc-emitter, ipc-helpers, sdk-bootstrap, stream/
  seed-agents/            -> 70 configs pre-build (sec 7). index.ts = registry; _shared/ = blocos de prompt
  lion-sdk/               -> Adapters de LLM nao-Anthropic (google-genai, ollama, lmstudio, minimax),
                             compaction/, tools/
  claude-compat-sdk/      -> Executor Claude-compat (Z.ai / MiniMax via env override do endpoint)
  codex-sdk/              -> Codex CLI SDK bridge (+codex-bridge, codex-agent-tools, codex-agents-mcp)
  open-design/            -> Integration layer do sidecar Open Design: installer, manager,
                             adapter-http, validator, snapshot, lock, bootstrap. Sobe
                             vendor/open-design como processo; fala por HTTP+arquivos (sem import de codigo)
  local-ipc/              -> IPC dos agentes locais (+local-agent-tools, local-tool-executor)
  __tests__/              -> Testes do main (inclui golden snapshots de IPC, R2)

electron/preload/index.ts -> contextBridge: window.lionclaw.{chat,agents,pipeline,harness,enrich,...}

src/                      -> Renderer (React + Vite + Zustand)
  pages/                  -> Uma page por area (Chat, Pipeline, Harness, EnrichDoc, Knowledge,
                             Settings, SubAgents, Skills, MCPServers, Scheduler, Logs, Auth,
                             Memory, Vault, Graph, Tasks, Usage, Channels, Permissions)
  components/             -> Por dominio: chat/, pipeline/, harness/, enrich/, agents/, scheduler/,
                             skills/, settings/, channels/, graph-view/, common/
  stores/                 -> Zustand: app, auth, chat, pipeline, harness, enrich, knowledge
  types/                  -> index.ts (tipos compartilhados), pipeline.ts (*_PIPELINE_PHASES, PhaseDefinition)
  hooks/, lib/, utils/, constants/

mcp-servers/              -> 18 MCP servers standalone (+_shared/): google-calendar/gmail/drive/sheets,
                             elevenlabs, excalidraw, knowledge-base, memory-search, graph-search,
                             local-agents, local-llm, lionclaw-agents, lionclaw-skills,
                             lionclaw-user-question, skills, youtube, shopify, nano-banana

vendor/open-design/       -> Sidecar Open Design (monorepo pnpm). Engine das fases 5-6 do
                             development-v2. Consumido por processo + HTTP + arquivos (snapshots,
                             design-contract.json), NAO importado como codigo. Fora do knowledge graph
                             (so o integration layer em electron/main/open-design/ entra)

.lionclaw/                -> Dados persistentes do agente (gitignored)
  MEMORY.md, RULES.md, SOUL.md, USER.md, BOOTSTRAP.md -> working memory / system prompt / persona
  agents/{name}/          -> Por agente: RULES.md, config.json
  skills/{name}/SKILL.md  -> Skills com frontmatter
  conversations/          -> Transcripts arquivados
  data/lionclaw.db        -> SQLite (WAL, FK on); data/sessions/ -> sessoes Agent SDK
  pipelines/{projectId}/  -> Artefatos por pipeline (PRD, SPEC, sprints, audits, etc)
```

### Boot Sequence (electron/main/index.ts)

1. Exception handlers
2. BrowserWindow
3. `initDatabase()` -> SQLite + migrations (`db-migrations/vNN-*.ts`, atualmente ate V78)
4. Seed: tool defaults + ensure*Agents (harness, pipeline, security, feature, enrich)
5. `registerIPCHandlers()`
6. `startScheduler()`
7. `startTelegramBot()`
8. `startActiveMCPServers()`
9. `discoverSDKMcpServers()`
10. `startKnowledgeBridge()`
11. `HarnessEngine` instanciado
12. `PipelineEngine` (despacho por pipelineType) disponivel via IPC
13. Open Design: `ensureVendorReady` kickoff em background (sidecar)

### Core Systems

#### Orchestrator (orchestrator.ts)

Message queue: `submitMessage()` enfileira, `processQueue()` desenfileira e chama `executeQuery()`. Mantem estado da sessao SDK. Builda subagent definitions a partir dos agents ativos no DB. Integra permission guard, MCP config, artifact detection.

Excecao DOCUMENTADA (D6): orchestrator usa `query()` direto e calcula custo localmente; nao migra para `executeAgent`.

#### Pipeline Engine (`pipeline-engine/`)

Despacho por `pipelineType` (`security` | `feature` | `dev` | `architecture-review` | `development-v2`):
- security             -> `SECURITY_PIPELINE_PHASES` (11 fases, ver secao 5.5)
- feature              -> `FEATURE_PIPELINE_PHASES` (14 fases)
- dev                  -> `PIPELINE_PHASES` (variante dev, ver `src/types/pipeline.ts`)
- architecture-review  -> `ARCHITECTURE_REVIEW_PIPELINE_PHASES` (11 fases, ver secao 5.5)
- development-v2       -> `DEVELOPMENT_V2_PIPELINE_PHASES` (17 fases, ver secao 5.5)

Cada fase chama `executeAgent` do `agent-runtime/`. Conversational phases pausam aguardando input do usuario (status `awaiting-user`); auto phases rodam ate concluir.

Handlers EXTRAIDOS por familia em `pipeline-engine/handlers/` (`architecture-review.ts`, `dev-feature.ts`, `development-v2.ts`, `security.ts`, `context.ts`). `index.ts` faz so o despacho por `pipelineType`; lifecycle / message-router / metrics / registry / reset / stream em arquivos irmaos.

#### Harness System (standalone)

Loop coder/evaluator independente do pipeline-engine:
- Planner (opus): decompoe SPEC em sprints com features e criterios
- Coder (sonnet): implementa
- Evaluator: valida vs criterios, devolve feedback
- Loop: coder -> evaluator -> feedback -> coder (max rounds configuravel)

Tabelas: `harness_projects`, `harness_sprints`, `harness_rounds`. Os mesmos seed agents (harness-planner, harness-coder, harness-evaluator) sao reusados pelos pipelines security/feature/dev nas fases de execucao.

#### Enrich Pipeline

Duas fases conversacionais para enriquecer SPEC antes do code:
- Validator (`spec-validator-enrich`): audita SPEC vs codigo/PRD, reporta gaps
- Enricher (`spec-enricher`): adiciona edge cases, UI states, paths alternativos, permissoes
- Conversacional, isolado por fase. Transicao mata validator e spawna enricher com contexto fresco
- Agentes editam SPEC direto via Write/Edit (auto-aprovado em specPath via permission guard)

Tabelas: `enrich_sessions`, `enrich_messages`. IPC: `enrich:start`, `enrich:send`, `enrich:approve-phase`, `enrich:finalize`, `enrich:abort`, `enrich:open-spec`, `enrich:get-messages`, `enrich:list-sessions`. Stream: `enrich:stream` (StreamChunk), `enrich:metrics`, `enrich:status`.

#### Security Audit (security-audit-runner.ts)

Multi-agent run da fase 2 do security pipeline. 7 specialists em paralelo (auth, secrets, owasp, isolation, logic, standards, duplication). Resultados sao parseados por `security-findings-parser.ts` e consolidados em MD persistido em disco. **Os streams individuais NAO ficam persistidos**; revisita mostra apenas o consolidado.

#### Knowledge Engine

Ingestao (PDF, DOCX, CSV, MD), chunking, embedding via Anthropic API, busca semantica via sqlite-vec. IPC bridge dedicado.

#### Open Design (sidecar)

`vendor/open-design/` e um app pnpm separado que roda como **processo** (engine das fases 5-6 do development-v2). O LionClaw nunca importa seu codigo: o integration layer em `electron/main/open-design/` instala (pnpm), sobe e gerencia o processo, fala por HTTP (`adapter-http.ts`) e por arquivos (snapshots, `design-contract.json`), monta prompts/briefs, valida o contrato e tira snapshot no lock. Fronteira limpa de sidecar.

#### Seed Agents

Pre-build configs em `electron/main/seed-agents/` (70 arquivos). Criados no boot via `ensure*Agents()` (`reconcileSeedAgent` em `seed-agents/ensure.ts` - INSERT-ONLY, ver R6 na secao 7). User customiza apos criacao. Se deletado, recriado no proximo boot.

Cada seed agent: `id`, `name`, `description`, `model`, `effort`, `thinking`, `thinkingBudget`, `maxTurns`, `maxToolRounds`, `allowedTools`, `mcpServers`, `isActive`, `skills`, `runtime`, `squad`.

Squads: `harness`, `pipeline`, `security`, `feature`, `enrich`.

## 4. Runtime Abstraction

Toda chamada de agente passa por `executeAgent(req: AgentExecutionRequest): Promise<AgentExecutionResult>` (`electron/main/agent-runtime/execute.ts`). O despacho usa `req.runtime` (`'cloud' | 'codex' | 'local' | 'external'`) e delega para o executor correspondente:

| Runtime    | Executor                | Backend                     |
|-----------|-------------------------|-----------------------------|
| cloud     | cloud-executor.ts       | @anthropic-ai/claude-agent-sdk |
| codex     | codex-executor.ts       | Codex CLI via codex-bridge.ts |
| local     | local-executor.ts       | Ollama local + local-tool-executor |
| external  | external-executor.ts    | HTTP custom via external-http.ts |

`watchdog.ts` aplica timeout e cancelamento por execucao. `tool-schemas.ts` define schemas das tools por runtime (alguns runtimes precisam de schema explicito; cloud usa o do SDK).

Vantagens da abstracao:
- Callers (pipeline / harness / enrich / security) nao conhecem detalhes do runtime
- Custo: sempre via `calculateCost` dentro do executor (D6 - orchestrator/repo-profiler/mcp-discovery sao excecoes documentadas)
- Permissoes: profile passado em `req.permissionProfile`; cada runtime decide o que honra (ver secao 5)

## 5. Permission Profiles

3 perfis pre-definidos em `electron/main/agent-runtime/permission-profiles.ts`:

| Perfil                    | Significado                                                  |
|--------------------------|--------------------------------------------------------------|
| `PERM_BYPASS_NO_GUARD`    | bypass total das permissoes, nenhum guard. Usado em pipelines/harness/security/codex-mcp. |
| `PERM_DEFAULT_WITH_GUARD` | default Anthropic + canUseTool guard. Usado em enrich.       |
| `PERM_DEFAULT_NO_BYPASS`  | default Anthropic, sem bypass, sem guard customizado. Reserva. |

### Honor / ignore por runtime

| Runtime  | BYPASS_NO_GUARD | DEFAULT_WITH_GUARD | DEFAULT_NO_BYPASS |
|----------|-----------------|--------------------|--------------------|
| cloud    | honra           | honra              | honra              |
| codex    | honra           | parcial (guard nao chamado por escolha do CLI) | honra |
| local    | honra           | honra              | honra              |
| external | depende do contrato HTTP (documentado por executor) | depende | depende |

### Mapeamento por caller

| Caller                    | Profile                  |
|--------------------------|--------------------------|
| chat (orchestrator)       | excecao (legado, nao usa executeAgent) |
| pipeline-engine           | `PERM_BYPASS_NO_GUARD`   |
| harness-engine            | `PERM_BYPASS_NO_GUARD`   |
| security-audit-runner     | `PERM_BYPASS_NO_GUARD`   |
| codex-agents-mcp          | `PERM_BYPASS_NO_GUARD`   |
| enrich                    | `PERM_DEFAULT_WITH_GUARD`|

### 5.5 Pipeline Phases Reference

#### Dev / Feature (`PIPELINE_PHASES` / `FEATURE_PIPELINE_PHASES`, em `src/types/pipeline.ts`)

Feature pipeline (referencia mais completa):

| # | Nome                | Tipo         | Agente             |
|---|---------------------|--------------|---------------------|
| 1 | Feature Discovery   | conversation | feat-discovery      |
| 2 | PRD Generator       | auto         | feat-prd-generator  |
| 3 | PRD Validator       | conversation | feat-prd-validator  |
| 4 | PRD Completo        | auto         | feat-prd-completo   |
| 5 | Database (Tech)     | conversation | feat-tech-database  |
| 6 | Backend (Tech)      | conversation | feat-tech-backend   |
| 7 | Frontend (Tech)     | conversation | feat-tech-frontend  |
| 8 | Security (Tech)     | conversation | feat-tech-security  |
| 9 | Spec Generation     | auto         | spec-builder        |
|10 | Spec Enricher       | conversation | spec-enricher       |
|11 | Planner             | auto         | harness-planner     |
|12 | Sprint Validator    | conversation | sprint-validator    |
|13 | Coder               | loop         | harness-coder       |
|14 | Evaluator           | loop         | harness-evaluator   |

Dev pipeline (`PIPELINE_PHASES`) usa estrutura analoga com `discovery-agent`, `prd-generator`, `prd-validator`, `tech-*` (variantes dev) e os mesmos `spec-builder`, `harness-planner`, `harness-coder`, `harness-evaluator`.

#### Security (`SECURITY_PIPELINE_PHASES`)

| # | Nome                | Tipo         | Agente                          |
|---|---------------------|--------------|---------------------------------|
| 1 | Repo Profiler       | auto         | repo-profiler                   |
| 2 | Security Audit      | auto (multi) | security-audit-runner (7 agents)|
| 3 | Deduplicador        | auto         | security-deduplicator           |
| 4 | Skeptic Security    | conversation | security-skeptic-security       |
| 5 | Skeptic Quality     | conversation | security-skeptic-quality        |
| 6 | SPEC Generator      | auto         | spec-builder                    |
| 7 | SPEC Enricher       | conversation | spec-enricher                   |
| 8 | Planner             | auto         | harness-planner                 |
| 9 | Sprint Validator    | conversation | sprint-validator                |
|10 | Coder               | loop         | harness-coder                   |
|11 | Evaluator           | loop         | harness-evaluator               |

#### Architecture Review (`ARCHITECTURE_REVIEW_PIPELINE_PHASES`)

| # | Nome                    | Tipo         | Agente                                    |
|---|-------------------------|--------------|-------------------------------------------|
| 1 | Mapeamento Arquitetural | auto         | architecture-mapper                       |
| 2 | Triagem de Alvos        | conversation | architecture-target-triage                |
| 3 | Diagnostico Arquitetural| auto         | architecture-diagnostician                |
| 4 | Entrevista de Decisao   | conversation | architecture-decision-interviewer         |
| 5 | Spec Generation         | auto         | spec-builder (REUSO via user message)     |
| 6 | Spec Validation         | conversation | spec-validator (REUSO via user message)   |
| 7 | Spec Enricher           | conversation | spec-enricher (REUSO via user message)    |
| 8 | Planner                 | auto         | harness-planner                           |
| 9 | Sprint Validator        | conversation | sprint-validator                          |
|10 | Coder                   | loop         | harness-coder                             |
|11 | Evaluator               | loop         | harness-evaluator                         |

Pasta canonica de artefatos: `<projectPath>/.lionclaw/pipelines/architecture-review/<runId>/`
com `manifest.json` + Map/Candidates/Diagnosis/Decisions em MD+JSON, SPEC em MD, sprints em JSON.

`runId` formato: `YYYYMMDD_HHmmss-<hex6>`. Persistido em `harness_projects.config.architectureReview.{runId, selectedCandidateId}`.

Fase 2 approve usa payload `{ selectedCandidateId }` no canal `pipeline:approve`. Fase 4 gate
exige >=1 secao `## DN` no decisions.md (regex check). Fase 5 reusa SPEC_BUILDER_ID com briefing
arquitetural injetado no user message (mesmo pattern do security pipeline).

#### Development V2 (`DEVELOPMENT_V2_PIPELINE_PHASES`, em `src/types/pipeline.ts`)

Pipeline `development-v2` - 17 fases com Open Design integrado. Identificadores: `pipelineDocsId` (sufixo de artefatos de texto), `runId` (`YYYYMMDD_HHmmss-<hex6>`, gerado na criacao), `designRevisionId` (gerado pelo escape hatch destrutivo, formato `rev-<ts>-<hex6>`). Artefatos em `<projectPath>/.lionclaw/pipelines/development-v2/<runId>/`.

| # | Nome                 | Tipo                                       | Agente                                  |
|---|----------------------|--------------------------------------------|-----------------------------------------|
| 1 | Discovery            | conversation                               | discovery-agent                         |
| 2 | User Stories         | auto                                       | prd-generator                           |
| 3 | PRD Validator        | conversation                               | prd-validator                           |
| 4 | Design Plan          | auto                                       | design-plan                             |
| 5 | Open Design Studio   | conversation                               | open-design-studio                      |
| 6 | Design Lock          | auto                                       | design-lock                             |
| 7 | PRD Completo         | auto                                       | pipe2-prd-completo                      |
| 8 | Database             | conversation                               | tech-database                           |
| 9 | Backend              | conversation                               | tech-backend                            |
|10 | Frontend Tecnico     | conversation                               | pipe2-tech-frontend                     |
|11 | Security             | conversation                               | tech-security                           |
|12 | Spec Generation      | auto (loop builder<->validator) + review   | pipe2-spec-builder / pipe2-spec-validator |
|13 | Spec Enricher        | conversation                               | pipe2-spec-enricher                     |
|14 | Planner              | auto                                       | harness-planner                         |
|15 | Sprint Validator     | conversation                               | sprint-validator                        |
|16 | Coder                | loop                                       | harness-coder                           |
|17 | Evaluator            | loop                                       | harness-evaluator                       |

Reset antes do lock (locked=false): fases 1-5 resetaveis. Reset apos lock (locked=true): fases 7-15 resetaveis; fase 5 bloqueada. Fases 16/17 nunca resetaveis.

Open Design (fases 5-6): sidecar local (`OPEN_DESIGN_ROOT`), 16 IPC channels `open-design:*` (12 lifecycle + 3 view bridge + 1 destructive-unlock). Lock produz `manifest.json`, `design-contract.json`, `artifact/index.html` e `design-brief.md` em `<runDir>/open-design/snapshots/latest/`. Sprint metadata para sprints de UI: `DevelopmentV2SprintMetadata { touchesUI, affectedScreenIds, affectedComponentIds, designArtifactPath }`.

#### Harness standalone

Sequencia: planner -> coder -> evaluator (loops). Mesmos agentes acima.

#### Enrich

Sessoes conversacionais com `spec-validator-enrich` (fase 1) e `spec-enricher` (fase 2). Nao tem ordem rigida; cada sessao tem suas mensagens persistidas em `enrich_messages`.

### 5.6 Pipeline Contract

Sequencia tipica que TODA execucao de fase respeita:

```
1. acquireProjectLock(projectId, 'pipeline-engine')   // S4.1 - lock per-project
2. setProjectStatus(projectId, 'running')             // S3.2 - mudanca PURA de status
3. handler(project, ctx) -> executeAgent(...)         // S1.0.3 - via runtime abstraction
4. persistMessage(target, role, content)              // S2.2 - persistencia tipada
5. emitIPC('pipeline:phase-changed', payload)         // S2.3 - notifica UI
6. setProjectStatus(projectId, 'done')                // S3.2 - status final
7. releaseProjectLock(projectId)                       // S4.1 - libera projeto
```

Variacoes:
- Pausa conversacional: passo 6 vira `setProjectStatus(projectId, 'paused')` apos pergunta ao user; lock NAO eh liberado (still owned), espera `pipeline:resume`.
- Aborto: `setProjectStatus(projectId, 'aborted')` + release.
- Erro: `setProjectStatus(projectId, 'failed')` + release + payload de erro.
- Atomicidade composta (ex: status + outros campos): usar `updateHarnessProject(...)` em vez de `setProjectStatus(...)` para evitar perda de campos (ver D3).

## 6. Adding a New Pipeline

Para adicionar um pipeline novo:

1. **Definir as fases**: nova constante `MY_PIPELINE_PHASES: PhaseDefinition[]` em `src/types/pipeline.ts` (numero, nome, type `auto`/`conversation`/`loop`, agentId, abbreviation, stage, stageName, resetable).
2. **Criar seed agents** em `electron/main/seed-agents/` (um arquivo por agente, com squad correto). Adicionar ao registry em `seed-agents/index.ts`.
3. **Migration SQL**: `electron/main/db-migrations/vNN-*.ts` para popular DBs existentes (R10).
4. **Estender `PipelineType`** em `src/types/index.ts`.
5. **Adicionar handler** em `pipeline-engine/handlers/`: novo arquivo por familia + branch no despacho de `pipeline-engine/index.ts`, chamando as fases na ordem com `executeAgent` + `persistMessage` + emit IPC.
6. **UI**: opcional, novo card em `NewPipelineModal`, novo subset de stream/views em `src/components/pipeline/` se precisar.
7. **Testes**: snapshot de IPC, persistencia, lock, permission profile.

Reaproveite seed agents existentes quando aplicavel (`spec-builder`, `harness-planner/coder/evaluator`, `sprint-validator`).

## 7. Seed Agents Pattern

### Squad obrigatorio

Todo seed agent tem `squad: 'harness' | 'pipeline' | 'security' | 'feature' | 'enrich'`. Squad eh usado para visibilidade na UI e filtros internos. Mudar squad eh BREAKING (ver R10).

### R6 ADR — nao unificar agents similares

Mesmo que `prd-validator` (dev) e `feat-prd-validator` (feature) facam tarefa parecida, sao agentes SEPARADOS. NUNCA unificar via "compartilha base e parametriza" - isso quebra customizacao por usuario, dificulta migration e amarra evolucao independente. ADR documenta isso.

### Regra INSERT-ONLY do `reconcileSeedAgent`

`seed-agents/ensure.ts:reconcileSeedAgent(seed)` so faz INSERT (`INSERT OR IGNORE`). NAO faz UPDATE. Customizacoes do usuario sobrevivem reboot. Para mudar prompt/squad/qualquer campo de seed agent existente, precisa de migration SQL (ver R10).

### R10 — Regra DUPLA: edit do .ts + migration SQL

Para alterar QUALQUER campo de um seed agent:

1. **Edit do .ts** (`seed-agents/<agent>.ts`): garante que fresh installs (DB novo) recebem a versao nova.
2. **Migration SQL** (`db-migrations/vNN-*.ts`): atualiza DBs existentes (UPDATE direcionado, idealmente preservando customizacoes - ver V50 prepared statement).

Pular qualquer um dos dois deixa metade dos usuarios na versao errada.

Exemplos no historico: V49 (squad fixes), V50 (prompt updates de spec-builder/spec-validator/security-skeptic-security).

## 8. Persistence Patterns

### `persistMessage(target, role, content, metadata?)` — `pipeline-shared/persist.ts`

Discriminated union no `target`:
- `{ kind: 'pipeline', projectId, phase }`
- `{ kind: 'harness', projectId, sprintId?, roundId? }`
- `{ kind: 'enrich', sessionId, phase }`
- `{ kind: 'chat', sessionId }`

Roteia para a tabela correta (`pipeline_messages`, `harness_round_messages`, `enrich_messages`, `messages`). Sempre usar este helper - **nao** chamar SQL direto.

### `persistHarnessRound.{insert, update}` — `pipeline-shared/persist.ts`

- `insert(round)`: cria round novo na sprint
- `update(roundId, patch)`: atualiza metricas/status do round

Usar SO para harness rounds. Para mensagens dentro do round, use `persistMessage({ kind: 'harness', ... })`.

### Quando usar cada um

- Mensagem de agent ou user em qualquer lugar: `persistMessage`
- Lifecycle de harness round (criar, marcar done, atualizar metricas): `persistHarnessRound`

## 9. IPC Conventions

- Namespace com colon: `chat:send`, `pipeline:start-phase`, `enrich:approve-phase`, `agents:list`.
- Calls novas em kebab-case dentro do namespace.
- Errors em fluxo normal: retornar `{ error: string }` em vez de throw.
- **Rename de canal**: alias compativel obrigatorio (R2). Manter o antigo como passthrough do novo durante upgrade. Remocao so em release major com nota.
- Listeners no renderer SEMPRE retornam cleanup function para `useEffect` unmount.

`window.lionclaw` (preload) namespaces: `chat`, `agents`, `skills`, `mcp`, `scheduler`, `pipeline`, `harness`, `enrich`, `dialog`, `shell`, `knowledge`, `settings`, `auth`, `logs`, `vault`, `rules`, `memory`, `usage`, `codex`.

## 10. Streaming

Agent SDK (e os outros runtimes) emitem eventos. Main process transforma e envia para renderer via IPC.

Helpers POR CANAL em `pipeline-shared/stream/`:
- `pipeline-stream.ts` -> `pipeline:stream`
- `harness-stream.ts`  -> `harness:agent-stream`
- `security-stream.ts` -> `security:stream`
- `enrich-stream.ts`   -> `enrich:stream`

Cada helper tem schema proprio (D2: nao genericizar). Format basico: `{ type: 'text' | 'tool_call' | 'done', ... }`.

**Golden snapshots** em `electron/main/__tests__/__snapshots__/ipc-channels-snapshot.test.ts.snap` (R2) garantem que renames/changes nao quebrem o renderer silenciosamente. Atualizar snapshot exige justificativa em PR.

## 11. Status Conventions

### `HarnessProjectStatus` (DB-side, `pipeline-shared/status.ts`)

10 valores que vao para o DB:
```
'idle' | 'planning' | 'reviewing' | 'ready' | 'running' |
'paused' | 'done' | 'failed' | 'aborted' | 'interrupted'
```

`aborted` e `interrupted` foram adicionados na V48 (CHECK constraint expansion).

### `UIStatus` (TypeScript, derivado em runtime)

Superset com 3 valores que NAO ficam no DB (calculados via `deriveUIStatus`):
```
HarnessProjectStatus | 'streaming' | 'awaiting-user' | 'pipeline-completed'
```

`deriveUIStatus(domain, { isStreaming, awaitingUser, pipelineComplete })` aplica precedencia: pipelineComplete > streaming > awaitingUser > domain.

### `setProjectStatus` vs `updateHarnessProject`

- `setProjectStatus(projectId, status)` — mudanca PURA de status (so a coluna `status`). Tipado com `HarnessProjectStatus` para impedir uso de UI-only values.
- `updateHarnessProject(projectId, patch)` — mudanca COMPOSTA (status + outros campos). Atomico no DB. Use quando precisa mudar status JUNTO com (ex) `currentPhase`, `currentSprintId`, etc.

D3: substituir `updateHarnessProject(...)` cego por `setProjectStatus` perde campos compostos. Sempre revisar o patch original antes de migrar.

## 12. Locking

Lock per-project em RAM em `pipeline-shared/lock.ts`. NAO persistido (intencional - restart manual = unlock implicito).

Funcoes:
- `acquireProjectLock(projectId, owner)` — estrito. Throw se ja lockado por outro.
- `ensureProjectLock(projectId, owner)` — idempotente. Se ja for o owner, no-op; senao throw.
- `releaseProjectLock(projectId)` — libera.
- `isProjectLocked(projectId)` — query.

Regra de concorrencia (R7):
- Cross-project: livre (nada compartilhado)
- Same-project, mesma pipeline (ex: pipeline-engine processando 2 fases simultaneamente): BLOQUEADO
- Same-project, callers diferentes (ex: pipeline + harness simultaneo no mesmo projectId): BLOQUEADO

Owner string convencional: `'pipeline-engine'`, `'harness-engine'`, `'enrich'`, `'security-audit'`.

## 13. Conventions

- TypeScript strict mode, sem `any`
- Prettier defaults
- Imports: alias `@/` no renderer, relativos no main
- Error handling: NUNCA engolir, sempre logar via pino (`createLogger('module-name')`)
- IPC channels: namespaced com colon
- IPC errors: `{ error: string }`, nao throw
- Database: tudo em `db.ts` (e `db-migrations/`), exportado como funcoes. Nunca SQL fora.
- Respostas do agente: PT-BR (RULES.md)
- File naming: kebab-case para arquivos, PascalCase para componentes React
- Sem default exports exceto pages React
- Acoes destrutivas: confirmacao via popup
- Tool calls: audit trail
- Secrets: nunca em codigo, nunca em env commitado, sempre em OS keychain via node-keytar
- IPC listeners no renderer: sempre retornam cleanup function
- Pipeline / harness / enrich / security: SEMPRE via `executeAgent` (D6) e SEMPRE com `persistMessage` / `persistHarnessRound`

## 14. Do NOT

- NAO usar `electron.remote` (deprecado e inseguro)
- NAO expor APIs Node.js direto ao renderer (so contextBridge)
- NAO armazenar API keys em plaintext
- NAO usar `bypassPermissions` HARDCODED no Agent SDK; use `PERM_BYPASS_NO_GUARD` via runtime profile
- NAO hardcodear nome de modelo - sempre ler de agent config / settings
- NAO usar `localStorage` no renderer para dados sensiveis
- NAO rodar SQLite no renderer
- NAO criar web server / Express - tudo no Electron main
- NAO usar Next.js, SSR, ou framework server - app desktop
- NAO usar em-dashes em texto gerado ou copy de UI
- NAO mencionar outros agentes no system prompt de seed agents (regra de isolamento)
- NAO chamar `calculateCost` fora de `agent-runtime/` em pipelines/harness/enrich (excecoes documentadas D6: orchestrator, repo-profiler, mcp-discovery)
- NAO chamar `query()` direto em pipelines/harness/enrich (mesmas 3 excecoes)
- NAO hardcodear `permissionMode` em callers de `executeAgent` (use `permissionProfile` via request)
- NAO modificar seed agent (squad / prompt / model / etc) sem migration SQL (R10) - DBs existentes ficam errados
- NAO modificar seed agent sem editar tambem o arquivo `.ts` correspondente (R10) - fresh installs ficam errados
- NAO mudar canal IPC sem alias compativel durante a transicao (R2)
- NAO substituir `updateHarnessProject(projectId, { status, ... })` cego por `setProjectStatus` - perde campos compostos (D3)
- NAO unificar seed agents similares (`prd-validator` vs `feat-prd-validator`) sob "compartilha base parametriza" (R6 ADR)
- NAO persistir streams individuais dos 7 agentes da fase 2 do security pipeline - revisita mostra so o consolidado
- NAO escrever fora de `<runDir>/` durante fases pre-SPEC (1-4) do architecture-review (mapper/triage/diagnostician/interviewer escrevem APENAS em `.lionclaw/pipelines/architecture-review/<runId>/`)
- NAO criar agentes novos para SPEC builder/validator/enricher do architecture-review - reusa os existentes via briefing no user message do handler (R6 ADR)
- NAO renderizar artifact HTML do Open Design com `sandbox="allow-scripts allow-same-origin"` — usar APENAS `sandbox="allow-scripts"` sem `allow-same-origin`, com `srcdoc` ou Blob URL. HTML gerado por modelo e conteudo nao confiavel; `allow-same-origin` daria acesso ao DOM do renderer (SPEC L1610-1614, secao 16.5).
- NAO copiar o diretorio `.od/projects/<id>/` completo no snapshot do design lock — apenas `artifact/index.html`, `design-contract.json`, `design-brief.md` e `manifest.json` sao capturados. O diretorio `.od/projects/` pertence ao sidecar Open Design e nao deve ser incluido em artefatos do pipeline.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
