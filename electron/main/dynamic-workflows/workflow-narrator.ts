/**
 * dynamic-workflows/workflow-narrator.ts (cockpit Inc2)
 *
 * Narrador IA OPCIONAL do cockpit. NAO e um node do grafo: em MARCOS do run
 * (node-started / node-completed / phase-changed / gate-* / node-failed) o runner
 * monta um DIGEST curto do estado e pede ao seed `dynamic-workflow-narrator`
 * 1-2 frases em PT-BR explicando "o que esta acontecendo / o que esta sendo
 * construido". O resultado e emitido como chunk `kind: 'narrator'` no canal unico
 * `dynamic-workflow:stream` (contrato compartilhado com o renderer).
 *
 * Garantias (additive, best-effort):
 *  - NUNCA derruba o run: toda a logica e try/catch; falha = sem narracao, segue.
 *  - THROTTLE: no maximo 1 narracao a cada NARRATOR_MIN_INTERVAL_MS por run, salvo
 *    marcos "fortes" (gate / falha / entrega) que furam o throttle (forceMarks).
 *  - READ-ONLY: o seed nao tem ferramentas; tudo o que o narrador "sabe" chega no
 *    digest do prompt. O narrador nunca toca filesystem/repo.
 *
 * Containment/ABI: ZERO import de db.ts / better-sqlite3 / electron / SDK no topo.
 * O `narrate` real (que enraiza o `executeAgent`/SDK) entra por INJECAO; producao
 * liga em runner-deps via import dinamico (mesmo padrao do closer turn). Os testes
 * injetam um fake e nunca disparam o SDK.
 */

import { createLogger } from '../logger';
import type {
  DynamicWorkflowEvent,
  DynamicWorkflowStreamChunk,
  DynamicWorkflowMessageInsertInput,
} from './types';

const logger = createLogger('dynamic-workflow-narrator');

/** Seed do narrador (id REAL do catalogo; o runner-deps resolve por agentId). */
export const DYNAMIC_WORKFLOW_NARRATOR_AGENT_ID = 'dynamic-workflow-narrator';

/** Throttle padrao entre narracoes "normais" de um mesmo run (~8s). */
export const NARRATOR_MIN_INTERVAL_MS = 8000;

/**
 * Tipos de evento que VALEM uma narracao (marcos). Outros eventos do motor
 * (autonomy-changed, resume-scheduled, etc) nao disparam o narrador para nao
 * inflar custo. Mantido como Set para lookup O(1).
 */
export const NARRATOR_MARK_EVENT_TYPES: ReadonlySet<string> = new Set<string>([
  'run-started',
  'node-started',
  'node-completed',
  'node-failed',
  'phase-changed',
  'gate-blocked',
  'gate-approved',
  'gate-rejected',
  'run-delivered',
  'run-finished',
  'run-blocked-snapshot',
]);

/**
 * Marcos "fortes" que FURAM o throttle: o humano precisa de contexto na hora
 * (gate aberto, falha, entrega). Subconjunto de NARRATOR_MARK_EVENT_TYPES.
 */
export const NARRATOR_FORCE_EVENT_TYPES: ReadonlySet<string> = new Set<string>([
  'node-failed',
  'gate-blocked',
  'gate-approved',
  'gate-rejected',
  'run-delivered',
  'run-blocked-snapshot',
]);

/** Snapshot minimo do estado que o digest precisa (injetado pelo runner). */
export interface NarratorDigestInput {
  runId: string;
  /** Tipo do evento que disparou o marco (ex: 'node-started'). */
  eventType: string;
  /** Fase atual do run, quando conhecida. */
  phaseId?: string | null;
  /** Node corrente (em execucao ou recem-terminado), quando conhecido. */
  nodeId?: string | null;
  /** Id do agente do node corrente, quando conhecido. */
  agentId?: string | null;
  /** Ultimos eventos do motor (mais recentes por ultimo), para contexto. */
  recentEvents: DynamicWorkflowEvent[];
  /** Trecho recente do stream do node (texto do agente), quando houver. */
  nodeStreamExcerpt?: string | null;
}

/** Resultado da execucao do narrador (so o texto importa para o broadcast). */
export interface NarrateResult {
  text: string;
}

