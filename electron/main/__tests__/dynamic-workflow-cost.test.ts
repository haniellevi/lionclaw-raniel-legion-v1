/**
 * Testes da normalizacao de custo e budget (SPEC-010, S06, workflow-cost.ts).
 *
 * ABI-safe: importa SO o modulo de servico. Os helpers de pricing sao injetados
 * (fakes deterministicos) para exercer cada ramo da regra da secao 9 sem
 * depender da tabela real de pricing.ts.
 */

import { describe, it, expect } from 'vitest';
import {
  normalizeCost,
  estimateNodeCost,
  computeBudgetView,
  aggregateRunCost,
  aggregatePhaseCost,
  type PricingHelpers,
  type RawCostReport,
  type NodeRunCostRow,
} from '../dynamic-workflows/workflow-cost';

/** Pricing fake: 'glm' e desconhecido; 'opus'/'sonnet' conhecidos a $X. */
const fakePricing: PricingHelpers = {
  hasKnownPricing: (model) => {
    const m = model.toLowerCase();
    return m.includes('opus') || m.includes('sonnet') || m.includes('claude');
  },
  calculateCost: (model, input, output) => {
    const m = model.toLowerCase();
    if (m.includes('opus') || m.includes('sonnet') || m.includes('claude')) {
      // $1/M input, $2/M output (numeros simples e deterministicos).
      return (input / 1_000_000) * 1 + (output / 1_000_000) * 2;
    }
    // Modelo desconhecido: fallback ZERO (espelha o fallback real de calculateCost).
    return 0;
  },
};

describe('workflow-cost: normalizeCost (secao 9 / AC-7)', () => {
  it('runtime local: known + $0 POR DEFINICAO, regra de unknown NAO se aplica', () => {
    const report: RawCostReport = {
      runtime: 'local',
      model: 'llama3-modelo-qualquer',
      inputTokens: 5000,
      outputTokens: 1000,
    };
    const out = normalizeCost(report, fakePricing);
    expect(out.costUsd).toBe(0);
    expect(out.costStatus).toBe('known');
    expect(out.costUnknownReason).toBeNull();
  });

  it('runtime local preserva o trio que o executor mandou', () => {
    const out = normalizeCost(
      {
        runtime: 'local',
        model: 'llama3',
        inputTokens: 10,
        costStatus: 'known',
        tokenStatus: 'exact',
      },
      fakePricing,
    );
    expect(out.tokenStatus).toBe('exact');
  });

  it('SM-16: carrega apiRequests/toolUses do executor (API e local)', () => {
    const api = normalizeCost(
      {
        runtime: 'cloud',
        model: 'claude-opus-4',
        inputTokens: 1000,
        outputTokens: 500,
        apiRequests: 3,
        toolUses: 7,
      },
      fakePricing,
    );
    expect(api.apiRequests).toBe(3);
    expect(api.toolUses).toBe(7);

    const local = normalizeCost(
      { runtime: 'local', model: 'llama3', apiRequests: 2, toolUses: 4 },
      fakePricing,
    );
    expect(local.apiRequests).toBe(2);
    expect(local.toolUses).toBe(4);
  });

  it('SM-16: apiRequests/toolUses omitidos normalizam para 0 (aditivo)', () => {
    const out = normalizeCost(
      { runtime: 'cloud', model: 'claude-opus-4', inputTokens: 1, outputTokens: 1 },
      fakePricing,
    );
    expect(out.apiRequests).toBe(0);
    expect(out.toolUses).toBe(0);
  });

  it('API runtime + pricing DESCONHECIDO + tokens>0 + executor omitiu -> unknown/unknown-pricing', () => {
    const report: RawCostReport = {
      runtime: 'zai',
      model: 'glm-4.6',
      inputTokens: 3000,
      outputTokens: 500,
      // costStatus OMITIDO de proposito; costUsd OMITIDO (adapter calcula -> 0).
    };
    const out = normalizeCost(report, fakePricing);
    // costUsd=0 com tokens reportados NUNCA vira "known" sem pricing.
    expect(out.costUsd).toBe(0);
    expect(out.costStatus).toBe('unknown');
    expect(out.costUnknownReason).toBe('unknown-pricing');
  });

  it('API runtime + pricing CONHECIDO -> known com custo calculado', () => {
    const out = normalizeCost(
      { runtime: 'cloud', model: 'claude-opus-4', inputTokens: 1_000_000, outputTokens: 1_000_000 },
      fakePricing,
    );
    expect(out.costStatus).toBe('known');
    // 1/M*1 + 1/M*2 = 3.
    expect(out.costUsd).toBe(3);
    expect(out.costUnknownReason).toBeNull();
  });

  it('API runtime sem tokens (tokens=0) NAO vira unknown (sem uso reportado)', () => {
    const out = normalizeCost(
      { runtime: 'external', model: 'desconhecido-x', inputTokens: 0, outputTokens: 0 },
      fakePricing,
    );
    expect(out.costStatus).toBe('known');
    expect(out.costUnknownReason).toBeNull();
  });

  it('preserva o trio que o executor JA setou (normalizacao so preenche o omitido)', () => {
    // Executor de API ja marcou unknown com razao propria: respeitado como veio.
    const out = normalizeCost(
      {
        runtime: 'codex',
        model: 'gpt-x',
        inputTokens: 1000,
        costStatus: 'unknown',
        costUnknownReason: 'provider-not-reporting',
        tokenStatus: 'estimated',
      },
      fakePricing,
    );
    expect(out.costStatus).toBe('unknown');
    expect(out.costUnknownReason).toBe('provider-not-reporting');
    expect(out.tokenStatus).toBe('estimated');
  });

  it('usa o costUsd do executor quando presente (nao recalcula)', () => {
    const out = normalizeCost(
      {
        runtime: 'cloud',
        model: 'claude-sonnet',
        inputTokens: 1_000_000,
        outputTokens: 0,
        costUsd: 99.5,
      },
      fakePricing,
    );
    expect(out.costUsd).toBe(99.5);
  });
});

