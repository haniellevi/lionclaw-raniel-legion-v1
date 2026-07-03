/**
 * DEFECT-4 (integracao): a RESILIENCIA da S17 esta LIGADA no caminho de producao.
 *
 * O defeito: `handleProviderFailure`, `detectPolicyInvalidation` e
 * `startStallWatchdog` (workflow-runner) eram CODIGO MORTO - testados isolados
 * (dynamic-workflow-resilience.test) mas sem NENHUM call site de producao. O
 * caminho de falha do `agent()` na host API persistia o failure_class, emitia
 * `node-failed` e devolvia `null` ao script SEM nunca avisar o runner. Resultado:
 *  - AC-22 (limite de provedor -> auto-retry/backoff -> blocked com pendingDecision
 *    provider, em vez de morrer) NAO era entregue end-to-end;
 *  - 10.1 (resume sem chamar detectPolicyInvalidation -> reuso de cache mesmo com
 *    policy mudada) nao era exigido;
 *  - watchdog de stall (13.8) nunca era armado.
 *
 * Estes testes ligam a host API REAL (`createWorkflowHostApi`, o seam que estava
 * morto) a um `WorkflowRunner` REAL, compartilhando UMA CRUD em memoria, com o
 * hook `onNodeFailed` roteado para o runner EXATAMENTE como `execute()` faz
 * (onNodeFailed -> handleProviderFailure via FailureClassificationInput). Provam o
 * comportamento OBSERVAVEL de producao:
 *  - provider-limit no `agent()` -> o hook dispara -> retry agendado (backoff) e,
 *    ao esgotar, run BLOCKED com pendingDecision provider (NUNCA failed) - AC-22;
 *  - `resume()` roda detectPolicyInvalidation: policy_hash mudou => bloqueia e NAO
 *    re-executa (exige aceite humano) - 10.1; o aceite (acceptPolicyChange)
 *    destrava;
 *  - o watchdog de stall ARMA quando o node entra em `running` (evento node-started
 *    do host roteado pelo runner) e CANCELA quando o node sai - 13.8.
 *
 * RED no codigo ANTES do fix: a host API nao tinha o hook `onNodeFailed`, entao a
 * primeira prova nunca veria `node-failed-hook`/`blocked-provider`; o resume nao
 * chamava detectPolicyInvalidation (re-executaria com cache stale); o watchdog
 * nunca armava (activeCount=0). ABI-safe: importa SO modulos de servico; CRUD/
 * adapter/timer sao fakes injetados; nem db.ts nem better-sqlite3 entram no grafo.
 *
 * specRefs: 7.3, 10.1, 10.4, 13.8; AC-22, AC-25.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createWorkflowHostApi,
  type HostApiCrud,
  type HostApiDeps,
  type HostApiRunContext,
  type GateGate,
  type PendingGateResolution,
} from '../dynamic-workflows/workflow-host-api';
import {
  WorkflowRunner,
  _resetRunLocksForTesting,
  _resetWorkflowRunnerForTesting,
  type WorkflowRunnerCrud,
  type WorkflowRunnerDeps,
  type WorkflowTimerHandle,
} from '../dynamic-workflows/workflow-runner';
import type {
  NodeRunResult,
  RunNodeAgentInput,
} from '../dynamic-workflows/workflow-agent-adapter';
import type {
  DynamicWorkflowRun,
  DynamicWorkflowDefinition,
  DynamicWorkflowManifest,
  DynamicWorkflowNodeRun,
  DynamicWorkflowNodeRunUpsertInput,
  DynamicWorkflowNodeRunPatch,
  DynamicWorkflowEvent,
  DynamicWorkflowEventInsertInput,
  DynamicWorkflowGateDecisionInsertInput,
  DynamicWorkflowMessageInsertInput,
} from '../dynamic-workflows/types';

const FIXED_NOW = '2026-06-12T12:00:00.000Z';

// ---------------------------------------------------------------------------
// Timer FAKE (igual ao da dynamic-workflow-resilience.test): agenda e dispara
// manualmente, sem tempo real.
// ---------------------------------------------------------------------------

interface FakeTimer {
  delayMs: number;
  cb: () => void;
  cancelled: boolean;
}

class FakeScheduler {
  private timers: FakeTimer[] = [];
  schedule = (delayMs: number, cb: () => void): WorkflowTimerHandle => {
    const t: FakeTimer = { delayMs, cb, cancelled: false };
    this.timers.push(t);
    return { cancel: () => { t.cancelled = true; } };
  };
  flush(): void {
    const active = this.timers.filter((t) => !t.cancelled);
    this.timers = [];
    for (const t of active) t.cb();
  }
  activeCount(): number {
    return this.timers.filter((t) => !t.cancelled).length;
  }
  lastDelayMs(): number | null {
    const active = this.timers.filter((t) => !t.cancelled);
    return active.length ? active[active.length - 1].delayMs : null;
  }
}

/**
 * Drena as microtasks pendentes (o `void handleProviderFailure(...)` fire-and-forget
 * da glue de producao). handleProviderFailure assenta seus efeitos de forma sincrona
 * (sem await antes do return); este flush apenas garante que a Promise ja resolvida
 * e seu `.catch` foram processados antes de inspecionar o estado.
 */
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

