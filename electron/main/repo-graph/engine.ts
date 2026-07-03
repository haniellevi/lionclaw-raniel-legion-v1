/**
 * engine.ts
 *
 * RepoGraphEngine — orquestra provider (CLI codegraph) + staleness (Z1) + CRUD
 * (db.ts) para o repo mode do chat (SPEC spec-chat-repo-codegraph.md, secao 5).
 *
 * Enforcement ESTRUTURAL do consentimento (5.2): o engine implementa
 * RepoGraphReader e RepoGraphWriter, mas expoe `asReader()` — a visao read-only
 * que o caminho jsonrpc agent-facing (A2) recebe. build/update NAO existem no
 * reader; so os handlers IPC da UI (ipc/repo-graph.ts) alcancam o writer.
 *
 * DB por INJECAO (RepoGraphEngineDb): o SQL vive em db.ts (convencao da casa) e
 * o engine fica testavel sem better-sqlite3 (ABI trap dos testes). O wiring real
 * acontece em ipc/repo-graph.ts.
 *
 * Writer lifecycle (12.3): build/update cria run em repo_graph_runs (running),
 * stdout streamado vira progresso (throttle 1x/2s) + persistencia em
 * repo_graph_runs.output (Z3: NUNCA em turn_usage), conclui com
 * status/indexed_commit/last_indexed_at/stats_json no repositorio. Cancelamento
 * = kill do subprocess -> run 'cancelled'. Timeout -> run 'error'.
 */

import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { createLogger } from '../logger';
import { checkRepoStaleness, clearStalenessForRepo } from './staleness';
import { validateRepoRootPath } from './validate-root';
import type {
  LocalRepositoryRecord,
  RepoGraphRunRecord,
  SessionActiveRepositoryRecord,
  RepoGraphReader,
  RepoGraphWriter,
  RepoGraphProviderStatus,
  RepoGraphSearchInput,
  RepoGraphSearchResult,
  RepoGraphContextInput,
  RepoGraphContext,
  RepoGraphImpactInput,
  RepoGraphImpactResult,
  RepoGraphNodeInput,
  RepoGraphNodeResult,
  RepoGraphCallInput,
  RepoGraphCallResult,
  RepoGraphBuildInput,
  RepoGraphRunResult,
  RepoGraphRunKind,
  RepoStalenessResult,
  RepoGraphStatusEvent,
  SessionRepoGraphState,
} from './types';

const logger = createLogger('repo-graph-engine');

/** Throttle do progresso de build emitido pra UI (secao 8: 1x/2s). */
export const BUILD_PROGRESS_THROTTLE_MS = 2_000;

/** Superficie de CRUD que o engine precisa (implementada em db.ts, injetada). */
export interface RepoGraphEngineDb {
  upsertLocalRepository: (input: {
    id: string;
    name: string;
    rootPath: string;
    canonicalRootPath: string;
    gitRoot: string | null;
    provider?: string;
  }) => LocalRepositoryRecord;
  getLocalRepository: (id: string) => LocalRepositoryRecord | null;
  listLocalRepositories: () => LocalRepositoryRecord[];
  removeLocalRepository: (id: string) => void;
  updateLocalRepositoryGraphState: (
    id: string,
    patch: {
      status?: LocalRepositoryRecord['status'];
      indexedCommit?: string | null;
      indexedWorktreeHash?: string | null;
      lastIndexedAt?: string | null;
      statsJson?: string | null;
      graphPath?: string | null;
    },
  ) => void;
  setRepoGraphPromptSuppressedGlobal: (id: string, suppressed: boolean) => void;
  insertRepoGraphRun: (input: {
    id: string;
    repositoryId: string;
    sessionId: string | null;
    provider: string;
    kind: RepoGraphRunKind;
  }) => RepoGraphRunRecord;
  updateRepoGraphRun: (
    id: string,
    patch: {
      status?: RepoGraphRunRecord['status'];
      completedAt?: string | null;
      durationMs?: number;
      output?: string | null;
      error?: string | null;
      statsJson?: string | null;
    },
  ) => void;
  getLatestRepoGraphRun: (repositoryId: string) => RepoGraphRunRecord | null;
  attachSessionRepository: (sessionId: string, repositoryId: string) => void;
  detachSessionRepository: (sessionId: string) => void;
  getSessionActiveRepository: (sessionId: string) => SessionActiveRepositoryRecord | null;
  setSessionGraphPromptSuppressed: (sessionId: string, suppressed: boolean) => void;
}

