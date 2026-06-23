/**
 * Teste de integracao do DEFECT-3 (SPEC-010 8.8 / R4-F2 / AC-28).
 *
 * PROVA o invariante: o runner singleton SEMPRE nasce com `closerDeps.runAgentTurn`,
 * independentemente de QUEM o constroi primeiro (boot, IPC/UI ou chat-drive), porque
 * todos passam pela fabrica UNICA `createDefaultRunnerDeps()`. Assim o fechamento
 * automatico pos-entrega (delivered -> openCloserSession com o walkthrough, R4-F2/
 * AC-28) ABRE a sessao do closer em vez de cair no ramo "closer nao configurado".
 *
 * O DEFEITO que isto trava: antes, `ensureWorkflowRunner()` (caminho do BOOT, que
 * roda ANTES do primeiro getRunner() lazy do IPC) montava deps REDUZIDAS
 * `{ crud, emitIPC }` SEM closer; como `getWorkflowRunner` e first-caller-wins
 * (deps congeladas, sem setter), o singleton nascia sem closer toda sessao e o
 * gatilho R4-F2/AC-28 ficava morto em producao. O teste 'boot-first SEM closer'
 * abaixo reproduz exatamente esse shape (deps reduzidas) e prova que o closer NAO
 * dispara - e a regressao (RED) que o shape antigo produzia; o teste irmao prova
 * que a fabrica unica corrige (GREEN).
 *
 * ABI-safe: mocka `../db` (o modulo workflow-runner-deps importa db.ts
 * estaticamente; o mock evita better-sqlite3) e injeta crud FAKE em memoria +
 * sandbox/git/closer FAKES. O turno do closer e um stub CAPTURAVEL (REAL no sentido
 * de "a deps esta presente e e alcancada"), nunca o executeAgent de verdade. Nao
 * instancia DB nem arrasta SDK.
 *
 * Reseta o singleton entre casos (_resetWorkflowRunnerForTesting).
 *
 * specRefs: 8.8, 10.3, R4-F2; AC-25, AC-28.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// O modulo sob teste (workflow-runner-deps) importa db.ts ESTATICAMENTE. Mockamos
// para nao instanciar better-sqlite3 (ABI trap). As funcoes nunca sao chamadas no
// caminho do teste (injetamos crud fake), mas precisam existir como exports.
vi.mock('../db', () => ({
  getDynamicWorkflowRun: vi.fn(() => null),
  getDynamicWorkflowDefinition: vi.fn(() => null),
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
  // F4b: createDefaultRunnerDeps referencia este binding como default do reaponte
  // (avaliado no build da fabrica, mesmo com crud injetada). Sem o export, vitest
  // erra "No export defined" no load.
  repointDynamicWorkflowRunDefinition: vi.fn(),
}));

// emitIPC: evita tocar electron no load do ipc-emitter.
vi.mock('../pipeline-shared/ipc-emitter', () => ({ emitIPC: vi.fn() }));

import {
  WorkflowRunner,
  getWorkflowRunner,
  _resetWorkflowRunnerForTesting,
  _resetRunLocksForTesting,
  type WorkflowRunnerDeps,
  type WorkflowRunnerCrud,
} from '../dynamic-workflows/workflow-runner';
import { createDefaultRunnerDeps } from '../dynamic-workflows/workflow-runner-deps';
import type {
  SandboxProcessFactory,
  SandboxProcessHandle,
} from '../dynamic-workflows/workflow-sandbox';
import type {
  SandboxParentMessage,
  SandboxChildMessage,
} from '../dynamic-workflows/sandbox-protocol';
import type {
  DynamicWorkflowRun,
  DynamicWorkflowDefinition,
  DynamicWorkflowManifest,
  DynamicWorkflowNodeRun,
} from '../dynamic-workflows/types';
import type { GitRunResult } from '../dynamic-workflows/workflow-git';
import type {
  CloserTurnResult,
  CloserAgentTurnRunner,
} from '../dynamic-workflows/workflow-closer';
import type { NodeRunResult, RunNodeAgentInput } from '../dynamic-workflows/workflow-agent-adapter';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Coordinator injetavel + fake do sandbox (espelha o harness do runner test).
// ---------------------------------------------------------------------------

interface CoordinatorCtx {
  phase: (name: string) => Promise<unknown>;
  agent: (arg: unknown) => Promise<unknown>;
  gate: (arg: unknown) => Promise<unknown>;
}
type Coordinator = (ctx: CoordinatorCtx) => Promise<unknown>;

function makeFakeSandboxFactory(coordinator: Coordinator): SandboxProcessFactory {
  return {
    spawn(): SandboxProcessHandle {
      let onMsg: ((raw: unknown) => void) | null = null;
      let onExit: ((code: number | null, signal: string | null) => void) | null = null;
      let killed = false;
      let nextCallId = 1;
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

      const sendToParent = (msg: SandboxChildMessage): void => {
        if (onMsg) onMsg(msg);
      };
      const callPrimitive = (primitive: string, arg: unknown): Promise<unknown> =>
        new Promise<unknown>((resolve, reject) => {
          const callId = nextCallId++;
          pending.set(callId, { resolve, reject });
          sendToParent({ t: 'call', callId, primitive: primitive as never, arg });
        });

      const ctx: CoordinatorCtx = {
        phase: (name) => callPrimitive('phase', name),
        agent: (arg) => callPrimitive('agent', arg),
        gate: (arg) => callPrimitive('gate', arg),
      };

      const handle: SandboxProcessHandle = {
        send: (message: SandboxParentMessage): void => {
          if (killed) return;
          if (message.t === 'run') {
            void (async () => {
              try {
                const value = await coordinator(ctx);
                sendToParent({ t: 'result', value: value ?? null });
              } catch (err) {
                sendToParent({ t: 'fatal', message: err instanceof Error ? err.message : String(err) });
              }
            })();
            return;
          }
          if (message.t === 'primitive-result') {
            const p = pending.get(message.callId);
            if (p) {
              pending.delete(message.callId);
              p.resolve(message.value);
            }
            return;
          }
          if (message.t === 'primitive-error') {
            const p = pending.get(message.callId);
            if (p) {
              pending.delete(message.callId);
              p.reject(new Error(message.message));
            }
            return;
          }
        },
        onMessage: (cb) => {
          onMsg = cb;
          queueMicrotask(() => sendToParent({ t: 'hello', protocol: 1 }));
        },
        onExit: (cb) => {
          onExit = cb;
        },
        kill: () => {
          if (killed) return;
          killed = true;
          if (onExit) onExit(0, null);
        },
      };
      return handle;
    },
  };
}

// ---------------------------------------------------------------------------
// CRUD fake em memoria (subset suficiente para levar um run a delivered).
// ---------------------------------------------------------------------------

interface FakeState {
  runs: Map<string, DynamicWorkflowRun>;
  definitions: Map<string, DynamicWorkflowDefinition>;
  nodeRuns: Map<string, DynamicWorkflowNodeRun>;
  events: Array<{ type: string; runId: string }>;
}

function makeRun(over?: Partial<DynamicWorkflowRun>): DynamicWorkflowRun {
  return {
    id: 'run-1',
    definitionId: 'def-1',
    chatSessionId: null,
    status: 'created',
    currentPhaseId: null,
    currentNodeId: null,
    workspaceMode: null,
    baseBranch: null,
    baseCommitSha: null,
    baseWorktreeHash: null,
    worktreePath: null,
    worktreeBranch: null,
    deliveredAt: null,
    finalizedAt: null,
    closerSessionId: null,
    closerStatus: null,
    inputJson: '{}',
    outputJson: null,
    checkpointJson: '{}',
    error: null,
    totalCostUsd: 0,
    totalDurationMs: 0,
    createdBy: 'menu',
    startedAt: null,
    updatedAt: '2026-06-12T00:00:00.000Z',
    completedAt: null,
    ...over,
  };
}

function makeManifest(): DynamicWorkflowManifest {
  return {
    version: 1,
    name: 'test-wf',
    phases: [{ id: 'Gate', name: 'Gate', order: 0 }],
    nodes: [{ id: 'gate-global', type: 'gate', phaseId: 'Gate', canResume: false, produces: [], consumes: [] }],
    parallelism: { maxConcurrentAgents: 1, parallelWritersAllowed: false },
    gates: [{ id: 'gate-global', mode: 'human', blocks: ['delivery'] }],
    estimate: { minUsd: 0, maxUsd: 0, unknownCostNodes: [] },
  };
}

function writeWorkflowJs(dir: string): string {
  const src = [
    "export const meta = { name: 'test-wf', phases: ['Gate'] };",
    'export default async function run(ctx) {',
    "  await ctx.phase('Gate');",
    '  return { ok: true };',
    '}',
  ].join('\n');
  const path = join(dir, 'workflow.js');
  writeFileSync(path, src, 'utf8');
  return path;
}

function makeFakeCrud(projectPath: string): { crud: WorkflowRunnerCrud; state: FakeState } {
  const workflowJsPath = writeWorkflowJs(projectPath);
  const definition: DynamicWorkflowDefinition = {
    id: 'def-1',
    name: 'test-wf',
    definitionVersion: 1,
    parentDefinitionId: null,
    supersedesDefinitionId: null,
    sourceType: 'builder',
    projectPath,
    specPath: null,
    specSha256: null,
    workflowJsPath,
    manifestPath: join(projectPath, 'workflow.manifest.json'),
    manifestJson: JSON.stringify(makeManifest()),
    manifestHash: 'mh',
    contextBundlePath: null,
    builderAgentId: 'dynamic-workflow-builder',
    builderModel: null,
    status: 'validated',
    createdAt: '2026-06-12T00:00:00.000Z',
    updatedAt: '2026-06-12T00:00:00.000Z',
  };
  const state: FakeState = {
    runs: new Map([['run-1', makeRun()]]),
    definitions: new Map([['def-1', definition]]),
    nodeRuns: new Map(),
    events: [],
  };
  const crud: WorkflowRunnerCrud = {
    getRun: (id) => state.runs.get(id) ?? null,
    getDefinition: (id) => state.definitions.get(id) ?? null,
    listRunsByStatus: (status) => [...state.runs.values()].filter((r) => r.status === status),
    setRunStatus: (id, status) => {
      const r = state.runs.get(id);
      if (r) state.runs.set(id, { ...r, status });
    },
    updateRun: (id, patch) => {
      const r = state.runs.get(id);
      if (r) state.runs.set(id, { ...r, ...patch } as DynamicWorkflowRun);
    },
    upsertNodeRun: (input) => {
      const nr = {
        id: input.id,
        runId: input.runId,
        nodeId: input.nodeId,
        phaseId: input.phaseId,
        type: input.type,
        agentId: input.agentId ?? null,
        status: input.status,
        attempt: input.attempt,
        inputHash: input.inputHash ?? null,
        policyHash: input.policyHash ?? null,
        policySnapshotJson: input.policySnapshotJson ?? '{}',
        inputJson: input.inputJson ?? '{}',
        outputHash: null,
        outputJson: null,
        error: null,
        failureClass: null,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        costUsd: 0,
        costStatus: null,
        tokenStatus: null,
        costUnknownReason: null,
        metricsMetadataJson: '{}',
        model: null,
        runtime: null,
        provider: null,
        toolUses: 0,
        apiRequests: 0,
        durationMs: 0,
        startedAt: input.startedAt ?? null,
        completedAt: null,
      } as DynamicWorkflowNodeRun;
      state.nodeRuns.set(input.id, nr);
      return nr;
    },
    updateNodeRun: (id, patch) => {
      const nr = state.nodeRuns.get(id);
      if (nr) Object.assign(nr, patch);
    },
    listNodeRuns: (runId) => [...state.nodeRuns.values()].filter((n) => n.runId === runId),
    insertEvent: (input) => {
      const id = state.events.length + 1;
      state.events.push({ type: input.type, runId: input.runId });
      return {
        id,
        runId: input.runId,
        nodeId: input.nodeId ?? null,
        phaseId: input.phaseId ?? null,
        seq: id,
        type: input.type,
        payloadJson: input.payloadJson ?? '{}',
        createdAt: '2026-06-12T00:00:00.000Z',
      };
    },
    recentEvents: () => [],
    insertGateDecision: (input) => ({
      id: input.id,
      runId: input.runId,
      gateId: input.gateId,
      nodeId: input.nodeId ?? null,
      mode: input.mode,
      decision: input.decision,
      decidedBy: input.decidedBy,
      reason: input.reason ?? null,
      payloadJson: input.payloadJson ?? '{}',
      createdAt: '2026-06-12T00:00:00.000Z',
    }),
    registerArtifact: (input) => ({
      id: input.id,
      runId: input.runId,
      nodeId: input.nodeId ?? null,
      kind: input.kind,
      path: input.path,
      sha256: input.sha256,
      metadataJson: input.metadataJson ?? '{}',
      createdAt: '2026-06-12T00:00:00.000Z',
    }),
    insertMessage: (input) => ({
      id: 1,
      runId: input.runId,
      nodeId: input.nodeId ?? null,
      role: input.role,
      source: input.source,
      kind: input.kind,
      content: input.content,
      toolCallsJson: input.toolCallsJson ?? null,
      agentId: input.agentId ?? null,
      createdAt: '2026-06-12T00:00:00.000Z',
    }),
    listMessages: () => [],
    costAggregate: (runId) => ({
      runId,
      totalCostUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalDurationMs: 0,
      nodeRunCount: 0,
      unknownCostNodeRuns: 0,
    }),
  };
  return { crud, state };
}

/** Git fake: repo com commits (run-worktree), squash limpo. */
function fakeGit(): (args: string[], cwd: string) => Promise<GitRunResult> {
  return async (args) => {
    const cmd = args.join(' ');
    if (cmd.includes('rev-parse --is-inside-work-tree')) return ok('true');
    if (cmd.includes('rev-parse --verify --quiet HEAD')) return ok('basesha');
    if (cmd === 'rev-parse HEAD') return ok('basesha');
    if (cmd.includes('rev-parse --abbrev-ref HEAD')) return ok('main');
    if (cmd.includes('^{tree}')) return ok('treehash');
    if (cmd.includes('rev-parse --verify --quiet refs/heads/')) return ok('basesha');
    return ok('');
  };
}
function ok(stdout: string): GitRunResult {
  return { code: 0, stdout, stderr: '' };
}

