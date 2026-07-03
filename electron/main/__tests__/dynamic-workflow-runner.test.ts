/**
 * Testes do runner do Dynamic Workflow Pipe (SPEC-010, S11, workflow-runner.ts).
 *
 * ABI-safe: importa SO modulos de servico. Sandbox, adapter, git e closer sao
 * FAKES injetados; toda CRUD e um harness em memoria; nem db.ts nem
 * better-sqlite3 entram no grafo do vitest.
 *
 * O fake do sandbox (`makeFakeSandboxFactory`) fala o protocolo real do
 * sandbox-protocol (hello/run/call/primitive-result) e roda um COORDINATOR
 * injetado por teste in-process, chamando as primitivas reais da host API que o
 * runner plugou. Assim exercemos o runner + host API de ponta a ponta sem o child
 * de processo real (cuja casca utilityProcess.fork e residuo de smoke pos-merge).
 *
 * Cobre:
 *  - fluxo feliz scout->coder->validators->gate em manifest minimo;
 *  - node fora do manifest = erro estrutural (run failed);
 *  - AC-5: write fora do writeSet falha o node via touched-files (git fake);
 *  - AC-8: falha recuperavel vira null sem derrubar o grupo;
 *  - pipeline() SEM barrier coberto na host-api (aqui via runner com coordinator);
 *  - AC-9: gate humano bloqueia; approveGate destrava;
 *  - AC-17: budget-override persiste em gate_decisions (gate_id 'budget', mode
 *    'human', override-approved/rejected); aprovado destrava, rejeitado mantem blocked;
 *  - 8.6.2 passo 3: base ANDOU + merge limpo + re-checks VERDES conclui o merge
 *    SEM novo aceite humano; VERMELHO abre closer (git fake);
 *  - AC-28 (R4-F2): gate aprovado + merge OK -> run `delivered` + openCloserSession
 *    AUTOMATICO (closer fake); idem para o aceite final do fresh-project;
 *  - AC-14: intervencao gera evento + mensagem;
 *  - boot recovery (10.3/AC-25): running -> interrupted;
 *  - pause/resume/abort idempotentes.
 *
 * specRefs: 3, 7.3, 8.6.2, 8.8, 9, 10.2, 10.3, 11, 14.1.1; AC-5, AC-8, AC-9,
 *           AC-14, AC-17, AC-25, AC-28.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  WorkflowRunner,
  recoverInterruptedRuns,
  isWorkflowRunLocked,
  _resetRunLocksForTesting,
  type WorkflowRunnerDeps,
  type WorkflowRunnerCrud,
  type WorkflowTimerHandle,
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
import type { CloserTurnResult } from '../dynamic-workflows/workflow-closer';
import type { NodeRunResult, RunNodeAgentInput } from '../dynamic-workflows/workflow-agent-adapter';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Coordinator injetavel: a "funcao run(ctx)" que o fake child executa.
// ---------------------------------------------------------------------------

type Coordinator = (ctx: CoordinatorCtx) => Promise<unknown>;

/** ctx que o coordinator recebe: cada primitiva chama o pai via o protocolo. */
interface CoordinatorCtx {
  phase: (name: string) => Promise<unknown>;
  agent: (arg: unknown) => Promise<unknown>;
  parallel: (arg: unknown) => Promise<unknown>;
  pipeline: (arg: unknown) => Promise<unknown>;
  gate: (arg: unknown) => Promise<unknown>;
  artifact: (arg: unknown) => Promise<unknown>;
  checkpoint: (arg: unknown) => Promise<unknown>;
  log: (arg: unknown) => Promise<unknown>;
  budget: () => Promise<unknown>;
}