/** Provider = reader + writer (CodegraphCliProvider implementa os dois). */
export type RepoGraphProvider = RepoGraphReader &
  RepoGraphWriter & { readonly providerName: string };

// RepoGraphStatusEvent e SessionRepoGraphState vivem em src/types/repo-graph.ts
// (compartilhados com o renderer) e chegam via re-export de './types'.

interface ActiveRunHandle {
  runId: string;
  repositoryId: string;
  controller: AbortController;
}

export class RepoGraphEngine {
  private readonly db: RepoGraphEngineDb;
  private readonly provider: RepoGraphProvider;
  private statusEmitter: ((event: RepoGraphStatusEvent) => void) | null = null;
  /** 1 run ativo por repositorio (kill no cancel). */
  private readonly activeRuns = new Map<string, ActiveRunHandle>();

  constructor(db: RepoGraphEngineDb, provider: RepoGraphProvider) {
    this.db = db;
    this.provider = provider;
  }

  /** Registra o broadcaster do canal repo-graph:on-status (setado pelo IPC). */
  setStatusEmitter(emitter: (event: RepoGraphStatusEvent) => void): void {
    this.statusEmitter = emitter;
  }

  private emitStatus(event: RepoGraphStatusEvent): void {
    try {
      this.statusEmitter?.(event);
    } catch (err) {
      logger.warn({ err }, 'emitStatus falhou (listener do renderer)');
    }
  }

  // -------------------------------------------------------------------------
  // Repositorios e sessoes (superficie da UI)
  // -------------------------------------------------------------------------

  listRepositories(): LocalRepositoryRecord[] {
    return this.db.listLocalRepositories();
  }

  /**
   * Registra (ou reusa) um repositorio: valida/canonicaliza o path (13.2),
   * upsert por canonical_root_path e detecta o estado inicial do graph.
   */
  async addRepository(rawPath: string): Promise<LocalRepositoryRecord | { error: string }> {
    const validated = validateRepoRootPath(rawPath);
    if ('error' in validated) return validated;

    const repo = this.db.upsertLocalRepository({
      id: crypto.randomUUID(),
      name: validated.name,
      rootPath: rawPath.trim(),
      canonicalRootPath: validated.canonicalRootPath,
      gitRoot: validated.gitRoot,
      provider: this.provider.providerName,
    });

    // detect lazy do estado inicial (nao bloqueia em erro: status fica como esta)
    try {
      const detect = await this.provider.detect(repo.canonicalRootPath);
      if (detect.error && !detect.exists) {
        // Binario do codegraph ausente (ex.: `npm install` ainda nao rodou) e
        // problema de AMBIENTE, NAO estado do graph. Persistir 'error' aqui
        // travava o repo: o modal de consentimento so abre em 'absent' e a UI
        // so oferecia 'Atualizar'/sync (que falha sem graph: "not initialized").
        // Tratamos como 'absent' (graph nao existe) e deixamos o erro do binario
        // reaparecer no build, com run logado + CTA de retry.
        logger.warn(
          { repoId: repo.id, error: detect.error },
          'detect inicial: binario do codegraph ausente; mantendo absent (recuperavel no build)',
        );
        if (repo.status !== 'absent' && repo.status !== 'building') {
          this.db.updateLocalRepositoryGraphState(repo.id, { status: 'absent' });
        }
      } else if (detect.exists && repo.status === 'absent') {
        this.db.updateLocalRepositoryGraphState(repo.id, {
          status: 'ready',
          graphPath: `${repo.canonicalRootPath}/.codegraph/codegraph.db`,
          statsJson: detect.stats ? JSON.stringify(detect.stats) : null,
        });
      } else if (!detect.exists && repo.status !== 'absent' && repo.status !== 'building') {
        this.db.updateLocalRepositoryGraphState(repo.id, { status: 'absent' });
      }
    } catch (err) {
      logger.warn({ err, repoId: repo.id }, 'detect inicial falhou (best-effort)');
    }
    return this.db.getLocalRepository(repo.id) as LocalRepositoryRecord;
  }