/**
 * `handleNodeFailed` so consome `state.runId`; um stub com esse campo basta como
 * ActiveRunState para dirigir a glue REAL de producao sem montar todo o estado.
 */
interface ActiveRunStateLike {
  runId: string;
}

/** Forma do payload que a host API passa ao hook `onNodeFailed` (execute() L546). */
interface NodeFailedHookInput {
  nodeId: string;
  attempt: number;
  failureClass: string | null;
  runtime: string;
  error: unknown;
  errorMessage?: string | null;
  recoverable: boolean;
}

/**
 * Chama a glue PRIVADA `runner.handleNodeFailed(state, input)` exatamente como
 * `execute()` faz na producao. Centraliza o cast (o metodo e privado de proposito;
 * o teste prova o comportamento de producao, nao a API publica).
 */
function callHandleNodeFailed(
  runner: WorkflowRunner,
  state: ActiveRunStateLike,
  input: NodeFailedHookInput,
): void {
  (runner as unknown as {
    handleNodeFailed: (s: ActiveRunStateLike, i: NodeFailedHookInput) => void;
  }).handleNodeFailed(state, input);
}

// ---------------------------------------------------------------------------
// CRUD em memoria COMPARTILHADA entre a host API e o runner (um so estado de
// run/node_runs/eventos). E o ponto-chave: o que a host API persiste no caminho
// de falha o runner enxerga na hora de bloquear/agendar.
// ---------------------------------------------------------------------------

interface SharedState {
  runs: Map<string, DynamicWorkflowRun>;
  definitions: Map<string, DynamicWorkflowDefinition>;
  nodeRuns: DynamicWorkflowNodeRun[];
  events: Array<{ type: string; runId: string; nodeId: string | null; payload: unknown }>;
  gateDecisions: DynamicWorkflowGateDecisionInsertInput[];
  messages: DynamicWorkflowMessageInsertInput[];
  checkpointByRun: Map<string, string>;
}

function makeManifest(): DynamicWorkflowManifest {
  return {
    version: 1,
    name: 'res-wiring',
    phases: [{ id: 'Implementar', name: 'Implementar', order: 0 }],
    nodes: [
      {
        id: 'coder',
        type: 'agent',
        phaseId: 'Implementar',
        agentId: 'a-coder',
        access: 'read-only',
        canResume: true,
        produces: ['impl'],
        consumes: [],
      },
    ],
    parallelism: { maxConcurrentAgents: 1, parallelWritersAllowed: false },
    gates: [],
    estimate: { minUsd: 0, maxUsd: 1, unknownCostNodes: [] },
  };
}

function makeRun(over?: Partial<DynamicWorkflowRun>): DynamicWorkflowRun {
  return {
    id: 'run-1',
    definitionId: 'def-1',
    chatSessionId: null,
    status: 'running',
    currentPhaseId: 'Implementar',
    currentNodeId: 'coder',
    workspaceMode: 'fresh-project',
    baseBranch: 'main',
    baseCommitSha: 'base-sha',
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
    startedAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
    completedAt: null,
    ...over,
  };
}