/** Adapter fake (nenhum node de agente neste manifest, mas o runner pede o tipo). */
function fakeAdapter(): (input: RunNodeAgentInput) => Promise<NodeRunResult> {
  return (input) =>
    Promise.resolve({
      ok: true,
      output: '{}',
      runtime: 'cloud',
      family: 'claude-compatible',
      cost: {
        costUsd: 0,
        costStatus: 'known',
        tokenStatus: null,
        costUnknownReason: null,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        apiRequests: 0,
        toolUses: 0,
      },
      policy: {
        runId: input.runId,
        nodeId: input.grants.nodeId,
        agentId: input.agentId,
        workspaceRoot: input.workspace.workspaceRoot,
        cwd: input.workspace.cwd,
        access: input.grants.access ?? 'read-only',
        allowedTools: [],
        deniedTools: [],
        allowedMcpServers: [],
        allowedMcpTools: [],
        allowedCommands: [],
        effectiveTools: [],
        effectiveMcpServers: [],
        policyHash: 'h',
        allowBash: false,
        allowNetwork: false,
        timeoutMs: 1000,
        idleTimeoutMs: 1000,
        costCeilingUsd: 0,
      },
      mechanism: 'canUseTool',
      durationMs: 1,
    } as NodeRunResult);
}

/** Coordinator que so abre o gate humano e retorna o veredito. */
const gateCoordinator: Coordinator = async (ctx) => {
  await ctx.phase('Gate');
  const decision = await ctx.gate({ id: 'gate-global', mode: 'human', checks: [] });
  return { ok: (decision as { ok: boolean }).ok };
};

