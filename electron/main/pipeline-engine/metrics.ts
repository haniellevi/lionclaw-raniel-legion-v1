/**
 * pipeline-engine/metrics.ts
 *
 * Sub-fase 8C.2 (SPEC v3 §4.9, "higiene"): centraliza os helpers de metrica de
 * fase do pipeline num modulo dedicado. Movimento MECANICO, zero comportamento
 * novo: os corpos vieram VERBATIM dos metodos privados homonimos de
 * `PipelineEngine` (index.ts), reparametrizados de `this.X` para funcoes livres.
 *
 * A classe mantem os metodos como DELEGADORES finos (expostos via
 * `PipelineEngineContext` e bind tardio): `flushAccumulatedMetrics` e espiado
 * pela caracterizacao de lifecycle / dev-v2-phase12-gate, e
 * `collectMetrics`/`accumulateMetrics`/`createEmptyMetrics`/`mergeMetrics` chegam
 * aos handlers/* via `ctx`. Aqui so o CORPO mora.
 *
 * INVARIANTES PRESERVADAS
 *  - D6 (INEGOCIAVEL): NENHUM `calculateCost`. O custo vem sempre de
 *    `result.metrics.costUsd` (ja calculado no agent-runtime). Este modulo apenas
 *    soma/persiste/emite.
 *  - INV-1 / R2: o canal e o SHAPE de `pipeline:metrics` permanecem IDENTICOS.
 *    Os dois sitios que emitem (`collectMetrics` single-shot e `accumulateMetrics`
 *    incremental) preservam o payload byte-a-byte.
 *  - INV-13 (SQL so em db.ts): a unica via de persistencia continua sendo
 *    `savePipelinePhaseMetrics` (db.ts). Nenhuma SQL nova aqui.
 *  - SPEC-005 / SPEC-006: o merge-sem-clobber de metadata (provider, costStatus,
 *    tokenStatus, costUnknownReason, costEstimationKind) e a contagem
 *    `unknownCostCount` / `unknownRoundCount` (pior sinal entre rounds) ficam
 *    IDENTICOS aos corpos inline.
 */

import { emitIPC } from '../pipeline-shared/ipc-emitter';
import { savePipelinePhaseMetrics } from '../db';
import { getPhaseName, PHASE_NAMES } from './registry';
import type { AgentConfig } from '../../../src/types';

/**
 * Subconjunto de `SpawnAgentResult` (index.ts) que os helpers de metrica tocam.
 * Copia estrutural deliberada (mesmo padrao de `stream.ts`/`handlers/context.ts`),
 * para que `metrics.ts` nao importe tipos de index.ts (evita ciclo) e cada
 * call-site existente compile sem mudanca de shape.
 */
export interface MetricsSpawnResult {
  metrics: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    toolUses: number;
    apiRequests: number;
    costUsd: number;
    durationMs: number;
    // SPEC-005: campos opcionais de status de custo/token.
    costStatus?: 'known' | 'unknown';
    tokenStatus?: 'reported' | 'not_reported';
    costUnknownReason?: 'unknown-pricing' | 'no-usage-reported';
  };
  model: string;
  runtime: AgentConfig['runtime'];
  provider: string;
  // SPEC-006: costEstimationKind runtime-specific (MiniMax TokenPlan etc).
  metadata?: {
    costEstimationKind?: 'subscription-equivalent-payg';
  };
}

/**
 * Valor do mapa `PhaseState.phaseMetricAccum`. As somas reutilizam o shape de
 * `metrics`; os campos extras (model/runtime/provider/costEstimationKind +
 * `unknownRoundCount`) carregam identidade do provider e a contagem de rounds
 * com custo desconhecido para o save (SPEC-006 P1).
 */
export type AccumulatedMetrics = MetricsSpawnResult['metrics'] & {
  model: string;
  runtime: AgentConfig['runtime'];
  provider?: string;
  costEstimationKind?: 'subscription-equivalent-payg';
  unknownRoundCount: number;
};

/**
 * Estado por-projeto que `accumulateMetrics`/`flushAccumulatedMetrics` tocam.
 * `PhaseState` (index.ts) e um width-superset; index.ts repassa o `state` real
 * (mesmo padrao do ctx). Mantido minimo deliberadamente.
 */
export interface MetricsPhaseState {
  projectId: string;
  phaseMetricAccum: Map<number, AccumulatedMetrics>;
}