function makeDefinition(): DynamicWorkflowDefinition {
  return {
    id: 'def-1',
    name: 'res-wiring',
    definitionVersion: 1,
    parentDefinitionId: null,
    supersedesDefinitionId: null,
    sourceType: 'builder',
    projectPath: '/tmp/proj',
    specPath: null,
    specSha256: null,
    workflowJsPath: '/tmp/proj/.lionclaw/workflows/run-1/workflow.js',
    manifestPath: '/tmp/proj/.lionclaw/workflows/run-1/workflow.manifest.json',
    manifestJson: JSON.stringify(makeManifest()),
    manifestHash: 'mh',
    contextBundlePath: null,
    builderAgentId: 'dynamic-workflow-builder',
    builderModel: null,
    status: 'validated',
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  };
}

function nodeRunFromUpsert(input: DynamicWorkflowNodeRunUpsertInput): DynamicWorkflowNodeRun {
  return {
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
  };
}

function makeSharedCrud(state: SharedState): {
  hostCrud: HostApiCrud;
  runnerCrud: WorkflowRunnerCrud;
} {
  let eventSeq = 0;
  const recordEvent = (input: DynamicWorkflowEventInsertInput): DynamicWorkflowEvent => {
    eventSeq += 1;
    let payload: unknown = {};
    try {
      payload = input.payloadJson ? JSON.parse(input.payloadJson) : {};
    } catch {
      payload = input.payloadJson;
    }
    state.events.push({ type: input.type, runId: input.runId, nodeId: input.nodeId ?? null, payload });
    return {
      id: eventSeq,
      runId: input.runId,
      nodeId: input.nodeId ?? null,
      phaseId: input.phaseId ?? null,
      seq: eventSeq,
      type: input.type,
      payloadJson: input.payloadJson ?? '{}',
      createdAt: FIXED_NOW,
    };
  };

  const upsertNodeRun = (input: DynamicWorkflowNodeRunUpsertInput): DynamicWorkflowNodeRun => {
    const nr = nodeRunFromUpsert(input);
    state.nodeRuns.push(nr);
    return nr;
  };
  const updateNodeRun = (id: string, patch: DynamicWorkflowNodeRunPatch): void => {
    const nr = state.nodeRuns.find((n) => n.id === id);
    if (nr) Object.assign(nr, patch);
  };

  const getRun = (id: string) => state.runs.get(id) ?? null;
  const updateRun = (id: string, patch: Partial<DynamicWorkflowRun>): void => {
    const r = state.runs.get(id);
    if (r) state.runs.set(id, { ...r, ...patch } as DynamicWorkflowRun);
  };

  const hostCrud: HostApiCrud = {
    upsertNodeRun,
    updateNodeRun,
    insertEvent: recordEvent,
    insertGateDecision: (input) => {
      state.gateDecisions.push(input);
      return {
        id: input.id,
        runId: input.runId,
        gateId: input.gateId,
        nodeId: input.nodeId ?? null,
        mode: input.mode,
        decision: input.decision,
        decidedBy: input.decidedBy,
        reason: input.reason ?? null,
        payloadJson: input.payloadJson ?? '{}',
        createdAt: FIXED_NOW,
      };
    },
    registerArtifact: (input) => ({
      id: input.id,
      runId: input.runId,
      nodeId: input.nodeId ?? null,
      kind: input.kind,
      path: input.path,
      sha256: input.sha256,
      metadataJson: input.metadataJson ?? '{}',
      createdAt: FIXED_NOW,
    }),
    getRunCheckpoint: (runId) => state.checkpointByRun.get(runId) ?? getRun(runId)?.checkpointJson ?? null,
    persistRunCheckpoint: (runId, checkpointJson) => {
      state.checkpointByRun.set(runId, checkpointJson);
      updateRun(runId, { checkpointJson });
    },
    runSpentUsd: (runId) => getRun(runId)?.totalCostUsd ?? 0,
    addRunCost: (runId, addUsd, addDurationMs) => {
      const r = getRun(runId);
      if (!r) return;
      updateRun(runId, {
        totalCostUsd: r.totalCostUsd + addUsd,
        totalDurationMs: r.totalDurationMs + addDurationMs,
      });
    },
    patchRun: (runId, patch) => {
      const runPatch: Partial<DynamicWorkflowRun> = {};
      if (patch.status !== undefined) runPatch.status = patch.status;
      if (patch.currentPhaseId !== undefined) runPatch.currentPhaseId = patch.currentPhaseId;
      if (patch.currentNodeId !== undefined) runPatch.currentNodeId = patch.currentNodeId;
      if (patch.error !== undefined) runPatch.error = patch.error;
      if (patch.pendingDecisionJson !== undefined) {
        const r = getRun(runId);
        let input: Record<string, unknown> = {};
        try {
          input = JSON.parse(r?.inputJson || '{}');
        } catch {
          input = {};
        }
        const pd = JSON.parse(patch.pendingDecisionJson) as { pendingDecision?: unknown };
        if (pd.pendingDecision) input.pendingDecision = pd.pendingDecision;
        else delete input.pendingDecision;
        runPatch.inputJson = JSON.stringify(input);
      }
      updateRun(runId, runPatch);
    },
  };

  const runnerCrud: WorkflowRunnerCrud = {
    getRun,
    getDefinition: (id) => state.definitions.get(id) ?? null,
    listRunsByStatus: (status) => [...state.runs.values()].filter((r) => r.status === status),
    setRunStatus: (id, status) => updateRun(id, { status }),
    updateRun,
    upsertNodeRun,
    updateNodeRun,
    listNodeRuns: (runId) => state.nodeRuns.filter((n) => n.runId === runId),
    insertEvent: recordEvent,
    recentEvents: () => [],
    insertGateDecision: hostCrud.insertGateDecision,
    registerArtifact: hostCrud.registerArtifact,
    insertMessage: (input: DynamicWorkflowMessageInsertInput) => {
      state.messages.push(input);
      return {
        id: state.messages.length,
        runId: input.runId,
        nodeId: input.nodeId ?? null,
        role: input.role,
        source: input.source,
        kind: input.kind,
        content: input.content,
        toolCallsJson: input.toolCallsJson ?? null,
        agentId: input.agentId ?? null,
        createdAt: FIXED_NOW,
      };
    },
    listMessages: () => [],
    costAggregate: (runId) => ({
      runId,
      totalCostUsd: getRun(runId)?.totalCostUsd ?? 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalDurationMs: 0,
      nodeRunCount: 0,
      unknownCostNodeRuns: 0,
    }),
  };

  return { hostCrud, runnerCrud };
}

