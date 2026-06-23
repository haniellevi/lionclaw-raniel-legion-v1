/**
 * dynamic-workflows/workflow-snapshot.ts (SPEC-010 S11)
 *
 * Deriva o `DynamicWorkflowSnapshot` (13.3.2) que o orquestrador consome via
 * `dynamic-workflow:get-snapshot` e que o control-core (S15) resume para reports.
 * O orquestrador NUNCA recebe o log bruto: o snapshot e o contrato curto
 * (status + fase/node atual + ultimo checkpoint + eventos recentes +
 * pendingDecision + custo) (13.3.2/13.3.3).
 *
 * Modulo PURO/folha: nao importa db.ts nem better-sqlite3 (armadilha ABI dos
 * testes). Toda leitura entra por injecao (`SnapshotDeps`); o runner (S11) liga
 * a CRUD real da S01, os testes injetam fakes.
 *
 * pendingDecision (5 tipos, 13.3.2): `gate` | `question` | `error` | `budget` |
 * `provider`. O tipo `provider` entrou na rev0.6 e e o mais propenso a omissao
 * silenciosa (criterio explicito no teste da S11). A derivacao NAO inventa:
 * cruza o status do run (`blocked`/`failed`) com a ultima decisao pendente
 * registrada pelo runner em `input_json.pendingDecision` (gravada pelo host-api
 * quando bloqueia em gate humano/orquestrador, budget ou provider) e cai para o
 * tipo correspondente. Run sem bloqueio -> pendingDecision ausente.
 *
 * specRefs: 13.3.2, 13.3.3; AC-15.
 */

import { createLogger } from '../logger';
import type {
  DynamicWorkflowSnapshot,
  DynamicWorkflowPendingDecisionType,
  DynamicWorkflowRun,
  DynamicWorkflowEvent,
  DynamicWorkflowRunCostAggregate,
} from './types';

const logger = createLogger('dynamic-workflow-snapshot');

/** Quantos eventos recentes o snapshot carrega por default (13.3.2). */
export const SNAPSHOT_RECENT_EVENTS_DEFAULT = 12;

/**
 * Decisao pendente como o runner a grava em `input_json.pendingDecision` quando
 * bloqueia o run (gate humano/orquestrador, budget override, limite de provider,
 * pergunta de agente). Shape minimo: tipo + id (gateId/nodeId) + prompt legivel.
 */
export interface DynamicWorkflowPendingDecisionState {
  type: DynamicWorkflowPendingDecisionType;
  id: string;
  prompt: string;
}

/** Subset de `input_json` que o snapshot le (so a decisao pendente, opcional). */
interface RunInputJsonShape {
  pendingDecision?: {
    type?: string;
    id?: string;
    prompt?: string;
  };
}

/** Dependencias de leitura injetadas (CRUD da S01; fakes nos testes). */
export interface SnapshotDeps {
  /** Run atual. null = run inexistente. */
  getRun: (runId: string) => DynamicWorkflowRun | null;
  /** Ultimos N eventos em ordem ASC (listDynamicWorkflowRecentEvents da S01). */
  recentEvents: (runId: string, limit: number) => DynamicWorkflowEvent[];
  /** Agregado de custo do run (getDynamicWorkflowRunCostAggregate da S01). */
  costAggregate: (runId: string) => DynamicWorkflowRunCostAggregate;
  /**
   * Estimativa de custo restante do run (opcional). Quando ausente, o snapshot
   * omite `estimatedRemainingUsd` (a estimativa fina vem do manifest/bundle, nao
   * obrigatoria no snapshot).
   */
  estimateRemainingUsd?: (runId: string) => number | undefined;
}

/** Conjunto de tipos validos de pendingDecision (guarda contra valor invalido). */
const PENDING_DECISION_TYPES: ReadonlySet<DynamicWorkflowPendingDecisionType> =
  new Set<DynamicWorkflowPendingDecisionType>([
    'gate',
    'question',
    'error',
    'budget',
    'provider',
  ]);

function isPendingDecisionType(
  value: unknown,
): value is DynamicWorkflowPendingDecisionType {
  return (
    typeof value === 'string' &&
    PENDING_DECISION_TYPES.has(value as DynamicWorkflowPendingDecisionType)
  );
}

/**
 * Le a decisao pendente do `input_json` do run quando ele esta bloqueado/falho.
 * O runner grava `pendingDecision` no input_json ao bloquear (host-api); aqui so
 * lemos e validamos o tipo. Run nao-bloqueado: null.
 *
 * Para `failed`, se o input_json nao trouxer uma decisao explicita, derivamos
 * `{ type: 'error' }` a partir do `error` do run (nenhuma morte silenciosa,
 * 13.8): o orquestrador sempre ve o motivo.
 */
