/**
 * src/types/repo-graph.ts
 *
 * Tipos do repo mode com CodeGraph no chat (SPEC spec-chat-repo-codegraph.md).
 * Arquivo NOVO e ISOLADO (a Parte A nao toca src/types/index.ts nesta onda):
 * shapes compartilhados main/renderer (records das tabelas V82, evento de
 * status, estado de sessao), tipos da badge (tabela 12.1) e a superficie do
 * preload `window.lionclaw.repoGraph.*` via DECLARATION MERGING da interface
 * LionClawAPI (augmentation de './index', sem editar o arquivo).
 *
 * Direcao de import: o main (electron/main/repo-graph/types.ts) RE-EXPORTA
 * daqui; este arquivo nunca importa nada de electron/.
 */

// ---------------------------------------------------------------------------
// Records (espelho camelCase das tabelas da migration V82)
// ---------------------------------------------------------------------------

export type LocalRepositoryStatus = 'absent' | 'building' | 'ready' | 'stale' | 'error';

export interface LocalRepositoryRecord {
  id: string;
  name: string;
  rootPath: string;
  canonicalRootPath: string;
  gitRoot: string | null;
  provider: string;
  graphPath: string | null;
  status: LocalRepositoryStatus;
  indexedCommit: string | null;
  /** INFORMACIONAL/auditoria do momento do index — NAO participa do staleness (3.5). */
  indexedWorktreeHash: string | null;
  lastIndexedAt: string | null;
  statsJson: string | null;
  graphPromptSuppressedGlobal: boolean;
  settingsJson: string;
  createdAt: string;
  updatedAt: string;
}

export type RepoGraphRunKind = 'build' | 'update';
export type RepoGraphRunStatus = 'running' | 'done' | 'error' | 'cancelled';

export interface RepoGraphRunRecord {
  id: string;
  repositoryId: string;
  /** NULLABLE (rev5): build da UI pode rodar fora de turno; presente = rehidrata a badge. */
  sessionId: string | null;
  provider: string;
  kind: RepoGraphRunKind;
  status: RepoGraphRunStatus;
  startedAt: string;
  completedAt: string | null;
  durationMs: number;
  output: string | null;
  error: string | null;
  statsJson: string | null;
}

export interface SessionActiveRepositoryRecord {
  sessionId: string;
  repositoryId: string;
  graphPromptSuppressed: boolean;
  attachedAt: string;
  updatedAt: string;
}

export type RepoGraphUsageSource =
  | 'orchestrator-mcp'
  | 'subagent-mcp'
  | 'prefetch'
  | 'runtime-limited'
  | 'build';

