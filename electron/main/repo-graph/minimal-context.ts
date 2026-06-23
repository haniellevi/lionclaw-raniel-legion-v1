/**
 * repo-graph/minimal-context.ts
 *
 * Contexto compacto do graph para subagents/runtimes SEM MCP (SPEC
 * spec-chat-repo-codegraph.md, secoes 10.4 e 11.2 — Sprint A3).
 *
 * Duas camadas:
 *  1. `composeMinimalContext` — composicao PURA de query+callers+files da CLI
 *     no schema `RepoGraphContext` com caps (10 files / 20 symbols / 10KB de
 *     renderedMarkdown com truncamento avisado). Heuristica "minimal": top
 *     simbolos por relevancia da query + arquivos por grau de conexao.
 *     O provider codegraph delega o `minimalContext` para ca.
 *  2. `prefetchRepoGraphTurnContext` — prefetch do TURNO: le o RepoChatContext
 *     setado pelo hook F6 (turn-context), consulta o reader do engine e
 *     registra `repo_graph_turn_usage` com source 'prefetch' (uso efetivo) ou
 *     'runtime-limited' (falha, NO MAXIMO 1x/turno — politica anti-ruido da
 *     secao 8). E o BASELINE do chat codex (FINDING-1/AC-6) e da injecao em
 *     subagents local/external (11.2) e codex (11.3).
 *
 * Imports de '../db', './turn-context', '../ipc/repo-graph' e 'electron' sao
 * DINAMICOS (so no prefetch): a camada pura fica importavel por provider e
 * testes sem puxar better-sqlite3/electron (ABI trap).
 */

import path from 'path';
import { createLogger } from '../logger';
import type {
  RepoGraphContext,
  RepoGraphContextInput,
  RepoGraphSearchInput,
  RepoGraphSearchResult,
  RepoGraphCallInput,
  RepoGraphCallResult,
  RepoGraphFilesInput,
  RepoGraphFilesResult,
  RepoGraphReader,
} from './types';
import type { RepoGraphChunkPayload, StreamChunk } from '../../../src/types';

const logger = createLogger('repo-graph-minimal-context');

/** Caps do minimalContext (secao 11.2). */
export const MINIMAL_CONTEXT_MAX_FILES = 10;
export const MINIMAL_CONTEXT_MAX_SYMBOLS = 20;
export const MINIMAL_CONTEXT_MAX_MARKDOWN_BYTES = 10 * 1024;

// ---------------------------------------------------------------------------
// Camada 1 — composicao pura (caps + markdown)
// ---------------------------------------------------------------------------

/**
 * Primitivas da CLI que a composicao usa (subset do provider; `files` nao faz
 * parte do RepoGraphReader, por isso a interface propria).
 */
export interface MinimalContextSources {
  search(input: RepoGraphSearchInput): Promise<RepoGraphSearchResult>;
  callers(input: RepoGraphCallInput): Promise<RepoGraphCallResult>;
  files(input: RepoGraphFilesInput): Promise<RepoGraphFilesResult>;
}

/** Renderiza o markdown do contexto compacto e aplica o limite duro de 10KB. */
export function renderContextMarkdown(input: {
  rootPath: string;
  task: string;
  files: Array<{ path: string; reason: string }>;
  symbols: Array<{ name: string; kind: string; file: string; line?: number }>;
  callEdges: Array<{ from: string; to: string }>;
}): string {
  const lines: string[] = [];
  lines.push(`## Contexto do repositorio (CodeGraph)`);
  lines.push(`Repo: ${input.rootPath}`);
  lines.push(`Tarefa: ${input.task}`);
  if (input.symbols.length > 0) {
    lines.push('', '### Simbolos relevantes');
    for (const s of input.symbols) {
      lines.push(`- ${s.name} (${s.kind}) — ${s.file}${s.line ? `:${s.line}` : ''}`);
    }
  }
  if (input.files.length > 0) {
    lines.push('', '### Arquivos');
    for (const f of input.files) {
      lines.push(`- ${f.path} — ${f.reason}`);
    }
  }
  if (input.callEdges.length > 0) {
    lines.push('', '### Chamadas');
    for (const e of input.callEdges) {
      lines.push(`- ${e.from} -> ${e.to}`);
    }
  }
  let markdown = lines.join('\n');
  if (Buffer.byteLength(markdown, 'utf8') > MINIMAL_CONTEXT_MAX_MARKDOWN_BYTES) {
    const truncNote = '\n\n[contexto truncado em 10KB]';
    const budget = MINIMAL_CONTEXT_MAX_MARKDOWN_BYTES - Buffer.byteLength(truncNote, 'utf8');
    markdown = Buffer.from(markdown, 'utf8').subarray(0, budget).toString('utf8') + truncNote;
  }
  return markdown;
}