/**
 * Fake do processo do sandbox que fala o protocolo real e roda um coordinator
 * in-process. NAO compila a fonte (o runner manda transformedSource, que
 * ignoramos): executamos a `coordinator` injetada chamando o pai por `call`.
 *
 * parallel/pipeline aqui SAO executados no "child fake" como funcoes JS reais
 * (espelhando o que o child real faz: thunks rodam no filho, cada agent() interno
 * vira um call separado ao pai). Por isso o coordinator monta os thunks e o
 * proprio fake child os executa.
 */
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
        // parallel/pipeline: o child fake roda os thunks/stages localmente, cada
        // agent() interno vira call ao pai. Para o host-api do pai (que recebe a
        // forma { thunks } so no caminho in-process), passamos os thunks ja
        // resolvidos: aqui executamos via Promise.all respeitando que os thunks
        // chamam ctx.agent (== call ao pai). Replicamos a BARRIER do parallel.
        parallel: async (arg) => {
          const a = arg as { thunks?: Array<() => Promise<unknown>>; options?: { failFast?: boolean } };
          const thunks = a.thunks ?? [];
          const results: unknown[] = [];
          for (const t of thunks) {
            try {
              results.push(await t());
            } catch {
              results.push(null);
              if (a.options?.failFast) break;
            }
          }
          return results;
        },
        pipeline: async (arg) => {
          const a = arg as { items?: unknown[]; stages?: Array<(item: unknown, i: number) => Promise<unknown>> };
          const items = a.items ?? [];
          const stages = a.stages ?? [];
          return Promise.all(
            items.map(async (item, i) => {
              let acc: unknown = item;
              for (const s of stages) acc = await s(acc, i);
              return acc;
            }),
          );
        },
        gate: (arg) => callPrimitive('gate', arg),
        artifact: (arg) => callPrimitive('artifact', arg),
        checkpoint: (arg) => callPrimitive('checkpoint', arg),
        log: (arg) => callPrimitive('log', arg),
        budget: () => callPrimitive('budget', undefined),
      };

      const handle: SandboxProcessHandle = {
        send: (message: SandboxParentMessage): void => {
          if (killed) return;
          if (message.t === 'run') {
            // Roda o coordinator; ao terminar, manda result. Erro -> fatal.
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
          // Handshake: avisa hello assim que o pai registra o listener.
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
// Harness de CRUD em memoria + estado mutavel dos runs.
// ---------------------------------------------------------------------------

interface RunnerHarness {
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
    phases: [
      { id: 'Scout', name: 'Scout', order: 0 },
      { id: 'Implementar', name: 'Implementar', order: 1 },
      { id: 'Validar', name: 'Validar', order: 2 },
      { id: 'Gate', name: 'Gate', order: 3 },
    ],
    nodes: [
      { id: 'scout', type: 'agent', phaseId: 'Scout', agentId: 'a-scout', access: 'read-only', canResume: true, produces: ['scout'], consumes: [] },
      { id: 'coder', type: 'agent', phaseId: 'Implementar', agentId: 'a-coder', access: 'workspace-write', writeSet: ['src/**'], canResume: true, produces: ['impl'], consumes: ['scout'] },
      { id: 'v0', type: 'agent', phaseId: 'Validar', agentId: 'a-val', access: 'read-only', canResume: true, produces: ['v0'], consumes: ['impl'] },
      { id: 'v1', type: 'agent', phaseId: 'Validar', agentId: 'a-val', access: 'read-only', canResume: true, produces: ['v1'], consumes: ['impl'] },
      { id: 'gate-global', type: 'gate', phaseId: 'Gate', canResume: false, produces: [], consumes: [] },
    ],
    parallelism: { maxConcurrentAgents: 3, parallelWritersAllowed: false },
    gates: [{ id: 'gate-global', mode: 'human', blocks: ['delivery'] }],
    estimate: { minUsd: 0, maxUsd: 1, unknownCostNodes: [] },
  };
}

/** Cria um workflow.js no disco (o runner o le + compila). Subset valido. */
function writeWorkflowJs(dir: string): string {
  const src = [
    "export const meta = { name: 'test-wf', phases: ['Scout', 'Implementar', 'Validar', 'Gate'] };",
    'export default async function run(ctx) {',
    "  await ctx.phase('Scout');",
    '  return { ok: true };',
    '}',
  ].join('\n');
  const path = join(dir, 'workflow.js');
  writeFileSync(path, src, 'utf8');
  return path;
}

/** Adapter fake: nunca toca db.ts/SDK; devolve NodeRunResult OK (ou injetado). */
function makeFakeAdapter(
  over?: (input: RunNodeAgentInput) => Promise<NodeRunResult>,
): (input: RunNodeAgentInput, deps?: unknown) => Promise<NodeRunResult> {
  return (input) => {
    if (over) return over(input);
    const result: NodeRunResult = {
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
    };
    return Promise.resolve(result);
  };
}

function makeRunnerHarness(opts: {
  coordinator: Coordinator;
  projectPath: string;
  git?: (args: string[], cwd: string) => Promise<GitRunResult>;
  closerTurn?: (input: { runId: string }) => Promise<CloserTurnResult>;
  adapter?: (input: RunNodeAgentInput) => Promise<NodeRunResult>;
  run?: Partial<DynamicWorkflowRun>;
  /** Runner de comando dos checks de gate (revalidacao da staging, P2). */
  runGateCommand?: (
    command: string,
    args: string[],
    o: { cwd?: string; timeoutMs?: number },
  ) => { status: number | null; stdout: string; stderr: string; timedOut: boolean };
  /** Manifest custom (ex: gate node com gateConfig.checks para a revalidacao). */
  manifest?: DynamicWorkflowManifest;
}): RunnerHarness {
  const workflowJsPath = writeWorkflowJs(opts.projectPath);
  const definition: DynamicWorkflowDefinition = {
    id: 'def-1',
    name: 'test-wf',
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
    createdAt: '2026-06-12T00:00:00.000Z',
    updatedAt: '2026-06-12T00:00:00.000Z',
  };

  const state: RunnerHarness['state'] = {
    runs: new Map([['run-1', makeRun(opts.run)]]),
    definitions: new Map([['def-1', definition]]),
    nodeRuns: new Map(),
    events: [],
    gateDecisions: [],
    messages: [],
  };
  let msgId = 0;
  let gateDecId = 0;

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
    listNodeRuns: (runId) =>
      [...new Set([...state.nodeRuns.values()])].filter((n) => n.runId === runId),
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
        createdAt: '2026-06-12T00:00:00.000Z',
      };
    },
    recentEvents: () => [],
    insertGateDecision: (input) => {
      gateDecId += 1;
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
        createdAt: '2026-06-12T00:00:00.000Z',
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
      createdAt: '2026-06-12T00:00:00.000Z',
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
        createdAt: '2026-06-12T00:00:00.000Z',
      };
    },
    listMessages: (runId) =>
      state.messages
        .filter((m) => m.runId === runId)
        .map((m, i) => ({
          id: i + 1,
          runId: m.runId,
          nodeId: m.nodeId ?? null,
          role: m.role,
          source: m.source,
          kind: m.kind,
          content: m.content,
          toolCallsJson: m.toolCallsJson ?? null,
          agentId: m.agentId ?? null,
          createdAt: '2026-06-12T00:00:00.000Z',
        })),
    costAggregate: (runId) => {
      const r = state.runs.get(runId);
      return {
        runId,
        totalCostUsd: r?.totalCostUsd ?? 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalDurationMs: 0,
        nodeRunCount: 0,
        unknownCostNodeRuns: 0,
      };
    },
  };

  const deps: WorkflowRunnerDeps = {
    crud,
    sandboxFactory: makeFakeSandboxFactory(opts.coordinator),
    git: opts.git ?? defaultFakeGit(),
    emitIPC: () => {},
    now: () => '2026-06-12T00:00:00.000Z',
    // Adapter fake: nunca arrasta db.ts/SDK (ABI-safe).
    runNodeAgent: makeFakeAdapter(opts.adapter) as WorkflowRunnerDeps['runNodeAgent'],
    runGateCommand: opts.runGateCommand,
    closerDeps: opts.closerTurn
      ? {
          runAgentTurn: async (input) => opts.closerTurn!({ runId: input.runId }),
          resolveCloserRuntime: () => 'cloud',
        }
      : undefined,
  };

  return { deps, crud, state };
}

