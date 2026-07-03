/**
 * Testes do bridge eventos -> activity_log do Dynamic Workflow Pipe (SPEC-010, S16).
 *
 * O componente React (WorkflowRunRow/ChatStrip/ActivityPanel) ja e coberto por
 * `src/__tests__/workflow-activity-row.test.tsx`. Aqui exercitamos a OUTRA metade
 * da S16, que vive no MAIN process: o modulo `workflow-activity.ts`, responsavel
 * por mapear cada evento de workflow para LiveActivityEvent(s) e por gravar no
 * MESMO sink `recordActivity` (activity_log v79) usado pelos blocos de pipeline -
 * de onde a S16 herda persistencia + rehidratacao + clear-on-compaction (Done da
 * S16: "rehidratacao testada com fixture de activity_log").
 *
 * Cobertura:
 *  1. `mapWorkflowEventToActivities` (PURO): run-started vira phase 'start' no raiz;
 *     node-started cria filho subagente; node-completed fecha o filho; gate-blocked
 *     cria filho cujo label comeca por 'gate:' (gatilho do CTA no WorkflowRunRow);
 *     intervention cria filho com id unico por seq; eventos de merge, checkpoint e
 *     log caem no default e SO refrescam o raiz; em todos os casos o raiz carimba
 *     `projectId = runId` (clique do bloco) e `kind: 'workflow'`.
 *  2. `initWorkflowActivityBridge` (gating chat-bound, AC-13): run SEM chatSessionId
 *     nao gera NENHUM record; run chat-bound gera 1 record por LiveActivityEvent,
 *     passando pelo sink `record` (que no real e o recordActivity -> upsertActivityLog,
 *     mesma rehidratacao do pipeline).
 *  3. Reassinatura idempotente: a segunda chamada de init desassina a primeira
 *     (o cleanup anterior e chamado antes da nova assinatura).
 *
 * ABI-safe: este teste roda sob vitest/Node. O modulo sob teste value-importa
 * `../db` e `../activity-log` (que por sua vez importa `../db`), ambos puxando
 * `better-sqlite3` (ABI de Electron, quebra sob Node). Mockamos os dois + `../logger`
 * com `vi.mock` (hoisted) ANTES do import, exatamente como o
 * `dynamic-workflow-ensure-runner.test.ts` faz - assim o `db.ts` real nunca carrega.
 * O bus do dominio (`./workflow-events`) NAO tem dependencia nativa; aqui injetamos
 * um bus FAKE via overrides para isolar a assinatura/idempotencia de forma deterministica.
 *
 * specRefs: 4.3, 13.3.3; AC-13, AC-18.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DynamicWorkflowEvent, DynamicWorkflowRun } from '../dynamic-workflows/types';
import type { LiveActivityEvent, StreamChunk } from '../../../src/types';

vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// db surface usada pelo modulo (value-import: getDynamicWorkflowRun + getLatestUserTurnIndex).
// Stubs leves; nos testes os overrides substituem o uso real.
vi.mock('../db', () => ({
  getDynamicWorkflowRun: vi.fn(() => null),
  getLatestUserTurnIndex: vi.fn(() => 0),
}));

// activity-log value-importa upsertActivityLog do db; stubamos o sink usado.
vi.mock('../activity-log', () => ({
  recordActivity: vi.fn(),
}));

import {
  mapWorkflowEventToActivities,
  initWorkflowActivityBridge,
  type WorkflowActivityDeps,
} from '../dynamic-workflows/workflow-activity';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeRun(patch?: Partial<DynamicWorkflowRun>): DynamicWorkflowRun {
  return {
    id: 'run-1',
    definitionId: 'def-1',
    chatSessionId: 'sess-1',
    status: 'running',
    currentPhaseId: 'implement',
    currentNodeId: 'coder',
    workspaceMode: 'run-worktree',
    baseBranch: 'main',
    baseCommitSha: 'abc',
    baseWorktreeHash: null,
    worktreePath: '/tmp/wt',
    worktreeBranch: 'dynworkflow/run-1',
    deliveredAt: null,
    finalizedAt: null,
    closerSessionId: null,
    closerStatus: null,
    inputJson: '{"autonomy":"semi"}',
    outputJson: null,
    checkpointJson: '{}',
    error: null,
    totalCostUsd: 0.0123,
    totalDurationMs: 12000,
    createdBy: 'human',
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:10.000Z',
    completedAt: null,
    ...patch,
  };
}

let seqCounter = 0;
function makeEvent(patch: Partial<DynamicWorkflowEvent> & Pick<DynamicWorkflowEvent, 'type'>): DynamicWorkflowEvent {
  seqCounter += 1;
  return {
    id: seqCounter,
    runId: 'run-1',
    nodeId: null,
    phaseId: null,
    seq: seqCounter,
    payloadJson: '{}',
    createdAt: '2026-01-01T00:00:05.000Z',
    ...patch,
  };
}

/** Tipo do campo `bus` injetavel (instancia concreta do WorkflowEventBus). */
type InjectedBus = WorkflowActivityDeps['bus'];

