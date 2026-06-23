/**
 * dynamic-workflows/workflow-cost.ts
 *
 * Custo, budget e normalizacao de `costStatus` (SPEC-010, S06; secao 9, AC-7).
 *
 * Tres responsabilidades, todas modulo puro/folha:
 *  1. ESTIMATIVA de custo de um node antes de rodar (a partir da config do
 *     agente quando da; auditavel e comparavel com o real, nao perfeita - 9);
 *  2. NORMALIZACAO obrigatoria do trio cost_status/token_status/cost_unknown_reason
 *     que o adapter (S08) persiste por attempt em `dynamic_workflow_node_runs`. O
 *     workflow NAO confia cru no retorno dos executors (9):
 *       - runtimes de API (cloud/zai/minimax-tp/codex/external): se o executor
 *         NAO setou costStatus E (tokens>0 E hasKnownPricing(model)==false), o
 *         node run vira `costStatus:'unknown'` + `costUnknownReason:'unknown-pricing'`.
 *         costUsd=0 com tokens reportados nunca vira "known" sem pricing;
 *       - runtime `local` (Ollama/LM Studio): costStatus:'known' com costUsd=0
 *         POR DEFINICAO (inferencia local custa zero, nao "desconhecido"). A
 *         regra de unknown NAO se aplica a local;
 *       - em todos os casos, o trio que o executor JA mandou e preservado como
 *         veio; a normalizacao so preenche o que o executor OMITIU.
 *  3. AGREGACAO por run/fase e BUDGET restante para o ctx do script (7.3: o
 *     script escala fan-out conforme `budget.remaining()`).
 *
 * `calculateCost`/`hasKnownPricing` (pricing.ts) sao consumo de seam ESTAVEL por
 * leitura (pricing.ts nao e zona protegida). Para manter o modulo testavel sem o
 * wiring do main, eles entram por injecao com DEFAULT para as funcoes reais
 * (PricingHelpers). Nenhum import de db.ts/electron; agregacao recebe os totais
 * por injecao (a CRUD da S01 ja agrega no SQL; aqui ficam os derivados puros).
 */

import { calculateCost, hasKnownPricing } from '../pricing';
import type { DynamicWorkflowRunCostAggregate } from './types';

/** Runtimes do universo de node (espelha AgentConfig['runtime'], types/index 384). */
export type DynamicWorkflowNodeRuntime =
  | 'cloud'
  | 'local'
  | 'external'
  | 'codex'
  | 'kimi'
  | 'zai'
  | 'minimax-tp';

/** Runtimes de API: a regra de unknown-pricing se aplica a estes (secao 9). */
const API_RUNTIMES: ReadonlySet<DynamicWorkflowNodeRuntime> = new Set([
  'cloud',
  'zai',
  'minimax-tp',
  'codex',
  // kimi e CLI-owned mas com pricing conhecido (kimi-k2.7-code / PAYG-equivalent
  // da assinatura): entra na regra de unknown-pricing como os demais runtimes de API.
  'kimi',
  'external',
]);

/** Helpers de pricing injetaveis (default: as funcoes reais de pricing.ts). */
export interface PricingHelpers {
  calculateCost: typeof calculateCost;
  hasKnownPricing: typeof hasKnownPricing;
}

const DEFAULT_PRICING: PricingHelpers = { calculateCost, hasKnownPricing };

// ---------------------------------------------------------------------------
// Normalizacao do trio de custo (secao 9 / AC-7)
// ---------------------------------------------------------------------------

/** O que o executor reportou para uma attempt (cru, antes da normalizacao). */
export interface RawCostReport {
  runtime: DynamicWorkflowNodeRuntime;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** Custo cru do executor (quando ele calcula). undefined = o adapter calcula. */
  costUsd?: number;
  /** Trio que o executor JA setou (preservado como veio); undefined = omitido. */
  costStatus?: string;
  tokenStatus?: string;
  costUnknownReason?: string;
  /**
   * SM-16: contadores de atividade da attempt reportados pelo executor (chamadas
   * de API e usos de tool). Aditivos: backends que nao os reportam deixam
   * undefined -> normalizam para 0. Nao afetam o custo; servem para popular
   * `node_run.api_requests`/`tool_uses` (a tela mostrava sempre 0).
   */
  apiRequests?: number;
  toolUses?: number;
}