  removeRepository(repositoryId: string): { ok: true } | { error: string } {
    const repo = this.db.getLocalRepository(repositoryId);
    if (!repo) return { error: `repositorio nao encontrado: ${repositoryId}` };
    this.cancelActiveRun(repositoryId);
    this.db.removeLocalRepository(repositoryId);
    return { ok: true };
  }

  attachSession(
    sessionId: string,
    repositoryId: string,
  ): { ok: true } | { error: string } {
    const repo = this.db.getLocalRepository(repositoryId);
    if (!repo) return { error: `repositorio nao encontrado: ${repositoryId}` };
    this.db.attachSessionRepository(sessionId, repositoryId);
    return { ok: true };
  }

  detachSession(sessionId: string): { ok: true } {
    this.db.detachSessionRepository(sessionId);
    return { ok: true };
  }

  /**
   * Estado consolidado da sessao (badge/controles): attach + repo + staleness
   * (check barato com throttle, 3.5) + run ativo (rehidratacao pos-build).
   */
  getSessionState(sessionId: string): SessionRepoGraphState {
    const attach = this.db.getSessionActiveRepository(sessionId);
    if (!attach) {
      return { sessionId, repository: null, attach: null, staleness: null, activeRun: null };
    }
    const repository = this.db.getLocalRepository(attach.repositoryId);
    if (!repository) {
      return { sessionId, repository: null, attach, staleness: null, activeRun: null };
    }
    let staleness: RepoStalenessResult | null = null;
    if (repository.status === 'ready' || repository.status === 'stale') {
      staleness = checkRepoStaleness({
        repositoryId: repository.id,
        canonicalRootPath: repository.canonicalRootPath,
        indexedCommit: repository.indexedCommit,
        lastIndexedAt: repository.lastIndexedAt,
      });
      // stale NUNCA bloqueia: so reflete no status persistido (badge amarela)
      if (staleness.stale && repository.status === 'ready') {
        this.db.updateLocalRepositoryGraphState(repository.id, { status: 'stale' });
      }
    }
    const latestRun = this.db.getLatestRepoGraphRun(repository.id);
    // Run 'running' so e ATIVO se este processo tem o handle (activeRuns e
    // in-memory): run orfao de boot anterior nao rehidrata a badge de building
    // (a reconciliacao do boot ja o marca como error; aqui e o guard da janela).
    const activeRun =
      latestRun && latestRun.status === 'running' && this.activeRuns.has(repository.id)
        ? latestRun
        : null;
    return {
      sessionId,
      repository: this.db.getLocalRepository(repository.id),
      attach,
      staleness,
      activeRun,
    };
  }

  setPromptSuppressed(sessionId: string, suppressed: boolean): { ok: true } {
    this.db.setSessionGraphPromptSuppressed(sessionId, suppressed);
    return { ok: true };
  }

  setGlobalPromptSuppressed(
    repositoryId: string,
    suppressed: boolean,
  ): { ok: true } | { error: string } {
    const repo = this.db.getLocalRepository(repositoryId);
    if (!repo) return { error: `repositorio nao encontrado: ${repositoryId}` };
    this.db.setRepoGraphPromptSuppressedGlobal(repositoryId, suppressed);
    return { ok: true };
  }

  /** Status do graph de um repo (detect + staleness, lazy). */
  async status(repositoryId: string): Promise<
    | {
        repository: LocalRepositoryRecord;
        detect: RepoGraphProviderStatus;
        staleness: RepoStalenessResult | null;
      }
    | { error: string }
  > {
    const repo = this.db.getLocalRepository(repositoryId);
    if (!repo) return { error: `repositorio nao encontrado: ${repositoryId}` };
    const detect = await this.provider.detect(repo.canonicalRootPath);
    let staleness: RepoStalenessResult | null = null;
    if (detect.exists && (repo.status === 'ready' || repo.status === 'stale')) {
      staleness = checkRepoStaleness({
        repositoryId: repo.id,
        canonicalRootPath: repo.canonicalRootPath,
        indexedCommit: repo.indexedCommit,
        lastIndexedAt: repo.lastIndexedAt,
      });
      if (staleness.stale && repo.status === 'ready') {
        this.db.updateLocalRepositoryGraphState(repo.id, { status: 'stale' });
      }
    }
    return {
      repository: this.db.getLocalRepository(repositoryId) as LocalRepositoryRecord,
      detect,
      staleness,
    };
  }