/** NodeRunResult de FALHA recuperavel (provider-limit) - o que o adapter devolve. */
function makeProviderLimitFailure(input: RunNodeAgentInput): NodeRunResult {
  return {
    ok: false,
    output: '',
    runtime: 'cloud',
    family: 'claude-compatible',
    failureClass: 'provider-limit',
    errorMessage: 'rate limit exceeded',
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
      policyHash: `hash-${input.grants.nodeId}`,
      allowBash: false,
      allowNetwork: false,
      timeoutMs: 1000,
      idleTimeoutMs: 1000,
      costCeilingUsd: 0,
    },
    mechanism: 'canUseTool',
    durationMs: 5,
  };
}

function makeRunDir(): string {
  return mkdtempSync(join(tmpdir(), 'dwf-res-wiring-'));
}

beforeEach(() => {
  _resetRunLocksForTesting();
  _resetWorkflowRunnerForTesting();
});

// ===========================================================================
// AC-22 (end-to-end): provider-limit no agent() REAL -> hook onNodeFailed ->
// runner.handleProviderFailure -> retry agendado e, ao esgotar, BLOCKED provider.
// ===========================================================================

describe('DEFECT-4: host agent() falha -> onNodeFailed -> handleProviderFailure (AC-22)', () => {
  it('o caminho de falha do agent() DISPARA o hook onNodeFailed (era codigo morto)', async () => {
    const state: SharedState = {
      runs: new Map([['run-1', makeRun()]]),
      definitions: new Map([['def-1', makeDefinition()]]),
      nodeRuns: [],
      events: [],
      gateDecisions: [],
      messages: [],
      checkpointByRun: new Map(),
    };
    const { hostCrud } = makeSharedCrud(state);
    const runDir = makeRunDir();

    const hookCalls: Array<{ nodeId: string; recoverable: boolean; runtime: string }> = [];
    const gateGate: GateGate = {
      awaitDecision: () => new Promise<PendingGateResolution>(() => {}),
    };
    const ctx: HostApiRunContext = {
      runId: 'run-1',
      manifest: makeManifest(),
      workspaceRoot: runDir,
      runDir,
      budgetTotalUsd: 0,
      abortSignal: new AbortController().signal,
      onNodeFailed: (input) =>
        hookCalls.push({ nodeId: input.nodeId, recoverable: input.recoverable, runtime: input.runtime }),
    };
    const deps: HostApiDeps = {
      crud: hostCrud,
      gateGate,
      runNodeAgent: (input) => Promise.resolve(makeProviderLimitFailure(input)),
      emit: () => {},
      now: () => FIXED_NOW,
      generateId: (p) => `${p}_x`,
    };
    const api = createWorkflowHostApi(ctx, deps);

    // agent() falha recuperavel: DEVOLVE null (contrato 7.3 inalterado) E dispara o
    // hook (a correcao do DEFECT-4). Antes do fix, o hook nao existia.
    const out = await api.agent({ id: 'coder', agentId: 'a-coder', access: 'read-only', prompt: 'x' });
    expect(out).toBeNull();
    expect(hookCalls.length).toBe(1);
    expect(hookCalls[0]).toMatchObject({ nodeId: 'coder', recoverable: true, runtime: 'cloud' });

    rmSync(runDir, { recursive: true, force: true });
  });

  it('agent() provider-limit x3 via hook -> runner agenda retry e termina BLOCKED provider (nunca failed)', async () => {
    const state: SharedState = {
      runs: new Map([['run-1', makeRun()]]),
      definitions: new Map([['def-1', makeDefinition()]]),
      nodeRuns: [],
      events: [],
      gateDecisions: [],
      messages: [],
      checkpointByRun: new Map(),
    };
    const { hostCrud, runnerCrud } = makeSharedCrud(state);
    const scheduler = new FakeScheduler();
    const runnerDeps: WorkflowRunnerDeps = {
      crud: runnerCrud,
      emitIPC: () => {},
      now: () => FIXED_NOW,
      scheduleTimer: scheduler.schedule,
    };
    const runner = new WorkflowRunner(runnerDeps);
    const runDir = makeRunDir();

    // DEFECT-4: o `onNodeFailed` roteia para a GLUE REAL de producao
    // `runner.handleNodeFailed(state, input)` - EXATAMENTE como execute() faz na
    // linha 546. NAO remontamos attemptsMade aqui: e a producao (handleNodeFailed)
    // que deriva o `attemptsMade` da trilha duravel (node_runs). O teste so existe
    // para provar que essa glue escala para blocked. CRITICO: em producao o
    // host-api e recriado a cada attempt (resume), entao `input.attempt` do host
    // (attemptByNode) volta a 1 SEMPRE; se a glue usasse esse contador, decideRetry
    // jamais escalaria (RED do DEFECT-4). Como recriamos a host API por attempt
    // (abaixo), reproduzimos fielmente input.attempt=1 em todo ciclo.
    const gateGate: GateGate = {
      awaitDecision: () => new Promise<PendingGateResolution>(() => {}),
    };
    // handleNodeFailed so le `state.runId`; um stub minimo basta como ActiveRunState.
    const callState = { runId: 'run-1' } as unknown as ActiveRunStateLike;
    const ctx: HostApiRunContext = {
      runId: 'run-1',
      manifest: makeManifest(),
      workspaceRoot: runDir,
      runDir,
      budgetTotalUsd: 0,
      abortSignal: new AbortController().signal,
      onNodeFailed: (input) => {
        // Glue REAL (execute() linha 546). handleNodeFailed e privado: o teste o
        // alcanca pela mesma assinatura que a producao usa.
        callHandleNodeFailed(runner, callState, input);
      },
    };
    const deps: HostApiDeps = {
      crud: hostCrud,
      gateGate,
      runNodeAgent: (input) => Promise.resolve(makeProviderLimitFailure(input)),
      emit: (e) => runnerCrud.insertEvent({ runId: e.runId, type: e.type, nodeId: e.nodeId ?? null, payloadJson: JSON.stringify(e.payload ?? {}) }),
      now: () => FIXED_NOW,
      generateId: (p) => `${p}_${state.nodeRuns.length}`,
    };

    // Tres falhas consecutivas do MESMO node. A host API detecta id duplicado por
    // execucao, entao recriamos a host API por attempt (cada attempt e uma nova
    // passagem do coordinator num resume; o attemptByNode/seenNodeIds e
    // por-execucao -> input.attempt volta a 1). O estado de run/node_runs persiste
    // na CRUD compartilhada entre as passagens (a verdade duravel que a glue conta).
    for (let attempt = 1; attempt <= 3; attempt++) {
      const api = createWorkflowHostApi(ctx, deps);
      const out = await api.agent({ id: 'coder', agentId: 'a-coder', access: 'read-only', prompt: 'x' });
      expect(out).toBeNull();
      // Drena o handleProviderFailure fire-and-forget desta attempt ANTES da proxima
      // (a proxima attempt re-cria a node_run em `running`; o bloqueio/interrupt da
      // attempt anterior precisa ter assentado na ordem certa).
      await flushMicrotasks();
    }
    await flushMicrotasks();

    const run = state.runs.get('run-1');
    // AC-22: o run terminou BLOCKED com pendingDecision provider, NUNCA failed.
    expect(run?.status).toBe('blocked');
    expect(run?.status).not.toBe('failed');
    const pd = JSON.parse(run?.inputJson || '{}').pendingDecision as { type?: string; failureClass?: string } | undefined;
    expect(pd?.type).toBe('provider');
    expect(pd?.failureClass).toBe('provider-limit');
    // Retries com backoff aconteceram nas 2 primeiras falhas e a 3a escalou.
    const retryCount = state.events.filter((e) => e.type === 'node-retry-scheduled').length;
    expect(retryCount).toBe(2);
    expect(state.events.some((e) => e.type === 'run-blocked-provider')).toBe(true);

    rmSync(runDir, { recursive: true, force: true });
  });

  it('DEFECT-4: a GLUE handleNodeFailed deriva attemptsMade DURAVEL e escala (RED no codigo antigo)', () => {
    // Prova DIRETA da glue de producao, sem host-api: dirigimos handleNodeFailed com
    // input.attempt=1 SEMPRE (a condicao real - host-api recriado por ciclo zera o
    // contador). No codigo ANTES do DEFECT-4 (attemptsMade = Math.max(1,
    // input.attempt) = 1 sempre) decideRetry retornaria shouldRetry para sempre e o
    // run NUNCA bloquearia: finalStatus=running, retrySched cresce sem limite. Com o
    // fix (attemptsMade derivado de node_runs) escala para blocked ao 3o ciclo.
    const state: SharedState = {
      runs: new Map([['run-1', makeRun()]]),
      definitions: new Map([['def-1', makeDefinition()]]),
      nodeRuns: [],
      events: [],
      gateDecisions: [],
      messages: [],
      checkpointByRun: new Map(),
    };
    const { runnerCrud } = makeSharedCrud(state);
    const scheduler = new FakeScheduler();
    const runner = new WorkflowRunner({
      crud: runnerCrud,
      emitIPC: () => {},
      now: () => FIXED_NOW,
      scheduleTimer: scheduler.schedule,
    });
    const callState = { runId: 'run-1' } as unknown as ActiveRunStateLike;

    const statuses: string[] = [];
    for (let cycle = 1; cycle <= 3; cycle++) {
      // Fiel a producao: a host API marca a node_run desta attempt como `failed` no
      // caminho de falha recuperavel (workflow-host-api, updateNodeRun status=failed)
      // ANTES de disparar onNodeFailed. Replicamos criando-a ja `failed`, de modo que
      // a contagem duravel inclua a tentativa corrente (sem +1 na producao).
      runnerCrud.upsertNodeRun({
        id: `nr-${cycle}`,
        runId: 'run-1',
        nodeId: 'coder',
        phaseId: 'Implementar',
        type: 'agent',
        agentId: 'a-coder',
        status: 'failed',
        attempt: 1, // attemptByNode do host zera por ciclo (resume) -> attempt=1 sempre
        startedAt: FIXED_NOW,
      });
      callHandleNodeFailed(runner, callState, {
        nodeId: 'coder',
        attempt: 1,
        failureClass: 'provider-limit',
        runtime: 'cloud',
        error: 'rate limit exceeded',
        errorMessage: 'rate limit exceeded',
        recoverable: true,
      });
      statuses.push(state.runs.get('run-1')?.status ?? '?');
    }

    // handleProviderFailure roda sincrono o suficiente (markNodeAttemptInterrupted +
    // decideRetry + emit/setRunStatus) para os efeitos assentarem; o void/.catch so
    // envolve a Promise ja resolvida. Ciclos 1-2 -> interrupted (retry agendado);
    // ciclo 3 -> blocked (esgotou maxAutoRetries=3).
    expect(statuses[0]).toBe('interrupted');
    expect(statuses[1]).toBe('interrupted');
    expect(state.runs.get('run-1')?.status).toBe('blocked');
    expect(state.runs.get('run-1')?.status).not.toBe('running');
    const retryCount = state.events.filter((e) => e.type === 'node-retry-scheduled').length;
    expect(retryCount).toBe(2);
    expect(state.events.some((e) => e.type === 'run-blocked-provider')).toBe(true);
    const pd = JSON.parse(state.runs.get('run-1')?.inputJson || '{}').pendingDecision as
      | { type?: string; retriesExhausted?: boolean }
      | undefined;
    expect(pd?.type).toBe('provider');
    expect(pd?.retriesExhausted).toBe(true);
  });
});

