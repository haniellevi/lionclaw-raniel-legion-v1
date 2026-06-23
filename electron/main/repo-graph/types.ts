/**
 * repo-graph/types.ts
 *
 * Tipos do dominio repo-graph no main process (SPEC spec-chat-repo-codegraph.md).
 *
 * PONTO CENTRAL (secao 5.2 — enforcement ESTRUTURAL do consentimento):
 * a interface do provider e SEPARADA em `RepoGraphReader` (leitura, agent-facing)
 * e `RepoGraphWriter` (build/update, SO alcancavel pelos handlers IPC da UI).
 * O caminho jsonrpc agent-facing recebe APENAS o reader — nao existe metodo de
 * escrita para "esquecer de bloquear".
 *
 * Nao importa nada de db.ts/electron (ABI trap dos testes): arquivo de tipos puro.
 */

// ---------------------------------------------------------------------------
// Records compartilhados main/renderer: a FONTE e src/types/repo-graph.ts
// (direcao de import da casa: main importa de src/types, nunca o contrario).
// Re-export para os consumidores do main (db.ts, engine, provider, IPC).
// ---------------------------------------------------------------------------

import type { RepoGraphRunKind } from '../../../src/types/repo-graph';

export type {
  LocalRepositoryStatus,
  LocalRepositoryRecord,
  RepoGraphRunKind,
  RepoGraphRunStatus,
  RepoGraphRunRecord,
  SessionActiveRepositoryRecord,
  RepoGraphUsageSource,
  RepoGraphTurnUsageRecord,
  RepoStalenessResult,
  SessionRepoGraphState,
  RepoGraphStatusEvent,
  RepoGraphTurnSample,
  RepoGraphSavingsGroup,
  RepoGraphSavingsMetrics,
} from '../../../src/types/repo-graph';

// ---------------------------------------------------------------------------
// Provider: inputs/outputs
// ---------------------------------------------------------------------------

export interface RepoGraphProviderStats {
  files?: number;
  nodes?: number;
  edges?: number;
}

export interface RepoGraphProviderStatus {
  /** true quando <root>/.codegraph/codegraph.db existe. */
  exists: boolean;
  /** Parse TEXTO best-effort do `codegraph status` (stats/contagens) — nunca JSON assumido. */
  stats?: RepoGraphProviderStats;
  /** Texto cru do status (debug/auditoria). */
  statusText?: string;
  /** Erro instrutivo (ex: binario da CLI ausente, D-1). */
  error?: string;
}

export interface RepoGraphSearchInput {
  rootPath: string;
  term: string;
  kind?: string;
  limit?: number;
}

export interface RepoGraphSymbol {
  name: string;
  kind: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
  signature?: string;
  isExported?: boolean;
  score?: number;
}

export interface RepoGraphSearchResult {
  symbols: RepoGraphSymbol[];
}

export interface RepoGraphNodeInput {
  rootPath: string;
  /** Nome EXATO do simbolo (wrapper de `query --json` com match exato, secao 3.3). */
  name: string;
}

export interface RepoGraphNodeResult {
  /** null quando nenhum match exato. */
  node: RepoGraphSymbol | null;
}

export interface RepoGraphCallInput {
  rootPath: string;
  symbol: string;
  limit?: number;
}

export interface RepoGraphCallResult {
  symbol: string;
  related: RepoGraphSymbol[];
}

export interface RepoGraphImpactInput {
  rootPath: string;
  symbol: string;
  depth?: number;
}

export interface RepoGraphImpactResult {
  symbol: string;
  depth: number;
  nodeCount: number;
  edgeCount: number;
  affected: RepoGraphSymbol[];
}

export interface RepoGraphFilesInput {
  rootPath: string;
  filter?: string;
}

export interface RepoGraphFileEntry {
  path: string;
  language?: string;
  nodeCount?: number;
  size?: number;
}

export interface RepoGraphFilesResult {
  files: RepoGraphFileEntry[];
}

export interface RepoGraphContextInput {
  rootPath: string;
  repositoryId: string;
  /** Descricao curta da tarefa/pergunta — vira termo de busca da heuristica minimal. */
  task: string;
}

/** Schema do contexto compacto para subagents sem MCP (secao 11.2). */
export interface RepoGraphContext {
  repositoryId: string;
  /** Absoluto. */
  rootPath: string;
  /** max 10. */
  files: Array<{ path: string; reason: string }>;
  /** max 20, por relevancia. */
  symbols: Array<{ name: string; kind: string; file: string; line?: number }>;
  callEdges?: Array<{ from: string; to: string }>;
  /** Pronto pra colar no prompt do subagent. Limite duro 10KB (trunca com aviso). */
  renderedMarkdown: string;
}

export interface RepoGraphBuildInput {
  rootPath: string;
  /** build = init --index (1a vez) ou index --force (rebuild); update = sync. */
  kind: RepoGraphRunKind;
  /** stdout da CLI streamado (progresso do build, secao 8). */
  onProgress?: (chunkText: string) => void;
  /** Cancelamento: kill do subprocess -> run 'cancelled' (12.3). */
  signal?: AbortSignal;
}

export interface RepoGraphRunResult {
  status: 'done' | 'error' | 'cancelled';
  /** stdout acumulado (persistido em repo_graph_runs.output). */
  output: string;
  error?: string;
  durationMs: number;
}

// ---------------------------------------------------------------------------
// Interfaces SEPARADAS reader/writer (secao 5.2)
// ---------------------------------------------------------------------------

export interface RepoGraphReader {
  detect(rootPath: string): Promise<RepoGraphProviderStatus>;
  search(input: RepoGraphSearchInput): Promise<RepoGraphSearchResult>;
  minimalContext(input: RepoGraphContextInput): Promise<RepoGraphContext>;
  impact(input: RepoGraphImpactInput): Promise<RepoGraphImpactResult>;
  node(input: RepoGraphNodeInput): Promise<RepoGraphNodeResult>;
  callers(input: RepoGraphCallInput): Promise<RepoGraphCallResult>;
  callees(input: RepoGraphCallInput): Promise<RepoGraphCallResult>;
}

export interface RepoGraphWriter {
  build(input: RepoGraphBuildInput): Promise<RepoGraphRunResult>;
  update(input: RepoGraphBuildInput): Promise<RepoGraphRunResult>;
}

// ---------------------------------------------------------------------------
// Staleness (3.5 / Z1)
// ---------------------------------------------------------------------------

export interface RepoStalenessInput {
  /** Chave do throttle in-memory (5min por repo). */
  repositoryId: string;
  canonicalRootPath: string;
  indexedCommit: string | null;
  /** TEXT ISO-8601 — converter com Date.parse antes de comparar com mtimeMs (epoch-ms). */
  lastIndexedAt: string | null;
}

// ---------------------------------------------------------------------------
// validate-root (13.2)
// ---------------------------------------------------------------------------

export type ValidateRepoRootResult =
  | {
      /** realpath do candidato; se subdir de git repo, o git toplevel (realpath) vira o canonical. */
      canonicalRootPath: string;
      gitRoot: string | null;
      name: string;
    }
  | { error: string };