/** Trio normalizado + custo final, pronto para persistir em node_runs. */
export interface NormalizedCost {
  costUsd: number;
  costStatus: string;
  tokenStatus: string | null;
  costUnknownReason: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /**
   * SM-16: contadores de atividade da attempt (sempre numericos apos normalizar;
   * 0 quando o executor nao reportou). Persistidos em node_run.api_requests/
   * tool_uses para o cockpit nao mostrar 0 eterno.
   */
  apiRequests: number;
  toolUses: number;
}

function totalTokens(r: RawCostReport): number {
  return (
    (r.inputTokens ?? 0) +
    (r.outputTokens ?? 0) +
    (r.cacheReadTokens ?? 0) +
    (r.cacheCreationTokens ?? 0)
  );
}

/**
 * Normaliza o custo de UMA attempt conforme a secao 9. Determinista e puro.
 *
 * Preserva o trio que o executor mandou; so preenche o que ele OMITIU. Calcula
 * costUsd quando o executor nao deu um (via pricing real, com fallback ZERO para
 * modelo nao-Claude desconhecido - e exatamente esse zero silencioso que a regra
 * de unknown captura para runtimes de API).
 */
export function normalizeCost(
  report: RawCostReport,
  pricing: PricingHelpers = DEFAULT_PRICING,
): NormalizedCost {
  const inputTokens = report.inputTokens ?? 0;
  const outputTokens = report.outputTokens ?? 0;
  const cacheReadTokens = report.cacheReadTokens ?? 0;
  const cacheCreationTokens = report.cacheCreationTokens ?? 0;
  // SM-16: contadores de atividade (0 quando o executor nao reportou).
  const apiRequests = report.apiRequests ?? 0;
  const toolUses = report.toolUses ?? 0;

  // Runtime local: known + $0 POR DEFINICAO. A regra de unknown NAO se aplica.
  if (report.runtime === 'local') {
    return {
      costUsd: 0,
      // Trio preservado quando o executor mandou; senao o default 'known'.
      costStatus: report.costStatus ?? 'known',
      tokenStatus: report.tokenStatus ?? null,
      costUnknownReason: report.costUnknownReason ?? null,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      apiRequests,
      toolUses,
    };
  }

  // Custo: usa o do executor quando presente; senao calcula via pricing real
  // (fallback zero p/ modelo nao-Claude desconhecido vive dentro de calculateCost).
  const costUsd =
    report.costUsd !== undefined
      ? report.costUsd
      : pricing.calculateCost(
          report.model,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreationTokens,
        );

  // Trio do executor preservado como veio (so preenche o omitido).
  let costStatus = report.costStatus;
  let costUnknownReason = report.costUnknownReason ?? null;
  const tokenStatus = report.tokenStatus ?? null;

  // Regra de unknown-pricing: SO para runtimes de API, SO quando o executor
  // OMITIU costStatus, ha tokens reportados e o pricing do modelo e desconhecido.
  if (
    costStatus === undefined &&
    API_RUNTIMES.has(report.runtime) &&
    totalTokens(report) > 0 &&
    !pricing.hasKnownPricing(report.model)
  ) {
    costStatus = 'unknown';
    costUnknownReason = costUnknownReason ?? 'unknown-pricing';
  }

  return {
    costUsd,
    // Default 'known' quando nada disparou unknown e o executor nada disse.
    costStatus: costStatus ?? 'known',
    tokenStatus,
    costUnknownReason,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    apiRequests,
    toolUses,
  };
}

// ---------------------------------------------------------------------------
// Estimativa de custo de node (secao 9: auditavel, comparavel com o real)
// ---------------------------------------------------------------------------

/** Entrada minima para estimar o custo de um node a partir da config do agente. */
export interface NodeCostEstimateInput {
  runtime: DynamicWorkflowNodeRuntime;
  model: string;
  /** Heuristica grosseira de tokens esperados (do builder/manifest, opcional). */
  expectedInputTokens?: number;
  expectedOutputTokens?: number;
}

export interface NodeCostEstimate {
  estimatedUsd: number;
  /** True quando o pricing do modelo e desconhecido (custo nao confiavel). */
  unknownPricing: boolean;
}