/** Accumulator zerado para uma fase nova. */
export function createEmptyMetrics(): MetricsSpawnResult['metrics'] {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    toolUses: 0,
    apiRequests: 0,
    costUsd: 0,
    durationMs: 0,
  };
}

/**
 * Soma um round dentro de `accum` (in place). SPEC-006 P1: propaga o PIOR sinal
 * de status entre rounds — se algum marcou `unknown`/`not_reported`, a fase
 * agregada herda (conservador).
 */
export function mergeMetrics(
  accum: MetricsSpawnResult['metrics'],
  result: MetricsSpawnResult['metrics'],
): void {
  accum.inputTokens += result.inputTokens;
  accum.outputTokens += result.outputTokens;
  accum.cacheReadTokens += result.cacheReadTokens;
  accum.cacheCreationTokens += result.cacheCreationTokens;
  accum.toolUses += result.toolUses;
  accum.apiRequests += result.apiRequests;
  accum.costUsd += result.costUsd;
  accum.durationMs += result.durationMs;
  // SPEC-006 P1: propagar pior sinal de status entre rounds.
  // Se algum round marcou 'unknown'/'not_reported', a fase agregada herda.
  if (result.costStatus === 'unknown') {
    accum.costStatus = 'unknown';
    if (result.costUnknownReason !== undefined) {
      accum.costUnknownReason = result.costUnknownReason;
    }
  }
  if (result.tokenStatus === 'not_reported') {
    accum.tokenStatus = 'not_reported';
  }
}

/**
 * Acumula um round na fase, atualiza identidade do provider/costEstimationKind e
 * a contagem `unknownRoundCount`, e emite `pipeline:metrics` incremental.
 * D6: nenhum calculateCost; soma `result.metrics`.
 */
export function accumulateMetrics(
  state: MetricsPhaseState,
  phaseNumber: number,
  result: MetricsSpawnResult,
): void {
  let accum = state.phaseMetricAccum.get(phaseNumber);
  if (!accum) {
    accum = {
      ...createEmptyMetrics(),
      model: result.model,
      runtime: result.runtime,
      unknownRoundCount: 0,
    };
    state.phaseMetricAccum.set(phaseNumber, accum);
  }
  mergeMetrics(accum, result.metrics);
  accum.model = result.model;
  accum.runtime = result.runtime;
  // SPEC-006 P1: carregar provider + costEstimationKind do result mais recente.
  // Em fases MiniMax TP, todos os rounds tem mesmo valor; carregar do ultimo
  // garante que o flush propaga o sinal correto.
  if (result.provider !== undefined && result.provider.length > 0) {
    accum.provider = result.provider;
  }
  if (result.metadata?.costEstimationKind !== undefined) {
    accum.costEstimationKind = result.metadata.costEstimationKind;
  }
  if (result.metrics.costStatus === 'unknown') {
    accum.unknownRoundCount += 1;
  }

  // Emit incremental metrics IPC
  emitIPC('pipeline:metrics', {
    projectId: state.projectId,
    phaseNumber,
    metrics: { ...accum },
    model: result.model,
    runtime: result.runtime,
  });
}

/**
 * Persiste o accumulator da fase em `pipeline_phase_metrics` (via
 * savePipelinePhaseMetrics, INV-13) e limpa o accumulator. SPEC-006 P1: propaga
 * metadata (provider, costEstimationKind, costStatus, tokenStatus,
 * costUnknownReason) + `unknownCostCount` para o save. No-op se nao ha
 * accumulator para a fase.
 */