/**
 * Composicao de query+callers+files com caps (10 files, 20 symbols, 10KB de
 * markdown). Paths SEMPRE absolutos (AC-7). Falhas de callers/files sao
 * best-effort (nao derrubam o contexto).
 */
export async function composeMinimalContext(
  sources: MinimalContextSources,
  input: RepoGraphContextInput,
): Promise<RepoGraphContext> {
  const search = await sources.search({
    rootPath: input.rootPath,
    term: input.task,
    limit: MINIMAL_CONTEXT_MAX_SYMBOLS,
  });
  const symbols = search.symbols.slice(0, MINIMAL_CONTEXT_MAX_SYMBOLS);

  // callEdges best-effort do simbolo mais relevante (falha nao derruba o contexto)
  const callEdges: Array<{ from: string; to: string }> = [];
  const top = symbols[0];
  if (top) {
    try {
      const callers = await sources.callers({
        rootPath: input.rootPath,
        symbol: top.name,
        limit: 10,
      });
      for (const c of callers.related) callEdges.push({ from: c.name, to: top.name });
    } catch (err) {
      logger.warn({ err, symbol: top.name }, 'minimalContext: callers falhou (best-effort)');
    }
  }

  // arquivos: primeiro os dos simbolos relevantes, completando por grau de conexao
  const fileReasons = new Map<string, string>();
  for (const sym of symbols) {
    if (sym.filePath && !fileReasons.has(sym.filePath)) {
      fileReasons.set(sym.filePath, `define ${sym.name}`);
    }
    if (fileReasons.size >= MINIMAL_CONTEXT_MAX_FILES) break;
  }
  if (fileReasons.size < MINIMAL_CONTEXT_MAX_FILES) {
    try {
      const all = await sources.files({ rootPath: input.rootPath });
      const byConnection = [...all.files].sort(
        (a, b) => (b.nodeCount ?? 0) - (a.nodeCount ?? 0),
      );
      for (const f of byConnection) {
        if (fileReasons.size >= MINIMAL_CONTEXT_MAX_FILES) break;
        if (!fileReasons.has(f.path)) {
          fileReasons.set(f.path, `arquivo central (${f.nodeCount ?? 0} simbolos)`);
        }
      }
    } catch (err) {
      logger.warn({ err }, 'minimalContext: files falhou (best-effort)');
    }
  }

  const files = [...fileReasons.entries()]
    .slice(0, MINIMAL_CONTEXT_MAX_FILES)
    .map(([p, reason]) => ({
      path: path.isAbsolute(p) ? p : path.join(input.rootPath, p),
      reason,
    }));

  const contextSymbols = symbols.map((s) => ({
    name: s.name,
    kind: s.kind,
    file: path.isAbsolute(s.filePath) ? s.filePath : path.join(input.rootPath, s.filePath),
    line: s.startLine,
  }));

  const renderedMarkdown = renderContextMarkdown({
    rootPath: input.rootPath,
    task: input.task,
    files,
    symbols: contextSymbols,
    callEdges,
  });

  return {
    repositoryId: input.repositoryId,
    rootPath: input.rootPath,
    files,
    symbols: contextSymbols,
    callEdges: callEdges.length > 0 ? callEdges : undefined,
    renderedMarkdown,
  };
}

// ---------------------------------------------------------------------------
// Camada 2 — prefetch do turno (baseline codex / injecao local-external)
// ---------------------------------------------------------------------------

/** Dependencias injetaveis do prefetch (testes sem engine/db/electron reais). */
export interface RepoGraphPrefetchDeps {
  /** Reader do engine; default = getRepoGraphEngine().asReader() (lazy). */
  getReader?: () => Promise<RepoGraphReader>;
  /** Emissor do chunk `repo_graph`; default = janela ativa via electron (lazy). */
  emitChunk?: (chunk: StreamChunk) => void;
}

/** Default do emitChunk: primeira BrowserWindow viva (mesmo seam do chat-push). */
async function emitChunkToActiveWindow(chunk: StreamChunk): Promise<void> {
  try {
    const electron = await import('electron');
    const win = electron.BrowserWindow?.getAllWindows()[0];
    if (win && !win.isDestroyed()) {
      win.webContents.send('chat:stream', chunk);
    }
  } catch (err) {
    logger.debug({ err }, 'emissao de chunk repo_graph (prefetch) sem janela');
  }
}

