/**
 * pipeline-event-bus.ts
 *
 * Bus de eventos in-process (B1 / SPEC secao 4.0).
 *
 * Problema: `emitIPC` (pipeline-shared/ipc-emitter.ts) so faz broadcast pro
 * BrowserWindow (renderer). Nao havia como um modulo do MAIN process assinar
 * `pipeline:*` in-process. O coordenador de drive (SPEC 4.4) e o `pipeline_reply`
 * (SPEC 4.3) precisam ESCUTAR esses eventos sem polling.
 *
 * Solucao: um EventEmitter simples e in-process. ADITIVO - `emitIPC` passa a
 * publicar TAMBEM no bus (alem do broadcast pro window), filtrando so os canais
 * que comecam com 'pipeline:'. O renderer segue recebendo tudo igual; nenhum
 * canal IPC novo.
 *
 * Singleton exportado: todos os modulos do main compartilham a MESMA instancia.
 *
 * Isolamento de erro: cada listener roda em try/catch; um listener que joga NAO
 * interrompe os demais nem derruba o emit (mesma filosofia do ipc-emitter, que
 * engole erros para nao matar o main process).
 *
 * S7 (b) — BUS TIPADO: `on`/`emit` sao genericos sobre o mapa `PipelineBusEvents`
 * (canal -> payload). Os assinantes (coordenador, pipeline_reply) recebem o
 * payload ja tipado, sem `as Foo` espalhado, e um emit com payload do shape
 * errado nao compila. O mapa ESPELHA os shapes emitidos pelo pipeline-engine
 * (declarados aqui, nao importados, para o bus nao depender de pipeline-engine/**).
 * Os campos sao mantidos OPCIONAIS/permissivos (superset das variantes de cada
 * canal) para casar com os emits reais sem forcar mudanca no engine (invariante).
 */

// ---------------------------------------------------------------------------
// (S7-b) Mapa de tipos do bus: canal `pipeline:*` -> payload emitido.
//
// Espelha os emits reais do pipeline-engine (lifecycle.ts / stream.ts /
// index.ts / reset.ts / handlers/*). NAO importa de pipeline-engine/** para
// manter o bus standalone. Permissivo de proposito: cada canal e um superset
// das variantes (started / loop-ready / aborted / done / failed para
// phase-changed; text / done / error / thinking / tool_call para stream).
// ---------------------------------------------------------------------------

/** Payload de `pipeline:phase-changed` (superset das variantes do lifecycle). */
export interface PipelinePhaseChangedEvent {
  projectId: string;
  /** null nos terminais (done/failed/aborted). */
  phase: number | null;
  phaseName?: string;
  /** started | loop-ready | running | paused | aborted | done | failed | pipeline-completed | ... */
  status?: string;
  awaitingUser?: boolean;
  currentModel?: string | null;
  metadata?: Record<string, unknown>;
}

/** Payload de `pipeline:stream` (superset por `type`). */
export interface PipelineStreamEvent {
  projectId: string;
  phase: number;
  type: 'text' | 'tool_call' | 'done' | 'thinking' | 'error';
  content?: string;
  tool?: string;
  message?: string;
  metadata?: { agent?: string; round?: number };
  auditAgentId?: string;
  auditAgentSlug?: string;
}

/** Payload de `pipeline:sprint-complete` (fim do loop coder/evaluator de um sprint). */
export interface PipelineSprintCompleteEvent {
  projectId: string;
  sprintIndex: number;
  sprintName?: string;
  verdict?: string;
  rounds?: number;
  metrics?: Record<string, unknown>;
}

/** Payload de `pipeline:error`. */
export interface PipelineErrorEvent {
  projectId: string;
  phase?: number | null;
  error?: string;
}

/** Payload de `pipeline:agent-completed` (marker `[PHASE_COMPLETE]`). */
export interface PipelineAgentCompletedEvent {
  projectId: string;
}

/** Payload de `pipeline:document-updated`. */
export interface PipelineDocumentUpdatedEvent {
  projectId: string;
  path: string;
  content?: string;
}

/** Payload de `pipeline:reset-complete`. */
export interface PipelineResetCompleteEvent {
  projectId: string;
  phase: number;
}

