// @vitest-environment jsdom
/**
 * Testes da UI do run do Dynamic Workflow Pipe (SPEC-010, F6 - Run View igual o
 * Claude, limpa).
 *
 * Cobre as DUAS frentes:
 *  1. Derivacao PURA a partir de node_runs/nodes (SPEC 13.7.6 + F6 sec 5.2/5.3):
 *     a barra de fases, o chip "Sprint atual", o agrupamento do rail por fase e a
 *     derivacao de status derivam status/rodada/sprint EXCLUSIVAMENTE dos
 *     node_runs (+ metadata EXPLICITA sprintId/roundIndex dos nodes), nunca de
 *     heuristica de nome. Inclui a regressao do badge de loop (SPEC 13.7.2).
 *  2. Render do DynamicWorkflowRunView no NOVO layout F6 (react-dom/client +
 *     jsdom; sem testing-library, que nao existe no projeto): ESQUERDA = chat do
 *     Maestro (a msg do usuario ECOA, o Maestro responde via narracao); DIREITA =
 *     rail limpo (agentes agrupados por fase) + abas secundarias lazy; TOPO = so
 *     fases principais + chip "Sprint atual" (o GRID de sprints saiu). Renderiza
 *     sem warning de key/hook e sem lancar.
 *
 * REESCRITA F6: as assercoes do GRID de sprints no topo (`sprint-group-s0/s1`,
 * texto 'Sprints'), do composer-fila (`composer-input`/`composer-feed`) e da
 * RoundsBar (R1/R2 no topo) sairam: F6 remove o grid de sprints do topo (vira o
 * chip), troca o composer pelo chat do Maestro e move o detalhe por rodada para a
 * aba secundaria lazy. O que continua valido (derivacao por sprintId, status puro)
 * fica mantido/adaptado.
 *
 * Coleta: este `.tsx` em src/__tests__ E coletado pelo gate (o glob
 * `src/__tests__` barra-asterisco-asterisco-barra `*.test.tsx` ja esta no
 * vitest.config.ts include).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DynamicWorkflowRunView,
  deriveGateViews,
  findPendingOpenedAtMs,
} from '@/components/dynamic-workflow/DynamicWorkflowRunView';
import {
  deriveRecoveryView,
  RecoveryBanner,
  type RecoveryBannerProps,
} from '@/components/dynamic-workflow/RecoveryBanner';
import { useDynamicWorkflowStore } from '@/stores/dynamic-workflow-store';
import { useAppStore } from '@/stores/app-store';
import {
  deriveNodeRunsFromEvents,
  nodeRunFromEventPayload,
  deriveManifestFromNodes,
} from '@/stores/dynamic-workflow-store';
import {
  derivePhaseDisplayStatus,
  deriveRoundsFromNodeRuns,
  deriveSprintGroups,
  deriveCurrentSprintChip,
  isLoopPhase,
  parseRoundIndex,
  aggregatePhaseMetrics,
  tooltipAlign,
  isRunDeliveredTerminal,
  isDeliveryGatePhase,
  selectRenderedPhases,
} from '@/components/dynamic-workflow/WorkflowProgressBar';
import { aggregateRunMetrics } from '@/components/dynamic-workflow/WorkflowMetricsFooter';
import {
  selectStreamLayout,
  type WorkflowNodeStreamState,
} from '@/components/dynamic-workflow/WorkflowStreamView';
import { summarizeNodeRuns } from '@/components/dynamic-workflow/DynamicWorkflowNodeTimeline';
import {
  deriveTouchedFiles,
  aggregateNodeMetrics,
  deriveRailGroups,
  estimateLiveTokensFromStream,
  deriveSprintState,
} from '@/components/dynamic-workflow/WorkflowCockpitRail';
import type {
  DynamicWorkflowNodeRun,
  DynamicWorkflowNode,
  DynamicWorkflowRun,
  DynamicWorkflowNodeStatus,
  DynamicWorkflowEvent,
  DynamicWorkflowManifestPhase,
} from '@/types';

// O handoff do workflow agora delega ao seam central (HandoffButton ->
// handoffToOrchestrator). Mockamos a lib para observar (a) que o request chega com
// projectPath = run.projectPath e branch = run.baseBranch e (b) que o beforeHandoff
// (finalizeWorkflow) roda ANTES da lib (REGRA MAXIMA: erro no finalize aborta sem
// chamar a lib). A construcao do prompt/repo-bind/navegacao e testada na suite da
// propria lib (handoff-to-orchestrator).
const handoffMock = vi.hoisted(() => ({
  handoffToOrchestrator: vi.fn(),
}));
vi.mock('@/lib/handoff-to-orchestrator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff-to-orchestrator')>();
  return {
    ...actual,
    handoffToOrchestrator: handoffMock.handoffToOrchestrator,
  };
});

// React 19: habilita o modo act() fora do react-test-renderer.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeNodeRun(
  nodeId: string,
  phaseId: string,
  status: DynamicWorkflowNodeStatus,
  patch: Partial<DynamicWorkflowNodeRun> = {},
): DynamicWorkflowNodeRun {
  return {
    id: `${nodeId}#${patch.attempt ?? 0}`,
    runId: 'run-1',
    nodeId,
    phaseId,
    type: 'agent',
    agentId: null,
    status,
    attempt: 0,
    inputHash: null,
    policyHash: null,
    policySnapshotJson: '{}',
    inputJson: '{}',
    outputHash: null,
    outputJson: null,
    error: null,
    failureClass: null,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0.01,
    costStatus: 'known',
    tokenStatus: null,
    costUnknownReason: null,
    metricsMetadataJson: '{}',
    model: 'claude-sonnet',
    runtime: 'cloud',
    provider: 'anthropic',
    toolUses: 1,
    apiRequests: 1,
    durationMs: 1000,
    startedAt: null,
    completedAt: null,
    ...patch,
  };
}

function makeNode(
  nodeId: string,
  phaseId: string,
  patch: Partial<DynamicWorkflowNode> = {},
): DynamicWorkflowNode {
  return {
    id: `def-node-${nodeId}`,
    definitionId: 'def-1',
    nodeId,
    phaseId,
    sprintId: null,
    roundIndex: null,
    type: 'agent',
    agentId: 'dynamic-workflow-coder',
    label: null,
    access: 'read-only',
    readSetJson: '[]',
    writeSetJson: '[]',
    isolation: null,
    allowedToolsJson: '[]',
    allowedMcpJson: '[]',
    policyHash: null,
    timeoutMs: null,
    costCeilingUsd: null,
    dependenciesJson: '[]',
    retryPolicyJson: '{}',
    gateConfigJson: '{}',
    riskLevel: null,
    schemaRef: null,
    producesJson: '[]',
    consumesJson: '[]',
    ...patch,
  };
}

function makeRun(patch: Partial<DynamicWorkflowRun> = {}): DynamicWorkflowRun {
  return {
    id: 'run-1',
    definitionId: 'def-1',
    chatSessionId: null,
    status: 'running',
    currentPhaseId: 'validate',
    currentNodeId: 'validator-spec-r1',
    workspaceMode: 'run-worktree',
    baseBranch: 'main',
    baseCommitSha: 'abc1234567',
    baseWorktreeHash: null,
    worktreePath: '/tmp/run-1',
    worktreeBranch: 'dynworkflow/run-1',
    deliveredAt: null,
    finalizedAt: null,
    closerSessionId: null,
    closerStatus: null,
    inputJson: JSON.stringify({ budgetMaxUsd: 5 }),
    outputJson: null,
    checkpointJson: '{}',
    error: null,
    totalCostUsd: 0.42,
    totalDurationMs: 12000,
    createdBy: 'menu',
    startedAt: '2026-06-12T10:00:00.000Z',
    updatedAt: '2026-06-12T10:05:00.000Z',
    completedAt: null,
    ...patch,
  };
}

// ---------------------------------------------------------------------------
// 1. Derivacao PURA a partir de node_runs (SPEC 13.7.6)
// ---------------------------------------------------------------------------

describe('derivacao fase/rodada a partir de node_runs (SPEC 13.7.6)', () => {
  it('parseRoundIndex extrai o sufixo -rN, ou null', () => {
    expect(parseRoundIndex('validator-spec-r0')).toBe(0);
    expect(parseRoundIndex('fix-r2')).toBe(2);
    expect(parseRoundIndex('scout')).toBeNull();
    expect(parseRoundIndex('coder')).toBeNull();
  });

  it('derivePhaseDisplayStatus: completa quando todos os nodes da fase terminam', () => {
    const runs = [
      makeNodeRun('scout', 'map', 'completed'),
    ];
    expect(derivePhaseDisplayStatus('map', runs)).toBe('completed');
    // Fase sem node_run = pending.
    expect(derivePhaseDisplayStatus('implement', runs)).toBe('pending');
  });

  it('derivePhaseDisplayStatus usa SO a ultima attempt de cada node', () => {
    const runs = [
      makeNodeRun('coder', 'implement', 'failed', { attempt: 0 }),
      makeNodeRun('coder', 'implement', 'completed', { attempt: 1 }),
    ];
    // A attempt 1 (completed) e a ultima -> fase completa, nao failed.
    expect(derivePhaseDisplayStatus('implement', runs)).toBe('completed');
  });

  it('isLoopPhase detecta fase de loop pelo sufixo -rN dos node_runs (nao por nome)', () => {
    const runs = [
      makeNodeRun('validator-spec-r0', 'validate', 'completed'),
      makeNodeRun('scout', 'map', 'completed'),
    ];
    expect(isLoopPhase('validate', runs)).toBe(true);
    expect(isLoopPhase('map', runs)).toBe(false);
  });

  it('REGRESSAO do badge de loop (SPEC 13.7.2): Fix volta para Validar -> Validar running', () => {
    const runs = [
      makeNodeRun('validator-spec-r0', 'validate', 'completed'),
      makeNodeRun('validator-tests-r0', 'validate', 'completed'),
      makeNodeRun('fix-r0', 'fix', 'completed'),
      makeNodeRun('validator-spec-r1', 'validate', 'running'),
      makeNodeRun('validator-tests-r1', 'validate', 'pending'),
    ];
    expect(derivePhaseDisplayStatus('validate', runs)).toBe('running');
    expect(derivePhaseDisplayStatus('fix', runs)).toBe('completed');
  });

  it('deriveRoundsFromNodeRuns agrupa por sufixo -rN e resolve status por rodada', () => {
    const runs = [
      makeNodeRun('validator-spec-r0', 'validate', 'completed'),
      makeNodeRun('validator-tests-r0', 'validate', 'completed'),
      makeNodeRun('fix-r0', 'fix', 'completed'),
      makeNodeRun('validator-spec-r1', 'validate', 'running'),
      makeNodeRun('fix-r1', 'fix', 'pending'),
    ];
    const rounds = deriveRoundsFromNodeRuns(runs);
    expect(rounds.map((r) => r.index)).toEqual([0, 1]);
    expect(rounds[0].status).toBe('passed');
    expect(rounds[1].status).toBe('running');
    expect(rounds[0].nodeIds).toContain('validator-spec-r0');
    expect(rounds[0].nodeIds).toContain('fix-r0');
  });

  it('deriveRoundsFromNodeRuns: rodada com node failed vira failed', () => {
    const runs = [
      makeNodeRun('validator-spec-r0', 'validate', 'failed'),
      makeNodeRun('validator-tests-r0', 'validate', 'completed'),
    ];
    const rounds = deriveRoundsFromNodeRuns(runs);
    expect(rounds).toHaveLength(1);
    expect(rounds[0].status).toBe('failed');
  });

  it('sem node_runs de loop, nao ha rodadas', () => {
    const runs = [makeNodeRun('scout', 'map', 'completed')];
    expect(deriveRoundsFromNodeRuns(runs)).toEqual([]);
  });

  it('aggregatePhaseMetrics soma TODAS as attempts da fase (SPEC 13.7.4)', () => {
    const runs = [
      makeNodeRun('validator-spec-r0', 'validate', 'completed', { costUsd: 0.02 }),
      makeNodeRun('validator-spec-r1', 'validate', 'completed', { costUsd: 0.03 }),
    ];
    const agg = aggregatePhaseMetrics('validate', runs);
    expect(agg.attempts).toBe(2);
    expect(agg.costUsd).toBeCloseTo(0.05, 5);
    expect(agg.inputTokens).toBe(200);
  });

  it('aggregateRunMetrics agrega por node/attempt e conta custo desconhecido', () => {
    const runs = [
      makeNodeRun('scout', 'map', 'completed', { costUsd: 0.01 }),
      makeNodeRun('coder', 'impl', 'completed', {
        costUsd: 0,
        costStatus: 'unknown',
      }),
    ];
    const totals = aggregateRunMetrics(runs);
    expect(totals.inputTokens).toBe(200);
    expect(totals.unknownCostCount).toBe(1);
  });

  it('summarizeNodeRuns conta tentativas e usa o status da ultima', () => {
    const runs = [
      makeNodeRun('coder', 'impl', 'failed', { attempt: 0 }),
      makeNodeRun('coder', 'impl', 'completed', { attempt: 1 }),
    ];
    const s = summarizeNodeRuns('coder', runs);
    expect(s.attempts).toBe(2);
    expect(s.status).toBe('completed');
  });
});

// ---------------------------------------------------------------------------
// 1b. deriveSprintGroups (sprints -> rodadas, SEM regex)
// ---------------------------------------------------------------------------

describe('deriveSprintGroups (sec 9.5, sem regex)', () => {
  it('agrupa por sprintId EXPLICITO depois roundIndex (nao colapsa s0-r0/s1-r0)', () => {
    const nodes = [
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('fix-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('coder-s1-r0', 'Desenvolvimento', { sprintId: 's1', roundIndex: 0 }),
      makeNode('fix-s1-r0', 'Desenvolvimento', { sprintId: 's1', roundIndex: 0 }),
      makeNode('planner-r0', 'Planejamento'),
    ];
    const runs = [
      makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'completed'),
      makeNodeRun('fix-s0-r0', 'Desenvolvimento', 'completed'),
      makeNodeRun('coder-s1-r0', 'Desenvolvimento', 'running'),
    ];
    const groups = deriveSprintGroups(nodes, runs);
    expect(groups.map((g) => g.sprintId)).toEqual(['s0', 's1']);
    expect(groups[0].status).toBe('passed');
    expect(groups[1].status).toBe('running');
    expect(groups[0].rounds.map((r) => r.index)).toEqual([0]);
    expect(groups[0].rounds[0].nodeIds).toContain('coder-s0-r0');
    expect(groups[1].rounds[0].nodeIds).toContain('coder-s1-r0');
    for (const g of groups) {
      expect(g.nodeIds).not.toContain('planner-r0');
    }
  });

  it('agrupa multiplas rodadas DENTRO de uma sprint pelo roundIndex explicito', () => {
    const nodes = [
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('coder-s0-r1', 'Desenvolvimento', { sprintId: 's0', roundIndex: 1 }),
    ];
    const runs = [
      makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'completed'),
      makeNodeRun('coder-s0-r1', 'Desenvolvimento', 'failed'),
    ];
    const groups = deriveSprintGroups(nodes, runs);
    expect(groups).toHaveLength(1);
    expect(groups[0].rounds.map((r) => r.index)).toEqual([0, 1]);
    expect(groups[0].rounds[0].status).toBe('passed');
    expect(groups[0].rounds[1].status).toBe('failed');
    expect(groups[0].status).toBe('failed');
  });

  it('sem metadata de sprint retorna []', () => {
    const nodes = [
      makeNode('validator-spec-r0', 'validate'),
      makeNode('fix-r0', 'fix'),
    ];
    const runs = [makeNodeRun('validator-spec-r0', 'validate', 'completed')];
    expect(deriveSprintGroups(nodes, runs)).toEqual([]);
  });

  it('node sem roundIndex (legado) cai na rodada 0 da sua sprint', () => {
    const nodes = [
      makeNode('coder-s0', 'Desenvolvimento', { sprintId: 's0', roundIndex: null }),
    ];
    const runs = [makeNodeRun('coder-s0', 'Desenvolvimento', 'running')];
    const groups = deriveSprintGroups(nodes, runs);
    expect(groups).toHaveLength(1);
    expect(groups[0].rounds.map((r) => r.index)).toEqual([0]);
    expect(groups[0].status).toBe('running');
  });
});

// ---------------------------------------------------------------------------
// 1c. F6: chip "Sprint atual" (sec 5.2, deriveCurrentSprintChip)
// ---------------------------------------------------------------------------

describe('deriveCurrentSprintChip (F6 sec 5.2)', () => {
  it('aponta a sprint em curso e a rodada running (Sprint 2/2 - R1)', () => {
    const nodes = [
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('coder-s1-r0', 'Desenvolvimento', { sprintId: 's1', roundIndex: 0 }),
    ];
    const runs = [
      makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'completed'),
      makeNodeRun('coder-s1-r0', 'Desenvolvimento', 'running'),
    ];
    const chip = deriveCurrentSprintChip(nodes, runs);
    expect(chip).not.toBeNull();
    expect(chip?.index).toBe(2);
    expect(chip?.total).toBe(2);
    expect(chip?.roundLabel).toBe('R1');
    expect(chip?.sprintId).toBe('s1');
    expect(chip?.status).toBe('running');
  });

  it('sem sprint em curso, aponta a ultima com rodada iniciada', () => {
    const nodes = [
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('coder-s1-r0', 'Desenvolvimento', { sprintId: 's1', roundIndex: 0 }),
    ];
    const runs = [makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'completed')];
    const chip = deriveCurrentSprintChip(nodes, runs);
    // s0 passed (ultima iniciada); s1 ainda pending.
    expect(chip?.index).toBe(1);
    expect(chip?.status).toBe('passed');
  });

  it('sem sprints retorna null (run sem fase de loop = sem chip)', () => {
    const nodes = [makeNode('scout', 'map')];
    expect(deriveCurrentSprintChip(nodes, [makeNodeRun('scout', 'map', 'completed')])).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// SM-13: clamp do tooltip da progress bar (nao corta nas bordas)
// ---------------------------------------------------------------------------

describe('tooltipAlign (SM-13: clamp do balao nas bordas)', () => {
  it('uma fase so centraliza', () => {
    expect(tooltipAlign(0, 1)).toBe('center');
  });
  it('primeira fase ancora a esquerda, ultima a direita', () => {
    expect(tooltipAlign(0, 6)).toBe('left');
    expect(tooltipAlign(5, 6)).toBe('right');
  });
  it('fases do miolo centralizam', () => {
    expect(tooltipAlign(3, 8)).toBe('center');
  });
  it('fases proximas das bordas (quartis) ancoram pro lado certo', () => {
    // total 8: idx<=2 esquerda, idx>=6 direita.
    expect(tooltipAlign(1, 8)).toBe('left');
    expect(tooltipAlign(6, 8)).toBe('right');
  });
  it('barra de 2 fases: cada uma ancora numa borda', () => {
    expect(tooltipAlign(0, 2)).toBe('left');
    expect(tooltipAlign(1, 2)).toBe('right');
  });
});

// ---------------------------------------------------------------------------
// 1d. F6: rail agrupado por fase (sec 5.3, deriveRailGroups + aggregateNodeMetrics)
// ---------------------------------------------------------------------------

describe('rail agrupado por fase (F6 sec 5.3)', () => {
  it('aggregateNodeMetrics soma tokens/tools/tempo/custo e usa o status da ultima', () => {
    const runs = [
      makeNodeRun('coder', 'impl', 'failed', { attempt: 0, toolUses: 2, durationMs: 500, costUsd: 0.01, inputTokens: 100, outputTokens: 50 }),
      makeNodeRun('coder', 'impl', 'completed', { attempt: 1, toolUses: 3, durationMs: 700, costUsd: 0.02, inputTokens: 200, outputTokens: 100 }),
    ];
    const m = aggregateNodeMetrics('coder', runs);
    expect(m.status).toBe('completed');
    expect(m.tokens).toBe(450); // 150 + 300
    expect(m.toolUses).toBe(5);
    expect(m.durationMs).toBe(1200);
    expect(m.costUsd).toBeCloseTo(0.03, 5);
  });

  it('node sem run vira pending com metricas zeradas', () => {
    const m = aggregateNodeMetrics('ghost', []);
    // SM-14: liveStartedAtMs entra no agregado (null fora de running).
    expect(m).toEqual({
      status: 'pending',
      tokens: 0,
      toolUses: 0,
      durationMs: 0,
      costUsd: 0,
      liveStartedAtMs: null,
    });
  });

  it('agrupa por fase (ordem do manifest) e sub-agrupa o dev por sprint', () => {
    const nodes = [
      makeNode('planner', 'Planejamento'),
      makeNode('coder-s0', 'Desenvolvimento', { sprintId: 's0' }),
      makeNode('fix-s0', 'Desenvolvimento', { sprintId: 's0' }),
      makeNode('coder-s1', 'Desenvolvimento', { sprintId: 's1' }),
    ];
    const manifest = deriveManifestFromNodes(nodes);
    const runs = [
      makeNodeRun('planner', 'Planejamento', 'completed'),
      makeNodeRun('coder-s0', 'Desenvolvimento', 'completed'),
      makeNodeRun('fix-s0', 'Desenvolvimento', 'completed'),
      makeNodeRun('coder-s1', 'Desenvolvimento', 'running'),
    ];
    const groups = deriveRailGroups(nodes, runs, manifest);
    // Planejamento (sem sprint) + Desenvolvimento/s0 + Desenvolvimento/s1.
    expect(groups.map((g) => g.id)).toEqual([
      'phase:Planejamento',
      'phase:Desenvolvimento:sprint:s0',
      'phase:Desenvolvimento:sprint:s1',
    ]);
    expect(groups[0].sprintId).toBeNull();
    expect(groups[1].sprintId).toBe('s0');
    expect(groups[1].status).toBe('completed');
    expect(groups[2].status).toBe('running');
    // Cada linha do grupo carrega o agente + metricas.
    expect(groups[1].nodes.map((n) => n.nodeId)).toContain('coder-s0');
  });

  it('deriveSprintState deriva branch deterministica + leitura de merge', () => {
    const run = makeRun({ worktreeBranch: 'dynworkflow/run-1' });
    expect(deriveSprintState(run, 's0', 'completed')).toEqual({
      branch: 'dynworkflow/run-1/s0',
      mergeLabel: 'pronta para merge',
    });
    expect(deriveSprintState(run, 's1', 'running').mergeLabel).toBe('em desenvolvimento');
    expect(deriveSprintState(null, 's0', 'pending').branch).toBeNull();
  });

  it('SM-14: liveStartedAtMs so vem da attempt running (null fora dela)', () => {
    const running = aggregateNodeMetrics('coder', [
      makeNodeRun('coder', 'impl', 'running', {
        attempt: 0,
        startedAt: '2026-06-12T10:00:00.000Z',
      }),
    ]);
    expect(running.liveStartedAtMs).toBe(Date.parse('2026-06-12T10:00:00.000Z'));

    const done = aggregateNodeMetrics('coder', [
      makeNodeRun('coder', 'impl', 'completed', {
        attempt: 0,
        startedAt: '2026-06-12T10:00:00.000Z',
      }),
    ]);
    // Concluido nao expoe relogio vivo (usa durationMs final).
    expect(done.liveStartedAtMs).toBeNull();

    const noStart = aggregateNodeMetrics('coder', [
      makeNodeRun('coder', 'impl', 'running', { attempt: 0, startedAt: null }),
    ]);
    expect(noStart.liveStartedAtMs).toBeNull();
  });

  it('SM-14: estimateLiveTokensFromStream estima ~chars/4 do texto acumulado', () => {
    expect(estimateLiveTokensFromStream(undefined)).toBe(0);
    expect(
      estimateLiveTokensFromStream({
        nodeId: 'coder',
        label: 'coder',
        status: 'running',
        text: 'x'.repeat(40),
        toolCalls: [],
        isStreaming: true,
      }),
    ).toBe(10);
  });

  it('SM-14: deriveRailGroups so estima liveTokens para node RUNNING', () => {
    const nodes = [makeNode('coder', 'impl'), makeNode('val', 'validate')];
    // coder rodando sem tokens reais; val concluido (token real).
    const runs = [
      makeNodeRun('coder', 'impl', 'running', {
        attempt: 0,
        inputTokens: 0,
        outputTokens: 0,
        startedAt: '2026-06-12T10:00:00.000Z',
      }),
      makeNodeRun('val', 'validate', 'completed', { attempt: 0 }),
    ];
    const streams: Record<string, WorkflowNodeStreamState> = {
      coder: {
        nodeId: 'coder',
        label: 'coder',
        status: 'running',
        text: 'a'.repeat(80),
        toolCalls: [],
        isStreaming: true,
      },
      val: {
        nodeId: 'val',
        label: 'val',
        status: 'completed',
        text: 'b'.repeat(80),
        toolCalls: [],
        isStreaming: false,
      },
    };
    const groups = deriveRailGroups(nodes, runs, null, streams);
    const flat = groups.flatMap((g) => g.nodes);
    const coder = flat.find((n) => n.nodeId === 'coder');
    const val = flat.find((n) => n.nodeId === 'val');
    expect(coder?.liveTokens).toBe(20); // 80/4
    // node concluido nao usa estimativa viva (mostra o token real).
    expect(val?.liveTokens).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Derivacao de node_runs a partir de eventos (janela do renderer)
// ---------------------------------------------------------------------------

describe('deriveNodeRunsFromEvents (eventos -> node_runs)', () => {
  it('extrai node_run de payload valido e ignora payload sem forma', () => {
    const ok = nodeRunFromEventPayload('run-1', {
      nodeId: 'scout',
      attempt: 0,
      status: 'running',
      phaseId: 'map',
    });
    expect(ok).not.toBeNull();
    expect(ok?.nodeId).toBe('scout');
    expect(nodeRunFromEventPayload('run-1', { foo: 'bar' })).toBeNull();
    expect(nodeRunFromEventPayload('run-1', { nodeId: 'x', attempt: 'no', status: 'running' })).toBeNull();
    expect(nodeRunFromEventPayload('run-1', { nodeId: 'x', attempt: 0, status: 'bogus' })).toBeNull();
  });

  it('reduz eventos para o ULTIMO node_run por nodeId+attempt', () => {
    const events = [
      { id: 1, runId: 'run-1', nodeId: 'scout', phaseId: 'map', seq: 1, type: 'node-started', payloadJson: JSON.stringify({ nodeId: 'scout', attempt: 0, status: 'running', phaseId: 'map' }), createdAt: '' },
      { id: 2, runId: 'run-1', nodeId: 'scout', phaseId: 'map', seq: 2, type: 'node-finished', payloadJson: JSON.stringify({ nodeId: 'scout', attempt: 0, status: 'completed', phaseId: 'map', costUsd: 0.02 }), createdAt: '' },
      { id: 3, runId: 'run-1', nodeId: null, phaseId: null, seq: 3, type: 'gate-pending', payloadJson: JSON.stringify({ gate: 'final' }), createdAt: '' },
    ];
    const runs = deriveNodeRunsFromEvents('run-1', events);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('completed');
    expect(runs[0].costUsd).toBeCloseTo(0.02, 5);
  });
});

// ---------------------------------------------------------------------------
// 3. selectStreamLayout (painel paralelo vs node unico - AC-8)
// ---------------------------------------------------------------------------

describe('selectStreamLayout (SPEC 13.5 / AC-8)', () => {
  function streamState(nodeId: string, isStreaming: boolean): WorkflowNodeStreamState {
    return { nodeId, label: nodeId, status: 'running', text: 't', toolCalls: [], isStreaming };
  }

  it('2+ nodes do grupo paralelo -> modo parallel', () => {
    const nodes = [streamState('validator-spec-r0', true), streamState('validator-tests-r0', true)];
    const layout = selectStreamLayout(nodes, ['validator-spec-r0', 'validator-tests-r0']);
    expect(layout.mode).toBe('parallel');
    if (layout.mode === 'parallel') expect(layout.nodes).toHaveLength(2);
  });

  it('grupo com 1 node -> modo single (pega o streaming ativo)', () => {
    const nodes = [streamState('coder', false), streamState('validator-spec-r0', true)];
    const layout = selectStreamLayout(nodes, ['validator-spec-r0']);
    expect(layout.mode).toBe('single');
    if (layout.mode === 'single') expect(layout.node?.nodeId).toBe('validator-spec-r0');
  });

  it('sem nodes -> single com node null', () => {
    const layout = selectStreamLayout([], []);
    expect(layout.mode).toBe('single');
    if (layout.mode === 'single') expect(layout.node).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4. deriveManifestFromNodes (topologia a partir dos nodes estaticos)
// ---------------------------------------------------------------------------

describe('deriveManifestFromNodes (topologia da barra)', () => {
  it('reconstroi fases na ordem da primeira aparicao do phaseId', () => {
    const nodes = [
      makeNode('scout', 'map'),
      makeNode('coder', 'implement'),
      makeNode('validator-spec-r0', 'validate'),
      makeNode('fix-r0', 'fix'),
      makeNode('validator-spec-r1', 'validate'), // repetido -> nao duplica
    ];
    const manifest = deriveManifestFromNodes(nodes);
    expect(manifest?.phases.map((p) => p.id)).toEqual(['map', 'implement', 'validate', 'fix']);
    expect(manifest?.phases.map((p) => p.order)).toEqual([0, 1, 2, 3]);
  });

  it('lista vazia -> null', () => {
    expect(deriveManifestFromNodes([])).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 5. Render do RunView no NOVO layout F6 (sem warnings de key/hook)
// ---------------------------------------------------------------------------

describe('DynamicWorkflowRunView render (layout F6)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  // Estado base do store com um run em loop (rodada 1 em curso).
  function seedStore(): void {
    const nodes = [
      makeNode('scout', 'map'),
      makeNode('coder', 'implement', {
        access: 'workspace-write',
        writeSetJson: JSON.stringify(['src/**']),
        allowedToolsJson: JSON.stringify(['Write', 'Edit']),
      }),
      makeNode('validator-spec-r0', 'validate', {
        allowedMcpJson: JSON.stringify(['knowledge-base']),
      }),
      makeNode('validator-tests-r0', 'validate'),
      makeNode('fix-r0', 'fix', { access: 'workspace-write' }),
      makeNode('validator-spec-r1', 'validate'),
      makeNode('gate-global', 'deliver', { type: 'gate' }),
    ];
    const nodeRuns = [
      makeNodeRun('scout', 'map', 'completed'),
      makeNodeRun('coder', 'implement', 'completed'),
      makeNodeRun('validator-spec-r0', 'validate', 'completed', { attempt: 0 }),
      makeNodeRun('validator-tests-r0', 'validate', 'completed', { attempt: 0 }),
      makeNodeRun('fix-r0', 'fix', 'completed', { attempt: 0 }),
      makeNodeRun('validator-spec-r1', 'validate', 'running', { attempt: 0 }),
      makeNodeRun('validator-tests-r1', 'validate', 'running', { attempt: 0 }),
    ];
    useDynamicWorkflowStore.setState({
      selectedRunId: 'run-1',
      selectedRun: makeRun(),
      nodes,
      nodeRuns,
      manifest: deriveManifestFromNodes(nodes),
      events: [],
      artifacts: [
        { id: 'a1', runId: 'run-1', nodeId: 'coder', kind: 'delivery', path: '/tmp/run-1/delivery.md', sha256: 'deadbeefcafe', metadataJson: '{}', createdAt: '' },
      ],
      snapshot: null,
      nodeStreams: {
        'validator-spec-r1': { nodeId: 'validator-spec-r1', label: 'validator-spec-r1', status: 'running', text: 'analisando...', toolCalls: [], isStreaming: true },
        'validator-tests-r1': { nodeId: 'validator-tests-r1', label: 'validator-tests-r1', status: 'running', text: 'rodando testes...', toolCalls: [], isStreaming: true },
      },
      selectedRoundIndex: null,
      closerThread: [],
      maestroThread: [],
      maestroBusyRunIds: new Set(),
      closerBusyRunIds: new Set(),
      narrationByRun: {},
      stalledByRun: {},
      streamingRunIds: new Set(['run-1']),
      awaitingUserRunIds: new Set(),
      error: null,
    });
  }

  function mount(): void {
    root = createRoot(container);
    act(() => {
      root?.render(<DynamicWorkflowRunView runId="run-1" />);
    });
  }

  function unmount(): void {
    const r = root;
    if (r) {
      act(() => {
        r.unmount();
      });
      root = null;
    }
  }

  function clickTab(label: string): void {
    const buttons = Array.from(container.querySelectorAll('button'));
    const tab = buttons.find((b) => b.textContent?.trim() === label);
    act(() => {
      tab?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    if (typeof Element.prototype.scrollIntoView !== 'function') {
      Element.prototype.scrollIntoView = function scrollIntoViewStub(): void {
        /* no-op em jsdom */
      };
    }
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    (window as unknown as Record<string, unknown>).lionclaw = {
      dynamicWorkflow: {
        approveGate: vi.fn(async () => ({ ok: true })),
        sendMessage: vi.fn(async () => ({ ok: true })),
      },
      shell: { showInFolder: vi.fn(async () => undefined) },
    };
    seedStore();
  });

  afterEach(() => {
    unmount();
    container.remove();
    consoleErrorSpy.mockRestore();
  });

  it('renderiza o run em loop sem warning de key/hook (chat do Maestro a esquerda)', () => {
    mount();
    // Pipezinho montou: a fase 'validate' aparece (no rail/cockpit; a barra de fase
    // do topo, com o marcador de loop, foi removida a pedido do dono).
    expect(container.textContent).toContain('validate');
    // F6: o chat do Maestro e a coluna esquerda (substitui o stream mudo).
    expect(container.querySelector('[data-testid="maestro-chat"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="maestro-input"]')).not.toBeNull();
    // F6: o composer-fila antigo NAO existe mais (virou chat).
    expect(container.querySelector('[data-testid="composer-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-feed"]')).toBeNull();
    // Status do header reflete running.
    expect(container.textContent).toContain('rodando');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('TOPO declutter: barra de fase removida (sem chip de sprint nem grid no topo)', () => {
    // Pedido do dono: a barra de fase (nos PLA/DES + chip "Sprint atual") foi
    // REMOVIDA do topo, entao chat e cockpit sobem ate o topo. Confirma que NEM o
    // chip de sprint NEM o grid de sprints aparecem no RunView (vivem no rail).
    const devNodes = [
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('fix-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('coder-s1-r0', 'Desenvolvimento', { sprintId: 's1', roundIndex: 0 }),
    ];
    useDynamicWorkflowStore.setState({
      selectedRunId: 'run-1',
      selectedRun: makeRun({ currentPhaseId: 'Desenvolvimento', currentNodeId: 'coder-s0-r0' }),
      nodes: devNodes,
      nodeRuns: [
        makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'running'),
        makeNodeRun('fix-s0-r0', 'Desenvolvimento', 'pending'),
      ],
      manifest: deriveManifestFromNodes(devNodes),
      events: [],
      artifacts: [],
      snapshot: null,
      nodeStreams: {},
      selectedRoundIndex: null,
      closerThread: [],
      maestroThread: [],
      maestroBusyRunIds: new Set(),
      closerBusyRunIds: new Set(),
      narrationByRun: {},
      stalledByRun: {},
      streamingRunIds: new Set(['run-1']),
      awaitingUserRunIds: new Set(),
      error: null,
    });
    mount();
    // Barra de fase removida: NEM o chip de sprint NEM o grid aparecem no topo.
    expect(container.querySelector('[data-testid="sprint-chip"]')).toBeNull();
    expect(container.querySelector('[data-testid="sprint-group-s0"]')).toBeNull();
    expect(container.querySelector('[data-testid="sprint-group-s1"]')).toBeNull();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('RAIL agrupado por fase: grupos por fase/sprint + estado por sprint', () => {
    const devNodes = [
      makeNode('planner', 'Planejamento'),
      makeNode('coder-s0', 'Desenvolvimento', { sprintId: 's0' }),
    ];
    useDynamicWorkflowStore.setState({
      selectedRunId: 'run-1',
      selectedRun: makeRun({ currentPhaseId: 'Desenvolvimento', worktreeBranch: 'dynworkflow/run-1' }),
      nodes: devNodes,
      nodeRuns: [
        makeNodeRun('planner', 'Planejamento', 'completed'),
        makeNodeRun('coder-s0', 'Desenvolvimento', 'running'),
      ],
      manifest: deriveManifestFromNodes(devNodes),
      events: [],
      artifacts: [],
      snapshot: null,
      nodeStreams: {},
      selectedRoundIndex: null,
      closerThread: [],
      maestroThread: [],
      maestroBusyRunIds: new Set(),
      closerBusyRunIds: new Set(),
      narrationByRun: {},
      stalledByRun: {},
      streamingRunIds: new Set(['run-1']),
      awaitingUserRunIds: new Set(),
      error: null,
    });
    mount();
    // Grupos do rail por fase/sprint (sec 5.3).
    expect(container.querySelector('[data-testid="rail-group-phase:Planejamento"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="rail-group-phase:Desenvolvimento:sprint:s0"]'),
    ).not.toBeNull();
    // Estado por sprint (branch/merge) dentro do grupo da sprint.
    expect(container.querySelector('[data-testid="rail-sprint-state"]')).not.toBeNull();
    expect(container.textContent).toContain('dynworkflow/run-1/s0');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('chat do Maestro ECOA a mensagem do usuario (SB-5/SB-6)', async () => {
    mount();
    const input = container.querySelector(
      '[data-testid="maestro-input"]',
    ) as HTMLTextAreaElement;
    expect(input).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    act(() => {
      setter?.call(input, 'como esta o run?');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn = container.querySelector(
      '[data-testid="maestro-send"]',
    ) as HTMLButtonElement;
    await act(async () => {
      sendBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // O envio roteia pelo store -> dynamicWorkflow.sendMessage com o marcador do
    // chat do Maestro (SM-1): o handler RODA o Maestro de verdade, nao enfileira.
    const ipc = (window as unknown as Record<string, { dynamicWorkflow: { sendMessage: ReturnType<typeof vi.fn> } }>).lionclaw;
    expect(ipc.dynamicWorkflow.sendMessage).toHaveBeenCalledWith('run-1', 'como esta o run?', [
      '__lionclaw_maestro_chat__',
    ]);
    // A mensagem do usuario ECOA na thread do Maestro.
    expect(useDynamicWorkflowStore.getState().maestroThread.some((m) => m.role === 'user' && m.content === 'como esta o run?')).toBe(true);
    expect(container.querySelector('[data-testid="maestro-message-user"]')).not.toBeNull();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('aba secundaria lazy Custo lista node/attempt e marca custo desconhecido', () => {
    useDynamicWorkflowStore.setState({
      nodeRuns: [
        makeNodeRun('scout', 'map', 'completed', { costStatus: 'unknown', costUsd: 0 }),
      ],
    });
    mount();
    clickTab('Custo');
    expect(container.textContent).toContain('scout');
    expect(container.textContent).toContain('?');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('aba secundaria lazy Linha do tempo monta a timeline de eventos', () => {
    mount();
    // Antes de abrir a aba, a timeline nao esta montada (lazy).
    expect(container.querySelector('[data-testid="event-timeline"]')).toBeNull();
    clickTab('Linha do tempo');
    expect(container.querySelector('[data-testid="event-timeline"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="timeline-feed"]')).not.toBeNull();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 6. Inc3: gate checks REAIS a partir da trilha de eventos (deriveGateViews)
// ---------------------------------------------------------------------------

describe('deriveGateViews (Inc3, funcao pura)', () => {
  function blockedEv(seq: number, payload: object): DynamicWorkflowEvent {
    return {
      id: seq,
      runId: 'r',
      nodeId: null,
      phaseId: null,
      seq,
      type: 'gate-blocked',
      payloadJson: JSON.stringify(payload),
      createdAt: 'now',
    } as DynamicWorkflowEvent;
  }

  it('mapeia o ULTIMO gate-blocked do gate aberto (todos ok -> sem findings)', () => {
    const events = [
      blockedEv(1, {
        gateId: 'final',
        checks: [{ id: 'typecheck', label: 'Typecheck', ok: false }],
      }),
      blockedEv(2, {
        gateId: 'final',
        checks: [
          { id: 'typecheck', label: 'Typecheck', ok: true, detail: '0 erros' },
          { id: 'tests', label: 'Tests', ok: true },
        ],
      }),
    ];
    const { gateChecks, gateFindings } = deriveGateViews(events, 'final');
    expect(gateChecks).toHaveLength(2);
    expect(gateChecks.every((c) => c.ok)).toBe(true);
    expect(gateFindings).toHaveLength(0);
  });

  it('check ok:false vira check (ok=false) E finding estruturado', () => {
    const events = [
      blockedEv(1, {
        gateId: 'final',
        checks: [
          { id: 'typecheck', label: 'Typecheck', ok: true, detail: '0 erros novos' },
          {
            id: 'tests',
            label: 'Tests',
            ok: false,
            severity: 'P1',
            where: 'foo.test.ts',
            problem: '2 testes vermelhos',
            fix: 'corrija o reducer',
          },
        ],
      }),
    ];
    const { gateChecks, gateFindings } = deriveGateViews(events, 'final');
    expect(gateChecks.find((c) => c.id === 'typecheck')?.ok).toBe(true);
    expect(gateChecks.find((c) => c.id === 'tests')?.ok).toBe(false);
    expect(gateFindings).toHaveLength(1);
    expect(gateFindings[0]).toMatchObject({ severity: 'P1', where: 'foo.test.ts', problem: '2 testes vermelhos', fix: 'corrija o reducer' });
  });

  it('ignora gate-blocked de gate diferente; sem gate-blocked retorna vazio', () => {
    const events = [
      blockedEv(1, { gateId: 'outro', checks: [{ id: 'x', ok: true }] }),
    ];
    expect(deriveGateViews(events, 'final')).toEqual({ gateChecks: [], gateFindings: [] });
    expect(deriveGateViews([], 'final')).toEqual({ gateChecks: [], gateFindings: [] });
  });
});

// ---------------------------------------------------------------------------
// 6b. Inc1c: deriveTouchedFiles (arquivos alterados a partir dos nodeStreams)
// ---------------------------------------------------------------------------

describe('deriveTouchedFiles (Inc1c, funcao pura)', () => {
  function ns(
    nodeId: string,
    toolCalls: { toolName: string; detail?: string }[],
  ): WorkflowNodeStreamState {
    return { nodeId, label: nodeId, status: 'running', text: '', toolCalls, isStreaming: true };
  }

  it('extrai paths dos tool_call de escrita, unicos e ordenados', () => {
    const streams: Record<string, WorkflowNodeStreamState> = {
      a: ns('a', [
        { toolName: 'Write', detail: 'src/b.ts' },
        { toolName: 'Edit', detail: 'src/a.ts' },
        { toolName: 'Read', detail: 'src/z.ts' }, // leitura: ignorado
      ]),
      b: ns('b', [
        { toolName: 'MultiEdit', detail: 'src/a.ts' }, // duplicado: dedup
        { toolName: 'Bash', detail: 'npm test' }, // nao-escrita: ignorado
      ]),
    };
    expect(deriveTouchedFiles(streams)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('ignora tool_call de escrita sem detail e retorna vazio sem streams', () => {
    expect(deriveTouchedFiles({ a: ns('a', [{ toolName: 'Write' }]) })).toEqual([]);
    expect(deriveTouchedFiles({})).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 7. Inc6: findPendingOpenedAtMs (timestamp da decisao pendente para o "ha Xmin")
// ---------------------------------------------------------------------------

describe('findPendingOpenedAtMs (Inc6, funcao pura)', () => {
  function ev(seq: number, type: string, at: string): DynamicWorkflowEvent {
    return { id: seq, runId: 'r', nodeId: null, phaseId: null, seq, type, payloadJson: '{}', createdAt: at } as DynamicWorkflowEvent;
  }

  it('retorna o ms do ULTIMO evento que casa o predicado', () => {
    const events = [
      ev(1, 'gate-pending', '2026-06-13T00:00:00.000Z'),
      ev(2, 'node-started', '2026-06-13T00:01:00.000Z'),
      ev(3, 'gate-pending', '2026-06-13T00:02:00.000Z'),
    ];
    const ms = findPendingOpenedAtMs(events, (t) => t.includes('gate') && t.includes('pending'));
    expect(ms).toBe(Date.parse('2026-06-13T00:02:00.000Z'));
  });

  it('sem evento casado retorna null', () => {
    const events = [ev(1, 'node-started', '2026-06-13T00:00:00.000Z')];
    expect(findPendingOpenedAtMs(events, (t) => t.includes('question'))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 8. Inc5: cenario stall do RecoveryBanner (deriveRecoveryView)
// ---------------------------------------------------------------------------

describe('deriveRecoveryView: stall (Inc5)', () => {
  it('paused COM stall registrado vira cenario stall com o motivo', () => {
    const run = makeRun({ status: 'paused', currentNodeId: 'coder' });
    const view = deriveRecoveryView(run, null, { message: 'sem progresso ha 3min', at: 'now' });
    expect(view.scenario).toBe('stall');
    expect(view.reason).toBe('sem progresso ha 3min');
    expect(view.nodeId).toBe('coder');
  });

  it('paused SEM stall segue none (pausa do usuario nao e friccao)', () => {
    const run = makeRun({ status: 'paused' });
    expect(deriveRecoveryView(run, null, null).scenario).toBe('none');
  });

  it('stall stale e ignorado quando o run ja voltou a running', () => {
    const run = makeRun({ status: 'running' });
    expect(deriveRecoveryView(run, null, { message: 'x', at: 'now' }).scenario).toBe('none');
  });
});

// ---------------------------------------------------------------------------
// 8b. SM-51 (REGRA MAXIMA): run failed e RECUPERAVEL - banner oferece Retomar
//     (reopen) como acao primaria e NAO mostra o botao morto "Resetar node/rodada".
// ---------------------------------------------------------------------------

describe('RecoveryBanner: cenario failed e recuperavel (SM-51)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    const r = root;
    if (r) {
      act(() => {
        r.unmount();
      });
      root = null;
    }
    container.remove();
  });

  function mount(props: Partial<RecoveryBannerProps> & { run: DynamicWorkflowRun }): {
    onReopen: ReturnType<typeof vi.fn>;
    onResetNode: ReturnType<typeof vi.fn>;
    onResume: ReturnType<typeof vi.fn>;
  } {
    const onReopen = vi.fn();
    const onResetNode = vi.fn();
    const onResume = vi.fn();
    root = createRoot(container);
    act(() => {
      root?.render(
        <RecoveryBanner
          snapshot={null}
          scheduledResumeAt={null}
          onResume={onResume}
          onReopen={onReopen}
          onScheduleResume={vi.fn()}
          onAbort={vi.fn()}
          onResolveWithCloser={vi.fn()}
          onSwitchAgent={vi.fn()}
          onResetNode={onResetNode}
          {...props}
        />,
      );
    });
    return { onReopen, onResetNode, onResume };
  }

  function buttonByLabel(label: string): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === label,
      ) ?? null
    );
  }

  it('deriveRecoveryView do failed traz o motivo com Retomar como acao primaria', () => {
    const run = makeRun({ status: 'failed', error: null, currentNodeId: null });
    const view = deriveRecoveryView(run, null, null);
    expect(view.scenario).toBe('failed');
    expect(view.reason.toLowerCase()).toContain('retomar');
  });

  it('pendingDecision provider com failureClass logic vira node-failed (NAO "Limite do provedor")', () => {
    // Regressao: falha de TRABALHO (writeSet/escopo -> logic) escapava para o ramo
    // provider e a UI mentia "Limite do provedor". Deve mostrar o erro real do node.
    const run = makeRun({
      status: 'blocked',
      currentNodeId: 'coder-s1-r2',
      inputJson: JSON.stringify({
        pendingDecision: {
          type: 'provider',
          failureClass: 'logic',
          nodeId: 'coder-s1-r2',
          // o upstream (blockProvider) carimba a boilerplate de provedor mesmo num
          // logic; o banner NAO deve repetir esse texto enganoso.
          prompt: 'Limite do provedor persistiu apos as tentativas automaticas.',
        },
      }),
    });
    const view = deriveRecoveryView(run, null, null);
    expect(view.scenario).toBe('node-failed');
    expect(view.title).toBe('Falha no node');
    expect(view.title).not.toBe('Limite do provedor');
    expect(view.nodeId).toBe('coder-s1-r2');
    expect(view.reason).not.toContain('Limite do provedor');
    expect(view.reason).toContain('logic');
  });

  it('pendingDecision provider com failureClass provider-limit REAL segue "Limite do provedor"', () => {
    const run = makeRun({
      status: 'blocked',
      currentNodeId: 'coder-s1-r2',
      inputJson: JSON.stringify({
        pendingDecision: { type: 'provider', failureClass: 'provider-limit', nodeId: 'coder-s1-r2' },
      }),
    });
    const view = deriveRecoveryView(run, null, null);
    expect(view.scenario).toBe('provider-limit');
    expect(view.title).toBe('Limite do provedor');
  });

  it('banner do failed mostra Retomar (reopen) e dispara onReopen', () => {
    const run = makeRun({ status: 'failed', currentNodeId: null });
    const { onReopen } = mount({ run });
    const banner = container.querySelector('[data-testid="recovery-banner"]');
    expect(banner?.getAttribute('data-scenario')).toBe('failed');
    const retomar = buttonByLabel('Retomar');
    expect(retomar).not.toBeNull();
    act(() => {
      retomar?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onReopen).toHaveBeenCalledTimes(1);
  });

  it('banner do failed NAO mostra o botao morto "Resetar node/rodada" (mesmo com nodeId)', () => {
    // currentNodeId setado de proposito: o reset NAO deve aparecer em failed
    // (era um no-op num crash estrutural pre-node; SM-51 o remove do failed).
    const run = makeRun({ status: 'failed', currentNodeId: 'coder' });
    mount({ run });
    expect(buttonByLabel('Resetar node/rodada')).toBeNull();
    // Resolver com agente e Abortar continuam disponiveis (secundarios).
    expect(buttonByLabel('Resolver com agente')).not.toBeNull();
    expect(buttonByLabel('Abortar')).not.toBeNull();
  });

  it('interrupted COM nodeId ainda mostra "Resetar node/rodada" (node vivo)', () => {
    const run = makeRun({ status: 'interrupted', currentNodeId: 'coder' });
    const { onResetNode } = mount({ run });
    const reset = buttonByLabel('Resetar node/rodada');
    expect(reset).not.toBeNull();
    act(() => {
      reset?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onResetNode).toHaveBeenCalledWith('coder');
  });
});

// ---------------------------------------------------------------------------
// 9. Inc1/Inc7: placeholder de stream ativo (aba) + feed do narrador (rail)
// ---------------------------------------------------------------------------

describe('RunView liveness render (Inc1 placeholder + Inc7 narrador)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  function mount(): void {
    root = createRoot(container);
    act(() => {
      root?.render(<DynamicWorkflowRunView runId="run-1" />);
    });
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    if (typeof Element.prototype.scrollIntoView !== 'function') {
      Element.prototype.scrollIntoView = function stub(): void {
        /* no-op */
      };
    }
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    (window as unknown as Record<string, unknown>).lionclaw = {
      dynamicWorkflow: {
        approveGate: vi.fn(async () => ({ ok: true })),
        sendMessage: vi.fn(async () => ({ ok: true })),
      },
      shell: { showInFolder: vi.fn(async () => undefined) },
    };
  });

  afterEach(() => {
    const r = root;
    if (r) {
      act(() => {
        r.unmount();
      });
      root = null;
    }
    container.remove();
    consoleErrorSpy.mockRestore();
  });

  it('Inc1: node running SEM stream mostra placeholder ativo na aba Stream', () => {
    const nodes = [makeNode('coder', 'implement')];
    useDynamicWorkflowStore.setState({
      selectedRunId: 'run-1',
      selectedRun: makeRun({ currentPhaseId: 'implement', currentNodeId: 'coder' }),
      nodes,
      nodeRuns: [makeNodeRun('coder', 'implement', 'running')],
      manifest: deriveManifestFromNodes(nodes),
      events: [],
      artifacts: [],
      snapshot: null,
      nodeStreams: {},
      selectedRoundIndex: null,
      closerThread: [],
      maestroThread: [],
      maestroBusyRunIds: new Set(),
      closerBusyRunIds: new Set(),
      narrationByRun: {},
      stalledByRun: {},
      streamingRunIds: new Set(['run-1']),
      awaitingUserRunIds: new Set(),
      error: null,
    });
    mount();
    // A aba Stream e a default da area secundaria: o placeholder ativo aparece.
    const placeholder = container.querySelector('[data-testid="stream-pending-placeholder"]');
    expect(placeholder).not.toBeNull();
    expect(placeholder?.textContent).toContain('aguardando o agente');
    expect(placeholder?.textContent).toContain('coder');
    expect(container.textContent).not.toContain('Sem stream ativo');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('Inc7: narracao do run aparece no painel "O que esta acontecendo" do rail', () => {
    const nodes = [makeNode('coder', 'implement')];
    useDynamicWorkflowStore.setState({
      selectedRunId: 'run-1',
      selectedRun: makeRun({ currentPhaseId: 'implement' }),
      nodes,
      nodeRuns: [makeNodeRun('coder', 'implement', 'running')],
      manifest: deriveManifestFromNodes(nodes),
      events: [],
      artifacts: [],
      snapshot: null,
      nodeStreams: {},
      selectedRoundIndex: null,
      closerThread: [],
      maestroThread: [],
      maestroBusyRunIds: new Set(),
      closerBusyRunIds: new Set(),
      narrationByRun: { 'run-1': ['o coder esta escrevendo o reducer', 'rodando os testes agora'] },
      stalledByRun: {},
      streamingRunIds: new Set(['run-1']),
      awaitingUserRunIds: new Set(),
      error: null,
    });
    mount();
    expect(container.textContent).toContain('O que esta acontecendo');
    const feed = container.querySelector('[data-testid="narration-feed"]');
    expect(feed).not.toBeNull();
    expect(feed?.textContent).toContain('o coder esta escrevendo o reducer');
    expect(feed?.textContent).toContain('rodando os testes agora');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// SM-33: orfaos pre-expandidos nao contaminam status de fase/sprint
//
// Cenario: manifest pre-expandido com rodadas r0/r1/r2; loop converge no r0.
// Os nodes de r1 e r2 existem como DynamicWorkflowNode mas NUNCA recebem
// node_run. Sem a correcao, combineNodeStatuses(['completed', 'pending']) =
// 'running' -> cockpit mostra fase/sprint como "rodando" mesmo concluidas.
// Com a correcao, orfaos sem node_run numa sprint/fase ja convergida viram
// 'skipped' e a sprint/fase aparece como 'passed'/'completed'.
// ---------------------------------------------------------------------------

describe('SM-33: orfaos pre-expandidos nao contaminam status de fase/sprint', () => {
  // Cenario: 1 sprint, maxDevRounds=3, convergiu no r0 (r1/r2 nunca iniciaram).
  function makeSprintNodes(sprintIdx: number, maxRounds: number): DynamicWorkflowNode[] {
    const out: DynamicWorkflowNode[] = [];
    for (let r = 0; r < maxRounds; r++) {
      out.push(makeNode(`coder-s${sprintIdx}-r${r}`, 'Desenvolvimento', { sprintId: `s${sprintIdx}`, roundIndex: r }));
      out.push(makeNode(`fix-s${sprintIdx}-r${r}`, 'Desenvolvimento', { sprintId: `s${sprintIdx}`, roundIndex: r }));
    }
    return out;
  }

  it('deriveSprintGroups: sprint convergida no r0 mostra "passed", nao "running"', () => {
    // 3 rodadas pre-expandidas; so r0 tem node_runs (completed).
    const nodes = makeSprintNodes(0, 3);
    const runs = [
      makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'completed'),
      makeNodeRun('fix-s0-r0', 'Desenvolvimento', 'completed'),
      // r1 e r2: zero node_runs (orfaos).
    ];
    const groups = deriveSprintGroups(nodes, runs);
    expect(groups).toHaveLength(1);
    // Sprint deve ser 'passed', nao 'running'.
    expect(groups[0].status).toBe('passed');
    // Rodada r0 = passed; r1 e r2 = passed (orfaos viram 'skipped' ->
    // combineNodeStatuses(['skipped','skipped']) = 'skipped' -> round status 'passed').
    expect(groups[0].rounds[0].status).toBe('passed');
    expect(groups[0].rounds[1].status).toBe('passed');
    expect(groups[0].rounds[2].status).toBe('passed');
    // O STATUS DA SPRINT e o que importa para o cockpit: deve ser passed.
    expect(groups[0].status).not.toBe('running');
  });

  it('deriveSprintGroups: sprint em curso (r0 running) continua "running"', () => {
    const nodes = makeSprintNodes(0, 3);
    const runs = [makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'running')];
    const groups = deriveSprintGroups(nodes, runs);
    // r0 running -> sprint running (orfaos r1/r2 sem conclusao nao ativam o skip).
    expect(groups[0].status).toBe('running');
  });

  it('deriveSprintGroups: sprint totalmente pendente (sem node_run) continua "pending"', () => {
    const nodes = makeSprintNodes(0, 3);
    const groups = deriveSprintGroups(nodes, []);
    // Nenhum node_run -> sprint pending (orfaos sem conclusao nao ativam o skip).
    expect(groups[0].status).toBe('pending');
  });

  it('deriveSprintGroups: 2 sprints - s0 convergida, s1 running', () => {
    const nodes = [
      ...makeSprintNodes(0, 3), // s0 pre-expandida com 3 rodadas
      ...makeSprintNodes(1, 3), // s1 pre-expandida com 3 rodadas
    ];
    const runs = [
      makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'completed'),
      makeNodeRun('fix-s0-r0', 'Desenvolvimento', 'completed'),
      // s0: r1/r2 orfaos.
      makeNodeRun('coder-s1-r0', 'Desenvolvimento', 'running'),
      // s1: r1/r2 orfaos (mas s1 ainda nao convergiu).
    ];
    const groups = deriveSprintGroups(nodes, runs);
    expect(groups).toHaveLength(2);
    // s0 convergida: passed.
    expect(groups[0].sprintId).toBe('s0');
    expect(groups[0].status).toBe('passed');
    // s1 em curso: running (r0 running, sem conclusao ainda - orfaos nao ativam skip).
    expect(groups[1].sprintId).toBe('s1');
    expect(groups[1].status).toBe('running');
  });

  it('derivePhaseDisplayStatus: fase com orfaos pre-expandidos mostra "completed"', () => {
    // Fase de loop com 3 rodadas pre-expandidas; so r0 teve node_runs.
    // O BUG (SM-33) se manifesta quando ha node_runs mixed: algum completed e algum
    // pending. O caminho real e o deriveSprintGroups (que inclui todos os nodes da
    // sprint, inclusive orfaos). O teste de derivePhaseDisplayStatus valida o
    // PARAMETRO phaseNodes: sem ele, funcao so ve os runs existentes (todos
    // completed -> 'completed'); com ele, nodes orfaos viram 'skipped' tb.
    const phaseNodes = [
      makeNode('validator-r0', 'validate', { phaseId: 'validate' }),
      makeNode('fix-r0', 'validate', { phaseId: 'validate' }),
      makeNode('validator-r1', 'validate', { phaseId: 'validate' }), // orfao
      makeNode('fix-r1', 'validate', { phaseId: 'validate' }),       // orfao
      makeNode('validator-r2', 'validate', { phaseId: 'validate' }), // orfao
      makeNode('fix-r2', 'validate', { phaseId: 'validate' }),       // orfao
    ];
    const runs = [
      makeNodeRun('validator-r0', 'validate', 'completed'),
      makeNodeRun('fix-r0', 'validate', 'completed'),
      // r1, r2: zero node_runs (orfaos).
    ];
    // Sem phaseNodes: so ve os 2 runs existentes (ambos completed) -> 'completed'.
    // Nao e "running" neste cenario porque nao ha node_runs pending na lista.
    const noNodesStatus = derivePhaseDisplayStatus('validate', runs);
    expect(noNodesStatus).toBe('completed');

    // Com phaseNodes (SM-33): orfaos (r1/r2) viram 'skipped' e a fase continua
    // 'completed' (todos ran concluiram; orfaos skipped nao pioram o status).
    const fixedStatus = derivePhaseDisplayStatus('validate', runs, phaseNodes);
    expect(fixedStatus).toBe('completed');
  });

  it('SM-33 BUG PATH: deriveSprintGroups captura o caso real de orfaos com roundIndex', () => {
    // O caminho REAL do bug: nodes de r1/r2 existem no array `nodes` da sprint;
    // statusesFor os encontra via sprintId+roundIndex e retorna 'pending' para eles
    // -> combineNodeStatuses(['completed','completed','pending','pending',...]) = 'running'.
    // Com a correcao, sprintHasFinished=true faz statusesFor retornar 'skipped'
    // para eles -> combineSprintStatus(['completed','completed','skipped',...]) = 'passed'.
    const nodes = [
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('fix-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('coder-s0-r1', 'Desenvolvimento', { sprintId: 's0', roundIndex: 1 }), // orfao
      makeNode('fix-s0-r1', 'Desenvolvimento', { sprintId: 's0', roundIndex: 1 }),   // orfao
    ];
    const runs = [
      makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'completed'),
      makeNodeRun('fix-s0-r0', 'Desenvolvimento', 'completed'),
      // r1: orfaos sem node_run.
    ];
    const groups = deriveSprintGroups(nodes, runs);
    expect(groups).toHaveLength(1);
    // SM-33: deve ser 'passed', nao 'running'.
    expect(groups[0].status).toBe('passed');
    expect(groups[0].status).not.toBe('running');
  });

  it('derivePhaseDisplayStatus: fase em curso (node running) continua "running" com phaseNodes', () => {
    const phaseNodes = [
      makeNode('validator-r0', 'validate', { phaseId: 'validate' }),
      makeNode('fix-r0', 'validate', { phaseId: 'validate' }),
      makeNode('validator-r1', 'validate', { phaseId: 'validate' }),
    ];
    const runs = [
      makeNodeRun('validator-r0', 'validate', 'running'),
    ];
    // Sem conclusao: orfaos nao ativam skip -> fase continua running.
    expect(derivePhaseDisplayStatus('validate', runs, phaseNodes)).toBe('running');
  });

  it('deriveRailGroups: grupo de sprint convergida mostra "completed" no cockpit', () => {
    const nodes = [
      ...makeSprintNodes(0, 3),
    ];
    const manifest = deriveManifestFromNodes(nodes);
    const runs = [
      makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'completed'),
      makeNodeRun('fix-s0-r0', 'Desenvolvimento', 'completed'),
      // r1/r2 orfaos.
    ];
    const groups = deriveRailGroups(nodes, runs, manifest);
    // Grupo da sprint s0.
    const sprintGroup = groups.find((g) => g.sprintId === 's0');
    expect(sprintGroup).toBeDefined();
    // SM-33: grupo deve ser 'completed', nao 'running'.
    expect(sprintGroup?.status).toBe('completed');
    expect(sprintGroup?.status).not.toBe('running');
  });

  it('deriveRailGroups: grupo de sprint em curso continua "running"', () => {
    const nodes = makeSprintNodes(0, 3);
    const manifest = deriveManifestFromNodes(nodes);
    const runs = [makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'running')];
    const groups = deriveRailGroups(nodes, runs, manifest);
    const sprintGroup = groups.find((g) => g.sprintId === 's0');
    expect(sprintGroup?.status).toBe('running');
  });
});

// ---------------------------------------------------------------------------
// SM-44: cockpit reflete delivered/completed (fase de ENTREGA + gates orfaos)
//
// Gate-nodes (gate-delivery-human / gate-delivery-orchestrator) NUNCA geram
// node_run - runGate so escreve status + decisao. Sem run.status terminal a fase
// de Entrega ficava 'pending' para sempre (inPhase vazio) e o gate de entrega que
// NAO disparou ficava orfao pendente, mesmo apos `delivered`/`completed`. Aqui
// validamos que, com o run entregue, a fase final colapsa para 'completed' e os
// gates nunca-iniciados viram 'skipped' (cockpit reflete a verdade).
// ---------------------------------------------------------------------------

describe('SM-44: fase de Entrega + gates orfaos refletem delivered/completed', () => {
  // Espelha o helper do bloco SM-33 (mesma topologia de sprint pre-expandida).
  function makeSprintNodes(sprintIdx: number, maxRounds: number): DynamicWorkflowNode[] {
    const out: DynamicWorkflowNode[] = [];
    for (let r = 0; r < maxRounds; r++) {
      out.push(makeNode(`coder-s${sprintIdx}-r${r}`, 'Desenvolvimento', { sprintId: `s${sprintIdx}`, roundIndex: r }));
      out.push(makeNode(`fix-s${sprintIdx}-r${r}`, 'Desenvolvimento', { sprintId: `s${sprintIdx}`, roundIndex: r }));
    }
    return out;
  }

  it('isRunDeliveredTerminal: so delivered/completed sao terminais de entrega', () => {
    expect(isRunDeliveredTerminal('delivered')).toBe(true);
    expect(isRunDeliveredTerminal('completed')).toBe(true);
    expect(isRunDeliveredTerminal('running')).toBe(false);
    expect(isRunDeliveredTerminal('blocked')).toBe(false);
    expect(isRunDeliveredTerminal('aborted')).toBe(false);
    expect(isRunDeliveredTerminal(null)).toBe(false);
    expect(isRunDeliveredTerminal(undefined)).toBe(false);
  });

  it('derivePhaseDisplayStatus: fase de Entrega (so gate, sem node_run) e "pending" sem run.status', () => {
    // A fase de Entrega so tem gate-nodes; gates nao geram node_run -> inPhase vazio.
    const phaseNodes = [
      makeNode('gate-delivery-human', 'Entrega', { type: 'gate' }),
      makeNode('gate-delivery-orchestrator', 'Entrega', { type: 'gate' }),
    ];
    // Sem opts (comportamento antigo): inPhase vazio -> pending.
    expect(derivePhaseDisplayStatus('Entrega', [], phaseNodes)).toBe('pending');
  });

  it('derivePhaseDisplayStatus: fase final de run entregue colapsa para "completed"', () => {
    const phaseNodes = [
      makeNode('gate-delivery-human', 'Entrega', { type: 'gate' }),
      makeNode('gate-delivery-orchestrator', 'Entrega', { type: 'gate' }),
    ];
    // SM-44: isFinalPhase + run delivered -> 'completed' mesmo sem node_run.
    expect(
      derivePhaseDisplayStatus('Entrega', [], phaseNodes, {
        runStatus: 'delivered',
        isFinalPhase: true,
      }),
    ).toBe('completed');
    expect(
      derivePhaseDisplayStatus('Entrega', [], phaseNodes, {
        runStatus: 'completed',
        isFinalPhase: true,
      }),
    ).toBe('completed');
  });

  it('derivePhaseDisplayStatus: fase NAO-final de run entregue NAO colapsa', () => {
    // Fase do meio (nao final) de um run entregue continua derivando por node_runs.
    const phaseNodes = [makeNode('planner', 'Planejamento')];
    // Sem node_run e nao-final: pending (run delivered nao colapsa fase do meio).
    expect(
      derivePhaseDisplayStatus('Planejamento', [], phaseNodes, {
        runStatus: 'delivered',
        isFinalPhase: false,
      }),
    ).toBe('pending');
  });

  it('derivePhaseDisplayStatus: fase final com node_run failed preserva "failed" mesmo entregue', () => {
    // Se houver falha real registrada na fase final, nao mascara como completed.
    const phaseNodes = [makeNode('delivery-report', 'Entrega', { type: 'artifact' })];
    const runs = [makeNodeRun('delivery-report', 'Entrega', 'failed')];
    expect(
      derivePhaseDisplayStatus('Entrega', runs, phaseNodes, {
        runStatus: 'delivered',
        isFinalPhase: true,
      }),
    ).toBe('failed');
  });

  it('deriveSprintGroups: run entregue colapsa orfaos pendentes para "skipped" (sprint "passed")', () => {
    // s0 r0 ficou 'running' (estado stale apos entrega no caminho sem gate final);
    // r1/r2 orfaos. Sem run.status nao colapsa; com delivered, orfaos -> skipped.
    const nodes = makeSprintNodes(0, 3);
    const runs = [
      makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'completed'),
      makeNodeRun('fix-s0-r0', 'Desenvolvimento', 'completed'),
    ];
    // Mesmo cenario do SM-33, mas validando que delivered NAO regride o passed.
    const groupsDelivered = deriveSprintGroups(nodes, runs, 'delivered');
    expect(groupsDelivered[0].status).toBe('passed');
    // r1/r2 orfaos colapsados.
    expect(groupsDelivered[0].rounds[1].status).toBe('passed');
    expect(groupsDelivered[0].rounds[2].status).toBe('passed');
  });

  it('deriveSprintGroups: run entregue forca skip de orfao mesmo sem outro node concluido', () => {
    // Edge: a sprint so tem um node ainda 'pending' (nunca iniciou de verdade) +
    // orfaos. Sem delivered ficaria 'pending'; com delivered tudo vira skipped.
    const nodes = makeSprintNodes(0, 2); // s0 r0/r1, todos orfaos (sem run)
    const groupsDelivered = deriveSprintGroups(nodes, [], 'delivered');
    expect(groupsDelivered).toHaveLength(1);
    // Todos orfaos viram skipped -> sprint 'passed' (terminou via entrega).
    expect(groupsDelivered[0].status).toBe('passed');
    // Sem run.status: continua pending (comportamento SM-33).
    expect(deriveSprintGroups(nodes, [])[0].status).toBe('pending');
  });

  it('deriveRailGroups: fase de Entrega (so gate) vira "completed" quando o run entregou', () => {
    const nodes = [
      makeNode('planner', 'Planejamento'),
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('gate-delivery-human', 'Entrega', { type: 'gate' }),
      makeNode('gate-delivery-orchestrator', 'Entrega', { type: 'gate' }),
    ];
    const manifest = deriveManifestFromNodes(nodes);
    const runs = [
      makeNodeRun('planner', 'Planejamento', 'completed'),
      makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'completed'),
      // gates: zero node_run (gates nunca geram run).
    ];
    // Sem run.status: a fase de Entrega (so gate) seria 'pending'.
    const pendingGroups = deriveRailGroups(nodes, runs, manifest);
    const entregaPending = pendingGroups.find((g) => g.id === 'phase:Entrega');
    expect(entregaPending?.status).toBe('pending');

    // SM-44: com o run delivered, a fase final colapsa para 'completed'.
    const deliveredGroups = deriveRailGroups(nodes, runs, manifest, {}, 'delivered');
    const entregaDone = deliveredGroups.find((g) => g.id === 'phase:Entrega');
    expect(entregaDone?.status).toBe('completed');
    // E as LINHAS dos gates orfaos viram 'skipped' (detalhe alinhado ao grupo).
    for (const n of entregaDone?.nodes ?? []) {
      expect(n.metrics.status).toBe('skipped');
    }
  });

  it('deriveRailGroups: gate de entrega que NAO disparou aparece "skipped" (orfao permanente)', () => {
    // So um dos gates de entrega dispara; o outro e orfao. Com o run entregue, o
    // grupo da Entrega esta completo e ambos os gates (sem run) aparecem skipped.
    const nodes = [
      makeNode('gate-delivery-human', 'Entrega', { type: 'gate' }),
      makeNode('gate-delivery-orchestrator', 'Entrega', { type: 'gate' }),
    ];
    const manifest = deriveManifestFromNodes(nodes);
    const groups = deriveRailGroups(nodes, [], manifest, {}, 'completed');
    const entrega = groups.find((g) => g.id === 'phase:Entrega');
    expect(entrega?.status).toBe('completed');
    const human = entrega?.nodes.find((n) => n.nodeId === 'gate-delivery-human');
    const orch = entrega?.nodes.find((n) => n.nodeId === 'gate-delivery-orchestrator');
    expect(human?.metrics.status).toBe('skipped');
    expect(orch?.metrics.status).toBe('skipped');
  });

  it('deriveRailGroups: SM-53 - fase NAO-final so-com-orfaos some (nao e mascarada como completed pelo delivered)', () => {
    // SM-53: nodes nunca-iniciados (sem node_run) sao escondidos do rail. Uma fase
    // intermediaria so com orfaos some - jamais e mascarada como 'completed' pelo
    // colapso da Entrega (que so vale na fase FINAL). Invariante do teste antigo
    // preservado de forma mais forte: a fase do meio nao vira completed, ela some.
    // Os gates da Entrega ficam (type gate) e a Entrega colapsa para completed.
    const nodes = [
      makeNode('planner', 'Planejamento'),
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('gate-delivery-human', 'Entrega', { type: 'gate' }),
    ];
    const manifest = deriveManifestFromNodes(nodes);
    const groups = deriveRailGroups(nodes, [], manifest, {}, 'delivered');
    // SM-53: Planejamento e Desenvolvimento (so orfaos sem run) NAO aparecem.
    expect(groups.find((g) => g.id === 'phase:Planejamento')).toBeUndefined();
    expect(groups.some((g) => g.id.startsWith('phase:Desenvolvimento'))).toBe(false);
    // A Entrega (final) colapsa para completed (gate orfao -> skipped no SM-44).
    const entrega = groups.find((g) => g.id === 'phase:Entrega');
    expect(entrega?.status).toBe('completed');
  });

  it('deriveRailGroups: SM-53 - mostra SO o que rodou/roda; esqueleto pre-expandido (rodadas futuras + redev) some', () => {
    // O manifest pre-expande r0..rN + redevs por sprint, mas a maioria nunca roda.
    // So a r0 rodou (coder completed); as rodadas futuras e os redevs nao-disparados
    // NAO devem encher o rail de linhas "girando" que jamais executaram.
    const nodes = [
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('validator-0-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('coder-s0-r1', 'Desenvolvimento', { sprintId: 's0', roundIndex: 1 }),
      makeNode('coder-s0-redev1-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
    ];
    const manifest = deriveManifestFromNodes(nodes);
    const runs = [makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'completed')];
    const groups = deriveRailGroups(nodes, runs, manifest, {}, 'running');
    const sprint = groups.find((g) => g.sprintId === 's0');
    const ids = sprint?.nodes.map((n) => n.nodeId) ?? [];
    expect(ids).toContain('coder-s0-r0'); // rodou -> aparece
    expect(ids).not.toContain('coder-s0-r1'); // rodada futura nunca iniciada -> escondida
    expect(ids).not.toContain('coder-s0-redev1-r0'); // redev nao disparado -> escondido
    expect(ids).not.toContain('validator-0-s0-r0'); // nunca iniciou -> escondido
  });
});

// ---------------------------------------------------------------------------
// UX-layout (reqs 4 + 8): a fase de ENTREGA e um GATE, nao uma coluna de fase. O
// header do topo mostra so Planejamento -> Desenvolvimento (req 4); a fase de
// Entrega (so gate/artifact) sai da barra e vira o chip de entrega, eliminando o
// badge ENT cinza num run delivered/completed (req 8).
// ---------------------------------------------------------------------------

describe('UX-layout reqs 4+8: fase de Entrega vira GATE (header PLAN->DEV)', () => {
  function phase(id: string, order: number): DynamicWorkflowManifestPhase {
    return { id, name: id, order };
  }

  it('isDeliveryGatePhase: fase so com gate/artifact e fase de entrega; com agente nao', () => {
    const nodes = [
      makeNode('gate-delivery-human', 'Entrega', { type: 'gate' }),
      makeNode('gate-delivery-orchestrator', 'Entrega', { type: 'gate' }),
      makeNode('delivery-report', 'Entrega', { type: 'artifact' }),
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0, type: 'agent' }),
    ];
    // Entrega: todos gate/artifact -> true.
    expect(isDeliveryGatePhase('Entrega', nodes)).toBe(true);
    // Desenvolvimento: tem trabalho de agente -> false.
    expect(isDeliveryGatePhase('Desenvolvimento', nodes)).toBe(false);
    // Fase sem nodes -> false (nao da pra afirmar).
    expect(isDeliveryGatePhase('Inexistente', nodes)).toBe(false);
  });

  it('selectRenderedPhases corta a ultima fase quando ela e so gate/artifact (PLAN->DEV)', () => {
    const phases = [phase('Planejamento', 0), phase('Desenvolvimento', 1), phase('Entrega', 2)];
    const nodes = [
      makeNode('planner', 'Planejamento'),
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('gate-delivery-human', 'Entrega', { type: 'gate' }),
      makeNode('delivery-report', 'Entrega', { type: 'artifact' }),
    ];
    const rendered = selectRenderedPhases(phases, nodes);
    expect(rendered.map((p) => p.id)).toEqual(['Planejamento', 'Desenvolvimento']);
  });

  it('selectRenderedPhases NAO corta quando a ultima fase carrega trabalho de agente', () => {
    const phases = [phase('Planejamento', 0), phase('Desenvolvimento', 1)];
    const nodes = [
      makeNode('planner', 'Planejamento'),
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0, type: 'agent' }),
    ];
    const rendered = selectRenderedPhases(phases, nodes);
    expect(rendered.map((p) => p.id)).toEqual(['Planejamento', 'Desenvolvimento']);
  });

  it('selectRenderedPhases so corta a ULTIMA (fase de gate no meio fica intacta)', () => {
    const phases = [phase('Planejamento', 0), phase('Gate-meio', 1), phase('Desenvolvimento', 2)];
    const nodes = [
      makeNode('planner', 'Planejamento'),
      makeNode('gate-meio', 'Gate-meio', { type: 'gate' }),
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0, type: 'agent' }),
    ];
    // A ultima (Desenvolvimento) tem agente -> nada e cortado; o gate do meio fica.
    const rendered = selectRenderedPhases(phases, nodes);
    expect(rendered.map((p) => p.id)).toEqual(['Planejamento', 'Gate-meio', 'Desenvolvimento']);
  });
});

describe('UX-layout: barra de fase removida do RunView (render)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  // Run com as 3 fases do template (Planejamento/Desenvolvimento/Entrega), a
  // Entrega so com gate/artifact (nenhum node_run). runStatus controla o estado.
  function seedDelivered(runStatus: DynamicWorkflowRun['status']): void {
    const nodes = [
      makeNode('planner', 'Planejamento'),
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('gate-delivery-human', 'Entrega', { type: 'gate' }),
      makeNode('gate-delivery-orchestrator', 'Entrega', { type: 'gate' }),
      makeNode('delivery-report', 'Entrega', { type: 'artifact' }),
    ];
    const nodeRuns = [
      makeNodeRun('planner', 'Planejamento', 'completed'),
      makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'completed'),
      // gates/artifact: nenhum node_run (gates nunca geram run).
    ];
    useDynamicWorkflowStore.setState({
      selectedRunId: 'run-1',
      selectedRun: makeRun({ status: runStatus, currentPhaseId: 'Entrega' }),
      nodes,
      nodeRuns,
      manifest: deriveManifestFromNodes(nodes),
      events: [],
      artifacts: [],
      snapshot: null,
      nodeStreams: {},
      selectedRoundIndex: null,
      closerThread: [],
      maestroThread: [],
      maestroBusyRunIds: new Set(),
      closerBusyRunIds: new Set(),
      narrationByRun: {},
      stalledByRun: {},
      streamingRunIds: new Set(),
      awaitingUserRunIds: new Set(),
      error: null,
    });
  }

  function mount(): void {
    root = createRoot(container);
    act(() => {
      root?.render(<DynamicWorkflowRunView runId="run-1" />);
    });
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    if (typeof Element.prototype.scrollIntoView !== 'function') {
      Element.prototype.scrollIntoView = function scrollIntoViewStub(): void {
        /* no-op em jsdom */
      };
    }
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    (window as unknown as Record<string, unknown>).lionclaw = {
      dynamicWorkflow: {
        approveGate: vi.fn(async () => ({ ok: true })),
        sendMessage: vi.fn(async () => ({ ok: true })),
        sendCloserMessage: vi.fn(async () => ({ ok: true })),
        finalize: vi.fn(async () => ({ ok: true })),
      },
      shell: { showInFolder: vi.fn(async () => undefined) },
    };
  });

  afterEach(() => {
    const r = root;
    if (r) {
      act(() => {
        r.unmount();
      });
      root = null;
    }
    container.remove();
    consoleErrorSpy.mockRestore();
  });

  it('run completed: barra de fase removida (sem chip de Entrega); a tela mostra o handoff', () => {
    seedDelivered('completed');
    mount();
    // Barra de fase removida (pedido do dono): o chip de Entrega que vivia nela some.
    expect(container.querySelector('[data-testid="delivery-gate-chip"]')).toBeNull();
    // Num run entregue/encerrado a tela e o handoff (resumo + Encerrar), nao a barra.
    expect(container.querySelector('[data-testid="workflow-handoff-view"]')).not.toBeNull();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('run running: barra de fase removida (sem chip de Entrega no topo)', () => {
    seedDelivered('running');
    mount();
    expect(container.querySelector('[data-testid="delivery-gate-chip"]')).toBeNull();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});

describe('UX-layout req 3: cockpit rail colapsavel (default ABERTO)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  function seed(): void {
    const nodes = [
      makeNode('planner', 'Planejamento'),
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
    ];
    useDynamicWorkflowStore.setState({
      selectedRunId: 'run-1',
      selectedRun: makeRun({ status: 'running', currentPhaseId: 'Desenvolvimento' }),
      nodes,
      nodeRuns: [
        makeNodeRun('planner', 'Planejamento', 'completed'),
        makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'running'),
      ],
      manifest: deriveManifestFromNodes(nodes),
      events: [],
      artifacts: [],
      snapshot: null,
      nodeStreams: {},
      selectedRoundIndex: null,
      closerThread: [],
      maestroThread: [],
      maestroBusyRunIds: new Set(),
      closerBusyRunIds: new Set(),
      narrationByRun: {},
      stalledByRun: {},
      streamingRunIds: new Set(['run-1']),
      awaitingUserRunIds: new Set(),
      error: null,
    });
  }

  function mount(): void {
    root = createRoot(container);
    act(() => {
      root?.render(<DynamicWorkflowRunView runId="run-1" />);
    });
  }

  function click(testid: string): void {
    const el = container.querySelector(`[data-testid="${testid}"]`);
    act(() => {
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    if (typeof Element.prototype.scrollIntoView !== 'function') {
      Element.prototype.scrollIntoView = function scrollIntoViewStub(): void {
        /* no-op em jsdom */
      };
    }
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    (window as unknown as Record<string, unknown>).lionclaw = {
      dynamicWorkflow: {
        approveGate: vi.fn(async () => ({ ok: true })),
        sendMessage: vi.fn(async () => ({ ok: true })),
      },
      shell: { showInFolder: vi.fn(async () => undefined) },
    };
    seed();
  });

  afterEach(() => {
    const r = root;
    if (r) {
      act(() => {
        r.unmount();
      });
      root = null;
    }
    container.remove();
    consoleErrorSpy.mockRestore();
  });

  it('default ABERTO: cabecalho do cockpit visivel; collapse esconde e reabre', () => {
    mount();
    // Default aberto: cabecalho "Cockpit" + botao de colapsar presentes.
    expect(container.querySelector('[data-testid="rail-collapse"]')).not.toBeNull();
    expect(container.textContent).toContain('Cockpit');
    // O trilho de reabrir nao existe enquanto esta aberto.
    expect(container.querySelector('[data-testid="rail-reopen"]')).toBeNull();

    // Colapsar: some o cabecalho, aparece o trilho fino de reabrir.
    click('rail-collapse');
    expect(container.querySelector('[data-testid="rail-collapse"]')).toBeNull();
    expect(container.querySelector('[data-testid="rail-reopen"]')).not.toBeNull();

    // Reabrir: volta ao estado aberto (recuperabilidade da UI).
    click('rail-reopen');
    expect(container.querySelector('[data-testid="rail-collapse"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="rail-reopen"]')).toBeNull();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// HANDOFF (fim do run): em delivered/completed a RunView troca o stream/abas pelo
// WorkflowHandoffView - mostra o resumo "como rodar" (walkthrough do closer,
// read-only) + o <HandoffButton> central (label unificado "Continuar no
// orquestrador"). O botao delega ao seam (handoffToOrchestrator) passando o request
// (source 'workflow', projectPath = run.projectPath, branch = run.baseBranch,
// workflowSummary) e o beforeHandoff = finalizeWorkflow(runId). NAO embute/mistura
// nem toca orchestrator.ts.
//
// summarizeCloserWalkthrough e PURA (testada na suite do dynamic-workflow-
// interactions). A construcao do prompt + repo-bind + navegacao vive na lib
// (handoff-to-orchestrator) e e testada na suite dela. Aqui validamos o RENDER + que
// o request/beforeHandoff certos chegam a lib e que erro no finalize aborta.
// ---------------------------------------------------------------------------

describe('HANDOFF: fim do run passa o contexto pro orquestrador (render + efeito)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let finalizeWorkflowMock: ReturnType<typeof vi.fn>;

  function seedClosing(runStatus: DynamicWorkflowRun['status']): void {
    const nodes = [
      makeNode('planner', 'Planejamento'),
      makeNode('coder-s0-r0', 'Desenvolvimento', { sprintId: 's0', roundIndex: 0 }),
      makeNode('gate-delivery-human', 'Entrega', { type: 'gate' }),
      makeNode('delivery-report', 'Entrega', { type: 'artifact' }),
    ];
    finalizeWorkflowMock = vi.fn(async () => ({ ok: true as const }));
    useDynamicWorkflowStore.setState({
      selectedRunId: 'run-1',
      // projectPath PERSISTENTE (definition.projectPath via get-run) DISTINTO do
      // worktreePath efemero: o handoff DEVE usar o persistente, nao o worktree.
      selectedRun: makeRun({
        status: runStatus,
        currentPhaseId: 'Entrega',
        projectPath: '/srv/persistent',
        worktreePath: '/tmp/run-1',
        baseBranch: 'main',
        worktreeBranch: 'dynworkflow/run-1',
      }),
      nodes,
      nodeRuns: [
        makeNodeRun('planner', 'Planejamento', 'completed'),
        makeNodeRun('coder-s0-r0', 'Desenvolvimento', 'completed'),
      ],
      manifest: deriveManifestFromNodes(nodes),
      events: [],
      artifacts: [],
      snapshot: null,
      nodeStreams: {},
      selectedRoundIndex: null,
      // Walkthrough do closer = conteudo do resumo "como rodar".
      closerThread: [
        { id: 'c1', role: 'closer', content: 'Entrega pronta. Rode `npm install` e `npm run dev`.' },
      ],
      maestroThread: [],
      maestroBusyRunIds: new Set(),
      closerBusyRunIds: new Set(),
      narrationByRun: {},
      stalledByRun: {},
      streamingRunIds: new Set(),
      awaitingUserRunIds: new Set(),
      error: null,
      // Sobrescreve o finalize do store para o teste observar a chamada do handoff.
      finalizeWorkflow: finalizeWorkflowMock,
    } as Partial<ReturnType<typeof useDynamicWorkflowStore.getState>>);
    // O handoff entrega o contexto via app-store.setPendingChat (auto-send: o
    // ChatPage envia ao orquestrador) + navegacao. NAO toca orchestrator.ts.
    useAppStore.setState({
      currentPage: 'dynamic-workflow',
      pendingChatMessage: null,
      pendingChatAgent: null,
    } as Partial<ReturnType<typeof useAppStore.getState>>);
  }

  function mount(): void {
    root = createRoot(container);
    act(() => {
      root?.render(<DynamicWorkflowRunView runId="run-1" />);
    });
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    if (typeof Element.prototype.scrollIntoView !== 'function') {
      Element.prototype.scrollIntoView = function stub(): void {
        /* no-op jsdom */
      };
    }
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Default da lib mockada: espelha o contrato real (chama beforeHandoff PRIMEIRO;
    // aborta sem navegar se ele falhar; senao "navega" via setPage/setPendingChat).
    handoffMock.handoffToOrchestrator.mockReset();
    handoffMock.handoffToOrchestrator.mockImplementation(
      async (
        _req: unknown,
        beforeHandoff?: () => Promise<{ ok: true } | { error: string }>,
      ) => {
        if (beforeHandoff) {
          const r = await beforeHandoff();
          if ('error' in r) return r;
        }
        useAppStore.getState().setPendingChat('prompt-de-handoff', undefined, {
          awaitRepoReady: 'repo-1',
          targetSessionId: 'sess-1',
        });
        useAppStore.getState().setPage('chat');
        return { ok: true as const };
      },
    );
    (window as unknown as Record<string, unknown>).lionclaw = {
      dynamicWorkflow: {
        approveGate: vi.fn(async () => ({ ok: true })),
        sendMessage: vi.fn(async () => ({ ok: true })),
        finalizeWorkflow: vi.fn(async () => ({ ok: true })),
      },
      settings: { get: vi.fn(async () => ({ orchestratorModel: 'claude-opus-4-8' })) },
      shell: { showInFolder: vi.fn(async () => undefined) },
    };
  });

  afterEach(() => {
    const r = root;
    if (r) {
      act(() => r.unmount());
      root = null;
    }
    container.remove();
    consoleErrorSpy.mockRestore();
  });

  it('delivered: monta o handoff (resumo read-only + HandoffButton "Continuar no orquestrador", sem CTA Novo workflow)', () => {
    seedClosing('delivered');
    mount();
    // O handoff substitui o stream/abas. Resumo "como rodar" (walkthrough) visivel.
    expect(container.querySelector('[data-testid="workflow-handoff-view"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="handoff-summary"]')).not.toBeNull();
    expect(container.textContent).toContain('npm run dev');
    // Botao central com label UNIFICADO (NAO label custom / "Novo workflow" / embed).
    const handoffBtn = container.querySelector('[data-testid="handoff-to-orchestrator"]');
    expect(handoffBtn?.textContent).toContain('Continuar no orquestrador');
    expect(container.querySelector('[data-testid="new-workflow-cta"]')).toBeNull();
    // Embed inline antigo NAO existe mais.
    expect(container.querySelector('[data-testid="workflow-end-chat"]')).toBeNull();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('Encerrar: delega ao seam central com request (run.projectPath/run.baseBranch) + beforeHandoff = finalizeWorkflow', async () => {
    seedClosing('delivered');
    mount();
    const btn = container.querySelector(
      '[data-testid="handoff-to-orchestrator"]',
    ) as HTMLButtonElement;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // A lib central foi chamada UMA vez.
    expect(handoffMock.handoffToOrchestrator).toHaveBeenCalledTimes(1);
    const [request, beforeHandoff] =
      handoffMock.handoffToOrchestrator.mock.calls[0];
    // Request source 'workflow' com projectPath = run.projectPath (PERSISTENTE, NAO
    // worktreePath/inputJson) e branch = run.baseBranch (NAO worktreeBranch).
    expect(request).toMatchObject({
      source: 'workflow',
      projectId: 'run-1',
      projectPath: '/srv/persistent',
      branch: 'main',
    });
    expect((request as { projectPath?: string }).projectPath).not.toBe('/tmp/run-1');
    expect((request as { branch?: string }).branch).not.toBe('dynworkflow/run-1');
    // beforeHandoff = finalizeWorkflow(runId): roda PRIMEIRO (REGRA MAXIMA). A lib
    // mockada o invocou, entao o finalize do run foi chamado com o runId.
    expect(typeof beforeHandoff).toBe('function');
    expect(finalizeWorkflowMock).toHaveBeenCalledWith('run-1');
    // Navegacao + auto-send via a lib (que rodou o caminho de sucesso).
    expect(useAppStore.getState().currentPage).toBe('chat');
    expect(useAppStore.getState().pendingChatMessage).toBe('prompt-de-handoff');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('Encerrar com finalize falho: aborta sem navegar (REGRA MAXIMA; run preservado)', async () => {
    seedClosing('delivered');
    finalizeWorkflowMock.mockResolvedValueOnce({ error: 'falhou ao finalizar' });
    mount();
    const btn = container.querySelector(
      '[data-testid="handoff-to-orchestrator"]',
    ) as HTMLButtonElement;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // finalize rodou PRIMEIRO e falhou -> a lib aborta antes de navegar.
    expect(finalizeWorkflowMock).toHaveBeenCalledWith('run-1');
    expect(useAppStore.getState().currentPage).not.toBe('chat');
    expect(useAppStore.getState().pendingChatMessage).toBeNull();
  });

  it('completed: handoff em somente leitura (preservado, nao deletado), sem botao de encerrar', () => {
    seedClosing('completed');
    mount();
    expect(container.querySelector('[data-testid="workflow-handoff-view"]')).not.toBeNull();
    // Selo "Encerrado (preservado)" e SEM botao de encerrar de novo.
    expect(container.querySelector('[data-testid="handoff-locked"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="handoff-to-orchestrator"]')).toBeNull();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});