// ===========================================================================
// 10.1 (end-to-end): resume() chama detectPolicyInvalidation.
// ===========================================================================

describe('DEFECT-4: resume() roda detectPolicyInvalidation (10.1)', () => {
  it('policy_hash mudou -> resume NAO re-executa, bloqueia exigindo aceite humano', async () => {
    const completed: DynamicWorkflowNodeRun = {
      ...nodeRunFromUpsert({
        id: 'nr-coder-1',
        runId: 'run-1',
        nodeId: 'coder',
        phaseId: 'Implementar',
        type: 'agent',
        agentId: 'a-coder',
        status: 'completed',
        attempt: 1,
        policyHash: 'ph-old',
      }),
      status: 'completed',
      policyHash: 'ph-old',
    };
    const state: SharedState = {
      runs: new Map([['run-1', makeRun({ status: 'interrupted' })]]),
      definitions: new Map([['def-1', makeDefinition()]]),
      nodeRuns: [completed],
      events: [],
      gateDecisions: [],
      messages: [],
      checkpointByRun: new Map(),
    };
    const { runnerCrud } = makeSharedCrud(state);
    const scheduler = new FakeScheduler();
    const runner = new WorkflowRunner({
      crud: runnerCrud,
      emitIPC: () => {},
      now: () => FIXED_NOW,
      scheduleTimer: scheduler.schedule,
      // Resolver de policy injetado: devolve hash DIFERENTE do registrado (ph-old).
      resolvePolicyHashForNode: () => 'ph-new',
    });

    const res = await runner.resume('run-1');
    // Resume RECUSA re-executar: o run foi bloqueado por mudanca de policy (10.1).
    expect('error' in res).toBe(true);
    expect(state.runs.get('run-1')?.status).toBe('blocked');
    const pd = JSON.parse(state.runs.get('run-1')?.inputJson || '{}').pendingDecision as { policyChanged?: boolean } | undefined;
    expect(pd?.policyChanged).toBe(true);
    expect(state.events.some((e) => e.type === 'cache-invalidated:policy-changed' && e.nodeId === 'coder')).toBe(true);
  });

  it('aceite humano (acceptPolicyChange) destrava o bloqueio de policy-changed', async () => {
    const state: SharedState = {
      runs: new Map([
        [
          'run-1',
          makeRun({
            status: 'blocked',
            inputJson: JSON.stringify({
              pendingDecision: { type: 'provider', id: 'policy-changed', policyChanged: true, invalidatedNodeIds: ['coder'] },
            }),
          }),
        ],
      ]),
      definitions: new Map([['def-1', makeDefinition()]]),
      nodeRuns: [],
      events: [],
      gateDecisions: [],
      messages: [],
      checkpointByRun: new Map(),
    };
    const { runnerCrud } = makeSharedCrud(state);
    const scheduler = new FakeScheduler();
    const runner = new WorkflowRunner({
      crud: runnerCrud,
      emitIPC: () => {},
      now: () => FIXED_NOW,
      scheduleTimer: scheduler.schedule,
      // Sem sandboxFactory real: o resume vai tentar start() e parar cedo (sem
      // worktree real, fresh-project). O que provamos aqui e que o aceite LIMPA o
      // pendingDecision e o run sai de blocked (nao continua exigindo decisao).
      resolvePolicyHashForNode: () => 'ph-new',
    });

    // acceptPolicyChange destrava: o bloqueio policy-changed e limpo e o run vira
    // interrupted antes de prosseguir. Provamos o aceite (evento + pendingDecision
    // limpo); a re-execucao real depende de sandbox/disco (fora deste teste).
    await runner.resume('run-1', { acceptPolicyChange: true });
    const run = state.runs.get('run-1');
    const pd = JSON.parse(run?.inputJson || '{}').pendingDecision;
    expect(pd).toBeUndefined();
    expect(state.events.some((e) => e.type === 'policy-change-accepted')).toBe(true);
  });
});