/**
 * Prefetch do contexto compacto para o TURNO corrente (baseline dos runtimes
 * que nao falam MCP). Retorna null (SEM efeitos colaterais) quando o turno nao
 * tem repo ativo com graph consultavel — regressao "sem repo" byte-identica.
 *
 * Com repo ativo:
 *  - sucesso: linha em repo_graph_turn_usage com source 'prefetch' (used=1,
 *    metricas reais) + 1 chunk `repo_graph` (politica da secao 8);
 *  - falha: linha + chunk source 'runtime-limited' (used=0 com reason), NO
 *    MAXIMO 1x por turno (shouldEmitRuntimeLimited), e retorna null.
 *
 * NUNCA lanca (best-effort): o turno/subagent segue sem baseline em erro.
 */
export async function prefetchRepoGraphTurnContext(
  task: string,
  deps: RepoGraphPrefetchDeps = {},
): Promise<RepoGraphContext | null> {
  let turnContext: typeof import('./turn-context');
  try {
    turnContext = await import('./turn-context');
  } catch (err) {
    logger.warn({ err }, 'prefetch: turn-context indisponivel');
    return null;
  }

  const ctx = turnContext.getRepoGraphTurnContext();
  const sessionId = turnContext.getRepoGraphTurnSession();
  if (!ctx || !sessionId) return null;

  const runtime = turnContext.getRepoGraphTurnRuntime();
  const emitChunk = deps.emitChunk ?? ((chunk: StreamChunk) => void emitChunkToActiveWindow(chunk));
  const startedMs = Date.now();

  const record = async (input: {
    source: RepoGraphChunkPayload['source'];
    used: boolean;
    reason?: string;
    resultCount: number;
    bytesReturned: number;
  }): Promise<void> => {
    let turnIndex = 0;
    try {
      const db = await import('../db');
      try {
        turnIndex = db.getLatestUserTurnIndex(sessionId);
      } catch (err) {
        logger.warn({ err, sessionId }, 'prefetch: getLatestUserTurnIndex falhou (turnIndex=0)');
      }
      const cryptoMod = await import('crypto');
      db.insertRepoGraphTurnUsage({
        id: cryptoMod.randomUUID(),
        sessionId,
        turnIndex,
        repositoryId: ctx.repositoryId,
        source: input.source,
        runtime,
        toolName: 'repo_graph_minimal_context',
        used: input.used,
        reason: input.reason ?? null,
        resultCount: input.resultCount,
        bytesReturned: input.bytesReturned,
        durationMs: Date.now() - startedMs,
      });
    } catch (err) {
      logger.warn({ err, sessionId }, 'prefetch: persistencia de repo_graph_turn_usage falhou');
    }
    try {
      const repoGraph: RepoGraphChunkPayload = {
        sessionId,
        turnIndex,
        repositoryId: ctx.repositoryId,
        status: ctx.status,
        used: input.used,
        source: input.source,
        runtime,
        toolName: 'repo_graph_minimal_context',
        ...(input.reason ? { reason: input.reason } : {}),
        resultCount: input.resultCount,
        bytesReturned: input.bytesReturned,
        durationMs: Date.now() - startedMs,
      };
      emitChunk({ type: 'repo_graph', sessionId, repoGraph });
    } catch (err) {
      logger.warn({ err, sessionId }, 'prefetch: emissao de chunk repo_graph falhou');
    }
  };

  try {
    const reader = deps.getReader
      ? await deps.getReader()
      : (await import('../ipc/repo-graph')).getRepoGraphEngine().asReader();
    const context = await reader.minimalContext({
      rootPath: ctx.canonicalRootPath,
      repositoryId: ctx.repositoryId,
      task,
    });
    await record({
      source: 'prefetch',
      used: true,
      resultCount: context.files.length + context.symbols.length,
      bytesReturned: Buffer.byteLength(context.renderedMarkdown, 'utf8'),
    });
    return context;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn({ err, sessionId }, 'prefetch do repo-graph falhou (turno segue sem baseline)');
    // runtime-limited: NO MAXIMO 1x por turno (politica anti-ruido, secao 8)
    if (turnContext.shouldEmitRuntimeLimited()) {
      await record({
        source: 'runtime-limited',
        used: false,
        reason: message,
        resultCount: 0,
        bytesReturned: 0,
      });
    }
    return null;
  }
}
