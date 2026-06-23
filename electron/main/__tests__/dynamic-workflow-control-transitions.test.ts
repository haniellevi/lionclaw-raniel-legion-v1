/**
 * Testes das TRANSICOES de controle do runner do Dynamic Workflow (SPEC-010, P0-
 * RUNNER: SM-9/SM-20/SM-2/SM-22). O runner GRAVAVA o pedido de controle mas NAO
 * completava a transicao (provado em runtime: abort emitia evento mas o run seguia;
 * reject gravava decisao mas planner-r{n+1} nunca nascia; resume nao re-executava).
 *
 * Cobre, de ponta a ponta via o fake-sandbox in-process (mesmo protocolo do
 * runner.test):
 *  - PAUSE -> RESUME re-executa: a pausa para limpo (libera o lock); o resume
 *    RE-ADQUIRE o lock e re-roda do checkpoint (antes: deadlock no lock = "resume
 *    nao re-executa");
 *  - ABORT preserva TUDO e o run segue RECUPERAVEL: abort para a execucao e marca
 *    `aborted`, mas resume re-executa do checkpoint (abort NUNCA e beco-sem-saida);
 *  - FAILED e recuperavel: um run `failed` (crash) volta a rodar via resume;
 *  - REJECT-com-replan num gate de PLANO (kind plan-review) NAO mata o run: o runner
 *    o converte em replan (approve + action:replan), o `.js` recebe
 *    decisionPayload.action === 'replan' e roda a proxima rodada de planner
 *    (planner-r{n+1}) - bug SM-20;
 *  - REGRA MAXIMA: nenhuma transicao apaga plano/sprints/checkpoints/mensagens.
 *
 * ABI-safe: importa SO modulos de servico; sandbox/adapter/git/closer sao FAKES
 * injetados; CRUD em memoria. Nem db.ts nem better-sqlite3 entram no grafo.
 *
 * specRefs: 10.1, 10.2, 10.3, 11.1, 13.8, 14.1.1; SM-2, SM-9, SM-20, SM-22.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  WorkflowRunner,
  isWorkflowRunLocked,
  _resetRunLocksForTesting,
  type WorkflowRunnerDeps,
  type WorkflowRunnerCrud,
} from '../dynamic-workflows/workflow-runner';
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
  DynamicWorkflowGateDecisionInsertInput,
  DynamicWorkflowMessageInsertInput,
} from '../dynamic-workflows/types';
import type { GitRunResult } from '../dynamic-workflows/workflow-git';
import type { NodeRunResult, RunNodeAgentInput } from '../dynamic-workflows/workflow-agent-adapter';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Coordinator injetavel + fake-sandbox in-process (espelha runner.test).
// ---------------------------------------------------------------------------

interface CoordinatorCtx {
  phase: (name: string) => Promise<unknown>;
  agent: (arg: unknown) => Promise<unknown>;
  gate: (arg: unknown) => Promise<unknown>;
  log: (arg: unknown) => Promise<unknown>;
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
        log: (arg) => callPrimitive('log', arg),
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
// Harness de CRUD em memoria.
// ---------------------------------------------------------------------------

interface Harness {
  deps: WorkflowRunnerDeps;
  crud: WorkflowRunnerCrud;
  state: {
    runs: Map<string, DynamicWorkflowRun>;
    definitions: Map<string, DynamicWorkflowDefinition>;
    nodeRuns: Map<string, DynamicWorkflowNodeRun>;
    events: Array<{ type: string; runId: string; payload?: unknown }>;
    gateDecisions: DynamicWorkflowGateDecisionInsertInput[];
    messages: DynamicWorkflowMessageInsertInput[];
  };
}

const NOW = '2026-06-14T12:00:00.000Z';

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
    updatedAt: NOW,
    completedAt: null,
    ...over,
  };
}

function makeManifest(over?: Partial<DynamicWorkflowManifest>): DynamicWorkflowManifest {
  return {
    version: 1,
    name: 'transitions-wf',
    phases: [
      { id: 'Plan', name: 'Plan', order: 0 },
      { id: 'Implementar', name: 'Implementar', order: 1 },
      { id: 'Gate', name: 'Gate', order: 2 },
    ],
    nodes: [
      { id: 'planner-r0', type: 'agent', phaseId: 'Plan', agentId: 'a-plan', access: 'read-only', canResume: true, produces: ['plan0'], consumes: [] },
      { id: 'planner-r1', type: 'agent', phaseId: 'Plan', agentId: 'a-plan', access: 'read-only', canResume: true, produces: ['plan1'], consumes: [] },
      { id: 'coder', type: 'agent', phaseId: 'Implementar', agentId: 'a-coder', access: 'workspace-write', writeSet: ['src/**'], canResume: true, produces: ['impl'], consumes: ['plan0'] },
      { id: 'plan-gate', type: 'gate', phaseId: 'Gate', canResume: false, produces: [], consumes: [] },
    ],
    parallelism: { maxConcurrentAgents: 1, parallelWritersAllowed: false },
    gates: [{ id: 'plan-gate', mode: 'human', kind: 'plan-review', blocks: [] }],
    estimate: { minUsd: 0, maxUsd: 1, unknownCostNodes: [] },
    ...over,
  };
}

function writeWorkflowJs(dir: string): string {
  const src = [
    "export const meta = { name: 'transitions-wf', phases: ['Plan', 'Implementar', 'Gate'] };",
    'export default async function run(ctx) { return { ok: true }; }',
  ].join('\n');
  const path = join(dir, 'workflow.js');
  writeFileSync(path, src, 'utf8');
  return path;
}

function makeFakeAdapter(input: RunNodeAgentInput): Promise<NodeRunResult> {
  return Promise.resolve({
    ok: true,
    output: '{"verdict":"ok","findings":[]}',
    runtime: 'cloud',
    family: 'claude-compatible',
    cost: {
      costUsd: 0,
      costStatus: 'known',
      tokenStatus: null,
      costUnknownReason: null,
      inputTokens: 1,
      outputTokens: 1,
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
      policyHash: `hash-${input.grants.nodeId}`,
      allowBash: false,
      allowNetwork: false,
      timeoutMs: 1000,
      idleTimeoutMs: 1000,
      costCeilingUsd: 0,
    },
    mechanism: 'canUseTool',
    durationMs: 1,
  });
}

function ok(stdout: string): GitRunResult {
  return { code: 0, stdout, stderr: '' };
}

function defaultFakeGit(): (args: string[], cwd: string) => Promise<GitRunResult> {
  return async (args) => {
    const cmd = args.join(' ');
    if (cmd.includes('rev-parse --is-inside-work-tree')) return ok('true');
    if (cmd.includes('rev-parse --verify --quiet HEAD')) return ok('basesha');
    if (cmd === 'rev-parse HEAD') return ok('basesha');
    if (cmd.includes('rev-parse --abbrev-ref HEAD')) return ok('main');
    if (cmd.includes('^{tree}')) return ok('treehash');
    if (cmd.includes('diff --cached --name-only')) return ok('src/x.ts');
    if (cmd.startsWith('rev-list --count')) return ok('1');
    if (cmd.includes('diff --cached --quiet')) return { code: 1, stdout: '', stderr: '' };
    if (cmd.includes('diff --name-only')) return ok('src/x.ts');
    if (cmd.includes('diff-tree')) return ok('src/x.ts');
    return ok('');
  };
}

function makeHarness(opts: {
  coordinator: Coordinator;
  projectPath: string;
  run?: Partial<DynamicWorkflowRun>;
  manifest?: DynamicWorkflowManifest;
  adapter?: (input: RunNodeAgentInput) => Promise<NodeRunResult>;
}): Harness {
  const workflowJsPath = writeWorkflowJs(opts.projectPath);
  const definition: DynamicWorkflowDefinition = {
    id: 'def-1',
    name: 'transitions-wf',
    definitionVersion: 1,
    parentDefinitionId: null,
    supersedesDefinitionId: null,
    sourceType: 'builder',
    projectPath: opts.projectPath,
    specPath: null,
    specSha256: null,
    workflowJsPath,
    manifestPath: join(opts.projectPath, 'workflow.manifest.json'),
    manifestJson: JSON.stringify(opts.manifest ?? makeManifest()),
    manifestHash: 'mh',
    contextBundlePath: null,
    builderAgentId: 'dynamic-workflow-builder',
    builderModel: null,
    status: 'validated',
    createdAt: NOW,
    updatedAt: NOW,
  };
  const state: Harness['state'] = {
    runs: new Map([['run-1', makeRun(opts.run)]]),
    definitions: new Map([['def-1', definition]]),
    nodeRuns: new Map(),
    events: [],
    gateDecisions: [],
    messages: [],
  };
  let msgId = 0;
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
      const nr: DynamicWorkflowNodeRun = {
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
      state.nodeRuns.set(input.id, nr);
      state.nodeRuns.set(`${input.runId}:${input.nodeId}:${input.attempt}`, nr);
      return nr;
    },
    updateNodeRun: (id, patch) => {
      const nr = state.nodeRuns.get(id);
      if (nr) Object.assign(nr, patch);
    },
    listNodeRuns: (runId) => [...new Set([...state.nodeRuns.values()])].filter((n) => n.runId === runId),
    insertEvent: (input) => {
      const id = state.events.length + 1;
      state.events.push({ type: input.type, runId: input.runId, payload: input.payloadJson });
      return {
        id,
        runId: input.runId,
        nodeId: input.nodeId ?? null,
        phaseId: input.phaseId ?? null,
        seq: id,
        type: input.type,
        payloadJson: input.payloadJson ?? '{}',
        createdAt: NOW,
      };
    },
    recentEvents: () => [],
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
        createdAt: NOW,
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
      createdAt: NOW,
    }),
    insertMessage: (input) => {
      msgId += 1;
      state.messages.push(input);
      return {
        id: msgId,
        runId: input.runId,
        nodeId: input.nodeId ?? null,
        role: input.role,
        source: input.source,
        kind: input.kind,
        content: input.content,
        toolCallsJson: input.toolCallsJson ?? null,
        agentId: input.agentId ?? null,
        createdAt: NOW,
      };
    },
    listMessages: () => [],
    costAggregate: (runId) => ({
      runId,
      totalCostUsd: state.runs.get(runId)?.totalCostUsd ?? 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalDurationMs: 0,
      nodeRunCount: 0,
      unknownCostNodeRuns: 0,
    }),
  };
  const deps: WorkflowRunnerDeps = {
    crud,
    sandboxFactory: makeFakeSandboxFactory(opts.coordinator),
    git: defaultFakeGit(),
    emitIPC: () => {},
    now: () => NOW,
    runNodeAgent: (opts.adapter ?? makeFakeAdapter) as WorkflowRunnerDeps['runNodeAgent'],
  };
  return { deps, crud, state };
}

async function waitFor(
  crud: WorkflowRunnerCrud,
  runId: string,
  target: string | string[],
  timeoutMs = 2000,
): Promise<string> {
  const targets = Array.isArray(target) ? target : [target];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = crud.getRun(runId)?.status;
    if (status && targets.includes(status)) return status;
    await new Promise((r) => setTimeout(r, 5));
  }
  return crud.getRun(runId)?.status ?? 'unknown';
}

// ---------------------------------------------------------------------------

let tmpRoot: string;

beforeEach(() => {
  _resetRunLocksForTesting();
  tmpRoot = mkdtempSync(join(tmpdir(), 'dwf-trans-'));
  mkdirSync(join(tmpRoot, 'src'), { recursive: true });
});

function cleanup(): void {
  rmSync(tmpRoot, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// SM-9 / SM-22: PAUSE -> RESUME re-executa (o resume nao re-executava por deadlock
// no lock; agora a pausa libera o lock e o resume re-roda).
// ---------------------------------------------------------------------------

describe('PAUSE -> RESUME re-executa do checkpoint (SM-9/SM-22)', () => {
  it('pause para limpo (libera lock) e resume RE-ADQUIRE o lock e re-executa', async () => {
    let releaseAgent: () => void = () => {};
    let agentCalls = 0;
    // Adapter que SEGURA o coder na 1a execucao (para pausarmos no meio); na release
    // devolve falha (o node nao "conclui com sucesso" apos a pausa). Nas execucoes
    // seguintes (resume) resolve na hora.
    const adapter = (input: RunNodeAgentInput): Promise<NodeRunResult> => {
      agentCalls += 1;
      if (agentCalls === 1) {
        return new Promise<NodeRunResult>((resolve) => {
          releaseAgent = () => {
            const base = makeFakeAdapter(input) as unknown as NodeRunResult & { ok: boolean };
            resolve({ ...base, ok: false, output: '' });
          };
        });
      }
      return makeFakeAdapter(input);
    };
    const coordinator: Coordinator = async (ctx) => {
      await ctx.phase('Implementar');
      await ctx.agent({ id: 'coder', agentId: 'a-coder', access: 'workspace-write', writeSet: ['src/**'], prompt: 'impl' });
      // Checkpoint pos-agent: apos a pausa (abortController.abort) este log lanca
      // (assertNotAborted) -> o sandbox falha -> handleSandboxResult ve stopReason
      // 'pause' e marca `paused`. Sem isto o coordinator retornaria e iria a delivered.
      await ctx.log({ message: 'pos-coder' });
      return { ok: true };
    };
    const h = makeHarness({ coordinator, projectPath: tmpRoot, adapter });
    const runner = new WorkflowRunner(h.deps);

    await runner.start('run-1');
    // Espera o coder aparecer running (a host-api persiste running antes do adapter).
    await vi.waitFor(() =>
      expect([...h.state.nodeRuns.values()].some((n) => n.nodeId === 'coder' && n.status === 'running')).toBe(true),
    );
    expect(isWorkflowRunLocked('run-1')).toBe(true);

    // PAUSE: para a execucao; o sandbox em voo aborta e o run vira `paused`.
    expect(await runner.pause('run-1')).toEqual({ ok: true });
    releaseAgent(); // solta a promise pendente do 1o adapter (input capturado no closure)
    const paused = await waitFor(h.crud, 'run-1', 'paused');
    expect(paused).toBe('paused');
    // FIX SM-9: a pausa LIBERA o lock (o sandbox saiu de cena), senao o resume trava.
    await vi.waitFor(() => expect(isWorkflowRunLocked('run-1')).toBe(false));
    // Nada foi apagado: o run continua existindo com seu checkpoint/branch.
    expect(h.crud.getRun('run-1')).toBeTruthy();

    // RESUME: re-adquire o lock e re-executa ate concluir (delivered) ou bloquear.
    // ANTES (bug SM-9): a pausa nao liberava o lock, entao resume->start batia no
    // lock preso e devolvia "ja esta em execucao" (NUNCA re-executava). AGORA o
    // resume re-adquire o lock e o run progride de `paused` para frente.
    const resumeRes = await runner.resume('run-1');
    expect(resumeRes).toEqual({ ok: true });
    const after = await waitFor(h.crud, 'run-1', ['delivered', 'blocked', 'running']);
    expect(['delivered', 'blocked', 'running']).toContain(after);
    // Prova de re-execucao: o run SAIU de `paused` (o lock foi re-adquirido com
    // sucesso e o sandbox re-rodou) e o evento de resume foi emitido.
    expect(h.crud.getRun('run-1')?.status).not.toBe('paused');
    expect(h.state.events.some((e) => e.type === 'resume-requested')).toBe(true);
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// SM-9: ABORT preserva TUDO e o run segue RECUPERAVEL (nao terminal-morto).
// ---------------------------------------------------------------------------

describe('ABORT preserva e o run segue RECUPERAVEL (SM-9, REGRA MAXIMA)', () => {
  it('abort marca aborted preservando branch; resume re-executa do checkpoint', async () => {
    const h = makeHarness({
      coordinator: async (ctx) => {
        await ctx.agent({ id: 'coder', agentId: 'a-coder', access: 'workspace-write', writeSet: ['src/**'], prompt: 'x' });
        return { ok: true };
      },
      projectPath: tmpRoot,
      run: { status: 'paused', workspaceMode: 'run-worktree', worktreeBranch: 'dynworkflow/run-1', baseCommitSha: 'basesha', worktreePath: join(tmpRoot, 'wt') },
    });
    const runner = new WorkflowRunner(h.deps);

    // ABORT de run nao ativo (paused): marca aborted + preserva branch.
    expect(await runner.abort('run-1')).toEqual({ ok: true });
    expect(h.crud.getRun('run-1')?.status).toBe('aborted');
    expect(h.crud.getRun('run-1')?.worktreeBranch).toBe('dynworkflow/run-1');
    // Tudo preservado: o run nao foi deletado.
    expect(h.crud.getRun('run-1')).toBeTruthy();

    // RECUPERAVEL: resume de um run abortado re-executa (transiciona via interrupted).
    const resumeRes = await runner.resume('run-1');
    expect(resumeRes).toEqual({ ok: true });
    const status = await waitFor(h.crud, 'run-1', ['delivered', 'running', 'blocked']);
    expect(['delivered', 'running', 'blocked']).toContain(status);
    // Foi marcado o evento de recuperacao a partir do terminal.
    expect(h.state.events.some((e) => e.type === 'run-recovered-from-terminal')).toBe(true);
    cleanup();
  });

  it('abort de run ATIVO marca attempt cancelled (10.2) e nao perde dados', async () => {
    let release: () => void = () => {};
    const adapter = (input: RunNodeAgentInput): Promise<NodeRunResult> =>
      new Promise<NodeRunResult>((resolve) => {
        release = () => {
          const base = makeFakeAdapter(input) as unknown as NodeRunResult & { ok: boolean };
          resolve({ ...base, ok: false, output: '' });
        };
      });
    const h = makeHarness({
      coordinator: async (ctx) => {
        await ctx.agent({ id: 'coder', agentId: 'a-coder', access: 'workspace-write', writeSet: ['src/**'], prompt: 'x' });
        // Checkpoint pos-agent: apos o abort (abortController.abort) este log lanca
        // (assertNotAborted) -> sandbox falha -> handleSandboxResult ve stopReason
        // 'abort' e marca `aborted`.
        await ctx.log({ message: 'pos-coder' });
        return { ok: true };
      },
      projectPath: tmpRoot,
      adapter,
    });
    const runner = new WorkflowRunner(h.deps);
    await runner.start('run-1');
    await vi.waitFor(() =>
      expect([...h.state.nodeRuns.values()].some((n) => n.nodeId === 'coder' && n.status === 'running')).toBe(true),
    );
    // ABORT do run ATIVO: a attempt running vira CANCELLED imediatamente (10.2).
    expect(await runner.abort('run-1')).toEqual({ ok: true });
    const coder = [...h.state.nodeRuns.values()].find((n) => n.nodeId === 'coder');
    expect(coder?.status).toBe('cancelled');
    // Solta o adapter pendente: o sandbox desfaz (abort signal lanca no pos-coder) e
    // handleSandboxResult marca `aborted` preservando tudo.
    release();
    await waitFor(h.crud, 'run-1', 'aborted');
    expect(h.crud.getRun('run-1')?.status).toBe('aborted');
    // O lock e liberado (run saiu de cena), permitindo o resume.
    await vi.waitFor(() => expect(isWorkflowRunLocked('run-1')).toBe(false));
    // Nada apagado: o run continua recuperavel.
    expect(h.crud.getRun('run-1')).toBeTruthy();
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// SM-9: FAILED e recuperavel (crash nunca e beco-sem-saida).
// ---------------------------------------------------------------------------

describe('FAILED e recuperavel (SM-9)', () => {
  it('resume de um run failed re-executa (transiciona via interrupted, limpa o erro)', async () => {
    const h = makeHarness({
      coordinator: async (ctx) => {
        await ctx.agent({ id: 'coder', agentId: 'a-coder', access: 'workspace-write', writeSet: ['src/**'], prompt: 'x' });
        return { ok: true };
      },
      projectPath: tmpRoot,
      run: {
        status: 'failed',
        error: 'crash anterior',
        workspaceMode: 'run-worktree',
        baseCommitSha: 'basesha',
        worktreePath: join(tmpRoot, 'wt'),
        worktreeBranch: 'dynworkflow/run-1',
      },
    });
    const runner = new WorkflowRunner(h.deps);
    const res = await runner.resume('run-1');
    expect(res).toEqual({ ok: true });
    const status = await waitFor(h.crud, 'run-1', ['delivered', 'running', 'blocked']);
    expect(['delivered', 'running', 'blocked']).toContain(status);
    // O erro antigo foi limpo na recuperacao (nao polui o snapshot do run vivo).
    expect(h.crud.getRun('run-1')?.error).not.toBe('crash anterior');
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// SM-20: REJECT-com-replan num gate de PLANO nasce planner-r{n+1}.
// ---------------------------------------------------------------------------

describe('REJECT-com-replan no gate de PLANO spawna planner-r{n+1} (SM-20)', () => {
  it('reject no plan-review NAO mata o run: o .js recebe action:replan e roda outro planner', async () => {
    const plannerCalls: string[] = [];
    // Coordinator que ESPELHA o template: planner-r0 -> gate(plan-review). Se o gate
    // devolver decisionPayload.action === 'replan', roda planner-r1 e segue.
    const coordinator: Coordinator = async (ctx) => {
      await ctx.phase('Plan');
      await ctx.agent({ id: 'planner-r0', agentId: 'a-plan', access: 'read-only', prompt: 'plan' });
      plannerCalls.push('planner-r0');
      const review = (await ctx.gate({ id: 'plan-gate', mode: 'human', kind: 'plan-review', checks: [] })) as {
        decisionPayload?: { action?: string };
      };
      if (review?.decisionPayload?.action === 'replan') {
        await ctx.agent({ id: 'planner-r1', agentId: 'a-plan', access: 'read-only', prompt: 'replan com findings' });
        plannerCalls.push('planner-r1');
      }
      return { ok: true, rounds: plannerCalls.length };
    };
    const h = makeHarness({ coordinator, projectPath: tmpRoot });
    const runner = new WorkflowRunner(h.deps);

    await runner.start('run-1');
    const blocked = await waitFor(h.crud, 'run-1', 'blocked');
    expect(blocked).toBe('blocked');
    expect(plannerCalls).toEqual(['planner-r0']);

    // REJECT no gate de plano: ANTES (bug SM-20) o host lancava gate-rejected e o run
    // virava failed (planner-r1 nunca nascia). AGORA o runner converte reject em
    // replan e o .js roda planner-r1.
    const rejectRes = await runner.approveGate('run-1', 'plan-gate', { decision: 'reject' }, 'human');
    expect(rejectRes).toEqual({ ok: true });

    // O run NAO morre: prossegue e planner-r1 nasce.
    await vi.waitFor(() => expect(plannerCalls).toContain('planner-r1'));
    expect(plannerCalls).toEqual(['planner-r0', 'planner-r1']);
    // O run nao virou failed por causa do reject.
    expect(h.crud.getRun('run-1')?.status).not.toBe('failed');
    // Evento de replan-requested registrado (trilha auditavel).
    expect(h.state.events.some((e) => e.type === 'gate-replan-requested')).toBe(true);
    cleanup();
  });

  it('approve as-is no plan-review (sem replan) NAO re-planeja (segue para a entrega)', async () => {
    const plannerCalls: string[] = [];
    const coordinator: Coordinator = async (ctx) => {
      await ctx.phase('Plan');
      await ctx.agent({ id: 'planner-r0', agentId: 'a-plan', access: 'read-only', prompt: 'plan' });
      plannerCalls.push('planner-r0');
      const review = (await ctx.gate({ id: 'plan-gate', mode: 'human', kind: 'plan-review', checks: [] })) as {
        decisionPayload?: { action?: string };
      };
      if (review?.decisionPayload?.action === 'replan') {
        await ctx.agent({ id: 'planner-r1', agentId: 'a-plan', access: 'read-only', prompt: 'r1' });
        plannerCalls.push('planner-r1');
      }
      return { ok: true };
    };
    const h = makeHarness({ coordinator, projectPath: tmpRoot });
    const runner = new WorkflowRunner(h.deps);
    await runner.start('run-1');
    await waitFor(h.crud, 'run-1', 'blocked');
    // Approve as-is (sem payload de replan): o .js NAO re-planeja.
    await runner.approveGate('run-1', 'plan-gate', { decision: 'approve' }, 'human');
    await waitFor(h.crud, 'run-1', ['delivered', 'running', 'completed']);
    expect(plannerCalls).toEqual(['planner-r0']);
    expect(h.state.events.some((e) => e.type === 'gate-replan-requested')).toBe(false);
    cleanup();
  });
});
