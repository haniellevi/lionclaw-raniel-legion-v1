/**
 * dynamic-workflows/workflow-events.ts
 *
 * Emissor unico de eventos do dominio Dynamic Workflow Pipe (SPEC-010, S06).
 *
 * Um evento de workflow tem TRES destinos, todos a partir deste modulo:
 *  1. persistencia em `dynamic_workflow_events` (seq monotonico por run; a CRUD
 *     `insertDynamicWorkflowEvent` da S01 calcula o seq, UNIQUE(run_id, seq));
 *  2. espelho append-only em `<runDir>/logs/events.jsonl` (3.2);
 *  3. broadcast `dynamic-workflow:stream` para o renderer via `emitIPC`, com
 *     `kind: 'runner'` (eventos do motor multiplexados no broadcast unico do
 *     dominio - decisao R2-F6 do plano; o tipo `DynamicWorkflowStreamChunk`
 *     carrega o discriminador).
 *
 * Bus in-process PROPRIO (`workflowEventBus`): o `emitIPC` compartilhado so
 * replica canais `pipeline:*` no `pipelineEventBus`; canais `dynamic-workflow:*`
 * NAO entram nele (ipc-emitter.ts L43, verificado). Por isso o dominio expoe seu
 * proprio bus + `subscribe()`, espelho fino de `pipeline-event-bus.ts`, para o
 * control-core (S15, correlacao das tools do orquestrador) e o activity bridge
 * (S16) assinarem sem polling. ZONA PROTEGIDA so por leitura: nada de
 * pipeline-engine importado aqui.
 *
 * Containment/ABI: nenhum import de `db.ts`, `better-sqlite3` ou `electron`. As
 * dependencias de efeito (insert no DB, broadcast IPC, append do jsonl, leitura
 * de eventos recentes) chegam por injecao (`WorkflowEventsDeps`), o que mantem o
 * modulo testavel sob vitest (Node) sem tocar o nativo. O runner (S11) injeta as
 * funcoes reais da CRUD da S01 e o `emitIPC` real.
 */

import { createLogger } from '../logger';
import type {
  DynamicWorkflowEvent,
  DynamicWorkflowEventInsertInput,
  DynamicWorkflowStreamChunk,
} from './types';

const logger = createLogger('dynamic-workflow-events');

// ---------------------------------------------------------------------------
// Bus in-process do dominio (espelho fino de pipeline-event-bus.ts)
// ---------------------------------------------------------------------------

/** Listener de evento de workflow ja persistido (com seq atribuido). */
export type WorkflowEventListener = (event: DynamicWorkflowEvent) => void;

/**
 * Bus in-process do dominio dynamic-workflow. Assinantes (control-core S15,
 * activity bridge S16) recebem o evento ja persistido. Isolamento de erro: um
 * listener que joga nao interrompe os demais nem derruba o emit (mesma filosofia
 * do pipelineEventBus / ipc-emitter, que engolem erro para nao matar o main).
 */
class WorkflowEventBus {
  private listeners = new Set<WorkflowEventListener>();

  /** Assina o stream de eventos. Retorna cleanup (convencao da casa). */
  subscribe(listener: WorkflowEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Publica um evento para todos os assinantes, cada um isolado em try/catch. */
  publish(event: DynamicWorkflowEvent): void {
    if (this.listeners.size === 0) return;
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch (err) {
        // Listener com defeito nao pode quebrar o bus nem o main process.
        logger.warn(
          { err, runId: event.runId, type: event.type },
          'workflow event listener falhou (ignorado)',
        );
      }
    }
  }

  /** Numero de assinantes (diagnostico/teste). */
  get listenerCount(): number {
    return this.listeners.size;
  }

  /** FOR TESTING ONLY. Limpa todas as assinaturas. */
  _resetForTesting(): void {
    if (process.env['NODE_ENV'] !== 'test' && !process.env['VITEST']) {
      throw new Error('_resetForTesting so pode ser chamado em ambiente de teste');
    }
    this.listeners.clear();
  }
}

/** Instancia unica compartilhada por todo o main process. */
export const workflowEventBus = new WorkflowEventBus();

// ---------------------------------------------------------------------------
// Canal de broadcast e dependencias injetadas
// ---------------------------------------------------------------------------

/** Canal unico de broadcast do dominio (emitIPC; nao e ipcMain.handle). */
export const DYNAMIC_WORKFLOW_STREAM_CHANNEL = 'dynamic-workflow:stream';

/**
 * Dependencias de efeito do emissor. Injetadas pelo runner (S11) com as funcoes
 * reais; nos testes, fakes em memoria. Nenhuma depende de DB/electron no tipo.
 */