  /**
   * Reconciliacao de runs ORFAOS pos-restart (secao 14: status recalculado
   * lazy). activeRuns e in-memory: run 'running' no DB SEM handle neste
   * processo significa que o app reiniciou no meio do build/update. Sem a
   * reconciliacao, repo_graph_runs fica 'running' e o repo fica 'building'
   * PARA SEMPRE (badge perpetua + CTAs Criar/Atualizar desabilitados; o unico
   * escape seria remover e re-adicionar o repo, perdendo o attach).
   *
   * O run orfao vira 'error' e o status do repo e recomputado pelo detect
   * (graph no disco -> 'ready'; staleness lazy decide 'stale' depois; senao
   * 'absent') - mesmo fallback do caminho cancelled. Chamado uma vez na
   * criacao do singleton (getRepoGraphEngine), best-effort por repo.
   */
  async reconcileOrphanRuns(): Promise<void> {
    for (const repo of this.db.listLocalRepositories()) {
      try {
        const latestRun = this.db.getLatestRepoGraphRun(repo.id);
        if (!latestRun || latestRun.status !== 'running' || this.activeRuns.has(repo.id)) {
          continue;
        }
        this.db.updateRepoGraphRun(latestRun.id, {
          status: 'error',
          completedAt: new Date().toISOString(),
          error: 'interrompido por restart do app',
        });
        const detect = await this.safeDetect(repo.canonicalRootPath);
        const fallback: LocalRepositoryRecord['status'] = detect?.exists ? 'ready' : 'absent';
        this.db.updateLocalRepositoryGraphState(repo.id, { status: fallback });
        // resultado de staleness pre-restart nao vale mais (mesma regra do executeRun)
        clearStalenessForRepo(repo.id);
        logger.warn(
          { repositoryId: repo.id, runId: latestRun.id, status: fallback },
          'run orfao reconciliado (app reiniciou durante build/update)',
        );
        this.emitStatus({
          repositoryId: repo.id,
          sessionId: latestRun.sessionId,
          status: fallback,
          runId: latestRun.id,
          runStatus: 'error',
          kind: latestRun.kind,
          error: 'interrompido por restart do app',
        });
      } catch (err) {
        logger.warn(
          { err, repositoryId: repo.id },
          'reconciliacao de run orfao falhou (best-effort)',
        );
      }
    }
  }