/**
 * Funcao que efetivamente chama o modelo do narrador. Producao liga no
 * `executeAgent` (runtime cloud, PERM read-only) via runner-deps; teste injeta um
 * fake. Recebe o prompt ja montado (digest) e devolve o texto da narracao.
 */
export type NarrateFn = (input: {
  runId: string;
  prompt: string;
  abortSignal: AbortSignal;
}) => Promise<NarrateResult>;

/** Deps do narrador (injetadas pelo runner). */
export interface WorkflowNarratorDeps {
  /** Chamada real ao modelo. Ausente = narrador desligado (no-op total). */
  narrate?: NarrateFn;
  /** Broadcast do chunk pronto no canal unico (mesmo emitIPC do dominio). */
  emit: (channel: string, payload: unknown) => void;
  /**
   * SM-32: persiste a narracao como mensagem no DB (dynamic_workflow_messages).
   * Best-effort: ausente = nao persiste (testes omitem; producao injeta via
   * createDefaultNarratorDeps). Nunca derruba o run (erros sao engolidos pelo
   * try/catch do narrateMark que envolve toda a logica).
   */
  insertMessage?: (input: DynamicWorkflowMessageInsertInput) => unknown;
  /** Relogio (ms epoch) injetavel para o throttle. Default Date.now. */
  now?: () => number;
}

const STREAM_CHANNEL = 'dynamic-workflow:stream';

/** Limite de tamanho do trecho do stream do node embutido no digest. */
const NODE_EXCERPT_MAX = 600;
/** Quantos eventos recentes citamos no digest (curto de proposito). */
const RECENT_EVENTS_IN_DIGEST = 6;

/**
 * Monta o prompt-digest que vai ao narrador. Curto e factual: o seed ja tem as
 * regras de tom/forma; aqui so entregamos o estado. Nenhuma fonte alem do digest.
 */
export function buildNarratorPrompt(input: NarratorDigestInput): string {
  const lines: string[] = [];
  lines.push('Estado atual do workflow (digest do motor):');
  lines.push(`- Marco: ${input.eventType}`);
  if (input.phaseId) lines.push(`- Fase atual: ${input.phaseId}`);
  if (input.nodeId) {
    const agentPart = input.agentId ? ` (agente: ${input.agentId})` : '';
    lines.push(`- Node corrente: ${input.nodeId}${agentPart}`);
  }
  const recent = input.recentEvents.slice(-RECENT_EVENTS_IN_DIGEST);
  if (recent.length > 0) {
    lines.push('- Ultimos eventos (mais antigo -> mais recente):');
    for (const ev of recent) {
      const node = ev.nodeId ? ` node=${ev.nodeId}` : '';
      lines.push(`  - ${ev.type}${node}`);
    }
  }
  if (input.nodeStreamExcerpt && input.nodeStreamExcerpt.trim().length > 0) {
    const excerpt = input.nodeStreamExcerpt.trim().slice(-NODE_EXCERPT_MAX);
    lines.push('- Trecho recente do que o agente do node esta produzindo:');
    lines.push(`  """${excerpt}"""`);
  }
  lines.push('');
  // SM-23: a narracao e um DELTA do MARCO, nao um resumo do projeto. Cada marco
  // gera uma linha NOVA e independente no chat do Maestro; se cada uma re-descrevesse
  // o projeto inteiro ("integracao de IA no VS Code, chat streaming, HITL...") o chat
  // viraria o mesmo paragrafo repetido a cada marco. Aqui pedimos SO o que mudou
  // NESTE marco, em UMA frase curta, sem reapresentar o objetivo do workflow.
  lines.push(
    'Escreva UMA frase curta em PT-BR dizendo SO o que mudou NESTE marco (o passo que acabou de acontecer). NAO redescreva o projeto inteiro nem repita o objetivo do workflow: o humano ja sabe o que esta sendo construido. Foque no delta deste marco. Devolva apenas a frase.',
  );
  return lines.join('\n');
}

/**
 * Engine do narrador: decide (throttle + marco), monta o digest, chama o modelo e
 * faz broadcast do chunk `kind: 'narrator'`. RAM-only o ultimo timestamp por run.
 *
 * Idempotente sobre eventos irrelevantes: tipo fora de NARRATOR_MARK_EVENT_TYPES =
 * no-op silencioso. Sem `deps.narrate` = no-op (narrador desligado).
 */