/** Payload de `pipeline:sprint-reset`. */
export interface PipelineSprintResetEvent {
  projectId: string;
  sprintIndex: number;
}

/**
 * Payload de `pipeline:human-message` — o HUMANO enviou uma mensagem DIRETO na
 * conversa da fase (view do pipeline, IPC pipeline:send). O coordenador do drive
 * usa isto para tratar a resposta direta como input do humano ao gate pendente
 * (human-interject), em vez de ignora-la.
 */
export interface PipelineHumanMessageEvent {
  projectId: string;
  content: string;
}

/**
 * Mapa canal -> payload. Fonte unica de schema do bus. Adicionar um canal
 * `pipeline:*` novo = adicionar uma entrada aqui (e o emit no engine).
 */
export interface PipelineBusEvents {
  'pipeline:phase-changed': PipelinePhaseChangedEvent;
  'pipeline:stream': PipelineStreamEvent;
  'pipeline:sprint-complete': PipelineSprintCompleteEvent;
  'pipeline:error': PipelineErrorEvent;
  'pipeline:agent-completed': PipelineAgentCompletedEvent;
  'pipeline:document-updated': PipelineDocumentUpdatedEvent;
  'pipeline:reset-complete': PipelineResetCompleteEvent;
  'pipeline:sprint-reset': PipelineSprintResetEvent;
  'pipeline:human-message': PipelineHumanMessageEvent;
}

/** Nomes de canal conhecidos do bus. */
export type PipelineBusChannel = keyof PipelineBusEvents;

type AnyListener = (payload: unknown) => void;

class PipelineEventBus {
  private listeners = new Map<string, Set<AnyListener>>();

  /**
   * Assina um evento. Retorna uma funcao de cleanup (chama `off` por baixo),
   * conveniente para `useEffect`-style teardown no main.
   *
   * (S7-b) Sobrecarga tipada: para canais conhecidos do `PipelineBusEvents` o
   * `listener` recebe o payload ja tipado. Canais arbitrarios (string) caem na
   * sobrecarga permissiva (`unknown`), preservando compat com qualquer emit
   * `pipeline:*` que o engine venha a adicionar.
   */
  on<K extends PipelineBusChannel>(
    event: K,
    listener: (payload: PipelineBusEvents[K]) => void,
  ): () => void;
  on(event: string, listener: (payload: unknown) => void): () => void;
  on(event: string, listener: (payload: never) => void): () => void {
    const wrapped = listener as AnyListener;
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set<AnyListener>();
      this.listeners.set(event, set);
    }
    set.add(wrapped);
    return () => this.off(event, wrapped);
  }

  /** Remove uma assinatura especifica. No-op se nao existir. */
  off(event: string, listener: (payload: never) => void): void {
    const set = this.listeners.get(event);
    if (!set) return;
    set.delete(listener as AnyListener);
    if (set.size === 0) this.listeners.delete(event);
  }

  /**
   * Publica um evento. Cada listener roda isolado: se um joga, loga e segue
   * para o proximo - nunca derruba o emit nem o main process.
   *
   * (S7-b) Sobrecarga tipada: emitir um canal conhecido com payload do shape
   * errado nao compila. O `emitIPC` (helper compartilhado) ainda chama a
   * sobrecarga `string`/`unknown` por trafegar canais arbitrarios; ele filtra
   * `pipeline:*` antes de delegar, entao na pratica so chegam shapes validos.
   */
  emit<K extends PipelineBusChannel>(event: K, payload: PipelineBusEvents[K]): void;
  emit(event: string, payload: unknown): void;
  emit(event: string, payload: unknown): void {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return;
    // Snapshot para tolerar on/off durante o dispatch.
    for (const listener of Array.from(set)) {
      try {
        listener(payload);
      } catch {
        // Listener com defeito nao pode quebrar o bus nem o main process.
      }
    }
  }

  /**
   * FOR TESTING ONLY. Limpa todas as assinaturas.
   */
  _resetForTesting(): void {
    if (process.env['NODE_ENV'] !== 'test' && !process.env['VITEST']) {
      throw new Error('_resetForTesting can only be called in test environment');
    }
    this.listeners.clear();
  }
}

/** Instancia unica compartilhada por todo o main process. */
export const pipelineEventBus = new PipelineEventBus();