export interface RepoGraphTurnUsageRecord {
  id: string;
  sessionId: string;
  turnIndex: number;
  repositoryId: string;
  source: RepoGraphUsageSource;
  runtime: string | null;
  toolName: string | null;
  used: boolean;
  reason: string | null;
  resultCount: number;
  bytesReturned: number;
  durationMs: number;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Estado de sessao + evento de status (broadcast repo-graph:on-status)
// ---------------------------------------------------------------------------

export interface RepoStalenessResult {
  stale: boolean;
  reason?: string;
}

export interface SessionRepoGraphState {
  sessionId: string;
  repository: LocalRepositoryRecord | null;
  attach: SessionActiveRepositoryRecord | null;
  staleness: RepoStalenessResult | null;
  /** Run 'running' corrente do repo (rehidratacao da badge pos-build). */
  activeRun: RepoGraphRunRecord | null;
}

export interface RepoGraphStatusEvent {
  repositoryId: string;
  /** null em eventos fora de sessao (ex: build disparado pela pagina de repos). */
  sessionId: string | null;
  status: LocalRepositoryStatus;
  runId?: string;
  runStatus?: RepoGraphRunStatus;
  kind?: RepoGraphRunKind;
  /** Trecho novo de stdout do build (progresso UI-only, Z3). */
  buildProgress?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// Metricas D-5 (formula FIXADA, secao 19): economia = media de (tool calls
// nao-repo-graph + tokens) por turno em sessoes COM repo e used=1 vs sessoes
// SEM repo, janela de 50+ turnos cada. Exibidas na pagina Repositorios (A4).
// ---------------------------------------------------------------------------

/** Amostra por-turno: tool calls NAO-repo-graph + tokens (input+output). */
export interface RepoGraphTurnSample {
  toolCalls: number;
  tokens: number;
}

export interface RepoGraphSavingsGroup {
  /** Quantidade de turnos amostrados no grupo. */
  turns: number;
  /** Media de tool calls nao-repo-graph por turno (null sem amostra). */
  avgToolCalls: number | null;
  /** Media de tokens (input+output) por turno (null sem amostra). */
  avgTokens: number | null;
}

export interface RepoGraphSavingsMetrics {
  /** Turnos de sessoes COM repo ativo onde o graph foi USADO (used=1). */
  withRepo: RepoGraphSavingsGroup;
  /** Turnos de sessoes SEM repo (nem attach nem uso historico do graph). */
  withoutRepo: RepoGraphSavingsGroup;
  /** % de economia em tool calls (positivo = COM repo gasta menos). null sem janela/base. */
  toolCallsSavingsPct: number | null;
  /** % de economia em tokens (positivo = COM repo gasta menos). null sem janela/base. */
  tokensSavingsPct: number | null;
  /** Janela minima da formula (50 turnos por grupo). */
  minTurnsWindow: number;
  /** true quando AMBOS os grupos atingiram a janela minima. */
  windowMet: boolean;
}

// ---------------------------------------------------------------------------
// Badge (tabela 12.1 — 8 estados)
// ---------------------------------------------------------------------------

export type RepoGraphBadgeState =
  | 'no-repo' // apagada — nenhum repositorio ativo nesta conversa
  | 'graph-absent' // apagada com CTA — graph ausente, clique para criar
  | 'building' // discreta animada — indexando repositorio
  | 'ready' // discreta — CodeGraph pronto (nao usado no turno)
  | 'used-in-turn' // acesa — CodeGraph usado neste turno
  | 'stale' // amarela — graph desatualizado, clique para atualizar
  | 'error' // vermelha discreta — erro no CodeGraph
  | 'runtime-limited'; // discreta com aviso — runtime usando contexto precomputado

// ---------------------------------------------------------------------------
// Superficie do preload (window.lionclaw.repoGraph.*)
// ---------------------------------------------------------------------------

export interface RepoGraphStatusResult {
  repository: LocalRepositoryRecord;
  detect: {
    exists: boolean;
    stats?: { files?: number; nodes?: number; edges?: number };
    statusText?: string;
    error?: string;
  };
  staleness: RepoStalenessResult | null;
}

export interface RepoGraphAPI {
  list: () => Promise<LocalRepositoryRecord[] | { error: string }>;
  addRepository: (rawPath: string) => Promise<LocalRepositoryRecord | { error: string }>;
  removeRepository: (repositoryId: string) => Promise<{ ok: true } | { error: string }>;
  getSessionState: (sessionId: string) => Promise<SessionRepoGraphState | { error: string }>;
  attachSession: (
    sessionId: string,
    repositoryId: string,
  ) => Promise<{ ok: true } | { error: string }>;
  detachSession: (sessionId: string) => Promise<{ ok: true } | { error: string }>;
  setPromptSuppressed: (
    sessionId: string,
    suppressed: boolean,
  ) => Promise<{ ok: true } | { error: string }>;
  setGlobalPromptSuppressed: (
    repositoryId: string,
    suppressed: boolean,
  ) => Promise<{ ok: true } | { error: string }>;
  status: (repositoryId: string) => Promise<RepoGraphStatusResult | { error: string }>;
  /** Metricas D-5 (formula fixada) — leitura agregada para a pagina Repositorios. */
  metrics: () => Promise<RepoGraphSavingsMetrics | { error: string }>;
  /** Writer: SO a UI alcanca (consentimento estrutural, 5.2/13.1). */
  build: (
    repositoryId: string,
    sessionId?: string | null,
  ) => Promise<{ runId: string } | { error: string }>;
  update: (
    repositoryId: string,
    sessionId?: string | null,
  ) => Promise<{ runId: string } | { error: string }>;
  /** Listener do broadcast repo-graph:on-status; retorna cleanup (convencao IPC). */
  onStatus: (cb: (event: RepoGraphStatusEvent) => void) => () => void;
}

// Declaration merging: adiciona `repoGraph` a LionClawAPI SEM editar
// src/types/index.ts (arquivo da onda B-ui). O modulo './index' exporta a
// interface; o merge vale para todo o programa (preload + renderer).
declare module './index' {
  interface LionClawAPI {
    repoGraph: RepoGraphAPI;
  }
}
