import { create } from 'zustand';
import type { DriveState } from '@/types';

/**
 * drive-store — estado leve do driver do orquestrador (SPEC
 * orchestrator-pipeline-control, S8).
 *
 * Mantem o DriveState por projeto (`Map<projectId, DriveState>`), hidratado
 * sob demanda por `drive:get-state` e atualizado em tempo real pelo emit
 * `drive:state-changed` do coordenador (main). O Pipeline UI consome este store
 * para o badge "dirigindo", o botao Assumir, o seletor de autonomia e o Retomar.
 *
 * Padrao do projeto: `init()` registra o listener IPC e retorna a cleanup
 * function (chamada uma vez no App, listener persiste o ciclo de vida do app).
 * Acoes que mutam (start/assumir/stop/resume/setMode) delegam ao IPC; o estado
 * final chega de volta pelo `drive:state-changed`, mas tambem aplicamos o
 * retorno otimisticamente para refletir na hora.
 */
interface DriveStoreState {
  /** DriveState por projeto. Ausente = sem drive conhecido (sem badge). */
  drives: Map<string, DriveState | null>;
  /** projectIds com uma operacao de drive em voo (desabilita botoes). */
  pending: Set<string>;

  /** Hidrata o DriveState de um projeto via `drive:get-state`. */
  loadDrive: (projectId: string) => Promise<void>;
  /** DriveState corrente de um projeto (ou null). */
  getDrive: (projectId: string) => DriveState | null;

  start: (
    projectId: string,
    mode: 'semi' | 'full',
  ) => Promise<{ ok: true } | { error: string }>;
  assumir: (projectId: string) => Promise<{ ok: true } | { error: string }>;
  stop: (projectId: string) => Promise<{ ok: true } | { error: string }>;
  resume: (projectId: string) => Promise<{ ok: true } | { error: string }>;
  setMode: (
    projectId: string,
    mode: 'semi' | 'full',
  ) => Promise<{ ok: true } | { error: string }>;

  /** Aplica um DriveState (do IPC ou do emit) no mapa. */
  _apply: (projectId: string, drive: DriveState | null) => void;

  /** Registra o listener `drive:state-changed`. Retorna cleanup. */
  init: () => () => void;
}

export const useDriveStore = create<DriveStoreState>((set, get) => ({
  drives: new Map(),
  pending: new Set(),

  loadDrive: async (projectId: string) => {
    try {
      const drive = await window.lionclaw.drive.getState(projectId);
      get()._apply(projectId, drive);
    } catch (err) {
      console.warn('[drive-store] loadDrive failed', { projectId, err });
    }
  },

  getDrive: (projectId: string) => get().drives.get(projectId) ?? null,

  _apply: (projectId: string, drive: DriveState | null) => {
    const next = new Map(get().drives);
    // C-09: drive === null significa REMOCAO (projeto deletado / drive sumiu),
    // nao "drive conhecido com valor null". Apaga a chave para que o badge/relogio
    // suma da barra "Pipelines ativos" em vez de deixar um null residual.
    if (drive === null) {
      next.delete(projectId);
    } else {
      next.set(projectId, drive);
    }
    set({ drives: next });
  },

  start: async (projectId, mode) => {
    return runOp(projectId, set, get, () =>
      window.lionclaw.drive.start(projectId, mode),
    );
  },

  assumir: async (projectId) => {
    return runOp(projectId, set, get, () =>
      window.lionclaw.drive.assumir(projectId),
    );
  },

  stop: async (projectId) => {
    return runOp(projectId, set, get, async () => {
      const r = await window.lionclaw.drive.stop(projectId);
      // stop nao retorna o DriveState; recarrega para refletir 'stopped'.
      if ('ok' in r) await get().loadDrive(projectId);
      return r;
    });
  },

  resume: async (projectId) => {
    return runOp(projectId, set, get, () =>
      window.lionclaw.drive.resume(projectId),
    );
  },

  setMode: async (projectId, mode) => {
    return runOp(projectId, set, get, () =>
      window.lionclaw.drive.setMode(projectId, mode),
    );
  },

  init: () => {
    const unsub = window.lionclaw.drive.onStateChanged(({ projectId, drive }) => {
      if (!projectId) return;
      get()._apply(projectId, drive);
    });
    return unsub;
  },
}));

/**
 * Envelope comum das operacoes de drive: marca pending, chama o IPC, aplica
 * otimisticamente o DriveState retornado (o emit confirma logo depois), limpa
 * pending. Em `{ error }` nao toca o estado.
 */
async function runOp(
  projectId: string,
  set: (
    partial:
      | Partial<DriveStoreState>
      | ((s: DriveStoreState) => Partial<DriveStoreState>),
  ) => void,
  get: () => DriveStoreState,
  op: () => Promise<{ ok: true; drive?: DriveState } | { error: string }>,
): Promise<{ ok: true } | { error: string }> {
  const pending = new Set(get().pending);
  pending.add(projectId);
  set({ pending });
  try {
    const result = await op();
    if ('error' in result) {
      return { error: result.error };
    }
    if ('drive' in result && result.drive) {
      get()._apply(projectId, result.drive);
    }
    return { ok: true };
  } catch (err) {
    return { error: (err as Error).message };
  } finally {
    const after = new Set(get().pending);
    after.delete(projectId);
    set({ pending: after });
  }
}