// ===========================================================================
// 13.8 (end-to-end): o watchdog de stall ARMA quando o node entra em running.
// ===========================================================================

describe('DEFECT-4: stall watchdog arma no node-started (13.8)', () => {
  it('evento node-started (emitido pelo host) ARMA o watchdog; node-completed CANCELA', () => {
    const state: SharedState = {
      runs: new Map([['run-1', makeRun()]]),
      definitions: new Map([['def-1', makeDefinition()]]),
      nodeRuns: [],
      events: [],
      gateDecisions: [],
      messages: [],
      checkpointByRun: new Map(),
    };
    const { runnerCrud } = makeSharedCrud(state);
    const scheduler = new FakeScheduler();
    const runner = new WorkflowRunner({
      crud: runnerCrud,
      emitIPC: () => {},
      now: () => FIXED_NOW,
      scheduleTimer: scheduler.schedule,
    });

    // A host API emite node-started quando o node entra em running. Aqui ligamos
    // o emit do host ao runner.emit (como execute() faz: hostDeps.emit = this.emit),
    // entao um node-started ARMA o watchdog (3min) e node-completed CANCELA.
    const hostEmit = (e: { runId: string; type: string; nodeId?: string | null; payload?: unknown }) =>
      // @ts-expect-error acesso ao emit privado: este teste exercita o roteamento
      // node-started -> startStallWatchdog que execute() faz via hostDeps.emit.
      runner.emit(e);

    expect(scheduler.activeCount()).toBe(0);
    hostEmit({ runId: 'run-1', type: 'node-started', nodeId: 'coder', payload: {} });
    // Armou: 1 timer ativo com o STALL_WATCHDOG_MS (3min).
    expect(scheduler.activeCount()).toBe(1);
    expect(scheduler.lastDelayMs()).toBe(3 * 60 * 1000);

    hostEmit({ runId: 'run-1', type: 'node-completed', nodeId: 'coder', payload: {} });
    // Cancelou ao sair de running.
    expect(scheduler.activeCount()).toBe(0);
  });

  it('o watchdog dispara node-stalled apos 3min sem progresso (flush do timer)', () => {
    const state: SharedState = {
      runs: new Map([['run-1', makeRun()]]),
      definitions: new Map([['def-1', makeDefinition()]]),
      nodeRuns: [{ ...nodeRunFromUpsert({ id: 'nr-coder-1', runId: 'run-1', nodeId: 'coder', phaseId: 'Implementar', type: 'agent', agentId: 'a-coder', status: 'running', attempt: 1 }), status: 'running' }],
      events: [],
      gateDecisions: [],
      messages: [],
      checkpointByRun: new Map(),
    };
    const { runnerCrud } = makeSharedCrud(state);
    const scheduler = new FakeScheduler();
    const runner = new WorkflowRunner({
      crud: runnerCrud,
      emitIPC: () => {},
      now: () => FIXED_NOW,
      scheduleTimer: scheduler.schedule,
    });

    // @ts-expect-error roteamento node-started -> startStallWatchdog (emit privado).
    runner.emit({ runId: 'run-1', type: 'node-started', nodeId: 'coder', payload: {} });
    scheduler.flush();
    expect(state.events.some((e) => e.type === 'node-stalled' && e.nodeId === 'coder')).toBe(true);
  });
});