/** Bus fake com a forma USADA pelo bridge (so `.subscribe` e consumido la). */
interface FakeBus {
  /** Forma exata que o bridge consome (`bus.subscribe(listener) => cleanup`). */
  subscribe: (listener: (e: DynamicWorkflowEvent) => void) => () => void;
  /** Helper de teste: dispara o(s) listener(s) assinado(s). */
  publish: (e: DynamicWorkflowEvent) => void;
  /** Quantas vezes algum cleanup deste bus foi chamado (idempotencia). */
  unsubscribeCalls: number;
  /** Listeners ativos agora. */
  listenerCount: () => number;
  /**
   * O MESMO fake, ja com cast para o tipo do campo `bus` do deps. O bridge so
   * chama `.subscribe`; a classe real tem membros privados (`listeners`,
   * `_resetForTesting`) que nao precisamos - mesmo expediente de cast do
   * `dynamic-workflow-ensure-runner.test.ts` para fakes de shape parcial.
   */
  asDep: InjectedBus;
}

function makeFakeBus(): FakeBus {
  const listeners = new Set<(e: DynamicWorkflowEvent) => void>();
  let unsubscribeCalls = 0;
  // Objeto unico (NAO espalhado): o getter `unsubscribeCalls` precisa continuar
  // vivo, e `asDep` aponta para o PROPRIO objeto (so `.subscribe` e usado la).
  const fake = {
    subscribe(listener: (e: DynamicWorkflowEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        unsubscribeCalls += 1;
        listeners.delete(listener);
      };
    },
    publish(e: DynamicWorkflowEvent): void {
      for (const l of [...listeners]) l(e);
    },
    get unsubscribeCalls(): number {
      return unsubscribeCalls;
    },
    listenerCount: (): number => listeners.size,
    asDep: null as unknown as InjectedBus,
  };
  fake.asDep = fake as unknown as InjectedBus;
  return fake;
}

beforeEach(() => {
  vi.clearAllMocks();
  seqCounter = 0;
});

// ---------------------------------------------------------------------------
// 1. mapWorkflowEventToActivities (PURO)
// ---------------------------------------------------------------------------