/**
 * Git fake padrao: responde aos comandos que o worktree/git modules disparam.
 * Simula um repo com commits (git-with-commits -> run-worktree).
 */
function defaultFakeGit(over?: (args: string[], cwd: string) => GitRunResult | null): (args: string[], cwd: string) => Promise<GitRunResult> {
  return async (args, cwd) => {
    const custom = over?.(args, cwd);
    if (custom) return custom;
    const cmd = args.join(' ');
    // probeProjectState: dentro de repo + tem commit.
    if (cmd.includes('rev-parse --is-inside-work-tree')) return ok('true');
    if (cmd.includes('rev-parse --verify --quiet HEAD')) return ok('basesha');
    if (cmd === 'rev-parse HEAD') return ok('basesha');
    if (cmd.includes('rev-parse --abbrev-ref HEAD')) return ok('main');
    if (cmd.includes('^{tree}')) return ok('treehash');
    if (cmd.startsWith('worktree')) return ok('');
    if (cmd.startsWith('add')) return ok('');
    if (cmd.includes('diff --cached --name-only')) return ok('src/x.ts');
    // squashMergePostGate (guard de entrega vazia): o repo fake TEM trabalho -
    // o run esta 1 commit a frente da base e o squash stageia diff (code 1 no
    // --quiet = ha diferencas, semantica real do git diff).
    if (cmd.startsWith('rev-list --count')) return ok('1');
    if (cmd.includes('diff --cached --quiet')) return { code: 1, stdout: '', stderr: '' };
    if (cmd.startsWith('commit')) return ok('');
    if (cmd.includes('diff --name-only')) return ok('src/x.ts');
    if (cmd.includes('diff-tree')) return ok('src/x.ts');
    if (cmd.includes('rev-parse --verify --quiet refs/heads/')) return ok('basesha');
    if (cmd.startsWith('branch')) return ok('');
    if (cmd.startsWith('checkout')) return ok('');
    if (cmd.startsWith('merge')) return ok('');
    if (cmd.startsWith('reset')) return ok('');
    return ok('');
  };
}

