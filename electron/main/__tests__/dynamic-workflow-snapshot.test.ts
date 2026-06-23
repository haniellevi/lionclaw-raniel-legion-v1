/**
 * Testes do snapshot do Dynamic Workflow Pipe (SPEC-010, S11, workflow-snapshot.ts).
 *
 * ABI-safe: importa SO o modulo de servico (puro/folha). CRUD INJETADA por fakes
 * em memoria; nem db.ts nem better-sqlite3 entram no grafo do vitest.
 *
 * Cobre o `DynamicWorkflowSnapshot` (13.3.2) derivado para CADA um dos 5 tipos de
 * pendingDecision (gate/question/error/budget/provider - `provider` veio na
 * rev0.6 e e o mais propenso a omissao silenciosa) + cenario SEM decisao pendente
 * + recentEvents/cost agregados + lastCheckpointAt do checkpoint_json.
 *
 * specRefs: 13.3.2; AC-15.
 */

import { describe, it, expect } from 'vitest';
import {
  buildSnapshot,
  derivePendingDecision,
  type SnapshotDeps,
} from '../dynamic-workflows/workflow-snapshot';
import type {
  DynamicWorkflowRun,
  DynamicWorkflowEvent,
  DynamicWorkflowRunCostAggregate,
  DynamicWorkflowPendingDecisionType,
} from '../dynamic-workflows/types';

function makeRun(over?: Partial<DynamicWorkflowRun>): DynamicWorkflowRun {
  return {
    id: 'run-1',
    definitionId: 'def-1',
    chatSessionId: null,
    status: 'running',
    currentPhaseId: 'Validar',
    currentNodeId: 'v0',
    workspaceMode: 'run-worktree',
    baseBranch: 'main',
    baseCommitSha: 'base',
    baseWorktreeHash: 'tree',
    worktreePath: '/p/wt',
    worktreeBranch: 'dynworkflow/run-1',
    deliveredAt: null,
    finalizedAt: null,
    closerSessionId: null,
    closerStatus: null,
    inputJson: '{}',
    outputJson: null,
    checkpointJson: '{}',
    error: null,
    totalCostUsd: 1.25,
    totalDurationMs: 5000,
    createdBy: 'menu',
    startedAt: '2026-06-12T00:00:00.000Z',
    updatedAt: '2026-06-12T00:00:00.000Z',
    completedAt: null,
    ...over,
  };
}

function makeEvent(seq: number, type: string, payload?: unknown): DynamicWorkflowEvent {
  return {
    id: seq,
    runId: 'run-1',
    nodeId: null,
    phaseId: null,
    seq,
    type,
    payloadJson: JSON.stringify(payload ?? {}),
    createdAt: `2026-06-12T00:00:0${seq % 10}.000Z`,
  };
}

function makeCost(over?: Partial<DynamicWorkflowRunCostAggregate>): DynamicWorkflowRunCostAggregate {
  return {
    runId: 'run-1',
    totalCostUsd: 1.25,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalDurationMs: 5000,
    nodeRunCount: 3,
    unknownCostNodeRuns: 0,
    ...over,
  };
}

function makeDeps(run: DynamicWorkflowRun, events: DynamicWorkflowEvent[] = [], cost = makeCost()): SnapshotDeps {
  return {
    getRun: (id) => (id === run.id ? run : null),
    recentEvents: () => events,
    costAggregate: () => cost,
  };
}

/** Constroi um run com pendingDecision do tipo dado em input_json. */
function runWithPending(type: DynamicWorkflowPendingDecisionType, status: 'blocked' | 'failed' = 'blocked'): DynamicWorkflowRun {
  return makeRun({
    status,
    inputJson: JSON.stringify({
      pendingDecision: { type, id: `${type}-id`, prompt: `decisao ${type}` },
    }),
  });
}