describe('workflow-cost: estimateNodeCost', () => {
  it('local sempre 0 com pricing conhecido', () => {
    const est = estimateNodeCost({ runtime: 'local', model: 'llama3' }, fakePricing);
    expect(est).toEqual({ estimatedUsd: 0, unknownPricing: false });
  });

  it('API com pricing desconhecido marca unknownPricing', () => {
    const est = estimateNodeCost(
      { runtime: 'zai', model: 'glm', expectedInputTokens: 1000 },
      fakePricing,
    );
    expect(est.unknownPricing).toBe(true);
    expect(est.estimatedUsd).toBe(0);
  });

  it('API com pricing conhecido estima a partir dos tokens esperados', () => {
    const est = estimateNodeCost(
      {
        runtime: 'cloud',
        model: 'claude-opus',
        expectedInputTokens: 2_000_000,
        expectedOutputTokens: 1_000_000,
      },
      fakePricing,
    );
    expect(est.unknownPricing).toBe(false);
    // 2/M*1 + 1/M*2 = 4.
    expect(est.estimatedUsd).toBe(4);
  });
});

describe('workflow-cost: computeBudgetView (7.3)', () => {
  it('remaining = total - spent, nunca negativo', () => {
    expect(computeBudgetView(10, 3)).toEqual({ total: 10, spent: 3, remaining: 7, exceeded: false });
    expect(computeBudgetView(10, 15)).toEqual({ total: 10, spent: 15, remaining: 0, exceeded: true });
  });

  it('exceeded quando spent >= total (e total > 0)', () => {
    expect(computeBudgetView(10, 10).exceeded).toBe(true);
    expect(computeBudgetView(0, 0).exceeded).toBe(false);
  });

  it('clampa valores negativos de entrada', () => {
    const view = computeBudgetView(-5, -2);
    expect(view.total).toBe(0);
    expect(view.spent).toBe(0);
    expect(view.remaining).toBe(0);
  });
});

describe('workflow-cost: agregacao (13.5)', () => {
  const rows: NodeRunCostRow[] = [
    { phaseId: 'p1', costUsd: 1.5, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheCreationTokens: 0, durationMs: 1000, costStatus: 'known' },
    { phaseId: 'p1', costUsd: 0, inputTokens: 200, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, durationMs: 500, costStatus: 'unknown' },
    { phaseId: 'p2', costUsd: 2.25, inputTokens: 0, outputTokens: 80, cacheReadTokens: 10, cacheCreationTokens: 5, durationMs: 2000, costStatus: 'known' },
  ];

  it('aggregateRunCost soma custo/tokens/duracao e conta unknown', () => {
    const agg = aggregateRunCost('r1', rows);
    expect(agg.runId).toBe('r1');
    expect(agg.totalCostUsd).toBe(3.75);
    expect(agg.inputTokens).toBe(300);
    expect(agg.outputTokens).toBe(130);
    expect(agg.cacheReadTokens).toBe(10);
    expect(agg.cacheCreationTokens).toBe(5);
    expect(agg.totalDurationMs).toBe(3500);
    expect(agg.nodeRunCount).toBe(3);
    expect(agg.unknownCostNodeRuns).toBe(1);
  });

  it('aggregateRunCost vazio = zeros', () => {
    const agg = aggregateRunCost('r2', []);
    expect(agg.totalCostUsd).toBe(0);
    expect(agg.nodeRunCount).toBe(0);
    expect(agg.unknownCostNodeRuns).toBe(0);
  });

  it('aggregatePhaseCost agrupa por fase', () => {
    const byPhase = aggregatePhaseCost(rows);
    expect(byPhase.get('p1')).toEqual({ costUsd: 1.5, durationMs: 1500, nodeRunCount: 2 });
    expect(byPhase.get('p2')).toEqual({ costUsd: 2.25, durationMs: 2000, nodeRunCount: 1 });
  });
});
