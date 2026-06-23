import { create } from 'zustand';
import type {
  LocalRepositoryRecord,
  SessionRepoGraphState,
  RepoGraphStatusEvent,
  RepoGraphBadgeState,
} from '@/types/repo-graph';

/**
 * repo-graph-store — estado do repo mode com CodeGraph no chat (SPEC
 * spec-chat-repo-codegraph.md, secao 12.4). Store ISOLADO (nao mexe em
 * chat-store nesta onda; a integracao com ChatPage e o case `repo_graph` do
 * handleStreamChunk chegam na A2).
 *
 * Fontes de dados:
 *  - hidratacao: `repo-graph:get-session-state` (troca de sessao re-fetch);
 *  - tempo real: broadcast `repo-graph:on-status` (progresso de build, status);
 *  - "usado no turno": chunk `repo_graph` (A2) alimenta markUsedInTurn/
 *    markRuntimeLimited; resetTurnFlags roda na virada de turno.
 *
 * Padrao do projeto (drive-store): `init()` registra o listener IPC e retorna
 * a cleanup function.
 */

interface RepoGraphStoreState {
  /** Repositorios registrados (seletor/pagina). */
  repositories: LocalRepositoryRecord[];
  /** Estado consolidado da sessao corrente (badge/controles). */
  sessionState: SessionRepoGraphState | null;
  /** sessionId do sessionState corrente (para validar eventos). */
  activeSessionId: string | null;
  /** Uma tool repo-graph foi usada NO TURNO corrente (badge acesa). */
  usedInTurn: boolean;
  /** Runtime limitado usou contexto precomputado no turno (badge com aviso). */
  runtimeLimited: boolean;
  /** Acumulado de progresso do build corrente (UI-only, Z3). */
  buildProgress: string;
  /** Operacao IPC em voo (desabilita botoes). */
  pending: boolean;
  /** Dialog de consentimento aberto (12.3). */
  consentOpen: boolean;

  loadRepositories: () => Promise<void>;
  loadSessionState: (sessionId: string) => Promise<void>;
  addRepository: (rawPath: string) => Promise<LocalRepositoryRecord | { error: string }>;
  removeRepository: (repositoryId: string) => Promise<{ ok: true } | { error: string }>;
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
  build: (
    repositoryId: string,
    sessionId?: string | null,
  ) => Promise<{ runId: string } | { error: string }>;
  update: (
    repositoryId: string,
    sessionId?: string | null,
  ) => Promise<{ runId: string } | { error: string }>;

  setConsentOpen: (open: boolean) => void;
  /** Alimentado pelo case `repo_graph` do chat-store (A2). */
  markUsedInTurn: () => void;
  markRuntimeLimited: () => void;
  /** Virada de turno: limpa flags por-turno (badge volta pra "pronto"). */
  resetTurnFlags: () => void;

  /** Estado derivado da badge (tabela 12.1). */
  badgeState: () => RepoGraphBadgeState;

  /**
   * % do build derivado do stdout acumulado (best-effort, A4 12.1: "building
   * animada com % quando disponivel"). undefined quando a CLI nao imprime %.
   */
  buildPercent: () => number | undefined;

  /** Registra o listener `repo-graph:on-status`. Retorna cleanup. */
  init: () => () => void;
}