async function waitForStatus(
  crud: WorkflowRunnerCrud,
  runId: string,
  target: string,
  timeoutMs = 2000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = crud.getRun(runId)?.status;
    if (status === target) return status;
    await new Promise((r) => setTimeout(r, 5));
  }
  return crud.getRun(runId)?.status ?? 'unknown';
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

let tmpRoot: string;

beforeEach(() => {
  vi.clearAllMocks();
  _resetWorkflowRunnerForTesting();
  _resetRunLocksForTesting();
  tmpRoot = mkdtempSync(join(tmpdir(), 'dwf-deps-'));
  mkdirSync(join(tmpRoot, 'src'), { recursive: true });
});

function cleanup(): void {
  rmSync(tmpRoot, { recursive: true, force: true });
}

/** Injeta sandbox/git/adapter fakes nas deps montadas pela fabrica (mantendo closer). */
function withFakes(
  base: WorkflowRunnerDeps,
  coordinator: Coordinator,
): WorkflowRunnerDeps {
  return {
    ...base,
    sandboxFactory: makeFakeSandboxFactory(coordinator),
    git: fakeGit(),
    now: () => '2026-06-12T00:00:00.000Z',
    runNodeAgent: fakeAdapter() as WorkflowRunnerDeps['runNodeAgent'],
    // FASE 4a-C2: o catalogo de agentes ativos vem por injecao (o default real
    // toca db.ts -> ABI trap sob Node). Fake aqui para os testes ABI-safe.
    loadActiveAgentIds: () => [],
  };
}