describe('mapWorkflowEventToActivities (S16, mapeador puro)', () => {
  it('run-started: um unico bloco raiz workflow com phase start e projectId = runId', () => {
    const run = makeRun();
    const out = mapWorkflowEventToActivities(makeEvent({ type: 'run-started' }), run);
    expect(out).toHaveLength(1);
    const root = out[0]!;
    expect(root.id).toBe('workflow:run-1');
    expect(root.kind).toBe('workflow');
    expect(root.phase).toBe('start');
    expect(root.projectId).toBe('run-1');
    // startedAt vem do run (ou createdAt do evento como fallback).
    expect(root.startedAt).toBe(run.startedAt);
    // custo do run carimbado no raiz.
    expect(root.costUsd).toBe(run.totalCostUsd);
  });

  it('node-started: refresca o raiz E cria um filho subagente com parentId do raiz', () => {
    const run = makeRun();
    const ev = makeEvent({
      type: 'node-started',
      nodeId: 'coder',
      payloadJson: JSON.stringify({ nodeId: 'coder', attempt: 1, agentId: 'dynamic-workflow-coder' }),
    });
    const out = mapWorkflowEventToActivities(ev, run);
    expect(out).toHaveLength(2);

    const root = out[0]!;
    expect(root.id).toBe('workflow:run-1');
    expect(root.kind).toBe('workflow');

    const child = out[1]!;
    expect(child.id).toBe('workflow:run-1:node:coder#1');
    expect(child.parentId).toBe('workflow:run-1');
    expect(child.kind).toBe('subagent');
    expect(child.phase).toBe('start');
    expect(child.label).toBe('coder');
    expect(child.status).toBe('running');
    expect(child.agentId).toBe('dynamic-workflow-coder');
  });

  it('node-started attempt > 1: filho ganha descricao de tentativa e id por attempt', () => {
    const run = makeRun();
    const ev = makeEvent({
      type: 'node-started',
      payloadJson: JSON.stringify({ nodeId: 'fix', attempt: 2 }),
    });
    const out = mapWorkflowEventToActivities(ev, run);
    const child = out[1]!;
    expect(child.id).toBe('workflow:run-1:node:fix#2');
    expect(child.description).toContain('2');
  });

  it('node-completed: fecha o filho com status done e custo do payload', () => {
    const run = makeRun();
    const ev = makeEvent({
      type: 'node-completed',
      payloadJson: JSON.stringify({ nodeId: 'coder', attempt: 1, costUsd: 0.42 }),
    });
    const out = mapWorkflowEventToActivities(ev, run);
    // node-completed nao re-emite o raiz: so o filho terminal.
    expect(out).toHaveLength(1);
    const child = out[0]!;
    expect(child.id).toBe('workflow:run-1:node:coder#1');
    expect(child.parentId).toBe('workflow:run-1');
    expect(child.phase).toBe('end');
    expect(child.status).toBe('done');
    expect(child.costUsd).toBe(0.42);
  });

  it('gate-blocked: cria filho cujo label comeca por "gate:" (gatilho do CTA)', () => {
    const run = makeRun();
    const ev = makeEvent({
      type: 'gate-blocked',
      payloadJson: JSON.stringify({ gateId: 'final', mode: 'human' }),
    });
    const out = mapWorkflowEventToActivities(ev, run);
    expect(out).toHaveLength(2); // raiz + filho de gate
    const gate = out[1]!;
    expect(gate.id).toBe('workflow:run-1:gate:final');
    expect(gate.parentId).toBe('workflow:run-1');
    expect(gate.kind).toBe('subagent');
    // O label com 'gate' e o que dispara o CTA destacado no WorkflowRunRow.
    expect(gate.label.startsWith('gate:')).toBe(true);
    expect(gate.label).toContain('gate');
  });

  it('intervention: filho terminal com id unico por seq (nao sobrescreve)', () => {
    const run = makeRun();
    const a = mapWorkflowEventToActivities(
      makeEvent({ type: 'intervention', seq: 7, payloadJson: JSON.stringify({ type: 'reply', source: 'humano' }) }),
      run,
    );
    const b = mapWorkflowEventToActivities(
      makeEvent({ type: 'intervention', seq: 8, payloadJson: JSON.stringify({ type: 'set-autonomy', source: 'humano' }) }),
      run,
    );
    expect(a[0]!.id).toBe('workflow:run-1:intervention:7');
    expect(b[0]!.id).toBe('workflow:run-1:intervention:8');
    expect(a[0]!.id).not.toBe(b[0]!.id);
    expect(a[0]!.parentId).toBe('workflow:run-1');
    expect(a[0]!.label).toContain('reply');
  });

  it('merge-squashed (evento nao mapeado): cai no default e SO refresca o raiz', () => {
    const run = makeRun();
    const out = mapWorkflowEventToActivities(
      makeEvent({ type: 'merge-squashed', payloadJson: JSON.stringify({ from: 'x', to: 'main' }) }),
      run,
    );
    expect(out).toHaveLength(1);
    const root = out[0]!;
    expect(root.id).toBe('workflow:run-1');
    expect(root.kind).toBe('workflow');
    // Sem filho de node/gate/grupo: nenhum parentId no unico item.
    expect(root.parentId).toBeUndefined();
  });

  it('checkpoint/log (internos): tambem caem no default, so o raiz', () => {
    const run = makeRun();
    for (const type of ['checkpoint-saved', 'log', 'artifact-written']) {
      const out = mapWorkflowEventToActivities(makeEvent({ type }), run);
      expect(out).toHaveLength(1);
      expect(out[0]!.kind).toBe('workflow');
    }
  });

  it('run-finished: raiz vira phase end com status done', () => {
    const run = makeRun({ status: 'completed' });
    const out = mapWorkflowEventToActivities(makeEvent({ type: 'run-finished' }), run);
    expect(out).toHaveLength(1);
    expect(out[0]!.phase).toBe('end');
    expect(out[0]!.status).toBe('done');
  });

  it('payload invalido nao derruba o mapeador (parse defensivo)', () => {
    const run = makeRun();
    const out = mapWorkflowEventToActivities(
      makeEvent({ type: 'node-started', payloadJson: '{ nao-e-json' }),
      run,
    );
    // node id cai no fallback 'node'; attempt 1; nada quebra.
    expect(out).toHaveLength(2);
    expect(out[1]!.id).toBe('workflow:run-1:node:node#1');
  });
});

// ---------------------------------------------------------------------------
// 2. initWorkflowActivityBridge: gating chat-bound (AC-13)
// ---------------------------------------------------------------------------

