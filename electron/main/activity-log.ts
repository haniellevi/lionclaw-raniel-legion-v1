import { upsertActivityLog } from './db';
import { createLogger } from './logger';
import type {
  LiveActivityEvent,
  LiveActivityKind,
  LiveActivityPhase,
  LiveActivityStatus,
  StreamChunk,
} from '../../src/types';

const logger = createLogger('activity-log');

function fallbackStatusForPhase(phase: LiveActivityPhase): LiveActivityStatus {
  return phase === 'end' ? 'done' : 'running';
}

function normalizeActivityEvent(ev: LiveActivityEvent): LiveActivityEvent {
  const phase = ev.phase ?? 'update';
  const kind = ev.kind ?? ('tool' satisfies LiveActivityKind);
  const label =
    ev.label ??
    ev.toolName ??
    (typeof ev.agentId === 'string' && ev.agentId ? ev.agentId : ev.id);

  return {
    ...ev,
    kind,
    phase,
    label,
    status: ev.status ?? fallbackStatusForPhase(phase),
  };
}

/**
 * Sink central de atividade (SPEC K2 v2, secao 5.1).
 *
 * Cada runtime tem um `emitActivity` local que so fazia `send({type:'activity'})`.
 * Esses helpers passam a DELEGAR a este sink: o `recordActivity` (1) carimba o
 * `turnIndex` resolvido e emite no stream (comportamento v1) e (2) persiste no
 * `activity_log` (v2).
 *
 * Robustez (AC-7, heranca do AC-11 v1): o stream vem SEMPRE primeiro; a
 * persistencia roda em try/catch e uma falha de DB NUNCA bloqueia o stream nem
 * trava a UI.
 */
export function recordActivity(
  sessionId: string,
  turnIndex: number,
  ev: LiveActivityEvent,
  send: (chunk: StreamChunk) => void,
): void {
  const activity = normalizeActivityEvent(ev);

  // 1) Stream ao vivo (v1) — sempre primeiro, com o turnIndex carimbado.
  send({ type: 'activity', activity: { ...activity, turnIndex } });

  // 2) Persistencia (v2) — nunca bloqueia o stream. O `turnIndex` ja e o 2o
  // argumento posicional (DBSINK-4); passamos `ev` puro para evitar o spread
  // redundante (a coluna turn_index vem do parametro, nao de ev.turnIndex).
  try {
    upsertActivityLog(sessionId, turnIndex, activity);
  } catch (error) {
    logger.error(
      { error, sessionId, turnIndex, activityId: activity.id },
      'upsertActivityLog falhou (stream nao afetado)',
    );
  }
}

/**
 * Tools que escrevem/alteram arquivo (SPEC K2 v2, secao 5.3). Usada para inferir
 * `changed` no resultado: changed = !isError && isWriteTool(name). Heuristica por
 * tipo de tool (aproximada, ver Riscos): Edit/Write/MultiEdit/NotebookEdit alteram;
 * Read/Grep/Glob nao.
 */
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

export function isWriteTool(name: string | undefined): boolean {
  return !!name && WRITE_TOOLS.has(name);
}

/** Limite de chars do detalhe generico, para nao inundar a UI. */
const GENERIC_DETAIL_MAX = 140;

/**
 * Campos salientes do input (em ordem de preferencia) para o fallback generico.
 * Cobre tools desconhecidas e MCP, garantindo que TODA tool mostre "o que chamou".
 */
const GENERIC_DETAIL_KEYS = [
  'query',
  'prompt',
  'url',
  'path',
  'pattern',
  'q',
  'text',
  'description',
  'command',
  'file_path',
] as const;

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/**
 * Fallback generico: pega o primeiro campo string saliente do input (entre os
 * GENERIC_DETAIL_KEYS) e usa como description (truncado). Aplica-se a tools
 * desconhecidas e MCP (nome com ':') para que toda tool exiba seu detalhe.
 */
function genericDescription(input: Record<string, unknown>): string | undefined {
  for (const key of GENERIC_DETAIL_KEYS) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) {
      return truncate(value.trim(), GENERIC_DETAIL_MAX);
    }
  }
  return undefined;
}

/**
 * Detalhe curto de uma tool a partir do input (SPEC K2 v2, secao 5.3). Deriva por
 * tipo: Read/Edit/Write/MultiEdit/NotebookEdit -> file (file_path/notebook_path);
 * Bash -> command; Grep/Glob -> pattern/glob; ToolSearch/WebSearch -> query/prompt;
 * WebFetch -> url; Task -> description (todos vao p/ description). Para qualquer
 * outra tool (inclusive MCP, nome com ':') aplica o fallback generico, pegando o
 * primeiro campo string saliente do input. Aditivo: campos ausentes ficam undefined.
 */
export function deriveToolDetail(
  name: string | undefined,
  input: Record<string, unknown> | undefined,
): { file?: string; command?: string; description?: string } {
  const detail: { file?: string; command?: string; description?: string } = {};
  if (!input) return detail;

  switch (name) {
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'MultiEdit': {
      const file = input.file_path;
      if (typeof file === 'string') detail.file = file;
      return detail;
    }
    case 'NotebookEdit': {
      const file = input.notebook_path ?? input.file_path;
      if (typeof file === 'string') detail.file = file;
      return detail;
    }
    case 'Bash': {
      const command = input.command;
      if (typeof command === 'string') detail.command = command;
      return detail;
    }
    case 'Grep':
    case 'Glob': {
      const pattern = input.pattern ?? input.glob;
      if (typeof pattern === 'string') detail.description = pattern;
      return detail;
    }
    case 'ToolSearch': {
      const query = input.query ?? input.q;
      if (typeof query === 'string') detail.description = query;
      return detail;
    }
    case 'WebSearch': {
      const query = input.query ?? input.prompt;
      if (typeof query === 'string') detail.description = query;
      return detail;
    }
    case 'WebFetch': {
      const url = input.url;
      if (typeof url === 'string') detail.description = url;
      return detail;
    }
    case 'Task': {
      const description = input.description;
      if (typeof description === 'string') detail.description = description;
      return detail;
    }
    default: {
      // Tools desconhecidas e MCP (nome com ':') caem no fallback generico, para
      // que toda tool exiba "o que chamou" em vez de so o nome.
      const generic = genericDescription(input);
      if (generic) detail.description = generic;
      return detail;
    }
  }
}