  /**
   * Reconciliacao de repos presos em 'error' por falha de AMBIENTE (tipicamente o
   * binario do codegraph ausente no momento do add — `npm install` rodou depois).
   * Sem isto o repo fica 'error' PARA SEMPRE: o modal de consentimento so abre em
   * 'absent' e a UI so oferece 'Atualizar'/sync, que falha sem graph. Quando o
   * binario ja esta presente e NAO ha graph no disco, 'error' volta a 'absent' (o
   * modal reaparece + CTA 'Criar graph'). Chamado uma vez na criacao do singleton
   * (getRepoGraphEngine), best-effort por repo. Opera so sobre 'error' — disjunto
   * de reconcileOrphanRuns (que cuida de 'building'/run orfao).
   */
  async reconcileErroredRepos(): Promise<void> {
    for (const repo of this.db.listLocalRepositories()) {
      if (repo.status !== 'error') continue;
      try {
        const detect = await this.safeDetect(repo.canonicalRootPath);
        // binario presente (sem detect.error) E sem graph no disco -> absent
        if (detect && !detect.exists && !detect.error) {
          this.db.updateLocalRepositoryGraphState(repo.id, { status: 'absent' });
          logger.warn(
            { repositoryId: repo.id },
            "repo preso em 'error' sem graph reconciliado para 'absent' (binario disponivel)",
          );
        }
      } catch (err) {
        logger.warn(
          { err, repositoryId: repo.id },
          'reconciliacao de repo error falhou (best-effort)',
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Writer (build/update) — SO via handlers IPC da UI (5.2/13.1)
  // -------------------------------------------------------------------------

  /**
   * Dispara build (init --index / index --force) ou update (sync) com run
   * persistido. `sessionId` NULLABLE (Z3: build da UI pode rodar fora de turno).
   */
  async startRun(
    repositoryId: string,
    kind: RepoGraphRunKind,
    sessionId: string | null,
  ): Promise<{ runId: string } | { error: string }> {
    const repo = this.db.getLocalRepository(repositoryId);
    if (!repo) return { error: `repositorio nao encontrado: ${repositoryId}` };
    if (this.activeRuns.has(repositoryId)) {
      return { error: 'ja existe um build/update em andamento para este repositorio' };
    }

    const runId = crypto.randomUUID();
    this.db.insertRepoGraphRun({
      id: runId,
      repositoryId,
      sessionId,
      provider: this.provider.providerName,
      kind,
    });
    this.db.updateLocalRepositoryGraphState(repositoryId, { status: 'building' });

    const controller = new AbortController();
    this.activeRuns.set(repositoryId, { runId, repositoryId, controller });
    this.emitStatus({ repositoryId, sessionId, status: 'building', runId, runStatus: 'running', kind });

    // Execucao em background: o handler IPC retorna o runId na hora e o
    // progresso/conclusao chegam pelo canal repo-graph:on-status.
    void this.executeRun(repo, runId, kind, sessionId, controller);
    return { runId };
  }

  /** Cancela o run ativo do repo (kill do subprocess -> run 'cancelled', 12.3). */
  cancelActiveRun(repositoryId: string): boolean {
    const handle = this.activeRuns.get(repositoryId);
    if (!handle) return false;
    handle.controller.abort();
    return true;
  }

  private async executeRun(
    repo: LocalRepositoryRecord,
    runId: string,
    kind: RepoGraphRunKind,
    sessionId: string | null,
    controller: AbortController,
  ): Promise<void> {
    let accumulated = '';
    let lastEmitAt = 0;
    let lastPersistAt = 0;
    const onProgress = (chunkText: string): void => {
      accumulated += chunkText;
      const now = Date.now();
      // throttle 1x/2s (secao 8) tanto do emit quanto do UPDATE do output
      if (now - lastEmitAt >= BUILD_PROGRESS_THROTTLE_MS) {
        lastEmitAt = now;
        this.emitStatus({
          repositoryId: repo.id,
          sessionId,
          status: 'building',
          runId,
          runStatus: 'running',
          kind,
          buildProgress: chunkText,
        });
      }
      if (now - lastPersistAt >= BUILD_PROGRESS_THROTTLE_MS) {
        lastPersistAt = now;
        try {
          this.db.updateRepoGraphRun(runId, { output: accumulated });
        } catch (err) {
          logger.warn({ err, runId }, 'persistencia de progresso falhou');
        }
      }
    };

    const input: RepoGraphBuildInput = {
      rootPath: repo.canonicalRootPath,
      kind,
      onProgress,
      signal: controller.signal,
    };

    let result: RepoGraphRunResult;
    try {
      result = kind === 'build' ? await this.provider.build(input) : await this.provider.update(input);
    } catch (err) {
      result = {
        status: 'error',
        output: accumulated,
        error: (err as Error).message,
        durationMs: 0,
      };
    } finally {
      this.activeRuns.delete(repo.id);
    }

    const completedAt = new Date().toISOString();
    if (result.status === 'done') {
      // stats best-effort via detect; indexed_commit via git rev-parse HEAD
      let statsJson: string | null = null;
      try {
        const detect = await this.provider.detect(repo.canonicalRootPath);
        statsJson = detect.stats ? JSON.stringify(detect.stats) : null;
      } catch {
        statsJson = null;
      }
      const indexedCommit = resolveGitHead(repo.canonicalRootPath);
      const worktreeHash = resolveWorktreeHash(repo.canonicalRootPath);
      this.db.updateRepoGraphRun(runId, {
        status: 'done',
        completedAt,
        durationMs: result.durationMs,
        output: result.output,
        statsJson,
      });
      this.db.updateLocalRepositoryGraphState(repo.id, {
        status: 'ready',
        indexedCommit,
        indexedWorktreeHash: worktreeHash,
        lastIndexedAt: completedAt,
        statsJson,
        graphPath: `${repo.canonicalRootPath}/.codegraph/codegraph.db`,
      });
      // Invalida o throttle de staleness ANTES de emitir o status final: a
      // entrada cacheada usa o last_indexed_at antigo e o refetch imediato do
      // renderer regravaria 'stale' por ate 5min (3.5/AC-5).
      clearStalenessForRepo(repo.id);
      this.emitStatus({ repositoryId: repo.id, sessionId, status: 'ready', runId, runStatus: 'done', kind });
      return;
    }

    if (result.status === 'cancelled') {
      this.db.updateRepoGraphRun(runId, {
        status: 'cancelled',
        completedAt,
        durationMs: result.durationMs,
        output: result.output,
      });
      // cancelou: volta pro estado anterior plausivel (db existe -> ready, senao absent)
      const detectAfterCancel = await this.safeDetect(repo.canonicalRootPath);
      const fallback: LocalRepositoryRecord['status'] = detectAfterCancel?.exists
        ? 'ready'
        : 'absent';
      this.db.updateLocalRepositoryGraphState(repo.id, { status: fallback });
      // Mesma invalidacao do caminho done: resultado pre-run nao vale mais
      clearStalenessForRepo(repo.id);
      this.emitStatus({
        repositoryId: repo.id,
        sessionId,
        status: fallback,
        runId,
        runStatus: 'cancelled',
        kind,
      });
      return;
    }

    // error (inclui timeout, 12.3: CTA de retry na UI)
    this.db.updateRepoGraphRun(runId, {
      status: 'error',
      completedAt,
      durationMs: result.durationMs,
      output: result.output,
      error: result.error ?? 'erro desconhecido no build do graph',
    });
    this.db.updateLocalRepositoryGraphState(repo.id, { status: 'error' });
    // Mesma invalidacao do caminho done: resultado pre-run nao vale mais
    clearStalenessForRepo(repo.id);
    this.emitStatus({
      repositoryId: repo.id,
      sessionId,
      status: 'error',
      runId,
      runStatus: 'error',
      kind,
      error: result.error,
    });
  }

  private async safeDetect(rootPath: string): Promise<RepoGraphProviderStatus | null> {
    try {
      return await this.provider.detect(rootPath);
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Reader (agent-facing, 5.2): asReader() e a UNICA visao exportavel pro
  // dispatch jsonrpc (A2). build/update NAO existem aqui.
  // -------------------------------------------------------------------------

  asReader(): RepoGraphReader {
    return {
      detect: (rootPath) => this.provider.detect(rootPath),
      search: (input: RepoGraphSearchInput): Promise<RepoGraphSearchResult> =>
        this.provider.search(input),
      minimalContext: (input: RepoGraphContextInput): Promise<RepoGraphContext> =>
        this.provider.minimalContext(input),
      impact: (input: RepoGraphImpactInput): Promise<RepoGraphImpactResult> =>
        this.provider.impact(input),
      node: (input: RepoGraphNodeInput): Promise<RepoGraphNodeResult> =>
        this.provider.node(input),
      callers: (input: RepoGraphCallInput): Promise<RepoGraphCallResult> =>
        this.provider.callers(input),
      callees: (input: RepoGraphCallInput): Promise<RepoGraphCallResult> =>
        this.provider.callees(input),
    };
  }
}

/** HEAD do repo no momento do index (3.5). null quando sem git. */
function resolveGitHead(cwd: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

/** Hash INFORMACIONAL do worktree no momento do index (auditoria; NAO e detector, 3.5). */
function resolveWorktreeHash(cwd: string): string | null {
  try {
    const porcelain = execFileSync('git', ['status', '--porcelain'], {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    return crypto.createHash('sha1').update(porcelain).digest('hex');
  } catch {
    return null;
  }
}
