/**
 * Teste de fiacao do DEFECT-3: `ensureWorkflowRunner()` (caminho do BOOT/chat-drive,
 * workflow-control-core.ts) constroi o runner singleton com as deps da fabrica
 * UNICA `createDefaultRunnerDeps()` - logo COM `closerDeps.runAgentTurn`.
 *
 * Este e o teste que vai RED se a correcao for revertida: o `ensureWorkflowRunner`
 * antigo montava deps REDUZIDAS `{ crud, emitIPC }` SEM closer, e como o boot
 * constroi o singleton ANTES do IPC (first-caller-wins, deps congeladas), o runner
 * nascia sem closer e o fechamento automatico R4-F2/AC-28 ficava morto. Aqui
 * capturamos as deps que `ensureWorkflowRunner` passa a `getWorkflowRunner` e
 * provamos que carregam o turno do closer.
 *
 * ABI-safe: mocka `../db` (surface usada por control-core E por
 * workflow-runner-deps), `../pipeline-shared/ipc-emitter`, `../logger`,
 * `../dynamic-workflows/workflow-create` e CAPTURA via mock de
 * `../dynamic-workflows/workflow-runner` (getWorkflowRunner grava a deps recebida).
 * O modulo `workflow-runner-deps` roda REAL (e a fabrica sob teste); ele importa
 * `../agent-runtime/permission-profiles` (type-only em runtime, sem SDK/ABI) - o
 * turno real do closer e construido mas NUNCA invocado aqui (so checamos que existe).
 *
 * specRefs: 8.8, 10.3, R4-F2; AC-28.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WorkflowRunnerDeps } from '../dynamic-workflows/workflow-runner';

vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../pipeline-shared/ipc-emitter', () => ({ emitIPC: vi.fn() }));

// db surface: superset do que control-core (8) e workflow-runner-deps (15) importam.
vi.mock('../db', () => ({
  getActiveChatSession: vi.fn(() => null),
  getDynamicWorkflowRun: vi.fn(() => null),
  listDynamicWorkflowRuns: vi.fn(() => []),
  getDynamicWorkflowDefinition: vi.fn(() => null),
  createDynamicWorkflowDefinition: vi.fn(),
  createDynamicWorkflowRun: vi.fn(),
  getAllAgents: vi.fn(() => []),
  listDynamicWorkflowRunsByStatus: vi.fn(() => []),
  setDynamicWorkflowRunStatus: vi.fn(),
  updateDynamicWorkflowRun: vi.fn(),
  upsertDynamicWorkflowNodeRun: vi.fn(),
  updateDynamicWorkflowNodeRun: vi.fn(),
  listDynamicWorkflowNodeRuns: vi.fn(() => []),
  insertDynamicWorkflowEvent: vi.fn(() => ({})),
  listDynamicWorkflowRecentEvents: vi.fn(() => []),
  insertDynamicWorkflowGateDecision: vi.fn(() => ({})),
  insertDynamicWorkflowArtifact: vi.fn(() => ({})),
  insertDynamicWorkflowMessage: vi.fn(() => ({})),
  listDynamicWorkflowMessages: vi.fn(() => []),
  getDynamicWorkflowRunCostAggregate: vi.fn(() => ({})),
  // SPEC-010 redesign sec 5.1: CRUD de runtime (buildRunnerCrud as consome).
  createDynamicWorkflowNode: vi.fn(() => ({})),
  getDynamicWorkflowNodeByKey: vi.fn(() => null),
  updateDynamicWorkflowNodeSprintMeta: vi.fn(),
  updateDynamicWorkflowDefinition: vi.fn(),
  upsertDynamicWorkflowSprint: vi.fn(() => ({})),
  // F5b: estado de worktree/merge por sprint (buildRunnerCrud updateSprintMerge/listSprints).
  updateDynamicWorkflowSprint: vi.fn(),
  listDynamicWorkflowSprints: vi.fn(() => []),
  // FIX-F1: materializacao transacional + hidratacao do resume (buildRunnerCrud).
  materializeDynamicWorkflowSprintPlan: vi.fn(),
  getDynamicWorkflowPriorMaterialization: vi.fn(() => null),
  appendDynamicWorkflowJournalEntry: vi.fn(),
  listDynamicWorkflowJournalEntries: vi.fn(() => []),
  truncateDynamicWorkflowJournalFrom: vi.fn(),
  // F4b: edicao-ao-vivo transacional (createDefaultRunnerDeps liga este default).
  repointDynamicWorkflowRunDefinition: vi.fn(),
}));

// workflow-create: control-core importa estaticamente; stub leve.
vi.mock('../dynamic-workflows/workflow-create', () => ({
  createWorkflow: vi.fn(async () => ({ ok: true, runId: 'run-1', definitionId: 'def-1' })),
}));

// CAPTURA: o mock de getWorkflowRunner grava a deps que ensureWorkflowRunner passa.
// Mantemos workflow-runner-deps REAL (a fabrica sob teste).
let capturedDeps: WorkflowRunnerDeps | undefined;
const fakeRunner = {
  start: vi.fn(async () => ({ ok: true })),
  abort: vi.fn(async () => ({ ok: true })),
  intervene: vi.fn(async () => ({ ok: true })),
  approveGate: vi.fn(async () => ({ ok: true })),
  getSnapshot: vi.fn(() => null),
  recoverInterrupted: vi.fn(() => ({ recovered: 0 })),
};
vi.mock('../dynamic-workflows/workflow-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../dynamic-workflows/workflow-runner')>();
  return {
    ...actual,
    getWorkflowRunner: (deps?: WorkflowRunnerDeps) => {
      if (deps) capturedDeps = deps;
      return fakeRunner as unknown as ReturnType<typeof actual.getWorkflowRunner>;
    },
    recoverInterruptedRuns: vi.fn(() => ({ recovered: 0 })),
  };
});

import { ensureWorkflowRunner } from '../dynamic-workflows/workflow-control-core';

beforeEach(() => {
  vi.clearAllMocks();
  capturedDeps = undefined;
});

describe('DEFECT-3: ensureWorkflowRunner constroi o singleton COM closer (fabrica unica)', () => {
  it('passa deps com closerDeps.runAgentTurn a getWorkflowRunner (RED se revertido para deps reduzidas)', async () => {
    await ensureWorkflowRunner();
    expect(capturedDeps).toBeDefined();
    // O coracao do fix: o shape antigo era { crud, emitIPC } SEM closerDeps. Se a
    // correcao for revertida, closerDeps fica undefined e esta asercao falha (RED).
    expect(capturedDeps?.closerDeps).toBeDefined();
    expect(typeof capturedDeps?.closerDeps?.runAgentTurn).toBe('function');
    // E a crud real (S01) tambem foi ligada (a fabrica monta crud + emitIPC + closer).
    expect(capturedDeps?.crud).toBeDefined();
    expect(typeof capturedDeps?.crud.getRun).toBe('function');
  });
});