export function flushAccumulatedMetrics(
  projectId: string,
  phaseNumber: number,
  agentId: string,
  state: MetricsPhaseState,
  status: 'completed' | 'failed',
  projectCtx?: { pipelineType?: string },
): void {
  const accum = state.phaseMetricAccum.get(phaseNumber);
  if (!accum) return;

  const phaseName = (projectCtx ? getPhaseName(phaseNumber, projectCtx) : PHASE_NAMES[phaseNumber]) ?? `Phase ${phaseNumber}`;

  // SPEC-006 P1: propagar metadata (provider, costEstimationKind, costStatus,
  // tokenStatus, costUnknownReason) + unknownCostCount para o save. Sem isso,
  // fases conversacionais com follow-ups (~20 callsites) perdem o sinal PAYG
  // e a contagem de rounds com custo desconhecido.
  const metadataFields: Record<string, unknown> = {};
  if (accum.provider !== undefined) {
    metadataFields.provider = accum.provider;
  }
  if (accum.tokenStatus !== undefined) {
    metadataFields.tokenStatus = accum.tokenStatus;
  }
  if (accum.costStatus !== undefined) {
    metadataFields.costStatus = accum.costStatus;
  }
  if (accum.costUnknownReason !== undefined) {
    metadataFields.costUnknownReason = accum.costUnknownReason;
  }
  if (accum.costEstimationKind !== undefined) {
    metadataFields.costEstimationKind = accum.costEstimationKind;
  }

  savePipelinePhaseMetrics({
    projectId,
    phaseNumber,
    phaseName,
    agentId,
    status,
    inputTokens: accum.inputTokens,
    outputTokens: accum.outputTokens,
    cacheReadTokens: accum.cacheReadTokens,
    cacheCreationTokens: accum.cacheCreationTokens,
    costUsd: accum.costUsd,
    durationMs: accum.durationMs,
    toolUses: accum.toolUses,
    apiRequests: accum.apiRequests,
    model: accum.model,
    runtime: accum.runtime,
    completedAt: new Date().toISOString(),
    metadata: Object.keys(metadataFields).length > 0 ? metadataFields : undefined,
    unknownCostCount: accum.unknownRoundCount > 0 ? accum.unknownRoundCount : 0,
  });

  state.phaseMetricAccum.delete(phaseNumber);
}

/**
 * Persiste a metrica de UM run finalizado (fases auto single-shot) e emite
 * `pipeline:metrics`. D6: nenhum calculateCost; usa `result.metrics.costUsd`.
 * SPEC-005/006: metadata (provider + status + costEstimationKind) e mesclada por
 * savePipelinePhaseMetrics sem clobber; `unknownCostCount` = 1 quando o round
 * marcou custo desconhecido.
 */
export function collectMetrics(
  projectId: string,
  phaseNumber: number,
  agentId: string,
  result: MetricsSpawnResult,
  status: 'completed' | 'failed',
  projectCtx?: { pipelineType?: string },
): void {
  const phaseNameStr = (projectCtx ? getPhaseName(phaseNumber, projectCtx) : PHASE_NAMES[phaseNumber]) ?? `Phase ${phaseNumber}`;

  // SPEC-005 §11 + Sprint 2.2.6: build metadata with provider + cost/token status fields.
  // savePipelinePhaseMetrics merges this with any pre-existing metadata (no clobber).
  const metadataFields: Record<string, unknown> = {
    provider: result.provider,
  };
  if (result.metrics.tokenStatus !== undefined) {
    metadataFields.tokenStatus = result.metrics.tokenStatus;
  }
  if (result.metrics.costStatus !== undefined) {
    metadataFields.costStatus = result.metrics.costStatus;
  }
  if (result.metrics.costUnknownReason !== undefined) {
    metadataFields.costUnknownReason = result.metrics.costUnknownReason;
  }
  // SPEC-006 Sprint 2: propagar costEstimationKind para fases nao-agregadas.
  // Sem isso, fases conversacionais MiniMax TP (Discovery, PRD, Tech, etc)
  // gravam metadata.provider mas perdem o rotulo 'subscription-equivalent-payg',
  // e a UI nao distingue se aquela fase e PAYG ou nao (bug silencioso).
  if (result.metadata?.costEstimationKind !== undefined) {
    metadataFields.costEstimationKind = result.metadata.costEstimationKind;
  }

  savePipelinePhaseMetrics({
    projectId,
    phaseNumber,
    phaseName: phaseNameStr,
    agentId,
    status,
    inputTokens: result.metrics.inputTokens,
    outputTokens: result.metrics.outputTokens,
    cacheReadTokens: result.metrics.cacheReadTokens,
    cacheCreationTokens: result.metrics.cacheCreationTokens,
    costUsd: result.metrics.costUsd,
    durationMs: result.metrics.durationMs,
    toolUses: result.metrics.toolUses,
    apiRequests: result.metrics.apiRequests,
    model: result.model,
    runtime: result.runtime,
    completedAt: new Date().toISOString(),
    metadata: metadataFields,
    unknownCostCount: result.metrics.costStatus === 'unknown' ? 1 : 0,
  });

  emitIPC('pipeline:metrics', {
    projectId,
    phaseNumber,
    metrics: result.metrics,
    model: result.model,
    runtime: result.runtime,
  });
}
