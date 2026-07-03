/**
 * dynamic-workflows/workflow-activity.ts
 *
 * Bridge eventos -> activity_log do Dynamic Workflow Pipe (SPEC-010, S16).
 *
 * Assina o `workflowEventBus` (S06) e, para cada evento de um run CHAT-BOUND
 * (run.chatSessionId != null), grava blocos `kind: 'workflow'` no MESMO
 * `activity_log` (migration v79) usado pelos blocos de pipeline da Activity Log
 * v2, com persistencia + rehidratacao + clear-on-compaction identicos (13.3.3).
 * O bloco e visual para o humano; o orquestrador NAO recebe o log bruto (continua
 * consumindo snapshots 13.3.2).
 *
 * Estrutura do bloco (igual a do PipelinePhaseRow, porem com filhos):
 * - UM no raiz por run (`kind: 'workflow'`, id estavel `workflow:<runId>`), com o
 *   `runId` carimbado em `projectId` (mesma convencao do PipelinePhaseRow, que
 *   reusa `projectId` para o clique do bloco) - habilita abrir o run certo;
 * - filhos por node-agente / grupo paralelo / gate / intervencao, com
 *   `parentId = workflow:<runId>` e `kind: 'subagent'` (renderizados pelo
 *   WorkflowRunRow; o kind so importa para totais/rehidratacao).
 *
 * Reuso de seam (sem editar emissores de pipeline): a escrita passa pelo MESMO
 * sink `recordActivity` (activity-log.ts) que o coordinator de pipeline usa, que
 * (1) faz stream ao vivo no `chat:stream` da sessao e (2) persiste no activity_log
 * em try/catch (falha de DB nunca quebra o stream). Aqui so resolvemos a sessao
 * do run, o turnIndex e mapeamos o evento -> LiveActivityEvent(s).
 *
 * Containment/ABI: este modulo e do MAIN process (nao e importado por nenhum teste
 * sob vitest). O mapeador `mapWorkflowEventToActivities` e PURO (sem db/electron),
 * para ficar testavel isolado; o wire real injeta `getDynamicWorkflowRun`,
 * `getLatestUserTurnIndex` e `recordActivity` (todos do db/activity-log do main).
 */

import type { BrowserWindow } from 'electron';
import { recordActivity } from '../activity-log';
import { getDynamicWorkflowRun, getLatestUserTurnIndex } from '../db';
import { createLogger } from '../logger';
import { workflowEventBus } from './workflow-events';
import type { DynamicWorkflowEvent, DynamicWorkflowRun } from './types';
import type { LiveActivityEvent, StreamChunk } from '../../../src/types';

/** Tipo do bus do dominio (a classe nao e exportada; derivamos do singleton). */
type WorkflowEventBusHandle = typeof workflowEventBus;

const logger = createLogger('dynamic-workflow-activity');

/** Prefixo estavel do id do bloco raiz do run (idempotente entre eventos). */
function rootActivityId(runId: string): string {
  return `workflow:${runId}`;
}

/** Id estavel de um node-agente (por attempt, para nao colidir entre rodadas). */
function nodeActivityId(runId: string, nodeId: string, attempt: number): string {
  return `workflow:${runId}:node:${nodeId}#${attempt}`;
}

/** Id estavel de um grupo paralelo. */
function groupActivityId(runId: string, groupId: string): string {
  return `workflow:${runId}:group:${groupId}`;
}

/** Id estavel do item de gate pendente. */
function gateActivityId(runId: string, gateId: string): string {
  return `workflow:${runId}:gate:${gateId}`;
}