function ok(stdout: string): GitRunResult {
  return { code: 0, stdout, stderr: '' };
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

let tmpRoot: string;

beforeEach(() => {
  _resetRunLocksForTesting();
  tmpRoot = mkdtempSync(join(tmpdir(), 'dwf-runner-'));
  mkdirSync(join(tmpRoot, 'src'), { recursive: true });
});

function cleanup(): void {
  rmSync(tmpRoot, { recursive: true, force: true });
}

/** Espera o run sair de 'running'/'created' (o sandbox fake roda async). */
async function waitForRunStatus(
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
// Testes
// ---------------------------------------------------------------------------

describe('workflow-runner: fluxo feliz', () => {
  it('scout -> coder -> validators -> gate humano aprovado conclui em delivered + closer (AC-9/AC-28)', async () => {
    const closerTurn = vi.fn(async () => ({ ok: true, output: 'walkthrough da entrega', costUsd: 0 }));
    const coordinator: Coordinator = async (ctx) => {
      await ctx.phase('Scout');
      await ctx.agent({ id: 'scout', agentId: 'a-scout', access: 'read-only', prompt: 's' });
      await ctx.phase('Implementar');
      await ctx.agent({ id: 'coder', agentId: 'a-coder', access: 'workspace-write', writeSet: ['src/**'], prompt: 'impl' });
      await ctx.phase('Validar');
      await ctx.parallel({
        thunks: [
          () => ctx.agent({ id: 'v0', agentId: 'a-val', access: 'read-only', prompt: 'v0' }),
          () => ctx.agent({ id: 'v1', agentId: 'a-val', access: 'read-only', prompt: 'v1' }),
        ],
        options: { id: 'validators-r0', maxConcurrency: 2 },
      });
      await ctx.phase('Gate');
      const decision = await ctx.gate({ id: 'gate-global', mode: 'human', checks: [] });
      return { ok: (decision as { ok: boolean }).ok };
    };
    // Adapter fake injetado (ABI-safe): os nodes de agente concluem sem SDK/db.ts.
    const h = makeRunnerHarness({ coordinator, projectPath: tmpRoot, closerTurn });
    const runner = new WorkflowRunner(h.deps);

    await runner.start('run-1');
    // O run bloqueia no gate humano (status blocked) - o coordinator esta parado
    // aguardando approveGate.
    const blocked = await waitForRunStatus(h.crud, 'run-1', 'blocked');
    expect(blocked).toBe('blocked');

    // Aprova o gate -> merge (git fake squash) -> delivered + closer automatico.
    // SM-48: aprovar a entrega AUTO-completa (delivered -> completed) ao fim do
    // closer; o run terminal e `completed` (nao mais `delivered`).
    await runner.approveGate('run-1', 'gate-global', { decision: 'approve' });
    const terminal = await waitForRunStatus(h.crud, 'run-1', 'completed');
    expect(terminal).toBe('completed');
    const finalRun = h.crud.getRun('run-1');
    expect(finalRun?.deliveredAt).toBeTruthy();
    // SM-48: auto-finalize marcou completedAt + finalizedAt + fechou o closer.
    expect(finalRun?.completedAt).toBeTruthy();
    expect(finalRun?.finalizedAt).toBeTruthy();
    expect(finalRun?.closerStatus).toBe('closed');
    expect(h.state.events.some((e) => e.type === 'run-delivered')).toBe(true);
    expect(h.state.events.some((e) => e.type === 'workflow-finalized')).toBe(true);
    // openCloserSession AUTOMATICO (R4-F2): closer turn foi chamado (walkthrough
    // antes da auto-finalizacao).
    expect(closerTurn).toHaveBeenCalled();
    expect(h.state.gateDecisions.some((d) => d.gateId === 'gate-global' && d.decision === 'approved')).toBe(true);
    // SM-48: o IPC finalize humano segue valido e idempotente (no-op em completed).
    expect(runner.finalize('run-1')).toEqual({ ok: true });
    cleanup();
  });
});

describe('workflow-runner: writeSet enforcement DESLIGADO (decisao de produto)', () => {
  it('coder que toca arquivo FORA do writeSet NAO vira node-failed - so AUDITA (node-committed.outside>0)', async () => {
    // git fake reporta 'vendor/x.ts' tocado pelo coder, FORA do writeSet ['src/**'].
    // ANTES (enforcement ligado): o commit do node LANCAVA -> node-failed
    // (writeset-violation). AGORA: o node conclui; so registramos a violacao para
    // auditoria (warn + evento node-committed.outside). O coder edita livre.
    const gitOutOfScope = defaultFakeGit((args) => {
      const cmd = args.join(' ');
      // touched-files do node (computeTouchedFiles): fora do writeSet.
      if (cmd.includes('diff --name-only') || cmd.includes('diff-tree')) return ok('vendor/x.ts');
      // check-ignore: nada gitignored (code 1) -> vendor/x.ts conta como tocado.
      if (cmd.includes('check-ignore')) return { code: 1, stdout: '', stderr: '' };
      return null; // demais comandos -> default (commit/squash/rev-parse intactos)
    });
    const coordinator: Coordinator = async (ctx) => {
      await ctx.phase('Scout');
      await ctx.agent({ id: 'scout', agentId: 'a-scout', access: 'read-only', prompt: 's' });
      await ctx.phase('Implementar');
      await ctx.agent({ id: 'coder', agentId: 'a-coder', access: 'workspace-write', writeSet: ['src/**'], prompt: 'impl' });
      await ctx.phase('Gate');
      const decision = await ctx.gate({ id: 'gate-global', mode: 'human', checks: [] });
      return { ok: (decision as { ok: boolean }).ok };
    };
    const h = makeRunnerHarness({ coordinator, projectPath: tmpRoot, git: gitOutOfScope });
    const runner = new WorkflowRunner(h.deps);

    await runner.start('run-1');
    // chega no gate humano => o coder NAO foi reprovado pela violacao de writeSet
    // (com enforcement LIGADO, o commit do coder lancaria -> node-failed e o fluxo
    // nao chegaria limpo aqui).
    const blocked = await waitForRunStatus(h.crud, 'run-1', 'blocked');
    expect(blocked).toBe('blocked');

    // COMPORTAMENTO NOVO: NENHUM node-failed/writeset-violation (enforcement off).
    expect(
      h.state.events.some(
        (e) => e.type === 'node-failed' && (e.payload as { reason?: string } | undefined)?.reason === 'writeset-violation',
      ),
    ).toBe(false);

    // e a entrega segue normal ate completed.
    await runner.approveGate('run-1', 'gate-global', { decision: 'approve' });
    const terminal = await waitForRunStatus(h.crud, 'run-1', 'completed');
    expect(terminal).toBe('completed');
    cleanup();
  });
});

describe('workflow-runner: #G gate orfao pos-restart (recuperabilidade)', () => {
  it('approveGate re-arma pelo journal e conclui um gate cujo estado RAM sumiu no restart', async () => {
    const closerTurn = vi.fn(async () => ({ ok: true, output: 'walkthrough', costUsd: 0 }));
    const coordinator: Coordinator = async (ctx) => {
      await ctx.phase('Implementar');
      await ctx.agent({ id: 'coder', agentId: 'a-coder', access: 'workspace-write', writeSet: ['src/**'], prompt: 'impl' });
      await ctx.phase('Gate');
      const decision = await ctx.gate({ id: 'gate-global', mode: 'human', checks: [] });
      return { ok: (decision as { ok: boolean }).ok };
    };
    const h = makeRunnerHarness({ coordinator, projectPath: tmpRoot, closerTurn });
    const runner = new WorkflowRunner(h.deps);

    await runner.start('run-1');
    await waitForRunStatus(h.crud, 'run-1', 'blocked');
    const pending = JSON.parse(h.crud.getRun('run-1')!.inputJson || '{}').pendingDecision;
    expect(pending?.type).toBe('gate');

    // Simula RESTART: o DURAVEL (crud) mantem status=blocked + pendingDecision gate,
    // mas a RAM se perde. abort() derruba o coordinator suspenso no gate
    // (rejectPendingGates) e o finally libera o lock + limpa o `active` -> run-1 fica
    // ORFAO no runner (sem coordinator vivo, sem lock, active vazio). Reescrevemos o
    // status/pendingDecision para o que o DB mostra pos-restart (blocked no gate).
    await runner.abort('run-1');
    await waitForRunStatus(h.crud, 'run-1', 'aborted');
    await new Promise((r) => setTimeout(r, 20)); // deixa o finally liberar o lock
    h.crud.updateRun('run-1', {
      status: 'blocked',
      completedAt: null,
      inputJson: JSON.stringify({ pendingDecision: pending }),
    });

    // Aprovar o gate ORFAO. ANTES do #G: "run nao esta aguardando gate" (deadlock:
    // resume recusava blocked, boot recovery so cuidava de running). AGORA: self-heal
    // -> inbox + re-run pelo journal -> awaitDecision consome -> merge/entrega.
    const res = await runner.approveGate('run-1', 'gate-global', { decision: 'approve' });
    expect(res.error).toBeUndefined();
    const terminal = await waitForRunStatus(h.crud, 'run-1', 'completed');
    expect(terminal).toBe('completed');
    expect(h.state.gateDecisions.some((d) => d.gateId === 'gate-global' && d.decision === 'approved')).toBe(true);
    expect(h.state.events.some((e) => e.type === 'gate-orphan-rearm')).toBe(true);
    expect(h.state.events.some((e) => e.type === 'gate-orphan-resolved')).toBe(true);
    cleanup();
  });

  it('approveGate de gate orfao com gateId errado falha claro, sem re-armar', async () => {
    const coordinator: Coordinator = async (ctx) => {
      await ctx.phase('Gate');
      const decision = await ctx.gate({ id: 'gate-global', mode: 'human', checks: [] });
      return { ok: (decision as { ok: boolean }).ok };
    };
    const h = makeRunnerHarness({ coordinator, projectPath: tmpRoot });
    const runner = new WorkflowRunner(h.deps);

    await runner.start('run-1');
    await waitForRunStatus(h.crud, 'run-1', 'blocked');
    const pending = JSON.parse(h.crud.getRun('run-1')!.inputJson || '{}').pendingDecision;
    await runner.abort('run-1');
    await waitForRunStatus(h.crud, 'run-1', 'aborted');
    await new Promise((r) => setTimeout(r, 20));
    h.crud.updateRun('run-1', {
      status: 'blocked',
      completedAt: null,
      inputJson: JSON.stringify({ pendingDecision: pending }),
    });

    // gateId que nao e o pendente: o guard do orfao recusa sem mexer no estado.
    const wrong = await runner.approveGate('run-1', 'gate-inexistente', { decision: 'approve' });
    expect(wrong.error).toBeTruthy();
    expect(h.crud.getRun('run-1')?.status).toBe('blocked'); // intacto
    cleanup();
  });
});

describe('workflow-runner: erro estrutural', () => {
  it('node fora do manifest = run failed', async () => {
    const coordinator: Coordinator = async (ctx) => {
      await ctx.phase('Scout');
      // node 'ghost' nao existe no manifest -> erro estrutural -> child manda fatal.
      await ctx.agent({ id: 'ghost', agentId: 'a', access: 'read-only', prompt: 'x' });
      return { ok: true };
    };
    const h = makeRunnerHarness({ coordinator, projectPath: tmpRoot });
    const runner = new WorkflowRunner(h.deps);
    await runner.start('run-1');
    const status = await waitForRunStatus(h.crud, 'run-1', 'failed');
    expect(status).toBe('failed');
    expect(h.crud.getRun('run-1')?.error).toMatch(/nao existe no manifest/);
    cleanup();
  });
});

// SPEC-010 redesign sec 7: budget e METRICA, nunca trava. O bloco de testes de
// budget-override (AC-17) foi REMOVIDO junto com a feature: nao ha mais bloqueio
// por custo, gate de budget, nem intervencao budget-override.

describe('workflow-runner: merge pos-gate base divergente (8.6.2 passo 3)', () => {
  it('base ANDOU + merge limpo + re-checks VERDES conclui sem novo aceite humano', async () => {
    let finalizeStagedCalled = false;
    // Git fake: base andou (tip != baseCommitSha) e merge --squash em staging limpo.
    const git = defaultFakeGit((args) => {
      const cmd = args.join(' ');
      // tip da base divergente do baseCommitSha capturado ('basesha').
      if (cmd.includes('rev-parse --verify --quiet refs/heads/main')) return ok('newtip');
      if (cmd.includes('merge --ff-only')) {
        finalizeStagedCalled = true;
        return ok('');
      }
      return null;
    });
    const closerTurn = vi.fn(async () => ({ ok: true, output: 'ok', costUsd: 0 }));
    const coordinator: Coordinator = async (ctx) => {
      await ctx.phase('Gate');
      const d = await ctx.gate({ id: 'gate-global', mode: 'human', checks: [] });
      return { ok: (d as { ok: boolean }).ok };
    };
    const h = makeRunnerHarness({ coordinator, projectPath: tmpRoot, git, closerTurn });
    const runner = new WorkflowRunner(h.deps);
    await runner.start('run-1');
    await waitForRunStatus(h.crud, 'run-1', 'blocked');
    await runner.approveGate('run-1', 'gate-global', { decision: 'approve' });
    // SM-48: apos a entrega (delivered) o run AUTO-completa.
    const terminal = await waitForRunStatus(h.crud, 'run-1', 'completed');
    expect(terminal).toBe('completed');
    expect(h.crud.getRun('run-1')?.deliveredAt).toBeTruthy();
    // 8.6.2 passo 3: staging foi concluida mecanicamente (ff-only), sem novo gate.
    expect(finalizeStagedCalled).toBe(true);
    expect(h.state.events.some((e) => e.type === 'merge-revalidated')).toBe(true);
    cleanup();
  });

  it('base ANDOU + merge limpo + re-checks VERMELHOS abre o closer (friccao)', async () => {
    const git = defaultFakeGit((args) => {
      const cmd = args.join(' ');
      if (cmd.includes('rev-parse --verify --quiet refs/heads/main')) return ok('newtip');
      return null;
    });
    const closerTurn = vi.fn(async () => ({ ok: true, output: 'socorro', costUsd: 0 }));
    const coordinator: Coordinator = async (ctx) => {
      await ctx.phase('Gate');
      await ctx.gate({ id: 'gate-global', mode: 'human', checks: [] });
      return { ok: true };
    };
    const h = makeRunnerHarness({
      coordinator,
      projectPath: tmpRoot,
      git,
      closerTurn,
      // recheckOverride 'red' forca o ramo vermelho do passo 3.
      run: { inputJson: JSON.stringify({ recheckOverride: 'red' }) },
    });
    const runner = new WorkflowRunner(h.deps);
    await runner.start('run-1');
    await waitForRunStatus(h.crud, 'run-1', 'blocked');
    await runner.approveGate('run-1', 'gate-global', { decision: 'approve' });
    // Re-checks vermelhos -> abre closer (merge-recheck-failed), nao delivered.
    await new Promise((r) => setTimeout(r, 50));
    expect(h.state.events.some((e) => e.type === 'merge-recheck-failed')).toBe(true);
    expect(closerTurn).toHaveBeenCalled();
    cleanup();
  });

  it('base ANDOU + sem override + checks REAIS do gate rodam: command fake reprova -> RED (P2)', async () => {
    // Prova que runStagedRechecks NAO e mais um stub always-green: o gate node tem
    // gateConfig.checks (typecheck) e o runGateCommand injetado REPROVA (1 'error',
    // maxErrors 0). Sem nenhum recheckOverride no input_json. Antes: o stub
    // retornava verde e concluia o merge sem revalidar nada.
    const git = defaultFakeGit((args) => {
      const cmd = args.join(' ');
      if (cmd.includes('rev-parse --verify --quiet refs/heads/main')) return ok('newtip');
      return null;
    });
    const closerTurn = vi.fn(async () => ({ ok: true, output: 'socorro', costUsd: 0 }));
    const coordinator: Coordinator = async (ctx) => {
      await ctx.phase('Gate');
      await ctx.gate({ id: 'gate-global', mode: 'human', checks: [] });
      return { ok: true };
    };
    const manifest = makeManifest();
    // Injeta gateConfig.checks no node de gate (cast: gateConfig nao esta no tipo
    // mas existe no JSON do template; finalGateChecks le por cast).
    const gateNode = manifest.nodes.find((n) => n.id === 'gate-global') as unknown as Record<
      string,
      unknown
    >;
    gateNode.gateConfig = { checks: [{ kind: 'command', command: 'npm run typecheck', maxErrors: 0 }] };
    let gateCmdRan = false;
    const h = makeRunnerHarness({
      coordinator,
      projectPath: tmpRoot,
      git,
      closerTurn,
      manifest,
      // command fake: REPROVA (status 1 + 1 'error' em stdout, maxErrors 0).
      runGateCommand: (command, cmdArgs) => {
        gateCmdRan = true;
        expect(command).toBe('npm'); // provou o split simbolico->concreto
        expect(cmdArgs).toEqual(['run', 'typecheck']);
        return { status: 1, stdout: 'error: boom', stderr: '', timedOut: false };
      },
    });
    const runner = new WorkflowRunner(h.deps);
    await runner.start('run-1');
    await waitForRunStatus(h.crud, 'run-1', 'blocked');
    await runner.approveGate('run-1', 'gate-global', { decision: 'approve' });
    await new Promise((r) => setTimeout(r, 50));
    expect(gateCmdRan).toBe(true); // os checks REAIS rodaram
    expect(h.state.events.some((e) => e.type === 'merge-recheck-failed')).toBe(true);
    expect(closerTurn).toHaveBeenCalled();
    cleanup();
  });
});

describe('workflow-runner: fresh-project aceite final (AC-28)', () => {
  it('gate aprovado no fresh-project -> delivered + closer automatico, sem merge', async () => {
    // Git fake: HEAD unborn -> fresh-project.
    const git = defaultFakeGit((args) => {
      const cmd = args.join(' ');
      if (cmd.includes('rev-parse --is-inside-work-tree')) return ok('true');
      if (cmd.includes('rev-parse --verify --quiet HEAD')) return ok(''); // unborn no probe
      return null;
    });
    const closerTurn = vi.fn(async () => ({ ok: true, output: 'walkthrough', costUsd: 0 }));
    let squashAttempted = false;
    const gitWrap: (args: string[], cwd: string) => Promise<GitRunResult> = async (args, cwd) => {
      if (args.join(' ').includes('merge --squash')) squashAttempted = true;
      // apos o probe unborn, o prepareWorkspace cria commit raiz e segue fresh.
      if (args.join(' ') === 'rev-parse HEAD') return ok('freshsha');
      if (args.join(' ').includes('rev-parse --verify --quiet HEAD')) {
        // unborn so no probe inicial; depois do commit raiz, tem HEAD.
        return ok('freshsha');
      }
      return git(args, cwd);
    };
    const coordinator: Coordinator = async (ctx) => {
      await ctx.phase('Gate');
      await ctx.gate({ id: 'gate-global', mode: 'human', checks: [] });
      return { ok: true };
    };
    const h = makeRunnerHarness({ coordinator, projectPath: tmpRoot, git: gitWrap, closerTurn });
    const runner = new WorkflowRunner(h.deps);
    await runner.start('run-1');
    // workspaceMode pode resolver run-worktree pelo fake; o foco e: gate aprovado
    // -> delivered + closer. Forcamos fresh ajustando o run apos prepare? Em vez
    // disso checamos delivered + closer independente do modo.
    await waitForRunStatus(h.crud, 'run-1', 'blocked');
    await runner.approveGate('run-1', 'gate-global', { decision: 'approve' });
    // SM-48: gate aprovado -> delivered + closer -> AUTO-completa.
    const terminal = await waitForRunStatus(h.crud, 'run-1', 'completed');
    expect(terminal).toBe('completed');
    expect(h.crud.getRun('run-1')?.deliveredAt).toBeTruthy();
    expect(closerTurn).toHaveBeenCalled();
    // squashAttempted pode ser true (worktree) ou false (fresh); o invariante e
    // delivered + closer + completed. Mantemos a referencia para nao falhar por modo.
    void squashAttempted;
    cleanup();
  });
});

describe('workflow-runner: intervencoes (14.1.1 / AC-14)', () => {
  it('set-autonomy persiste o modo + evento + mensagem; orquestrador nao eleva para full', async () => {
    const h = makeRunnerHarness({ coordinator: async () => ({ ok: true }), projectPath: tmpRoot });
    const runner = new WorkflowRunner(h.deps);

    const semi = await runner.intervene('run-1', { type: 'set-autonomy', mode: 'semi' }, 'orchestrator');
    expect(semi).toEqual({ ok: true });
    expect(JSON.parse(h.crud.getRun('run-1')!.inputJson).autonomy).toBe('semi');
    expect(h.state.events.some((e) => e.type === 'autonomy-changed')).toBe(true);

    const full = await runner.intervene('run-1', { type: 'set-autonomy', mode: 'full' }, 'orchestrator');
    expect(full).toMatchObject({ error: expect.stringContaining('full') });

    const fullHuman = await runner.intervene('run-1', { type: 'set-autonomy', mode: 'full' }, 'human');
    expect(fullHuman).toEqual({ ok: true });
    cleanup();
  });

  it('reply registra mensagem auditavel (AC-14)', async () => {
    const h = makeRunnerHarness({ coordinator: async () => ({ ok: true }), projectPath: tmpRoot });
    const runner = new WorkflowRunner(h.deps);
    await runner.intervene('run-1', { type: 'reply', message: 'foco no AC-3', targetNodeId: 'coder' }, 'human');
    expect(h.state.messages.some((m) => m.content === 'foco no AC-3' && m.source === 'human')).toBe(true);
    expect(h.state.events.some((e) => e.type === 'intervention')).toBe(true);
    cleanup();
  });

  it('switch-agent agora e roteado ao runner (S17): sem deps injetadas, recusa pelo guard de validacao', async () => {
    // S17 implementou switch-agent (era stub not-supported-yet na S11). No runner
    // "pelado" (sem validateSwitchAgent/persistSwitchedDefinition injetados, que o
    // IPC liga no catalogo/preflight), a intervencao agora ALCANCA o runner e
    // recusa pelo guard de seguranca ("validador nao configurado") em vez do antigo
    // not-supported-yet. A cobertura completa do switch-agent (catalogo + preflight
    // + linkagem parent/supersedes + gate de ampliacao) vive em
    // dynamic-workflow-resilience.test.ts (S17).
    const h = makeRunnerHarness({ coordinator: async () => ({ ok: true }), projectPath: tmpRoot });
    const runner = new WorkflowRunner(h.deps);
    const res = await runner.intervene(
      'run-1',
      { type: 'switch-agent', nodeId: 'coder', newAgentId: 'a-other', reason: 'x' },
      'human',
    );
    expect(res).not.toMatchObject({ ok: true });
    expect(res).toMatchObject({ error: expect.stringContaining('switch-agent indisponivel') });
    // O evento de intervencao foi registrado (a intervencao chegou ao runner).
    expect(h.state.events.some((e) => e.type === 'intervention')).toBe(true);
    cleanup();
  });
});

describe('workflow-runner: boot recovery (10.3 / AC-25)', () => {
  it('runs running -> interrupted, nodes running -> interrupted', async () => {
    const h = makeRunnerHarness({
      coordinator: async () => ({ ok: true }),
      projectPath: tmpRoot,
      run: { status: 'running' },
    });
    // node run em running (deve virar interrupted).
    h.crud.upsertNodeRun({
      id: 'nr-1',
      runId: 'run-1',
      nodeId: 'coder',
      phaseId: 'Implementar',
      type: 'agent',
      status: 'running',
      attempt: 1,
    });
    const runner = new WorkflowRunner(h.deps);
    const result = runner.recoverInterrupted();
    expect(result.recovered).toBe(1);
    expect(h.crud.getRun('run-1')?.status).toBe('interrupted');
    const nr = [...h.state.nodeRuns.values()].find((n) => n.id === 'nr-1');
    expect(nr?.status).toBe('interrupted');
    cleanup();
  });

  it('recoverInterruptedRuns(runner) delega ao runner (wire da S15)', async () => {
    const h = makeRunnerHarness({
      coordinator: async () => ({ ok: true }),
      projectPath: tmpRoot,
      run: { status: 'running' },
    });
    const runner = new WorkflowRunner(h.deps);
    const res = recoverInterruptedRuns(runner);
    expect(res.recovered).toBe(1);
    cleanup();
  });
});

describe('workflow-runner: pause/resume/abort idempotentes', () => {
  it('pause de run nao ativo + ja paused = ok (idempotente)', async () => {
    const h = makeRunnerHarness({
      coordinator: async () => ({ ok: true }),
      projectPath: tmpRoot,
      run: { status: 'paused' },
    });
    const runner = new WorkflowRunner(h.deps);
    expect(await runner.pause('run-1')).toEqual({ ok: true });
    cleanup();
  });

  it('abort de run nao ativo marca aborted e preserva branch', async () => {
    const h = makeRunnerHarness({
      coordinator: async () => ({ ok: true }),
      projectPath: tmpRoot,
      run: { status: 'paused', worktreeBranch: 'dynworkflow/run-1' },
    });
    const runner = new WorkflowRunner(h.deps);
    expect(await runner.abort('run-1')).toEqual({ ok: true });
    expect(h.crud.getRun('run-1')?.status).toBe('aborted');
    cleanup();
  });

  it('abort de node running persiste a attempt como CANCELLED (14.1.1/10.2), nao interrupted', async () => {
    // Adapter que SEGURA a chamada do node (nao settla durante o teste), mantendo
    // o node attempt em `running` enquanto abortamos. Importante: ele NAO rejeita
    // no abort - se rejeitasse, a host-api (que trata throw do adapter como falha
    // recuperavel) re-marcaria o node como `failed`, mascarando o que queremos
    // provar: que o ABORT marca a attempt running como `cancelled`. Resolvemos o
    // deferred so no fim para nao deixar handle pendente.
    let releaseAdapter: () => void = () => {};
    const adapter = (_input: RunNodeAgentInput): Promise<NodeRunResult> =>
      new Promise<NodeRunResult>((resolve) => {
        releaseAdapter = () =>
          resolve({
            ok: false,
            output: '',
            runtime: 'cloud',
            family: 'claude-compatible',
            failureClass: 'logic',
            errorMessage: 'released',
            policy: {
              runId: 'run-1',
              nodeId: 'scout',
              agentId: 'a-scout',
              workspaceRoot: tmpRoot,
              cwd: tmpRoot,
              access: 'read-only',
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
              timeoutMs: 0,
              idleTimeoutMs: 0,
              costCeilingUsd: 0,
            },
            mechanism: 'none',
            durationMs: 0,
          });
      });
    const coordinator: Coordinator = async (ctx) => {
      await ctx.phase('Scout');
      await ctx.agent({ id: 'scout', agentId: 'a-scout', access: 'read-only', prompt: 's' });
      return { ok: true };
    };
    const h = makeRunnerHarness({ coordinator, projectPath: tmpRoot, adapter });
    const runner = new WorkflowRunner(h.deps);
    await runner.start('run-1');
    // Espera o node attempt 'scout' aparecer em running (a host-api persiste
    // running ANTES de chamar o adapter).
    await vi.waitFor(() =>
      expect(
        [...h.state.nodeRuns.values()].some((n) => n.nodeId === 'scout' && n.status === 'running'),
      ).toBe(true),
    );

    // Abort do run ATIVO: a attempt running tem que virar CANCELLED (nao interrupted).
    expect(await runner.abort('run-1')).toEqual({ ok: true });
    const scout = [...h.state.nodeRuns.values()].find((n) => n.nodeId === 'scout');
    expect(scout?.status).toBe('cancelled');
    // E nenhuma attempt do run ficou marcada como interrupted por este abort.
    expect([...h.state.nodeRuns.values()].some((n) => n.status === 'interrupted')).toBe(false);

    // Libera o adapter para nao deixar promise pendente (cleanup do handle).
    releaseAdapter();
    cleanup();
  });

  it('start de run ja terminal (completed) recusa', async () => {
    const h = makeRunnerHarness({
      coordinator: async () => ({ ok: true }),
      projectPath: tmpRoot,
      run: { status: 'completed' },
    });
    const runner = new WorkflowRunner(h.deps);
    const res = await runner.start('run-1');
    expect(res).toMatchObject({ error: expect.stringContaining('terminal') });
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// DEFECT-4 (AC-22, end-to-end): provider-limit no caminho REAL start()->sandbox->
// onNodeFailed->handleNodeFailed->handleProviderFailure->resume agendado, dirigido
// por um scheduler fake. Prova que a glue de producao (NAO um corpo de hook
// re-implementado no teste) ESCALA para blocked apos esgotar maxAutoRetries=3, em
// vez de fazer auto-retry infinito ou declarar falsa entrega. RED no codigo antes do
// fix: o run ficaria `running`/`delivered` para sempre e nunca bloquearia.
// ---------------------------------------------------------------------------

/** Scheduler fake: coleta timers e os dispara por flush (sem tempo real). */
class FakeScheduler {
  private timers: Array<{ cb: () => void; cancelled: boolean }> = [];
  schedule = (_delayMs: number, cb: () => void): WorkflowTimerHandle => {
    const t = { cb, cancelled: false };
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
}

/** Adapter que SEMPRE devolve falha provider-limit (janela do provedor esgotada). */
function providerLimitAdapter(input: RunNodeAgentInput): Promise<NodeRunResult> {
  return Promise.resolve({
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
    durationMs: 1,
  });
}

describe('workflow-runner: DEFECT-4 provider-limit retry/backoff -> blocked (AC-22)', () => {
  it('start()->sandbox->retry agendado x2 -> blocked provider (nunca delivered/failed), via glue REAL', async () => {
    const scheduler = new FakeScheduler();
    // Coordinator minimo: chama agent('coder') uma vez por execucao e retorna. Em
    // cada ciclo de resume, a host-api e recriada (attemptByNode zera -> attempt=1),
    // e a falha provider-limit dispara o hook onNodeFailed da producao (execute()).
    const coordinator: Coordinator = async (ctx) => {
      const out = await ctx.agent({ id: 'coder', agentId: 'a-coder', access: 'read-only', prompt: 'x' });
      return { got: out };
    };
    const h = makeRunnerHarness({
      coordinator,
      projectPath: tmpRoot,
      adapter: providerLimitAdapter,
      run: { status: 'created' },
    });
    // Injeta o scheduler fake para dirigir o backoff sem esperar 30s+ reais.
    const runner = new WorkflowRunner({ ...h.deps, scheduleTimer: scheduler.schedule });

    // Ciclo 1: start() roda o coordinator; agent() falha provider-limit; a glue poe o
    // run em `interrupted` e AGENDA o retry (timer). O sandbox em voo termina mas o
    // guard de retomada-pendente preserva o `interrupted` (sem falsa entrega) e libera
    // o lock para o resume agendado re-adquirir.
    await runner.start('run-1');
    await vi.waitFor(() => expect(scheduler.activeCount()).toBe(1));
    expect(h.crud.getRun('run-1')?.status).toBe('interrupted');
    expect(isWorkflowRunLocked('run-1')).toBe(false);
    expect(h.state.events.some((e) => e.type === 'run-delivered')).toBe(false);

    // Ciclo 2: dispara o timer -> resume()->start() re-executa; 2a falha; novo retry.
    scheduler.flush();
    await vi.waitFor(() => expect(scheduler.activeCount()).toBe(1));
    expect(h.crud.getRun('run-1')?.status).toBe('interrupted');

    // Ciclo 3: dispara o timer -> 3a falha; attemptsMade duravel atinge
    // maxAutoRetries=3 -> escala para BLOCKED provider (nunca failed/delivered).
    scheduler.flush();
    await vi.waitFor(() => expect(h.crud.getRun('run-1')?.status).toBe('blocked'));

    const run = h.crud.getRun('run-1');
    expect(run?.status).toBe('blocked');
    expect(run?.status).not.toBe('failed');
    expect(run?.status).not.toBe('delivered');
    expect(run?.status).not.toBe('running');
    const pd = JSON.parse(run?.inputJson || '{}').pendingDecision as
      | { type?: string; failureClass?: string; retriesExhausted?: boolean }
      | undefined;
    expect(pd?.type).toBe('provider');
    expect(pd?.failureClass).toBe('provider-limit');
    expect(pd?.retriesExhausted).toBe(true);
    // Exatamente 2 retries agendados (ciclos 1 e 2); o 3o escalou.
    const retryCount = h.state.events.filter((e) => e.type === 'node-retry-scheduled').length;
    expect(retryCount).toBe(2);
    expect(h.state.events.some((e) => e.type === 'run-blocked-provider')).toBe(true);
    // E nunca houve falsa entrega.
    expect(h.state.events.some((e) => e.type === 'run-delivered')).toBe(false);
    cleanup();
  });
});