export const useRepoGraphStore = create<RepoGraphStoreState>((set, get) => ({
  repositories: [],
  sessionState: null,
  activeSessionId: null,
  usedInTurn: false,
  runtimeLimited: false,
  buildProgress: '',
  pending: false,
  consentOpen: false,

  loadRepositories: async () => {
    try {
      const result = await window.lionclaw.repoGraph.list();
      if (Array.isArray(result)) set({ repositories: result });
    } catch (err) {
      console.warn('[repo-graph-store] loadRepositories failed', err);
    }
  },

  loadSessionState: async (sessionId: string) => {
    try {
      const result = await window.lionclaw.repoGraph.getSessionState(sessionId);
      if ('error' in result) {
        console.warn('[repo-graph-store] get-session-state error', result.error);
        return;
      }
      // troca de sessao zera flags por-turno e progresso de build
      set({
        sessionState: result,
        activeSessionId: sessionId,
        usedInTurn: false,
        runtimeLimited: false,
        buildProgress: '',
      });
    } catch (err) {
      console.warn('[repo-graph-store] loadSessionState failed', { sessionId, err });
    }
  },

  addRepository: async (rawPath: string) => {
    set({ pending: true });
    try {
      const result = await window.lionclaw.repoGraph.addRepository(rawPath);
      if (!('error' in result)) await get().loadRepositories();
      return result;
    } catch (err) {
      return { error: (err as Error).message };
    } finally {
      set({ pending: false });
    }
  },

  removeRepository: async (repositoryId: string) => {
    set({ pending: true });
    try {
      const result = await window.lionclaw.repoGraph.removeRepository(repositoryId);
      if ('ok' in result) {
        await get().loadRepositories();
        const { sessionState, activeSessionId } = get();
        if (sessionState?.repository?.id === repositoryId && activeSessionId) {
          await get().loadSessionState(activeSessionId);
        }
      }
      return result;
    } catch (err) {
      return { error: (err as Error).message };
    } finally {
      set({ pending: false });
    }
  },

  attachSession: async (sessionId: string, repositoryId: string) => {
    set({ pending: true });
    try {
      const result = await window.lionclaw.repoGraph.attachSession(sessionId, repositoryId);
      if ('ok' in result) await get().loadSessionState(sessionId);
      return result;
    } catch (err) {
      return { error: (err as Error).message };
    } finally {
      set({ pending: false });
    }
  },

  detachSession: async (sessionId: string) => {
    set({ pending: true });
    try {
      const result = await window.lionclaw.repoGraph.detachSession(sessionId);
      if ('ok' in result) await get().loadSessionState(sessionId);
      return result;
    } catch (err) {
      return { error: (err as Error).message };
    } finally {
      set({ pending: false });
    }
  },

  setPromptSuppressed: async (sessionId: string, suppressed: boolean) => {
    try {
      const result = await window.lionclaw.repoGraph.setPromptSuppressed(sessionId, suppressed);
      if ('ok' in result) await get().loadSessionState(sessionId);
      return result;
    } catch (err) {
      return { error: (err as Error).message };
    }
  },

  setGlobalPromptSuppressed: async (repositoryId: string, suppressed: boolean) => {
    try {
      const result = await window.lionclaw.repoGraph.setGlobalPromptSuppressed(
        repositoryId,
        suppressed,
      );
      if ('ok' in result) {
        await get().loadRepositories();
        const { activeSessionId } = get();
        if (activeSessionId) await get().loadSessionState(activeSessionId);
      }
      return result;
    } catch (err) {
      return { error: (err as Error).message };
    }
  },

  build: async (repositoryId: string, sessionId?: string | null) => {
    set({ pending: true, buildProgress: '' });
    try {
      return await window.lionclaw.repoGraph.build(repositoryId, sessionId ?? null);
    } catch (err) {
      return { error: (err as Error).message };
    } finally {
      set({ pending: false });
    }
  },

  update: async (repositoryId: string, sessionId?: string | null) => {
    set({ pending: true, buildProgress: '' });
    try {
      return await window.lionclaw.repoGraph.update(repositoryId, sessionId ?? null);
    } catch (err) {
      return { error: (err as Error).message };
    } finally {
      set({ pending: false });
    }
  },

  setConsentOpen: (open: boolean) => set({ consentOpen: open }),
  markUsedInTurn: () => set({ usedInTurn: true }),
  markRuntimeLimited: () => set({ runtimeLimited: true }),
  resetTurnFlags: () => set({ usedInTurn: false, runtimeLimited: false }),

  badgeState: (): RepoGraphBadgeState => {
    const { sessionState, usedInTurn, runtimeLimited } = get();
    const repo = sessionState?.repository ?? null;
    if (!repo) return 'no-repo';
    if (repo.status === 'building' || sessionState?.activeRun) return 'building';
    if (repo.status === 'error') return 'error';
    if (repo.status === 'absent') return 'graph-absent';
    // ready/stale: flags por-turno tem precedencia visual (tabela 12.1)
    if (usedInTurn) return 'used-in-turn';
    if (runtimeLimited) return 'runtime-limited';
    if (repo.status === 'stale' || sessionState?.staleness?.stale) return 'stale';
    return 'ready';
  },

  buildPercent: (): number | undefined => {
    const { buildProgress } = get();
    if (!buildProgress) return undefined;
    // ultimo "NN%" do stdout (parse best-effort; a CLI tem saida TEXTO, 3.3)
    const matches = buildProgress.match(/(\d{1,3})\s*%/g);
    if (!matches || matches.length === 0) return undefined;
    const last = matches[matches.length - 1];
    const value = parseInt(last, 10);
    if (!Number.isFinite(value)) return undefined;
    return Math.min(100, Math.max(0, value));
  },

  init: () => {
    const unsub = window.lionclaw.repoGraph.onStatus((event: RepoGraphStatusEvent) => {
      const { sessionState, activeSessionId } = get();
      // evento de outro repo que nao o da sessao corrente: so re-fetch da lista
      if (!sessionState?.repository || sessionState.repository.id !== event.repositoryId) {
        void get().loadRepositories();
        return;
      }
      if (event.buildProgress) {
        set({ buildProgress: get().buildProgress + event.buildProgress });
      }
      // conclusao/mudanca de status: re-fetch consolidado da sessao
      if (event.runStatus && event.runStatus !== 'running' && activeSessionId) {
        void get().loadSessionState(activeSessionId);
        void get().loadRepositories();
        return;
      }
      // atualizacao otimista do status do repo na badge
      set({
        sessionState: {
          ...sessionState,
          repository: { ...sessionState.repository, status: event.status },
        },
      });
    });
    return unsub;
  },
}));