/** Numero best-effort de um campo do payload. */
function numFrom(payload: Record<string, unknown>, key: string): number | undefined {
  const v = payload[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** String best-effort de um campo do payload. */
function strFrom(payload: Record<string, unknown>, key: string): string | undefined {
  const v = payload[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** Rotulo do bloco raiz: nome do run pela fase atual (sem nome rico na barra). */
function rootLabel(run: DynamicWorkflowRun): string {
  return run.currentPhaseId ? `Workflow - ${run.currentPhaseId}` : 'Workflow';
}

/** Descricao do bloco raiz: "Fase X - node Y" quando disponivel. */
function rootDescription(run: DynamicWorkflowRun): string | undefined {
  if (run.currentPhaseId && run.currentNodeId) {
    return `Fase ${run.currentPhaseId} - node ${run.currentNodeId}`;
  }
  if (run.currentPhaseId) return `Fase ${run.currentPhaseId}`;
  return undefined;
}

/**
 * Mapeia UM evento de workflow para 0..N LiveActivityEvent a registrar. PURO (sem
 * db/electron). O `run` ja resolvido entra para enriquecer o bloco raiz com a
 * fase/node/custo atuais. A maioria dos eventos (lifecycle, budget, merge, etc.)
 * atualiza o bloco RAIZ (start no run-started, end nos terminais); node/parallel/
 * gate/intervention ganham filhos dedicados.
 *
 * Eventos puramente internos (log/checkpoint/artifact) atualizam o raiz sem criar
 * filho - evita inundar o bloco; o detalhe fino vive na pagina do run.
 */
export function mapWorkflowEventToActivities(
  event: DynamicWorkflowEvent,
  run: DynamicWorkflowRun,
): LiveActivityEvent[] {
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = event.payloadJson ? JSON.parse(event.payloadJson) : {};
    if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
  } catch {
    payload = {};
  }

  const runId = event.runId;
  const rootId = rootActivityId(runId);
  const out: LiveActivityEvent[] = [];

  // Bloco raiz: sempre presente. O `phase` (start/update/end) e o status mudam
  // conforme o tipo do evento. `projectId = runId` habilita o clique do bloco.
  const rootBase: LiveActivityEvent = {
    id: rootId,
    kind: 'workflow',
    phase: 'update',
    label: rootLabel(run),
    status: 'running',
    projectId: runId,
    description: rootDescription(run),
    costUsd: run.totalCostUsd,
  };

  switch (event.type) {
    case 'run-started': {
      out.push({ ...rootBase, phase: 'start', startedAt: run.startedAt ?? event.createdAt });
      return out;
    }
    case 'run-delivered': {
      // Entrega concluida: bloco segue "running" visualmente ate finalizar (a
      // fase de fechamento ainda esta ativa); summary marca a entrega.
      out.push({ ...rootBase, summary: 'entrega concluida; fechamento com o closer' });
      return out;
    }
    case 'run-finished': {
      out.push({ ...rootBase, phase: 'end', status: 'done', summary: 'workflow concluido', endedAt: event.createdAt });
      return out;
    }
    case 'run-failed': {
      out.push({ ...rootBase, phase: 'end', status: 'error', summary: strFrom(payload, 'message') ?? 'workflow falhou', endedAt: event.createdAt });
      return out;
    }
    case 'run-aborted': {
      out.push({ ...rootBase, phase: 'end', status: 'stopped', summary: 'workflow abortado', endedAt: event.createdAt });
      return out;
    }
    case 'run-paused':
    case 'pause-requested': {
      out.push({ ...rootBase, summary: 'pausado' });
      return out;
    }
    case 'resume-requested': {
      out.push({ ...rootBase, summary: 'retomado' });
      return out;
    }
    case 'phase-changed': {
      // Atualiza a descricao do raiz com a fase nova.
      const phaseId = event.phaseId ?? strFrom(payload, 'phase');
      out.push({ ...rootBase, description: phaseId ? `Fase ${phaseId}${run.currentNodeId ? ` - node ${run.currentNodeId}` : ''}` : rootBase.description });
      return out;
    }
    case 'node-started': {
      const nodeId = event.nodeId ?? strFrom(payload, 'nodeId') ?? 'node';
      const attempt = numFrom(payload, 'attempt') ?? 1;
      out.push(rootBase);
      out.push({
        id: nodeActivityId(runId, nodeId, attempt),
        parentId: rootId,
        kind: 'subagent',
        phase: 'start',
        label: nodeId,
        status: 'running',
        agentId: strFrom(payload, 'agentId') ?? null,
        description: attempt > 1 ? `tentativa ${attempt}` : undefined,
        startedAt: event.createdAt,
      });
      return out;
    }
    case 'node-completed': {
      const nodeId = event.nodeId ?? strFrom(payload, 'nodeId') ?? 'node';
      const attempt = numFrom(payload, 'attempt') ?? 1;
      out.push({
        id: nodeActivityId(runId, nodeId, attempt),
        parentId: rootId,
        kind: 'subagent',
        phase: 'end',
        label: nodeId,
        status: 'done',
        costUsd: numFrom(payload, 'costUsd'),
        endedAt: event.createdAt,
      });
      return out;
    }
    case 'node-failed': {
      const nodeId = event.nodeId ?? strFrom(payload, 'nodeId') ?? 'node';
      const attempt = numFrom(payload, 'attempt') ?? 1;
      out.push({
        id: nodeActivityId(runId, nodeId, attempt),
        parentId: rootId,
        kind: 'subagent',
        phase: 'end',
        label: nodeId,
        status: 'error',
        summary: strFrom(payload, 'failureClass') ?? strFrom(payload, 'error'),
        endedAt: event.createdAt,
      });
      return out;
    }
    case 'node-cache-hit': {
      const nodeId = event.nodeId ?? strFrom(payload, 'nodeId') ?? 'node';
      const attempt = numFrom(payload, 'attempt') ?? 1;
      out.push({
        id: nodeActivityId(runId, nodeId, attempt),
        parentId: rootId,
        kind: 'subagent',
        phase: 'end',
        label: nodeId,
        status: 'done',
        summary: 'cache reaproveitado',
        endedAt: event.createdAt,
      });
      return out;
    }
    case 'parallel-started': {
      const groupId = strFrom(payload, 'groupId') ?? 'grupo';
      const size = numFrom(payload, 'size');
      out.push(rootBase);
      out.push({
        id: groupActivityId(runId, groupId),
        parentId: rootId,
        kind: 'subagent',
        phase: 'start',
        label: `grupo paralelo: ${groupId}`,
        status: 'running',
        description: typeof size === 'number' ? `${size} agentes em paralelo` : undefined,
        startedAt: event.createdAt,
      });
      return out;
    }
    case 'parallel-completed': {
      const groupId = strFrom(payload, 'groupId') ?? 'grupo';
      out.push({
        id: groupActivityId(runId, groupId),
        parentId: rootId,
        kind: 'subagent',
        phase: 'end',
        label: `grupo paralelo: ${groupId}`,
        status: 'done',
        endedAt: event.createdAt,
      });
      return out;
    }
    case 'parallel-cancelled': {
      const groupId = strFrom(payload, 'groupId') ?? 'grupo';
      out.push({
        id: groupActivityId(runId, groupId),
        parentId: rootId,
        kind: 'subagent',
        phase: 'end',
        label: `grupo paralelo: ${groupId}`,
        status: 'stopped',
        endedAt: event.createdAt,
      });
      return out;
    }
    case 'gate-blocked': {
      const gateId = strFrom(payload, 'gateId') ?? 'gate';
      out.push(rootBase);
      out.push({
        id: gateActivityId(runId, gateId),
        parentId: rootId,
        kind: 'subagent',
        phase: 'update',
        // 'gate' no label dispara o CTA destacado no WorkflowRunRow.
        label: `gate: ${gateId}`,
        status: 'running',
        description: `gate aguardando decisao (${strFrom(payload, 'mode') ?? 'human'})`,
      });
      return out;
    }
    case 'gate-approved':
    case 'gate-decision-received': {
      const gateId = strFrom(payload, 'gateId') ?? 'gate';
      out.push({
        id: gateActivityId(runId, gateId),
        parentId: rootId,
        kind: 'subagent',
        phase: 'end',
        label: `gate: ${gateId}`,
        status: 'done',
        summary: strFrom(payload, 'decision'),
        endedAt: event.createdAt,
      });
      return out;
    }
    case 'intervention': {
      const itype = strFrom(payload, 'type') ?? 'intervencao';
      const source = strFrom(payload, 'source') ?? 'humano';
      // Intervencao auditavel: id unico por evento (seq) para nao sobrescrever.
      out.push({
        id: `workflow:${runId}:intervention:${event.seq}`,
        parentId: rootId,
        kind: 'subagent',
        phase: 'end',
        label: `intervencao: ${itype}`,
        status: 'done',
        description: `origem: ${source}`,
        endedAt: event.createdAt,
      });
      return out;
    }
    case 'autonomy-changed': {
      out.push({ ...rootBase, summary: `autonomia: ${strFrom(payload, 'mode') ?? '?'}` });
      return out;
    }
    default: {
      // Eventos internos (log/checkpoint/artifact/merge/sandbox/worktree e
      // quaisquer novos): so refrescam o bloco raiz (fase/node/custo atuais),
      // sem criar filho - mantem o bloco enxuto.
      out.push(rootBase);
      return out;
    }
  }
}

// ---------------------------------------------------------------------------
// Dependencias injetadas e wire real
// ---------------------------------------------------------------------------

export interface WorkflowActivityDeps {
  /** Resolve o run (para a sessao chat-bound + fase/node/custo). */
  getRun: (runId: string) => DynamicWorkflowRun | null;
  /** Turn index ativo da sessao (mesma resolucao do coordinator de pipeline). */
  getTurnIndex: (sessionId: string) => number;
  /** Sink central: stream ao vivo + persistencia em activity_log. */
  record: (
    sessionId: string,
    turnIndex: number,
    ev: LiveActivityEvent,
    send: (chunk: StreamChunk) => void,
  ) => void;
  /** Janela atual para o stream `chat:stream` (null = so persiste). */
  getWindow: () => BrowserWindow | null;
  /** Bus a assinar; default = singleton do dominio. Injetavel p/ teste. */
  bus?: WorkflowEventBusHandle;
}

/**
 * Processa UM evento: resolve o run, ignora runs nao chat-bound (o bloco da barra
 * e por-conversa; runs do menu vivem so na pagina), resolve o turnIndex e grava
 * cada LiveActivityEvent mapeado. Isolado em try/catch: um evento problematico
 * nunca derruba o bus nem o main.
 */
function handleEvent(deps: WorkflowActivityDeps, event: DynamicWorkflowEvent): void {
  try {
    const run = deps.getRun(event.runId);
    if (!run) return;
    const sessionId = run.chatSessionId;
    // Sem sessao chat-bound: nao ha bloco na barra desta conversa (AC-13). O run
    // continua visivel na pagina Workflows Dinamicos.
    if (!sessionId) return;

    const turnIndex = deps.getTurnIndex(sessionId);
    const win = deps.getWindow();
    const send = (chunk: StreamChunk): void => {
      if (win && !win.isDestroyed()) {
        win.webContents.send('chat:stream', { ...chunk, sessionId });
      }
    };

    const activities = mapWorkflowEventToActivities(event, run);
    for (const ev of activities) {
      deps.record(sessionId, turnIndex, ev, send);
    }
  } catch (err) {
    logger.warn(
      { err, runId: event.runId, type: event.type },
      'falha ao espelhar evento de workflow na activity bar (ignorado)',
    );
  }
}

/** Guarda do cleanup do bridge (evita assinatura dupla em reinit). */
let activeUnsubscribe: (() => void) | null = null;

/**
 * Inicializa o bridge: assina o `workflowEventBus` e espelha cada evento de run
 * chat-bound na activity bar. Idempotente: chamadas repetidas reassinam (cleanup
 * anterior primeiro). Retorna o cleanup. Chamado uma vez do register IPC (S16).
 *
 * O `deps` default usa as funcoes reais do main (db + activity-log sink + janela);
 * em teste, injeta-se um fake. O `getWindow` default vem por parametro do register
 * (IpcContext.getMainWindow), mantendo este modulo sem importar index.ts.
 */
export function initWorkflowActivityBridge(
  getWindow: () => BrowserWindow | null,
  overrides?: Partial<WorkflowActivityDeps>,
): () => void {
  const deps: WorkflowActivityDeps = {
    getRun: overrides?.getRun ?? getDynamicWorkflowRun,
    getTurnIndex: overrides?.getTurnIndex ?? getLatestUserTurnIndex,
    record: overrides?.record ?? recordActivity,
    getWindow: overrides?.getWindow ?? getWindow,
    bus: overrides?.bus,
  };

  // Reinit seguro: solta a assinatura anterior antes de criar outra.
  if (activeUnsubscribe) {
    activeUnsubscribe();
    activeUnsubscribe = null;
  }

  const bus = deps.bus ?? workflowEventBus;
  const unsubscribe = bus.subscribe((event) => handleEvent(deps, event));
  activeUnsubscribe = unsubscribe;
  logger.info('workflow activity bridge inicializado');
  return unsubscribe;
}