describe('workflow-snapshot: shape geral (13.3.2)', () => {
  it('deriva runId/repoPath/status/fase/node/custo + recentEvents', () => {
    const run = makeRun();
    const events = [makeEvent(1, 'run-started'), makeEvent(2, 'node-completed', { nodeId: 'scout' })];
    const snap = buildSnapshot('run-1', '/repo/proj', makeDeps(run, events));
    expect(snap).toBeTruthy();
    expect(snap!.runId).toBe('run-1');
    expect(snap!.repoPath).toBe('/repo/proj');
    expect(snap!.status).toBe('running');
    expect(snap!.currentPhaseId).toBe('Validar');
    expect(snap!.currentNodeId).toBe('v0');
    expect(snap!.cost.actualUsd).toBe(1.25);
    expect(snap!.recentEvents).toHaveLength(2);
    expect(snap!.recentEvents[1].summary).toContain('node-completed');
    // Sem bloqueio: nenhuma decisao pendente.
    expect(snap!.pendingDecision).toBeUndefined();
  });

  it('run inexistente -> null', () => {
    const snap = buildSnapshot('ausente', '/r', makeDeps(makeRun()));
    expect(snap).toBeNull();
  });

  it('lastCheckpointAt derivado do checkpoint_json (savedAt mais recente)', () => {
    const run = makeRun({
      checkpointJson: JSON.stringify({
        nodes: {
          scout: { nodeId: 'scout', savedAt: '2026-06-12T00:00:01.000Z' },
          coder: { nodeId: 'coder', savedAt: '2026-06-12T00:00:09.000Z' },
        },
      }),
    });
    const snap = buildSnapshot('run-1', '/r', makeDeps(run));
    expect(snap!.lastCheckpointAt).toBe('2026-06-12T00:00:09.000Z');
  });

  it('estimatedRemainingUsd e incluido quando o estimador devolve numero', () => {
    const run = makeRun();
    const deps: SnapshotDeps = {
      ...makeDeps(run),
      estimateRemainingUsd: () => 3.5,
    };
    const snap = buildSnapshot('run-1', '/r', deps);
    expect(snap!.cost.estimatedRemainingUsd).toBe(3.5);
  });
});

describe('workflow-snapshot: pendingDecision para os 5 tipos (13.3.2)', () => {
  const types: DynamicWorkflowPendingDecisionType[] = ['gate', 'question', 'error', 'budget', 'provider'];

  for (const type of types) {
    it(`tipo '${type}' e derivado do input_json quando o run esta blocked`, () => {
      const run = runWithPending(type);
      const snap = buildSnapshot('run-1', '/r', makeDeps(run));
      expect(snap!.pendingDecision).toBeTruthy();
      expect(snap!.pendingDecision!.type).toBe(type);
      expect(snap!.pendingDecision!.id).toBe(`${type}-id`);
      expect(snap!.pendingDecision!.prompt).toBe(`decisao ${type}`);
    });
  }

  it("tipo 'provider' (rev0.6) nao some silenciosamente", () => {
    const run = runWithPending('provider');
    const pd = derivePendingDecision(run);
    expect(pd?.type).toBe('provider');
  });

  it('failed sem pendingDecision explicito vira tipo error com o motivo do run', () => {
    const run = makeRun({ status: 'failed', error: 'crash do node coder', inputJson: '{}' });
    const pd = derivePendingDecision(run);
    expect(pd?.type).toBe('error');
    expect(pd?.prompt).toBe('crash do node coder');
  });

  it('blocked sem pendingDecision registrado nunca esconde o bloqueio (error generico)', () => {
    const run = makeRun({ status: 'blocked', inputJson: '{}' });
    const pd = derivePendingDecision(run);
    expect(pd?.type).toBe('error');
    expect(pd?.prompt).toMatch(/bloqueado/);
  });

  it('run nao-bloqueado nao tem pendingDecision', () => {
    expect(derivePendingDecision(makeRun({ status: 'running' }))).toBeUndefined();
    expect(derivePendingDecision(makeRun({ status: 'delivered' }))).toBeUndefined();
    expect(derivePendingDecision(makeRun({ status: 'paused' }))).toBeUndefined();
  });

  it('input_json invalido nao quebra a derivacao (degrada para error em blocked)', () => {
    const run = makeRun({ status: 'blocked', inputJson: '{ nao e json' });
    const pd = derivePendingDecision(run);
    expect(pd?.type).toBe('error');
  });

  it('tipo de pendingDecision invalido no input_json e ignorado (cai para error)', () => {
    const run = makeRun({
      status: 'blocked',
      inputJson: JSON.stringify({ pendingDecision: { type: 'inventado', id: 'x', prompt: 'y' } }),
    });
    const pd = derivePendingDecision(run);
    expect(pd?.type).toBe('error');
  });
});

describe('workflow-snapshot: agregacao de custo', () => {
  it('actualUsd vem do agregado da CRUD', () => {
    const run = makeRun();
    const snap = buildSnapshot('run-1', '/r', makeDeps(run, [], makeCost({ totalCostUsd: 9.99 })));
    expect(snap!.cost.actualUsd).toBe(9.99);
  });
});