export class WorkflowNarrator {
  private readonly deps: WorkflowNarratorDeps;
  private readonly now: () => number;
  /** Ultimo instante (ms) em que narramos por run, para o throttle. */
  private readonly lastNarrationAt = new Map<string, number>();

  constructor(deps: WorkflowNarratorDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /** Narrador efetivamente ligado? (tem funcao de modelo). */
  get enabled(): boolean {
    return typeof this.deps.narrate === 'function';
  }

  /**
   * Decide se um evento merece narracao AGORA (marco conhecido + throttle, salvo
   * marcos fortes que furam). PURO: nao muta nada (o consumo do throttle e em
   * `narrate`, apos a decisao positiva). Exportado para teste direto.
   */
  shouldNarrate(runId: string, eventType: string): boolean {
    if (!this.enabled) return false;
    if (!NARRATOR_MARK_EVENT_TYPES.has(eventType)) return false;
    if (NARRATOR_FORCE_EVENT_TYPES.has(eventType)) return true;
    const last = this.lastNarrationAt.get(runId);
    if (last === undefined) return true;
    return this.now() - last >= NARRATOR_MIN_INTERVAL_MS;
  }

  /**
   * Tenta narrar um marco. Best-effort TOTAL: qualquer erro e logado e engolido
   * (nunca propaga; nunca derruba o run). Quando narra, consome o throttle do run
   * e faz broadcast do chunk. `abortSignal` permite o runner cancelar a narracao
   * junto com o run (ex: abort). Retorna void: o chamador NUNCA depende disto.
   */
  async narrateMark(input: NarratorDigestInput, abortSignal: AbortSignal): Promise<void> {
    try {
      if (!this.shouldNarrate(input.runId, input.eventType)) return;
      const narrate = this.deps.narrate;
      if (!narrate) return;
      // Consome o throttle ANTES da chamada (evita rajada concorrente de marcos
      // disparando varias narracoes em paralelo enquanto a 1a ainda nao voltou).
      this.lastNarrationAt.set(input.runId, this.now());
      const prompt = buildNarratorPrompt(input);
      const result = await narrate({ runId: input.runId, prompt, abortSignal });
      const text = (result?.text ?? '').trim();
      if (text.length === 0) return;
      const chunk: DynamicWorkflowStreamChunk = {
        kind: 'narrator',
        runId: input.runId,
        type: 'text',
        content: text,
        // SM-23: a narracao de MARCO e uma ENTRADA COMPLETA e autonoma (uma frase, um
        // marco). `final: true` faz o renderer sela-la na propria bolha em vez de
        // concatenar marcos consecutivos no mesmo "muro". O streaming do chat do
        // Maestro NAO seta isto (seus deltas crescem a mesma bolha, SM-18).
        final: true,
      };
      this.deps.emit(STREAM_CHANNEL, chunk);
      // SM-32 (a): persiste a narracao no DB APOS o emit (best-effort: falha nao
      // derruba o run; o try/catch externo ja envolve tudo). `insertMessage` e
      // ausente em testes (injetam so emit/narrate fake) e opcional em producao
      // ate o wiring em createDefaultNarratorDeps estar ativo. role 'assistant' +
      // source 'workflow-orchestrator-agent' + kind 'narrator' para que a
      // re-hidratacao filtre exatamente estas mensagens (deriveMaestroThreadFromMessages).
      if (this.deps.insertMessage) {
        this.deps.insertMessage({
          runId: input.runId,
          nodeId: input.nodeId ?? null,
          role: 'assistant',
          source: 'workflow-orchestrator-agent',
          kind: 'narrator',
          content: text,
        });
      }
    } catch (err) {
      logger.warn(
        { err, runId: input.runId, eventType: input.eventType },
        'narracao falhou (ignorada; run segue sem narrar)',
      );
    }
  }

  /** Limpa o estado de throttle de um run (ao concluir/abortar). Best-effort. */
  forget(runId: string): void {
    this.lastNarrationAt.delete(runId);
  }
}