export interface WorkflowEventsDeps {
  /** CRUD da S01: persiste e devolve o evento com `seq`/`id`/`createdAt`. */
  insertEvent: (input: DynamicWorkflowEventInsertInput) => DynamicWorkflowEvent;
  /** Broadcast para o renderer (emitIPC real do main; fake nos testes). */
  emit: (channel: string, payload: unknown) => void;
  /**
   * Append de UMA linha JSON no `events.jsonl` do run dir. Opcional: quando
   * ausente, o espelho em disco e pulado (ex: testes que so checam DB+bus).
   * Falha aqui NUNCA aborta o evento (best-effort, igual ao broadcast).
   */
  appendJsonl?: (runId: string, line: string) => void;
  /** Bus in-process; default = singleton do modulo. Injetavel p/ teste isolado. */
  bus?: WorkflowEventBus;
}

/** Campos de um evento a emitir (o seq e atribuido pela CRUD, nao aqui). */
export interface WorkflowEventInput {
  runId: string;
  type: string;
  nodeId?: string | null;
  phaseId?: string | null;
  /** Payload estruturado; serializado para `payload_json`. Default {}. */
  payload?: unknown;
}

// ---------------------------------------------------------------------------
// Emissor
// ---------------------------------------------------------------------------

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    // Payload com referencia circular / BigInt: degrada para objeto vazio em
    // vez de derrubar o emit. O evento ainda e registrado.
    return '{}';
  }
}

/**
 * Constroi o chunk de broadcast `kind: 'runner'` a partir do evento persistido.
 * Eventos do motor viram `type: 'event'` no chunk (formato basico do app,
 * SPEC 14.1 + decisao R2-F6); o `eventType` carrega o tipo real do evento.
 */
function toStreamChunk(event: DynamicWorkflowEvent): DynamicWorkflowStreamChunk {
  const chunk: DynamicWorkflowStreamChunk = {
    kind: 'runner',
    runId: event.runId,
    type: 'event',
    eventType: event.type,
  };
  if (event.nodeId) chunk.nodeId = event.nodeId;
  let parsed: unknown = undefined;
  try {
    parsed = JSON.parse(event.payloadJson);
  } catch {
    parsed = undefined;
  }
  if (parsed !== undefined) chunk.payload = parsed;
  return chunk;
}

/**
 * Emite um evento de workflow: persiste (seq via CRUD), espelha no jsonl,
 * publica no bus in-process e faz broadcast `dynamic-workflow:stream`.
 *
 * Ordem deliberada: a PERSISTENCIA vem primeiro (fonte da verdade + seq
 * monotonico). Bus, jsonl e broadcast sao efeitos best-effort: uma falha em
 * qualquer um deles e logada e engolida, nunca propaga (espelha a tolerancia do
 * ipc-emitter / pipelineEventBus). Se a persistencia falhar, o erro PROPAGA: um
 * evento sem registro auditavel nao deve seguir silencioso.
 *
 * Retorna o evento persistido (com `seq`), util para o chamador correlacionar.
 */
export function emitWorkflowEvent(
  deps: WorkflowEventsDeps,
  input: WorkflowEventInput,
): DynamicWorkflowEvent {
  const payloadJson = safeStringify(input.payload);

  // 1. Persistencia (fonte da verdade; seq monotonico por run via CRUD S01).
  const event = deps.insertEvent({
    runId: input.runId,
    nodeId: input.nodeId ?? null,
    phaseId: input.phaseId ?? null,
    type: input.type,
    payloadJson,
  });

  // 2. Espelho append-only no events.jsonl (best-effort).
  if (deps.appendJsonl) {
    try {
      deps.appendJsonl(
        event.runId,
        JSON.stringify({
          seq: event.seq,
          type: event.type,
          nodeId: event.nodeId,
          phaseId: event.phaseId,
          payload: input.payload ?? {},
          at: event.createdAt,
        }),
      );
    } catch (err) {
      logger.warn(
        { err, runId: event.runId, seq: event.seq },
        'falha ao espelhar evento em events.jsonl (ignorado)',
      );
    }
  }

  // 3. Bus in-process (control-core S15 / activity bridge S16).
  const bus = deps.bus ?? workflowEventBus;
  bus.publish(event);

  // 4. Broadcast para o renderer (kind 'runner').
  try {
    deps.emit(DYNAMIC_WORKFLOW_STREAM_CHANNEL, toStreamChunk(event));
  } catch (err) {
    logger.warn(
      { err, runId: event.runId, seq: event.seq },
      'falha no broadcast dynamic-workflow:stream (ignorado)',
    );
  }

  return event;
}

/**
 * Multiplexa um chunk de stream JA pronto (`kind: 'node'` de agente de node,
 * `kind: 'closer'` do closer) no broadcast unico. Eventos do motor usam
 * `emitWorkflowEvent`; este helper e para os streams de agente que o adapter
 * (S08) e o closer (S12/S14) produzem e que nao viram linha de evento.
 */
export function broadcastWorkflowStreamChunk(
  deps: Pick<WorkflowEventsDeps, 'emit'>,
  chunk: DynamicWorkflowStreamChunk,
): void {
  try {
    deps.emit(DYNAMIC_WORKFLOW_STREAM_CHANNEL, chunk);
  } catch (err) {
    logger.warn(
      { err, runId: chunk.runId, kind: chunk.kind },
      'falha no broadcast de chunk dynamic-workflow:stream (ignorado)',
    );
  }
}