/**
 * Estima o custo de um node. Para `local`, sempre 0 com pricing conhecido. Para
 * runtimes de API com pricing desconhecido, marca `unknownPricing` (entra em
 * `estimate.unknownCostNodes` do manifest 6.3).
 */
export function estimateNodeCost(
  input: NodeCostEstimateInput,
  pricing: PricingHelpers = DEFAULT_PRICING,
): NodeCostEstimate {
  if (input.runtime === 'local') {
    return { estimatedUsd: 0, unknownPricing: false };
  }
  const known = pricing.hasKnownPricing(input.model);
  const estimatedUsd = known
    ? pricing.calculateCost(
        input.model,
        input.expectedInputTokens ?? 0,
        input.expectedOutputTokens ?? 0,
      )
    : 0;
  return { estimatedUsd, unknownPricing: !known };
}

// ---------------------------------------------------------------------------
// Budget restante para o ctx do script (7.3)
// ---------------------------------------------------------------------------

export interface WorkflowBudgetView {
  total: number;
  spent: number;
  remaining: number;
  /** True quando o gasto ja atingiu/ultrapassou o teto (bloqueio de budget, 9). */
  exceeded: boolean;
}

/**
 * Calcula a visao de budget a partir do teto total e do gasto real agregado. O
 * runner (S11) injeta esta visao no `budget` do ctx; aqui fica so a aritmetica
 * pura (remaining nunca negativo na exposicao; `exceeded` sinaliza o estouro).
 */
export function computeBudgetView(
  totalUsd: number,
  spentUsd: number,
): WorkflowBudgetView {
  const total = Math.max(0, totalUsd);
  const spent = Math.max(0, spentUsd);
  const remaining = Math.max(0, total - spent);
  return { total, spent, remaining, exceeded: spent >= total && total > 0 };
}

// ---------------------------------------------------------------------------
// Agregacao por run/fase (derivados puros sobre os totais ja somados na CRUD)
// ---------------------------------------------------------------------------

/** Linha minima de node_run para agregacao em memoria (subset de 12.1). */
export interface NodeRunCostRow {
  phaseId: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  durationMs: number;
  costStatus: string | null;
}

/**
 * Agrega custo/tokens/duracao de um conjunto de attempts num resumo de run. A
 * CRUD da S01 ja faz a mesma soma no SQL (`getDynamicWorkflowRunCostAggregate`);
 * esta versao em memoria existe para o runner agregar resultados ainda nao
 * persistidos e para teste puro (sem DB).
 */
export function aggregateRunCost(
  runId: string,
  rows: NodeRunCostRow[],
): DynamicWorkflowRunCostAggregate {
  const acc: DynamicWorkflowRunCostAggregate = {
    runId,
    totalCostUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalDurationMs: 0,
    nodeRunCount: rows.length,
    unknownCostNodeRuns: 0,
  };
  for (const row of rows) {
    acc.totalCostUsd += row.costUsd;
    acc.inputTokens += row.inputTokens;
    acc.outputTokens += row.outputTokens;
    acc.cacheReadTokens += row.cacheReadTokens;
    acc.cacheCreationTokens += row.cacheCreationTokens;
    acc.totalDurationMs += row.durationMs;
    if (row.costStatus === 'unknown') acc.unknownCostNodeRuns += 1;
  }
  // Arredonda o total para 6 casas (mesma escala de calculateCost).
  acc.totalCostUsd = Math.round(acc.totalCostUsd * 1_000_000) / 1_000_000;
  return acc;
}

/** Custo agregado por fase (footer de metricas 13.5; derivado puro). */
export function aggregatePhaseCost(
  rows: NodeRunCostRow[],
): Map<string, { costUsd: number; durationMs: number; nodeRunCount: number }> {
  const byPhase = new Map<
    string,
    { costUsd: number; durationMs: number; nodeRunCount: number }
  >();
  for (const row of rows) {
    const cur = byPhase.get(row.phaseId) ?? {
      costUsd: 0,
      durationMs: 0,
      nodeRunCount: 0,
    };
    cur.costUsd = Math.round((cur.costUsd + row.costUsd) * 1_000_000) / 1_000_000;
    cur.durationMs += row.durationMs;
    cur.nodeRunCount += 1;
    byPhase.set(row.phaseId, cur);
  }
  return byPhase;
}
