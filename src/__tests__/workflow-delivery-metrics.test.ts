/**
 * Testa a agregacao de metricas por sprint da tela final de entrega
 * (WorkflowDeliveryMetrics.aggregateMetricsBySprint). Funcao PURA: junta node_runs
 * (metricas) com nodes (mapa nodeId -> sprintId) e agrupa por sprint, caindo no
 * phaseId quando o node nao tem sprint (planejamento/entrega).
 */
import { describe, it, expect } from 'vitest';
import { aggregateMetricsBySprint } from '@/components/dynamic-workflow/WorkflowDeliveryMetrics';
import type { DynamicWorkflowNode, DynamicWorkflowNodeRun } from '@/types';

function nodeRun(over: Partial<DynamicWorkflowNodeRun>): DynamicWorkflowNodeRun {
  return {
    nodeId: 'n',
    phaseId: 'Desenvolvimento',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0,
    durationMs: 0,
    toolUses: 0,
    costStatus: 'known',
    model: null,
    ...over,
  } as DynamicWorkflowNodeRun;
}

function node(nodeId: string, sprintId: string | null, phaseId = 'Desenvolvimento'): DynamicWorkflowNode {
  return { nodeId, sprintId, phaseId } as DynamicWorkflowNode;
}

describe('aggregateMetricsBySprint', () => {
  it('agrupa node_runs por sprint (join nodeId->sprintId) e soma metricas', () => {
    const nodes = [
      node('planner', null, 'Planejamento'),
      node('coder-s0', 's0'),
      node('fix-s0', 's0'),
      node('coder-s1', 's1'),
      node('delivery', null, 'Entrega'),
    ];
    const nodeRuns = [
      nodeRun({ nodeId: 'planner', phaseId: 'Planejamento', inputTokens: 100, outputTokens: 50, costUsd: 1, durationMs: 1000, toolUses: 1, model: 'gpt-5.5' }),
      nodeRun({ nodeId: 'coder-s0', inputTokens: 200, outputTokens: 80, costUsd: 2, durationMs: 2000, toolUses: 3 }),
      nodeRun({ nodeId: 'fix-s0', inputTokens: 50, outputTokens: 20, costUsd: 0.5, durationMs: 500, toolUses: 1 }),
      nodeRun({ nodeId: 'coder-s1', inputTokens: 300, outputTokens: 90, costUsd: 3, durationMs: 3000, toolUses: 2 }),
      nodeRun({ nodeId: 'delivery', phaseId: 'Entrega', inputTokens: 10, outputTokens: 5, costUsd: 0.1, durationMs: 100, toolUses: 0 }),
    ];

    const { rows, totals } = aggregateMetricsBySprint(nodeRuns, nodes);

    // ordem preservada (execucao): Planejamento -> s0 -> s1 -> Entrega
    expect(rows.map((r) => r.key)).toEqual(['Planejamento', 's0', 's1', 'Entrega']);

    const s0 = rows.find((r) => r.key === 's0')!;
    expect(s0.isSprint).toBe(true);
    expect(s0.label).toBe('Sprint 0');
    expect(s0.nodeCount).toBe(2); // coder-s0 + fix-s0
    expect(s0.costUsd).toBeCloseTo(2.5);
    expect(s0.inputTokens).toBe(250);
    expect(s0.durationMs).toBe(2500);
    expect(s0.toolUses).toBe(4);

    const planning = rows.find((r) => r.key === 'Planejamento')!;
    expect(planning.isSprint).toBe(false);
    expect(planning.label).toBe('Planejamento');

    // totais
    expect(totals.costUsd).toBeCloseTo(6.6);
    expect(totals.inputTokens).toBe(660);
    expect(totals.nodeCount).toBe(5);
    expect(totals.model).toBe('gpt-5.5');
  });

  it('conta custo nao estimado (costStatus != known) por grupo e no total', () => {
    const nodes = [node('coder-s0', 's0')];
    const nodeRuns = [
      nodeRun({ nodeId: 'coder-s0', costUsd: 0, costStatus: 'unknown' }),
    ];
    const { rows, totals } = aggregateMetricsBySprint(nodeRuns, nodes);
    expect(rows[0].unknownCostCount).toBe(1);
    expect(totals.unknownCostCount).toBe(1);
  });

  it('node sem entrada em nodes cai no phaseId do node_run', () => {
    const nodeRuns = [nodeRun({ nodeId: 'orfao', phaseId: 'Desenvolvimento', costUsd: 1 })];
    const { rows } = aggregateMetricsBySprint(nodeRuns, []);
    expect(rows).toHaveLength(1);
    expect(rows[0].key).toBe('Desenvolvimento');
    expect(rows[0].isSprint).toBe(false);
  });

  it('prettifica sprint-01-... para Sprint 1', () => {
    const nodes = [node('c', 'sprint-01-fundacao-monorepo')];
    const nodeRuns = [nodeRun({ nodeId: 'c' })];
    const { rows } = aggregateMetricsBySprint(nodeRuns, nodes);
    expect(rows[0].label).toBe('Sprint 1');
  });

  it('run vazio -> sem rows, totais zerados', () => {
    const { rows, totals } = aggregateMetricsBySprint([], []);
    expect(rows).toHaveLength(0);
    expect(totals.costUsd).toBe(0);
    expect(totals.nodeCount).toBe(0);
  });
});