export function derivePendingDecision(
  run: DynamicWorkflowRun,
): DynamicWorkflowPendingDecisionState | undefined {
  const isBlocking = run.status === 'blocked' || run.status === 'failed';
  if (!isBlocking) return undefined;

  let parsed: RunInputJsonShape = {};
  try {
    parsed = JSON.parse(run.inputJson || '{}') as RunInputJsonShape;
  } catch (err) {
    logger.warn({ err, runId: run.id }, 'input_json do run ilegivel ao derivar pendingDecision');
    parsed = {};
  }

  const pd = parsed.pendingDecision;
  if (pd && isPendingDecisionType(pd.type)) {
    return {
      type: pd.type,
      id: typeof pd.id === 'string' && pd.id.length > 0 ? pd.id : run.id,
      prompt:
        typeof pd.prompt === 'string' && pd.prompt.length > 0
          ? pd.prompt
          : defaultPromptFor(pd.type, run),
    };
  }

  // failed sem decisao explicita -> erro estrutural; o motivo vai no prompt.
  if (run.status === 'failed') {
    return {
      type: 'error',
      id: run.id,
      prompt: run.error ?? 'run falhou com erro estrutural',
    };
  }

  // blocked sem pendingDecision registrado: nao deveria acontecer, mas nunca
  // escondemos o bloqueio - reportamos um erro generico legivel.
  return {
    type: 'error',
    id: run.id,
    prompt: 'run bloqueado sem decisao pendente registrada',
  };
}

/** Prompt default legivel por tipo de decisao (quando o runner nao gravou um). */
function defaultPromptFor(
  type: DynamicWorkflowPendingDecisionType,
  run: DynamicWorkflowRun,
): string {
  switch (type) {
    case 'gate':
      return 'gate aguardando aprovacao';
    case 'budget':
      return 'budget estourou; aprove override para continuar';
    case 'provider':
      return 'limite/auth do provider; retomar, agendar, trocar agente ou abortar';
    case 'question':
      return 'um agente fez uma pergunta; responda para continuar';
    case 'error':
      return run.error ?? 'run bloqueado por erro';
  }
}

/**
 * Resume um evento persistido para a linha `{ type, summary, at }` do snapshot
 * (13.3.2). O summary tenta extrair um campo legivel do payload (label/message/
 * nodeId/decision); cai para o tipo do evento.
 */
function summarizeEvent(event: DynamicWorkflowEvent): {
  type: string;
  summary: string;
  at: string;
} {
  let summary = event.type;
  try {
    const payload = JSON.parse(event.payloadJson) as Record<string, unknown>;
    const candidate =
      pickString(payload['summary']) ??
      pickString(payload['message']) ??
      pickString(payload['label']) ??
      pickString(payload['nodeId']) ??
      pickString(payload['decision']);
    if (candidate) summary = `${event.type}: ${candidate}`;
  } catch {
    // payload ilegivel: mantem so o tipo.
  }
  return { type: event.type, summary, at: event.createdAt };
}

function pickString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Monta o `DynamicWorkflowSnapshot` (13.3.2) do run. Retorna null se o run nao
 * existir (o caller IPC transforma em `{ error }`). `repoPath` vem do
 * `projectPath` da definition, que o caller resolve e passa em `repoPath`
 * (o run nao carrega projectPath - 12.1; vem da definition).
 */
export function buildSnapshot(
  runId: string,
  repoPath: string,
  deps: SnapshotDeps,
  opts?: { recentEventsLimit?: number },
): DynamicWorkflowSnapshot | null {
  const run = deps.getRun(runId);
  if (!run) return null;

  const limit = opts?.recentEventsLimit ?? SNAPSHOT_RECENT_EVENTS_DEFAULT;
  const events = deps.recentEvents(runId, limit);
  const cost = deps.costAggregate(runId);
  const pendingDecision = derivePendingDecision(run);

  const snapshot: DynamicWorkflowSnapshot = {
    runId: run.id,
    repoPath,
    status: run.status,
    recentEvents: events.map(summarizeEvent),
    cost: {
      actualUsd: cost.totalCostUsd,
    },
  };

  if (run.currentPhaseId) snapshot.currentPhaseId = run.currentPhaseId;
  if (run.currentNodeId) snapshot.currentNodeId = run.currentNodeId;
  if (pendingDecision) snapshot.pendingDecision = pendingDecision;

  // Ultimo checkpoint: derivado do checkpoint_json do run (savedAt mais recente
  // dos nodes). Best-effort; ausencia nao quebra o snapshot.
  const lastCheckpointAt = deriveLastCheckpointAt(run);
  if (lastCheckpointAt) snapshot.lastCheckpointAt = lastCheckpointAt;

  const remaining = deps.estimateRemainingUsd?.(runId);
  if (typeof remaining === 'number') {
    snapshot.cost.estimatedRemainingUsd = remaining;
  }

  return snapshot;
}

/** Le o savedAt mais recente do indice de checkpoints do run (checkpoint_json). */
function deriveLastCheckpointAt(run: DynamicWorkflowRun): string | undefined {
  try {
    const idx = JSON.parse(run.checkpointJson || '{}') as {
      nodes?: Record<string, { savedAt?: string }>;
    };
    const nodes = idx.nodes ?? {};
    let latest: string | undefined;
    for (const key of Object.keys(nodes)) {
      const savedAt = nodes[key]?.savedAt;
      if (typeof savedAt === 'string' && (!latest || savedAt > latest)) {
        latest = savedAt;
      }
    }
    return latest;
  } catch {
    return undefined;
  }
}