// ---------------------------------------------------------------------------
// Os testes.
// ---------------------------------------------------------------------------

describe('DEFECT-3: fabrica unica de deps do runner sempre carrega o closer', () => {
  it('createDefaultRunnerDeps() SEMPRE retorna closerDeps.runAgentTurn definido', () => {
    const { crud } = makeFakeCrud(tmpRoot);
    const deps = createDefaultRunnerDeps({ crud, emitIPC: () => {} });
    // O shape antigo (ensureWorkflowRunner reduzido) era { crud, emitIPC } SEM
    // closerDeps. A fabrica unica garante o turno do closer presente.
    expect(deps.closerDeps).toBeDefined();
    expect(typeof deps.closerDeps?.runAgentTurn).toBe('function');
    cleanup();
  });

  it('Inc2: createDefaultRunnerDeps() liga o narrador do cockpit por default (narrate + emit)', () => {
    const { crud } = makeFakeCrud(tmpRoot);
    const deps = createDefaultRunnerDeps({ crud, emitIPC: () => {} });
    // Producao recebe narratorDeps com narrate real (via executeAgent) + emit.
    expect(deps.narratorDeps).toBeDefined();
    expect(typeof deps.narratorDeps?.narrate).toBe('function');
    expect(typeof deps.narratorDeps?.emit).toBe('function');
    cleanup();
  });

  it('GREEN: runner construido pelo caminho do BOOT (fabrica) ABRE o closer em delivered (R4-F2/AC-28)', async () => {
    // Simula o ORDENAMENTO do boot: o runner singleton e construido PRIMEIRO via a
    // fabrica unica (com crud FAKE injetado mas closerDeps.runAgentTurn stub
    // capturavel), ANTES de qualquer getRunner() do IPC. Prova que o autoOpenCloser
    // alcanca o turno do closer (openCloserSession roda), nao o ramo "closer nao
    // configurado".
    const { crud, state } = makeFakeCrud(tmpRoot);
    const closerTurn: ReturnType<typeof vi.fn<CloserAgentTurnRunner>> = vi.fn<CloserAgentTurnRunner>(
      async (): Promise<CloserTurnResult> => ({ ok: true, output: 'walkthrough da entrega', costUsd: 0 }),
    );
    const bootDeps = withFakes(
      createDefaultRunnerDeps({
        crud,
        emitIPC: () => {},
        closerRunAgentTurn: closerTurn,
      }),
      gateCoordinator,
    );
    // Caminho do boot: getWorkflowRunner constroi o singleton com ESTAS deps.
    const runner = getWorkflowRunner(bootDeps);

    await runner.start('run-1');
    const blocked = await waitForStatus(crud, 'run-1', 'blocked');
    expect(blocked).toBe('blocked');

    await runner.approveGate('run-1', 'gate-global', { decision: 'approve' });
    // SM-48: a entrega AUTO-completa apos o walkthrough do closer
    // (delivered -> completed). O terminal e `completed`.
    const terminal = await waitForStatus(crud, 'run-1', 'completed');
    expect(terminal).toBe('completed');
    // A prova: o closer foi alcancado (sessao aberta + turno), nao pulado.
    expect(closerTurn).toHaveBeenCalled();
    expect(state.events.some((e) => e.type === 'closer-auto-opened')).toBe(true);
    // SM-48: a auto-finalizacao fecha a sessao do closer (closer_status='closed').
    expect(crud.getRun('run-1')?.closerStatus).toBe('closed');
    expect(state.events.some((e) => e.type === 'workflow-finalized')).toBe(true);
    cleanup();
  });

  it('GREEN: o caminho do IPC reusa a MESMA fabrica - tambem nasce com closer', async () => {
    // O getRunner()/wiring do IPC tambem chama createDefaultRunnerDeps(); aqui
    // provamos que construir por esse caminho (a 2a fonte de construcao) tambem
    // resulta em closerDeps presente. Como o singleton e first-caller-wins, resetamos
    // e construimos do zero por este caminho.
    const { crud } = makeFakeCrud(tmpRoot);
    const closerTurn: ReturnType<typeof vi.fn<CloserAgentTurnRunner>> = vi.fn<CloserAgentTurnRunner>(
      async (): Promise<CloserTurnResult> => ({ ok: true, output: 'ok', costUsd: 0 }),
    );
    const ipcDeps = withFakes(
      createDefaultRunnerDeps({
        crud,
        emitIPC: () => {},
        closerRunAgentTurn: closerTurn,
      }),
      gateCoordinator,
    );
    const runner = getWorkflowRunner(ipcDeps);
    await runner.start('run-1');
    await waitForStatus(crud, 'run-1', 'blocked');
    await runner.approveGate('run-1', 'gate-global', { decision: 'approve' });
    // SM-48: a entrega AUTO-completa (delivered -> completed) apos o closer.
    expect(await waitForStatus(crud, 'run-1', 'completed')).toBe('completed');
    expect(closerTurn).toHaveBeenCalled();
    cleanup();
  });

  it('RED-no-codigo-antigo: deps REDUZIDAS { crud, emitIPC } (shape antigo do boot) NAO abrem o closer', async () => {
    // Reproduz o BUG: o ensureWorkflowRunner antigo montava deps sem closerDeps.
    // Com esse shape, o autoOpenCloser cai em buildCloserDeps() -> null -> loga
    // "closer nao configurado" e NAO abre a sessao. Este teste documenta a regressao
    // (e seria o RED do shape antigo); a fabrica unica (testes acima) e a correcao.
    const { crud, state } = makeFakeCrud(tmpRoot);
    const reducedDeps: WorkflowRunnerDeps = withFakes(
      { crud, emitIPC: () => {} }, // SEM closerDeps - exatamente o shape antigo.
      gateCoordinator,
    );
    const runner = new WorkflowRunner(reducedDeps);
    await runner.start('run-1');
    await waitForStatus(crud, 'run-1', 'blocked');
    await runner.approveGate('run-1', 'gate-global', { decision: 'approve' });
    // SM-48: a entrega AUTO-completa (delivered -> completed) mesmo sem closer
    // configurado (a auto-finalizacao usa buildFinalizeDeps, que nao precisa de
    // turno de agente). A prova do shape antigo: o closer (sessao/turno) NAO abre.
    const terminal = await waitForStatus(crud, 'run-1', 'completed');
    expect(terminal).toBe('completed');
    expect(state.events.some((e) => e.type === 'closer-auto-opened')).toBe(false);
    cleanup();
  });
});