describe('initWorkflowActivityBridge gating chat-bound (S16, AC-13)', () => {
  type RecordCall = { sessionId: string; turnIndex: number; ev: LiveActivityEvent };

  function setup(run: DynamicWorkflowRun | null) {
    const bus = makeFakeBus();
    const records: RecordCall[] = [];
    const overrides: Partial<WorkflowActivityDeps> = {
      getRun: vi.fn(() => run),
      getTurnIndex: vi.fn(() => 3),
      record: vi.fn((sessionId: string, turnIndex: number, ev: LiveActivityEvent, _send: (c: StreamChunk) => void) => {
        records.push({ sessionId, turnIndex, ev });
      }),
      getWindow: () => null,
      bus: bus.asDep,
    };
    const cleanup = initWorkflowActivityBridge(() => null, overrides);
    return { bus, records, overrides, cleanup };
  }

  it('run SEM chatSessionId: nenhum record gravado (vive so na pagina)', () => {
    const { bus, records, overrides, cleanup } = setup(makeRun({ chatSessionId: null }));
    bus.publish(makeEvent({ type: 'run-started' }));
    expect((overrides.getRun as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('run-1');
    // getTurnIndex nem deve ser chamado (curto-circuito antes de resolver o turno).
    expect((overrides.getTurnIndex as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(records).toHaveLength(0);
    cleanup();
  });

  it('run inexistente (getRun null): nenhum record', () => {
    const { bus, records, cleanup } = setup(null);
    bus.publish(makeEvent({ type: 'run-started' }));
    expect(records).toHaveLength(0);
    cleanup();
  });

  it('run chat-bound: 1 record por LiveActivityEvent, com sessionId e turnIndex resolvidos', () => {
    const { bus, records, cleanup } = setup(makeRun({ chatSessionId: 'sess-1' }));
    // node-started gera 2 LiveActivityEvent (raiz + filho) -> 2 records.
    bus.publish(makeEvent({ type: 'node-started', payloadJson: JSON.stringify({ nodeId: 'coder', attempt: 1 }) }));
    expect(records).toHaveLength(2);
    for (const r of records) {
      expect(r.sessionId).toBe('sess-1');
      expect(r.turnIndex).toBe(3);
    }
    // O raiz carimba projectId = runId (clique do bloco).
    expect(records[0]!.ev.projectId).toBe('run-1');
    expect(records[0]!.ev.kind).toBe('workflow');
    expect(records[1]!.ev.parentId).toBe('workflow:run-1');
    cleanup();
  });

  it('record que lanca nao derruba o bridge (isolado em try/catch)', () => {
    const bus = makeFakeBus();
    const overrides: Partial<WorkflowActivityDeps> = {
      getRun: () => makeRun({ chatSessionId: 'sess-1' }),
      getTurnIndex: () => 1,
      record: () => {
        throw new Error('db indisponivel');
      },
      getWindow: () => null,
      bus: bus.asDep,
    };
    const cleanup = initWorkflowActivityBridge(() => null, overrides);
    // Nao deve propagar: o handleEvent engole e loga.
    expect(() => bus.publish(makeEvent({ type: 'run-started' }))).not.toThrow();
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// 3. Reassinatura idempotente
// ---------------------------------------------------------------------------

describe('initWorkflowActivityBridge idempotencia (S16)', () => {
  it('a segunda chamada desassina a primeira antes de reassinar', () => {
    const bus = makeFakeBus();
    const base: Partial<WorkflowActivityDeps> = {
      getRun: () => makeRun({ chatSessionId: 'sess-1' }),
      getTurnIndex: () => 1,
      record: vi.fn(),
      getWindow: () => null,
      bus: bus.asDep,
    };

    initWorkflowActivityBridge(() => null, base);
    expect(bus.listenerCount()).toBe(1);
    expect(bus.unsubscribeCalls).toBe(0);

    // Reinit: o cleanup interno da primeira assinatura roda ANTES da nova.
    const cleanup2 = initWorkflowActivityBridge(() => null, base);
    expect(bus.unsubscribeCalls).toBe(1);
    // Continua exatamente 1 assinatura ativa (sem listener vazado).
    expect(bus.listenerCount()).toBe(1);

    cleanup2();
    expect(bus.listenerCount()).toBe(0);
  });

  it('um evento apos reinit dispara o record uma unica vez (sem assinatura dupla)', () => {
    const bus = makeFakeBus();
    const record = vi.fn();
    const base: Partial<WorkflowActivityDeps> = {
      getRun: () => makeRun({ chatSessionId: 'sess-1' }),
      getTurnIndex: () => 1,
      record,
      getWindow: () => null,
      bus: bus.asDep,
    };
    initWorkflowActivityBridge(() => null, base);
    const cleanup = initWorkflowActivityBridge(() => null, base);

    record.mockClear();
    // run-finished gera 1 LiveActivityEvent (so o raiz) -> exatamente 1 record.
    bus.publish(makeEvent({ type: 'run-finished' }));
    expect(record).toHaveBeenCalledTimes(1);
    cleanup();
  });
});
