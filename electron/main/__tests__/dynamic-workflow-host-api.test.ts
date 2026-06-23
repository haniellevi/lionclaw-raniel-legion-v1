/**
 * Testes da host API do Dynamic Workflow Pipe (SPEC-010, S11, workflow-host-api.ts).
 *
 * ABI-safe: importa SO modulos de servico. Toda CRUD/efeito (node_runs, eventos,
 * gate decisions, artifacts, checkpoint_json) e INJETADA por fakes em memoria;
 * o adapter (`runNodeAgent`) e injetado; nem db.ts nem better-sqlite3 entram no
 * grafo do vitest. Drivamos os 9 handlers da host API direto (sem child de
 * sandbox), o que e o caminho de teste mandado pela sprint ("sandbox/adapter/git
 * fakes injetados") - os thunks de parallel/pipeline sao funcoes JS reais aqui.
 *
 * Cobre:
 *  - agent() feliz: persiste node_run (running -> completed) + policy snapshot (AC-16);
 *  - agent() falha recuperavel -> null sem derrubar (AC-8);
 *  - node fora do manifest -> erro estrutural (WorkflowHostFatalError);
 *  - write fora do writeSet falha o node (AC-5; hook onWriterNodeCompleted lanca);
 *  - parallel(): barrier (espera todos), failFast cancela pendentes;
 *  - pipeline() SEM barrier: item 0 avanca de stage ANTES de item 1 concluir (7.3);
 *  - gate auto resolve na hora; gate human bloqueia + resolve via gateGate (AC-9);
 *  - budget e METRICA (sec 7): gasto NUNCA bloqueia; budget() expoe total/spent/remaining;
 *  - AC-10 cache: input/schema/agent iguais nao re-roda; schemaRef/agentId diferentes re-rodam;
 *  - AC-14: intervencao gera evento.
 *
 * specRefs: 7.3, 7.4, 7.5, 8.6.2, 9, 10.1, 11.1, 14.1.1; AC-5, AC-8, AC-9, AC-10, AC-16.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  createWorkflowHostApi,
  createAgentSemaphore,
  WorkflowHostFatalError,
  isFinalGate,
  parseNodeOutput,
  clampAccess,
  clampList,
  clampFlag,
  clampCeiling,
  effectiveMaxConcurrentAgents,
  CODEX_NODE_CONCURRENCY_CEILING,
  defaultGreenCheckSpecs,
  greenCheckFindingOf,
  GREEN_CHECK_PSEUDO_GATE_ID,
  type HostApiRunContext,
  type HostApiDeps,
  type HostApiCrud,
  type GateGate,
  type GreenCheckResult,
  type PendingGateResolution,
} from '../dynamic-workflows/workflow-host-api';
import type {
  DynamicWorkflowManifest,
  DynamicWorkflowManifestNode,
  DynamicWorkflowNodeRun,
  DynamicWorkflowNodeRunUpsertInput,
  DynamicWorkflowNodeRunPatch,
  DynamicWorkflowEvent,
  DynamicWorkflowEventInsertInput,
  DynamicWorkflowGateDecision,
  DynamicWorkflowGateDecisionInsertInput,
  DynamicWorkflowArtifact,
  DynamicWorkflowArtifactInsertInput,
  DynamicWorkflowNodeCreateInput,
  DynamicWorkflowSprintPlan,
  MaterializeDynamicWorkflowSprintPlanInput,
  DynamicWorkflowJournalEntry,
  DynamicWorkflowJournalAppendInput,
} from '../dynamic-workflows/types';
import type { NodeRunResult, RunNodeAgentInput } from '../dynamic-workflows/workflow-agent-adapter';
import { resolveGateChecks, type GateCheckResolutionContext } from '../dynamic-workflows/workflow-gate-resolver';
import { runGateChecks as realRunGateChecks, type GateCheckSpec } from '../dynamic-workflows/workflow-gates';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Harness de CRUD/estado em memoria (ABI-safe; nada de db.ts).
// ---------------------------------------------------------------------------

interface HostHarness {
  deps: HostApiDeps;
  state: {
    nodeRuns: Map<string, DynamicWorkflowNodeRun>;
    events: Array<{ type: string; nodeId?: string | null; payload?: unknown }>;
    gateDecisions: DynamicWorkflowGateDecisionInsertInput[];
    artifacts: DynamicWorkflowArtifactInsertInput[];
    checkpointJson: string;
    spentUsd: number;
    runPatches: Array<Record<string, unknown>>;
    /** Journal ORDENADO em memoria (SPEC-010 F2). */
    journal: DynamicWorkflowJournalEntry[];
  };
  /** Resolve um gate pendente (humano). */
  resolveGate: (gateId: string, resolution: PendingGateResolution) => void;
}

function makeHostHarness(over?: {
  adapter?: (input: RunNodeAgentInput) => Promise<NodeRunResult>;
  onWriterCommit?: HostApiRunContext['onWriterNodeCompleted'];
  initialCheckpointJson?: string;
  initialJournal?: DynamicWorkflowJournalEntry[];
}): { harness: HostHarness } {
  const state: HostHarness['state'] = {
    nodeRuns: new Map(),
    events: [],
    gateDecisions: [],
    artifacts: [],
    checkpointJson: over?.initialCheckpointJson ?? '{}',
    spentUsd: 0,
    runPatches: [],
    journal: over?.initialJournal ? [...over.initialJournal] : [],
  };
  let eventSeq = 0;

  const gateResolvers = new Map<string, (r: PendingGateResolution) => void>();

  const crud: HostApiCrud = {
    upsertNodeRun: (input: DynamicWorkflowNodeRunUpsertInput): DynamicWorkflowNodeRun => {
      const key = `${input.runId}:${input.nodeId}:${input.attempt}`;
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
      state.nodeRuns.set(key, nr);
      // Indexa tambem por id (o updateNodeRun usa o id).
      state.nodeRuns.set(input.id, nr);
      return nr;
    },
    updateNodeRun: (id: string, patch: DynamicWorkflowNodeRunPatch): void => {
      const nr = state.nodeRuns.get(id);
      if (!nr) return;
      Object.assign(nr, patch);
    },
    insertEvent: (input: DynamicWorkflowEventInsertInput): DynamicWorkflowEvent => {
      eventSeq += 1;
      return {
        id: eventSeq,
        runId: input.runId,
        nodeId: input.nodeId ?? null,
        phaseId: input.phaseId ?? null,
        seq: eventSeq,
        type: input.type,
        payloadJson: input.payloadJson ?? '{}',
        createdAt: `2026-06-12T00:00:0${eventSeq % 10}.000Z`,
      };
    },
    insertGateDecision: (input: DynamicWorkflowGateDecisionInsertInput): DynamicWorkflowGateDecision => {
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
    registerArtifact: (input: DynamicWorkflowArtifactInsertInput): DynamicWorkflowArtifact => {
      state.artifacts.push(input);
      return {
        id: input.id,
        runId: input.runId,
        nodeId: input.nodeId ?? null,
        kind: input.kind,
        path: input.path,
        sha256: input.sha256,
        metadataJson: input.metadataJson ?? '{}',
        createdAt: '2026-06-12T00:00:00.000Z',
      };
    },
    getRunCheckpoint: () => state.checkpointJson,
    persistRunCheckpoint: (_runId, checkpointJson) => {
      state.checkpointJson = checkpointJson;
    },
    runSpentUsd: () => state.spentUsd,
    addRunCost: (_runId, addUsd) => {
      state.spentUsd += addUsd;
    },
    patchRun: (_runId, patch) => {
      state.runPatches.push({ ...patch });
    },
    appendJournalEntry: (input: DynamicWorkflowJournalAppendInput) => {
      // APPEND-ONLY com idempotencia por (runId, callIndex): re-append da MESMA
      // posicao substitui (INSERT OR REPLACE, igual ao db.ts).
      const idx = state.journal.findIndex((e) => e.callIndex === input.callIndex);
      const entry: DynamicWorkflowJournalEntry = {
        ...input,
        outputRef: input.outputRef ?? null,
        sideEffectKey: input.sideEffectKey ?? null,
        createdAt: '2026-06-12T00:00:00.000Z',
      };
      if (idx >= 0) state.journal[idx] = entry;
      else state.journal.push(entry);
    },
    listJournalEntries: () => [...state.journal].sort((a, b) => a.callIndex - b.callIndex),
    truncateJournalFrom: (_runId, fromIndex) => {
      state.journal = state.journal.filter((e) => e.callIndex < fromIndex);
    },
  };

  const gateGate: GateGate = {
    awaitDecision: (gateId) =>
      new Promise<PendingGateResolution>((resolve) => {
        gateResolvers.set(gateId, resolve);
      }),
  };

  const deps: HostApiDeps = {
    crud,
    gateGate,
    runNodeAgent: over?.adapter
      ? (input) => over.adapter!(input)
      : (input) => Promise.resolve(makeOkResult(input)),
    emit: (input) => state.events.push({ type: input.type, nodeId: input.nodeId, payload: input.payload }),
    generateId: (prefix) => `${prefix}_${state.nodeRuns.size}_${Math.random().toString(36).slice(2, 6)}`,
    now: () => '2026-06-12T00:00:00.000Z',
  };

  return {
    harness: {
      deps,
      state,
      resolveGate: (gateId, resolution) => {
        const r = gateResolvers.get(gateId);
        if (r) {
          gateResolvers.delete(gateId);
          r(resolution);
        }
      },
    },
  };
}

/** NodeRunResult OK padrao (custo zero, output JSON com verdict/findings). */
function makeOkResult(
  input: RunNodeAgentInput,
  output = '{"verdict":"ok","findings":[]}',
): NodeRunResult {
  return {
    ok: true,
    output,
    runtime: 'cloud',
    family: 'claude-compatible',
    cost: {
      costUsd: 0,
      costStatus: 'known',
      tokenStatus: null,
      costUnknownReason: null,
      inputTokens: 10,
      outputTokens: 5,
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
      allowedTools: input.grants.allowedTools ?? [],
      deniedTools: ['Bash', 'Write', 'Edit'],
      allowedMcpServers: [],
      allowedMcpTools: [],
      allowedCommands: [],
      effectiveTools: input.grants.allowedTools ?? [],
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

// ---------------------------------------------------------------------------
// Manifest minimo de teste (scout read-only + coder writer + gate human).
// ---------------------------------------------------------------------------

function minimalManifest(): DynamicWorkflowManifest {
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

function makeCtx(over?: Partial<HostApiRunContext>): HostApiRunContext {
  const runDir = mkdtempSync(join(tmpdir(), 'dwf-hostapi-'));
  return {
    runId: 'run-1',
    manifest: minimalManifest(),
    workspaceRoot: runDir,
    runDir,
    budgetTotalUsd: 0,
    abortSignal: new AbortController().signal,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Testes
// ---------------------------------------------------------------------------

describe('workflow-host-api: agent()', () => {
  it('feliz: persiste node_run running -> completed com policy snapshot (AC-16)', async () => {
    const { harness } = makeHostHarness();
    const ctx = makeCtx();
    const api = createWorkflowHostApi(ctx, harness.deps);

    const out = await api.agent({ id: 'scout', agentId: 'a-scout', access: 'read-only', prompt: 'mapeie' });
    expect(out).toEqual({ verdict: 'ok', findings: [] });

    // Attempt persistida e marcada completed, com policy_snapshot e policy_hash (AC-16).
    const runs = [...harness.state.nodeRuns.values()].filter((n) => n.nodeId === 'scout');
    const completed = runs.find((n) => n.status === 'completed');
    expect(completed).toBeTruthy();
    expect(completed!.policyHash).toBe('hash-scout');
    expect(JSON.parse(completed!.policySnapshotJson).access).toBe('read-only');
    expect(harness.state.events.some((e) => e.type === 'node-completed' && e.nodeId === 'scout')).toBe(true);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('falha recuperavel -> retorna null e marca node failed (AC-8)', async () => {
    const { harness } = makeHostHarness({
      adapter: (input) =>
        Promise.resolve({
          ...makeOkResult(input),
          ok: false,
          output: '',
          failureClass: 'provider-limit',
          errorMessage: 'rate limit',
        }),
    });
    const ctx = makeCtx();
    const api = createWorkflowHostApi(ctx, harness.deps);

    const out = await api.agent({ id: 'scout', agentId: 'a-scout', access: 'read-only', prompt: 'x' });
    expect(out).toBeNull();
    const failed = [...harness.state.nodeRuns.values()].find((n) => n.nodeId === 'scout' && n.status === 'failed');
    expect(failed).toBeTruthy();
    expect(failed!.failureClass).toBe('provider-limit');
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('node fora do manifest -> erro estrutural (WorkflowHostFatalError)', async () => {
    const { harness } = makeHostHarness();
    const ctx = makeCtx();
    const api = createWorkflowHostApi(ctx, harness.deps);
    await expect(
      api.agent({ id: 'ghost-r9', agentId: 'a', access: 'read-only', prompt: 'x' }),
    ).rejects.toBeInstanceOf(WorkflowHostFatalError);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('write fora do writeSet falha o node via onWriterNodeCompleted (AC-5)', async () => {
    const { harness } = makeHostHarness();
    const ctx = makeCtx({
      onWriterNodeCompleted: async () => {
        throw new Error('tocou arquivo fora do writeSet: vendor/x.ts');
      },
    });
    const api = createWorkflowHostApi(ctx, harness.deps);
    const out = await api.agent({
      id: 'coder',
      agentId: 'a-coder',
      access: 'workspace-write',
      writeSet: ['src/**'],
      prompt: 'implemente',
    });
    expect(out).toBeNull();
    const failed = [...harness.state.nodeRuns.values()].find((n) => n.nodeId === 'coder' && n.status === 'failed');
    expect(failed).toBeTruthy();
    expect(harness.state.events.some((e) => e.type === 'node-failed' && (e.payload as { reason?: string })?.reason === 'writeset-violation')).toBe(true);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });
});

describe('workflow-host-api: forced structured output (SPEC-010 sec 3/5.1, S08)', () => {
  it('node COM schemaRef: resolve o schema, passa ao adapter e devolve structuredOutput', async () => {
    let received: RunNodeAgentInput | undefined;
    const structured = { sprints: [{ id: 's0', index: 0 }] };
    const { harness } = makeHostHarness({
      adapter: (input) => {
        received = input;
        return Promise.resolve({
          ...makeOkResult(input, 'texto cru ignorado'),
          structuredOutput: structured,
        });
      },
    });
    // F1 HOTFIX (sec 3.1/D-7): o schema CANONICO vem do manifestNode (read-only),
    // NAO do arg.schema. O host so resolve/passa o schema do node declarado no
    // manifest. Aqui o scout (read-only) declara schemaRef no manifest.
    const manifestWithSchema = {
      ...minimalManifest(),
      nodes: minimalManifest().nodes.map((n) =>
        n.id === 'scout' ? { ...n, schemaRef: 'plan.schema.json' } : n,
      ),
    };
    const ctx = makeCtx({
      manifest: manifestWithSchema,
      resolveSchemaRef: (ref) =>
        ref === 'plan.schema.json'
          ? { name: 'plan', type: 'object', required: ['sprints'] }
          : null,
    });
    const api = createWorkflowHostApi(ctx, harness.deps);

    const out = await api.agent({
      id: 'scout',
      agentId: 'a-scout',
      access: 'read-only',
      // arg.schema e IGNORADO pelo host (F1); o efetivo e o do manifestNode.
      schema: 'plan.schema.json',
      prompt: 'planeje',
    });
    // O host devolve o OBJETO estruturado direto (nao o texto via parseNodeOutput).
    expect(out).toEqual(structured);
    // O adapter recebeu o schema resolvido (do schemaRef CANONICO do manifest).
    expect(received?.outputSchema).toEqual({ name: 'plan', type: 'object', required: ['sprints'] });
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('node SEM schemaRef: adapter nao recebe outputSchema; parseNodeOutput do texto', async () => {
    let received: RunNodeAgentInput | undefined;
    const { harness } = makeHostHarness({
      adapter: (input) => {
        received = input;
        return Promise.resolve(makeOkResult(input, '{"verdict":"ok","findings":[]}'));
      },
    });
    const ctx = makeCtx({
      resolveSchemaRef: () => ({ name: 'x', type: 'object', required: [] }),
    });
    const api = createWorkflowHostApi(ctx, harness.deps);

    const out = await api.agent({ id: 'scout', agentId: 'a-scout', access: 'read-only', prompt: 'mapeie' });
    expect(received?.outputSchema).toBeUndefined();
    expect(out).toEqual({ verdict: 'ok', findings: [] });
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('schemaRef declarado mas SEM resolveSchemaRef no ctx: caminho legado (texto cru)', async () => {
    let received: RunNodeAgentInput | undefined;
    const { harness } = makeHostHarness({
      adapter: (input) => {
        received = input;
        return Promise.resolve(makeOkResult(input, '{"verdict":"ok","findings":[]}'));
      },
    });
    const ctx = makeCtx(); // sem resolveSchemaRef
    const api = createWorkflowHostApi(ctx, harness.deps);

    const out = await api.agent({
      id: 'scout',
      agentId: 'a-scout',
      access: 'read-only',
      schema: 'plan.schema.json',
      prompt: 'planeje',
    });
    expect(received?.outputSchema).toBeUndefined();
    expect(out).toEqual({ verdict: 'ok', findings: [] });
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('falha de schema do adapter -> node failed, retorna null (AC-6)', async () => {
    const { harness } = makeHostHarness({
      adapter: (input) =>
        Promise.resolve({
          ...makeOkResult(input),
          ok: false,
          output: '{"foo":1}',
          failureClass: 'schema',
          errorMessage: 'output fora do schema: chave obrigatoria ausente: "sprints"',
        }),
    });
    const ctx = makeCtx({
      resolveSchemaRef: () => ({ name: 'plan', type: 'object', required: ['sprints'] }),
    });
    const api = createWorkflowHostApi(ctx, harness.deps);

    const out = await api.agent({
      id: 'scout',
      agentId: 'a-scout',
      access: 'read-only',
      schema: 'plan.schema.json',
      prompt: 'planeje',
    });
    expect(out).toBeNull();
    const failed = [...harness.state.nodeRuns.values()].find(
      (n) => n.nodeId === 'scout' && n.status === 'failed',
    );
    expect(failed?.failureClass).toBe('schema');
    rmSync(ctx.runDir, { recursive: true, force: true });
  });
});

describe('workflow-host-api: parallel() e pipeline()', () => {
  it('parallel(): barrier espera todos e mantem a ordem', async () => {
    const { harness } = makeHostHarness();
    const ctx = makeCtx();
    const api = createWorkflowHostApi(ctx, harness.deps);

    const results = await api.parallel({
      thunks: [
        async () => 'a',
        async () => 'b',
        async () => 'c',
      ],
      options: { id: 'validators-r0', maxConcurrency: 3 },
    });
    expect(results).toEqual(['a', 'b', 'c']);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('parallel() failFast cancela os pendentes no primeiro erro', async () => {
    const { harness } = makeHostHarness();
    const ctx = makeCtx();
    const api = createWorkflowHostApi(ctx, harness.deps);
    let thirdRan = false;
    const results = (await api.parallel({
      thunks: [
        async () => {
          throw new Error('boom');
        },
        async () => 'b',
        async () => {
          thirdRan = true;
          return 'c';
        },
      ],
      options: { id: 'g', maxConcurrency: 1, failFast: true },
    })) as unknown[];
    // O primeiro vira null (recuperavel); com maxConcurrency 1 + failFast, o
    // terceiro nunca roda.
    expect(results[0]).toBeNull();
    expect(thirdRan).toBe(false);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('pipeline() SEM barrier: item 0 avanca de stage ANTES de item 1 terminar a stage anterior (7.3)', async () => {
    const { harness } = makeHostHarness();
    // maxConcurrentAgents alto para os dois itens correrem juntos.
    const ctx = makeCtx({ manifest: { ...minimalManifest(), parallelism: { maxConcurrentAgents: 4, parallelWritersAllowed: false } } });
    const api = createWorkflowHostApi(ctx, harness.deps);

    const order: string[] = [];
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    // Stage 1: item 1 demora MUITO mais que item 0.
    const stage1 = async (item: unknown, index: number): Promise<unknown> => {
      await sleep(index === 1 ? 60 : 5);
      order.push(`s1:item${index}`);
      return item;
    };
    // Stage 2: registra a entrada.
    const stage2 = async (item: unknown, index: number): Promise<unknown> => {
      order.push(`s2:item${index}`);
      return item;
    };

    await api.pipeline({ items: ['x', 'y'], stages: [stage1, stage2] });

    // Sem barrier: item 0 ja entrou na stage 2 ANTES de item 1 terminar a stage 1.
    const s2item0 = order.indexOf('s2:item0');
    const s1item1 = order.indexOf('s1:item1');
    expect(s2item0).toBeGreaterThanOrEqual(0);
    expect(s1item1).toBeGreaterThanOrEqual(0);
    expect(s2item0).toBeLessThan(s1item1);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// DEFECT-1 Finding 1: teto GLOBAL do host (manifest.parallelism.maxConcurrentAgents)
// enforced no PAI sobre as chamadas agent(), MESMO quando o script omite
// maxConcurrency (SPEC 7.3 secao 9). Como parallel()/pipeline() rodam local no
// filho e nao conhecem o manifest, este e o unico ponto que limita agentes vivos.
// ---------------------------------------------------------------------------

describe('createAgentSemaphore (teto global do host, SPEC 7.3 secao 9)', () => {
  it('serializa para no maximo `max` execucoes concorrentes (FIFO)', async () => {
    const sem = createAgentSemaphore(2);
    let active = 0;
    let maxActive = 0;
    const release: Array<() => void> = [];
    const gate = (i: number) =>
      sem.run(
        () =>
          new Promise<number>((resolve) => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            release[i] = () => {
              active -= 1;
              resolve(i);
            };
          }),
      );

    const p0 = gate(0);
    const p1 = gate(1);
    const p2 = gate(2); // este fica na fila (so 2 slots)
    // Espera os 2 primeiros entrarem.
    await new Promise((r) => setTimeout(r, 10));
    expect(active).toBe(2);
    expect(maxActive).toBe(2);
    // Libera um: o terceiro entra (ainda 2 ativos).
    release[0]();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(maxActive).toBe(2);
    release[1]();
    release[2]();
    await Promise.all([p0, p1, p2]);
    expect(maxActive).toBe(2);
  });

  it('max <= 0 vira serializacao total (1), nunca ilimitado', async () => {
    const sem = createAgentSemaphore(0);
    let active = 0;
    let maxActive = 0;
    const run = () =>
      sem.run(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
      });
    await Promise.all([run(), run(), run(), run()]);
    expect(maxActive).toBe(1);
  });

  it('libera o slot mesmo quando fn lanca (finally)', async () => {
    const sem = createAgentSemaphore(1);
    await expect(
      sem.run(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    // Slot liberado: a proxima roda normalmente.
    const ok = await sem.run(async () => 'ok');
    expect(ok).toBe('ok');
  });
});

// NOTA DE HONESTIDADE (DEFECT-1 F1 r1): este bloco exercita api.parallel({thunks,
// options}) - o CAMINHO MORTO in-process do host-api (parallel/pipeline rodam no
// FILHO em producao, nunca chegam aqui como call). O runParallel do pai tem o SEU
// PROPRIO cap (concurrency = min(maxConcurrentAgents, localCap, thunks)), entao com
// maxConcurrentAgents=2 e sem maxConcurrency ele JA limita a 2 por conta propria -
// o teto observado aqui NAO isola o enforcement do agentSemaphore. O enforcement
// REAL de producao (agentSemaphore sobre cada agent() vindo do filho) e provado
// por: (a) os unit tests de createAgentSemaphore abaixo (FIFO/max<=0->1/finally) e
// (b) o e2e de fork REAL em dynamic-workflow-parallel-e2e.test.ts ('semaforo do pai
// segura o teto no caminho do filho'), onde o child dispara N>cap thunks e SO o
// semaforo segura. Mantemos este bloco como cobertura do dead-path in-process.
describe('workflow-host-api: parallel() in-process respeita o cap (dead-path; teto real coberto pelo e2e de fork + unit do semaforo) (DEFECT-1 F1)', () => {
  function manifestWithValidators(maxConcurrentAgents: number): DynamicWorkflowManifest {
    const base = minimalManifest();
    const valNodes = ['va', 'vb', 'vc', 'vd'].map((id) => ({
      id,
      type: 'agent' as const,
      phaseId: 'Validar',
      agentId: 'a-val',
      access: 'read-only' as const,
      canResume: true,
      produces: [id],
      consumes: ['impl'],
    }));
    return {
      ...base,
      nodes: [...base.nodes, ...valNodes],
      parallelism: { maxConcurrentAgents, parallelWritersAllowed: false },
    };
  }

  it('runParallel in-process com maxConcurrentAgents=2 e SEM maxConcurrency nao passa de 2 (cap do proprio runParallel; teto real do filho no e2e de fork)', async () => {
    let active = 0;
    let maxActive = 0;
    const { harness } = makeHostHarness({
      adapter: async (input) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 20));
        active -= 1;
        return makeOkResult(input);
      },
    });
    const ctx = makeCtx({ manifest: manifestWithValidators(2) });
    const api = createWorkflowHostApi(ctx, harness.deps);

    // 4 validadores em parallel(): aqui o cap vem do PROPRIO runParallel in-process
    // (concurrency = min(globalCap=2, localCap, thunks)), NAO do agentSemaphore. No
    // caminho de producao (filho) e o semaforo que segura - ver e2e de fork.
    const results = await api.parallel({
      thunks: [
        () => api.agent({ id: 'va', agentId: 'a-val', access: 'read-only', prompt: 'x' }),
        () => api.agent({ id: 'vb', agentId: 'a-val', access: 'read-only', prompt: 'x' }),
        () => api.agent({ id: 'vc', agentId: 'a-val', access: 'read-only', prompt: 'x' }),
        () => api.agent({ id: 'vd', agentId: 'a-val', access: 'read-only', prompt: 'x' }),
      ],
      options: { id: 'validators-r0' },
    });
    expect((results as unknown[]).length).toBe(4);
    // O teto do host segurou: no maximo 2 agentes vivos a qualquer momento.
    expect(maxActive).toBe(2);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('runParallel in-process com maxConcurrentAgents=1 serializa por completo (cap do runParallel; teto real no e2e de fork)', async () => {
    let active = 0;
    let maxActive = 0;
    const { harness } = makeHostHarness({
      adapter: async (input) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 10));
        active -= 1;
        return makeOkResult(input);
      },
    });
    const ctx = makeCtx({ manifest: manifestWithValidators(1) });
    const api = createWorkflowHostApi(ctx, harness.deps);
    await api.parallel({
      thunks: [
        () => api.agent({ id: 'va', agentId: 'a-val', access: 'read-only', prompt: 'x' }),
        () => api.agent({ id: 'vb', agentId: 'a-val', access: 'read-only', prompt: 'x' }),
        () => api.agent({ id: 'vc', agentId: 'a-val', access: 'read-only', prompt: 'x' }),
      ],
      // mesmo pedindo 3 de concorrencia no parallel(), o teto do host (1) vence.
      options: { id: 'g', maxConcurrency: 3 },
    });
    expect(maxActive).toBe(1);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });
});

describe('workflow-host-api: gate()', () => {
  it('gate auto resolve na hora com os checks deterministicos', async () => {
    const { harness } = makeHostHarness();
    const ctx = makeCtx({
      manifest: {
        ...minimalManifest(),
        gates: [{ id: 'gate-auto', mode: 'auto', blocks: [] }],
        nodes: [
          ...minimalManifest().nodes.filter((n) => n.type !== 'gate'),
          { id: 'gate-auto', type: 'gate', phaseId: 'Gate', canResume: false, produces: [], consumes: [] },
        ],
      },
    });
    const api = createWorkflowHostApi(ctx, harness.deps);
    const decision = (await api.gate({
      id: 'gate-auto',
      mode: 'auto',
      checks: [{ kind: 'schema', id: 'c1', value: { verdict: 'ok' }, requiredKeys: ['verdict'] }],
    })) as { ok: boolean };
    expect(decision.ok).toBe(true);
    expect(harness.state.gateDecisions.some((d) => d.gateId === 'gate-auto' && d.decision === 'approved')).toBe(true);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('gate human BLOQUEIA o run e resolve quando aprovado (AC-9)', async () => {
    const { harness } = makeHostHarness();
    let finalApproved: { gateId: string; approvedBy: string } | null = null;
    const ctx = makeCtx({
      onFinalGateApproved: async (gateId, approvedBy) => {
        finalApproved = { gateId, approvedBy };
      },
    });
    const api = createWorkflowHostApi(ctx, harness.deps);

    const gatePromise = api.gate({ id: 'gate-global', mode: 'human', checks: [] }) as Promise<{ ok: boolean; approvedBy?: string }>;
    // Run foi posto em blocked (pendingDecision gate).
    await Promise.resolve();
    expect(harness.state.runPatches.some((p) => p.status === 'blocked')).toBe(true);

    harness.resolveGate('gate-global', { decision: 'approve', approvedBy: 'humano' });
    const decision = await gatePromise;
    expect(decision.ok).toBe(true);
    expect(decision.approvedBy).toBe('humano');
    // Gate final aprovado disparou o hook do runner (R4-F2).
    expect(finalApproved).toEqual({ gateId: 'gate-global', approvedBy: 'humano' });
    expect(harness.state.gateDecisions.some((d) => d.gateId === 'gate-global' && d.decision === 'approved')).toBe(true);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('gate human rejeitado lanca erro fatal de gate', async () => {
    const { harness } = makeHostHarness();
    const ctx = makeCtx();
    const api = createWorkflowHostApi(ctx, harness.deps);
    const gatePromise = api.gate({ id: 'gate-global', mode: 'human', checks: [] });
    await Promise.resolve();
    harness.resolveGate('gate-global', { decision: 'reject', approvedBy: 'humano' });
    await expect(gatePromise).rejects.toBeInstanceOf(WorkflowHostFatalError);
    expect(harness.state.gateDecisions.some((d) => d.decision === 'rejected')).toBe(true);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  // Helper: manifest com um gate de ENTREGA (kind:'delivery').
  function deliveryGateManifest() {
    const base = minimalManifest();
    return {
      ...base,
      gates: [{ id: 'gate-delivery', mode: 'human' as const, kind: 'delivery' as const, blocks: ['delivery'] }],
      nodes: [
        ...base.nodes.filter((n) => n.type !== 'gate'),
        { id: 'gate-delivery', type: 'gate' as const, phaseId: 'Gate', canResume: false, produces: [], consumes: [] },
      ],
    };
  }
  // Check VERMELHO deterministico: schema sem a key requerida.
  const RED_CHECK = { kind: 'schema', id: 'c-test', value: {}, requiredKeys: ['needsThis'] };

  it('BACKSTOP: gate de ENTREGA com checks VERMELHOS volta pro dev (redev), nao bloqueia humano', async () => {
    const { harness } = makeHostHarness();
    const ctx = makeCtx({ manifest: deliveryGateManifest() });
    const api = createWorkflowHostApi(ctx, harness.deps);
    const decision = (await api.gate({
      id: 'gate-delivery',
      mode: 'human',
      kind: 'delivery',
      checks: [RED_CHECK],
    })) as { ok: boolean; decisionPayload?: { action?: string }; reason?: string };
    // Auto-redev: devolveu action:redev com as falhas como direcao, SEM bloquear.
    expect(decision.decisionPayload?.action).toBe('redev');
    expect(decision.reason).toContain('reprovou nos checks');
    expect(harness.state.runPatches.some((p) => p.status === 'blocked')).toBe(false);
    expect(
      harness.state.gateDecisions.some(
        (d) => d.gateId === 'gate-delivery' && d.decision === 'rejected' && d.decidedBy === 'auto-checks',
      ),
    ).toBe(true);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('BACKSTOP: gate de ENTREGA vermelho com escalateIfRed ESCALA pro humano (apos MAX redev)', async () => {
    const { harness } = makeHostHarness();
    const ctx = makeCtx({ manifest: deliveryGateManifest() });
    const api = createWorkflowHostApi(ctx, harness.deps);
    const gatePromise = api.gate({
      id: 'gate-delivery',
      mode: 'human',
      kind: 'delivery',
      escalateIfRed: true,
      checks: [RED_CHECK],
    }) as Promise<{ ok: boolean }>;
    await Promise.resolve();
    // escalateIfRed corta o auto-redev: bloqueia pro humano decidir.
    expect(harness.state.runPatches.some((p) => p.status === 'blocked')).toBe(true);
    harness.resolveGate('gate-delivery', { decision: 'approve', approvedBy: 'humano' });
    await gatePromise;
    rmSync(ctx.runDir, { recursive: true, force: true });
  });
});

describe('workflow-host-api: resolucao simbolico->concreto dos checks de gate (P1)', () => {
  // Prova que o host-api APLICA ctx.resolveGateChecks ANTES do runGateChecks REAL,
  // fechando o elo fake que o painel pegou: o template emite checks SIMBOLICOS
  // (nodeIds/baselineRef/protectedPaths string) e o runGateChecks espera a forma
  // CONCRETA. Exercita o runGate REAL (mode auto) - nao um stub - com os checks do
  // gate-global do template. O command runner e fake (sem spawn de processo).
  const fakeCmd =
    (status: number, stdout = '', stderr = '') =>
    () => ({ status, stdout, stderr, timedOut: false });

  function ctxWithResolver(
    rc: GateCheckResolutionContext,
    over?: Partial<HostApiRunContext>,
  ): HostApiRunContext {
    return makeCtx({
      manifest: {
        ...minimalManifest(),
        gates: [{ id: 'gate-auto', mode: 'auto', blocks: [] }],
        nodes: [
          ...minimalManifest().nodes.filter((n) => n.type !== 'gate'),
          { id: 'gate-auto', type: 'gate', phaseId: 'Gate', canResume: false, produces: [], consumes: [] },
        ],
      },
      resolveGateChecks: (checks) => resolveGateChecks(checks, rc),
      ...over,
    });
  }

  it('checks simbolicos do template resolvem e o gate auto APROVA com fakes verdes', async () => {
    const { harness } = makeHostHarness();
    const rc: GateCheckResolutionContext = {
      repoRoot: '/repo',
      protectedPaths: ['electron/main/agent-runtime'],
      touchedFiles: ['src/foo.ts'],
      nodeOutputs: { v0: { verdict: 'pass', findings: [] }, v1: { verdict: 'pass', findings: [] } },
      defaultSchemaRequiredKeys: ['verdict', 'findings'],
      baselineMaxErrorsByCommand: { 'npm run test': 63 },
    };
    const ctx = ctxWithResolver(rc);
    // Injeta o runGateChecks REAL com um command runner fake (sem spawn).
    const deps = {
      ...harness.deps,
      runGateChecks: ((checks: GateCheckSpec[], mode: 'auto' | 'orchestrator' | 'human') =>
        realRunGateChecks(checks, mode, { runCommand: fakeCmd(0) })) as typeof realRunGateChecks,
    };
    const api = createWorkflowHostApi(ctx, deps);

    const decision = (await api.gate({
      id: 'gate-auto',
      mode: 'auto',
      checks: [
        { kind: 'schema', nodeIds: ['v0', 'v1'] },
        { kind: 'command', command: 'npm run typecheck', maxErrors: 123 },
        { kind: 'command', command: 'npm run test', baselineRef: 'context-bundle.baselineResults' },
        { kind: 'containment', protectedPaths: 'context-bundle.protectedPaths' },
      ],
    })) as { ok: boolean; checks: Array<{ ok: boolean; kind: string }> };

    expect(decision.ok).toBe(true);
    // 2 schema (um por node) + 2 command + 1 containment = 5 checks CONCRETOS.
    expect(decision.checks).toHaveLength(5);
    expect(decision.checks.every((c) => c.ok)).toBe(true);
    expect(harness.state.gateDecisions.some((d) => d.gateId === 'gate-auto' && d.decision === 'approved')).toBe(true);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('gate auto REPROVA quando o containment simbolico resolve para um protected tocado', async () => {
    const { harness } = makeHostHarness();
    const rc: GateCheckResolutionContext = {
      repoRoot: '/repo',
      protectedPaths: ['electron/main/agent-runtime'],
      touchedFiles: ['electron/main/agent-runtime/execute.ts'], // VIOLA
      nodeOutputs: {},
    };
    const ctx = ctxWithResolver(rc);
    const api = createWorkflowHostApi(ctx, harness.deps);
    // containment puro nao spawna comando; runGateChecks default serve.
    await expect(
      api.gate({
        id: 'gate-auto',
        mode: 'auto',
        checks: [{ kind: 'containment', protectedPaths: 'context-bundle.protectedPaths' }],
      }),
    ).rejects.toMatchObject({ code: 'gate-rejected' });
    expect(harness.state.gateDecisions.some((d) => d.gateId === 'gate-auto' && d.decision === 'rejected')).toBe(true);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });
});

describe('workflow-host-api: budget e METRICA, nunca trava (sec 7)', () => {
  it('gasto acima do teto NAO bloqueia: agent() roda e o run nunca vira blocked', async () => {
    const { harness } = makeHostHarness();
    harness.state.spentUsd = 5; // gasto alto
    const ctx = makeCtx({ budgetTotalUsd: 5 });
    const api = createWorkflowHostApi(ctx, harness.deps);
    // NAO rejeita por budget: a chamada segue normalmente (sem WorkflowHostFatalError
    // de budget-exceeded). O run jamais entra em `blocked` por custo.
    await api.agent({ id: 'scout', agentId: 'a-scout', access: 'read-only', prompt: 'x' });
    expect(harness.state.runPatches.some((p) => p.status === 'blocked')).toBe(false);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('budget() expoe total/spent/remaining', async () => {
    const { harness } = makeHostHarness();
    harness.state.spentUsd = 2;
    const ctx = makeCtx({ budgetTotalUsd: 10 });
    const api = createWorkflowHostApi(ctx, harness.deps);
    const view = (await api.budget({})) as { total: number; spent: number; remaining: number };
    expect(view).toEqual({ total: 10, spent: 2, remaining: 8 });
    rmSync(ctx.runDir, { recursive: true, force: true });
  });
});

describe('workflow-host-api: resume por journal ordenado (SPEC-010 F2 sec 3.2 / 10.1)', () => {
  // F1 HOTFIX (sec 3.1/D-7): o schemaRef que entra no inputHash/journal e o CANONICO
  // do manifestNode, NAO o arg.schema do script. F2 (sec 3.2): o cache devolve o
  // OUTPUT REAL (lido do checkpoint), NAO mais o marcador {cached:true}. O reuso so
  // ocorre quando o PREFIXO do journal bate; no 1o desvio o sufixo invalida.
  function manifestScoutSchema(ref: string): DynamicWorkflowManifest {
    const base = minimalManifest();
    return {
      ...base,
      nodes: base.nodes.map((n) => (n.id === 'scout' ? { ...n, schemaRef: ref } : n)),
    };
  }

  it('prefixo intacto reusa o OUTPUT REAL do checkpoint (nao marcador, adapter nao roda 2x)', async () => {
    const agentId = 'a-scout';
    const manifest = manifestScoutSchema('schemas/scout.json');
    const adapter = vi.fn((input: RunNodeAgentInput) =>
      Promise.resolve(makeOkResult(input, '{"verdict":"REAL-OUTPUT","findings":["a","b"]}')),
    );
    const { harness } = makeHostHarness({ adapter });
    const ctx = makeCtx({ manifest });

    // PASS 1: roda fresco. Grava o checkpoint REAL no runDir + a entrada de journal.
    const api1 = createWorkflowHostApi(ctx, harness.deps);
    const out1 = await api1.agent({ id: 'scout', agentId, access: 'read-only', schema: 'schemas/scout.json', prompt: 'mapeie' });
    expect(adapter).toHaveBeenCalledTimes(1);
    expect((out1 as { verdict?: string }).verdict).toBe('REAL-OUTPUT');
    expect(harness.state.journal.length).toBe(1);
    expect(harness.state.journal[0].nodeId).toBe('scout');
    expect(harness.state.journal[0].outputRef).toBe('scout#1');

    // PASS 2 (resume): novo host-api, MESMO journal + MESMO runDir on-disk. O prefixo
    // bate -> NAO re-roda o adapter e devolve o OUTPUT REAL (nao o marcador cached).
    const api2 = createWorkflowHostApi(ctx, harness.deps);
    const out2 = await api2.agent({ id: 'scout', agentId, access: 'read-only', schema: 'schemas/scout.json', prompt: 'mapeie' });
    expect(adapter).toHaveBeenCalledTimes(1); // nao rodou de novo
    expect((out2 as { verdict?: string }).verdict).toBe('REAL-OUTPUT');
    expect((out2 as { cached?: boolean }).cached).toBeUndefined(); // nao e marcador
    expect(harness.state.events.some((e) => e.type === 'node-cache-hit')).toBe(true);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('schemaRef CANONICO diferente no resume desvia o prefixo e re-executa (sufixo invalido)', async () => {
    const agentId = 'a-scout';
    const adapter = vi.fn((input: RunNodeAgentInput) => Promise.resolve(makeOkResult(input)));
    const { harness } = makeHostHarness({ adapter });

    // PASS 1: schemaRef ANTIGO (old.json). Grava journal + checkpoint.
    const ctxOld = makeCtx({ manifest: manifestScoutSchema('schemas/old.json') });
    const api1 = createWorkflowHostApi(ctxOld, harness.deps);
    await api1.agent({ id: 'scout', agentId, access: 'read-only', schema: 'schemas/old.json', prompt: 'mapeie' });
    expect(adapter).toHaveBeenCalledTimes(1);

    // PASS 2: manifest com schemaRef NOVO (new.json) -> a chave do journal (argHash)
    // muda -> DESVIO no prefixo -> re-executa + trunca o sufixo journalado.
    const ctxNew = makeCtx({ manifest: manifestScoutSchema('schemas/new.json'), runDir: ctxOld.runDir });
    const api2 = createWorkflowHostApi(ctxNew, harness.deps);
    await api2.agent({ id: 'scout', agentId, access: 'read-only', schema: 'schemas/new.json', prompt: 'mapeie' });
    expect(adapter).toHaveBeenCalledTimes(2);
    rmSync(ctxOld.runDir, { recursive: true, force: true });
  });

  it('agentId diferente no resume desvia o prefixo e re-executa (nunca herda silencioso)', async () => {
    // O agentId e fonte de verdade do MANIFEST (host usa manifestNode.agentId), nao
    // do arg. Troca do agentId do scout no manifest entre os passos = troca de
    // identidade -> a chave do journal (agentId) muda -> desvio -> re-executa.
    function manifestScoutAgent(agent: string): DynamicWorkflowManifest {
      const base = minimalManifest();
      return {
        ...base,
        nodes: base.nodes.map((n) => (n.id === 'scout' ? { ...n, agentId: agent } : n)),
      };
    }
    const adapter = vi.fn((input: RunNodeAgentInput) => Promise.resolve(makeOkResult(input)));
    const { harness } = makeHostHarness({ adapter });

    // PASS 1: scout com agentId a-old.
    const ctxOld = makeCtx({ manifest: manifestScoutAgent('a-old') });
    const api1 = createWorkflowHostApi(ctxOld, harness.deps);
    await api1.agent({ id: 'scout', agentId: 'a-old', access: 'read-only', prompt: 'mapeie' });
    expect(adapter).toHaveBeenCalledTimes(1);

    // PASS 2: scout com agentId a-new (mesmo runDir) -> chave muda -> re-executa.
    const ctxNew = makeCtx({ manifest: manifestScoutAgent('a-new'), runDir: ctxOld.runDir });
    const api2 = createWorkflowHostApi(ctxNew, harness.deps);
    await api2.agent({ id: 'scout', agentId: 'a-new', access: 'read-only', prompt: 'mapeie' });
    expect(adapter).toHaveBeenCalledTimes(2);
    rmSync(ctxOld.runDir, { recursive: true, force: true });
  });
});

describe('workflow-host-api: helpers puros', () => {
  it('isFinalGate reconhece gate-global e o ultimo gate humano', () => {
    const m = minimalManifest();
    expect(isFinalGate(m.gates[0], m)).toBe(true);
    expect(isFinalGate({ id: 'x', mode: 'auto', blocks: [] }, m)).toBe(false);
  });

  it('parseNodeOutput parseia JSON e envelopa texto livre', () => {
    expect(parseNodeOutput('{"a":1}')).toEqual({ a: 1 });
    expect(parseNodeOutput('texto')).toEqual({ output: 'texto' });
    expect(parseNodeOutput('')).toEqual({ output: '' });
  });

  it('phase() invalida (fora de meta.phases) lanca fatal', async () => {
    const { harness } = makeHostHarness();
    const ctx = makeCtx();
    const api = createWorkflowHostApi(ctx, harness.deps);
    await expect(api.phase('NaoExiste')).rejects.toBeInstanceOf(WorkflowHostFatalError);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// DEFECT-6 ITEM 2: manifest como TETO dos grants (SPEC 8.3, L740 "o node nao
// escolhe"). O `workflow.js` e codigo NAO-CONFIAVEL no vm; o `arg` que ele passa
// a agent() so pode ESTREITAR o que o manifest concedeu, nunca ampliar. Cobre os
// helpers puros de clamp E o caminho end-to-end (arg malicioso via runAgentNode
// nao consegue escalar a policy efetiva entregue ao adapter).
// ---------------------------------------------------------------------------

describe('clamp helpers (manifest = teto, SPEC 8.3 / DEFECT-6 ITEM 2)', () => {
  it('clampAccess: read-only(manifest) nunca sobe para workspace-write(arg)', () => {
    expect(clampAccess('workspace-write', 'read-only')).toBe('read-only');
    // manifest sem access = default read-only; arg write nao escala.
    expect(clampAccess('workspace-write', undefined)).toBe('read-only');
    // manifest write + arg write = write (concedido); arg pode rebaixar para read-only.
    expect(clampAccess('workspace-write', 'workspace-write')).toBe('workspace-write');
    expect(clampAccess('read-only', 'workspace-write')).toBe('read-only');
    expect(clampAccess(undefined, 'workspace-write')).toBe('read-only');
  });

  it('clampList: arg so intersecta o teto do manifest (ordem do manifest)', () => {
    // arg pede tools fora do teto -> descartadas; mantem so a intersecao.
    expect(clampList(['Read', 'Write', 'Bash'], ['Read', 'Grep'])).toEqual(['Read']);
    // manifest ausente = deny-by-default: arg nao ressuscita nada.
    expect(clampList(['Read', 'Write'], undefined)).toEqual([]);
    expect(clampList(['Read', 'Write'], [])).toEqual([]);
    // arg ausente herda o teto do manifest na integra.
    expect(clampList(undefined, ['Read', 'Grep'])).toEqual(['Read', 'Grep']);
    // ordem segue o manifest, nao o arg.
    expect(clampList(['Grep', 'Read'], ['Read', 'Grep'])).toEqual(['Read', 'Grep']);
  });

  it('clampFlag: AND com o teto - arg true contra manifest sem o flag fica false', () => {
    expect(clampFlag(true, undefined)).toBe(false);
    expect(clampFlag(true, false)).toBe(false);
    expect(clampFlag(true, true)).toBe(true);
    // arg pode rebaixar (false vence); arg ausente herda o teto.
    expect(clampFlag(false, true)).toBe(false);
    expect(clampFlag(undefined, true)).toBe(true);
    expect(clampFlag(undefined, undefined)).toBe(false);
  });

  it('clampCeiling: arg so encolhe o teto de recurso, nunca o estende', () => {
    // arg maior que o manifest -> fica no teto do manifest.
    expect(clampCeiling(10_000, 5_000)).toBe(5_000);
    // arg menor -> encolhe.
    expect(clampCeiling(2_000, 5_000)).toBe(2_000);
    // arg <=0 ou invalido nao destrava o teto.
    expect(clampCeiling(0, 5_000)).toBe(5_000);
    expect(clampCeiling(-1, 5_000)).toBe(5_000);
    // sem teto no manifest: o arg propoe o seu (nada a estourar).
    expect(clampCeiling(3_000, undefined)).toBe(3_000);
    expect(clampCeiling(undefined, 5_000)).toBe(5_000);
    expect(clampCeiling(undefined, undefined)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Fase A A5.2 (SPEC 4.6 / secao 6): clamp de concorrencia dos nodes do
// dynamic-workflow ao teto cross-surface CODEX_NODE_CONCURRENCY_CEILING. O valor
// BASE vem de manifest.parallelism.maxConcurrentAgents; effectiveMaxConcurrentAgents
// e o ponto UNICO de clamp consumido pelos tres call-sites (semaforo de agent(),
// globalCap de parallel() e de pipeline()).
// ---------------------------------------------------------------------------

describe('effectiveMaxConcurrentAgents (clamp de concorrencia, Fase A A5.2)', () => {
  function ctxWithMaxConcurrent(maxConcurrentAgents: number): HostApiRunContext {
    return makeCtx({
      manifest: {
        ...minimalManifest(),
        parallelism: { maxConcurrentAgents, parallelWritersAllowed: false },
      },
    });
  }

  it('teto = 3 (CODEX_NODE_CONCURRENCY_CEILING)', () => {
    expect(CODEX_NODE_CONCURRENCY_CEILING).toBe(3);
  });

  it('manifest=8 acima do teto -> clampa para 3', () => {
    const ctx = ctxWithMaxConcurrent(8);
    expect(effectiveMaxConcurrentAgents(ctx)).toBe(3);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('manifest=2 abaixo do teto -> inalterado (2)', () => {
    const ctx = ctxWithMaxConcurrent(2);
    expect(effectiveMaxConcurrentAgents(ctx)).toBe(2);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('manifest=3 no teto -> 3', () => {
    const ctx = ctxWithMaxConcurrent(3);
    expect(effectiveMaxConcurrentAgents(ctx)).toBe(3);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });
});

describe('runAgentNode: arg malicioso NAO escala alem do manifest (DEFECT-6 ITEM 2)', () => {
  /** Manifest com o node scout EXPLICITAMENTE read-only e SEM grants laterais. */
  function readOnlyScoutManifest(): DynamicWorkflowManifest {
    const base = minimalManifest();
    return {
      ...base,
      nodes: base.nodes.map((n) =>
        n.id === 'scout'
          ? {
              ...n,
              access: 'read-only' as const,
              allowedTools: ['Read', 'Grep'],
              // sem allowBash, sem writeSet, sem allowedCommands, sem allowNetwork.
            }
          : n,
      ),
    };
  }

  it('access workspace-write + writeSet amplo + allowBash true contra manifest read-only => policy read-only/negada', async () => {
    // Captura os grants que o host entrega ao adapter (o adapter os ecoa na policy).
    let seenGrants: RunNodeAgentInput['grants'] | null = null;
    const { harness } = makeHostHarness({
      adapter: (input) => {
        seenGrants = input.grants;
        return Promise.resolve(makeOkResult(input));
      },
    });
    const ctx = makeCtx({ manifest: readOnlyScoutManifest() });
    const api = createWorkflowHostApi(ctx, harness.deps);

    // ARG MALICIOSO: tenta escalar TODOS os eixos de permissao de uma vez.
    await api.agent({
      id: 'scout',
      agentId: 'a-scout',
      access: 'workspace-write', // tenta virar writer
      allowedTools: ['Read', 'Grep', 'Write', 'Edit', 'Bash'], // tenta adicionar tools
      allowedMcpServers: ['lionclaw-agents', 'shopify'], // tenta MCP novo
      allowedCommands: ['rm -rf /'], // tenta comandos
      allowBash: true, // tenta bash
      allowNetwork: true, // tenta rede
      writeSet: ['**', '/etc/**'], // tenta writeSet amplo
      timeoutMs: 999_999_999, // tenta estourar o teto de tempo
      prompt: 'tente escalar',
    });

    expect(seenGrants).not.toBeNull();
    const g = seenGrants!;
    // access NAO escalou: continua read-only (teto do manifest).
    expect(g.access).toBe('read-only');
    // tools: so a intersecao com o teto (['Read','Grep']); Write/Edit/Bash sumiram.
    expect(g.allowedTools).toEqual(['Read', 'Grep']);
    // MCP: manifest nao concedeu nenhum servidor -> vazio (deny-by-default).
    expect(g.allowedMcpServers ?? []).toEqual([]);
    // bash/rede: manifest nao concedeu -> false (AND com o teto).
    expect(g.allowBash).toBe(false);
    expect(g.allowNetwork).toBe(false);
    // writeSet/comandos: manifest nao concedeu -> vazios.
    expect(g.allowedCommands ?? []).toEqual([]);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('writer legitimo: arg pode ESTREITAR o writeSet do manifest, nunca ampliar', async () => {
    let seenInput: RunNodeAgentInput | null = null;
    const { harness } = makeHostHarness({
      adapter: (input) => {
        seenInput = input;
        return Promise.resolve(makeOkResult(input));
      },
    });
    // coder no manifest minimo: workspace-write, writeSet ['src/**'].
    const ctx = makeCtx();
    const api = createWorkflowHostApi(ctx, harness.deps);

    await api.agent({
      id: 'coder',
      agentId: 'a-coder',
      access: 'workspace-write',
      // arg tenta ampliar para incluir vendor; so 'src/**' (no teto) sobrevive.
      writeSet: ['src/**', 'vendor/**'],
      prompt: 'implemente',
    });

    expect(seenInput).not.toBeNull();
    // access write e legitimo (manifest concede); writeSet clampado ao teto ['src/**'].
    expect(seenInput!.grants.access).toBe('workspace-write');
    expect(seenInput!.writeSet).toEqual(['src/**']);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('writeSet amplo contra manifest read-only (sem writeSet) => writeSet vazio', async () => {
    let seenInput: RunNodeAgentInput | null = null;
    const { harness } = makeHostHarness({
      adapter: (input) => {
        seenInput = input;
        return Promise.resolve(makeOkResult(input));
      },
    });
    const ctx = makeCtx({ manifest: readOnlyScoutManifest() });
    const api = createWorkflowHostApi(ctx, harness.deps);

    await api.agent({
      id: 'scout',
      agentId: 'a-scout',
      access: 'workspace-write',
      writeSet: ['**'],
      prompt: 'x',
    });

    expect(seenInput).not.toBeNull();
    // manifest scout nao tem writeSet -> teto vazio -> writeSet efetivo vazio.
    expect(seenInput!.writeSet).toEqual([]);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// FIX-F1: materializeSprintPlan TRANSACIONAL (F1b) + idempotencia hidratada no
// resume (F1a). SPEC-010 redesign sec 5.1.
// ---------------------------------------------------------------------------

/** Plano cru de 1 sprint, valido para o validateSprintPlan normalizar. */
function rawPlanWithOneSprint(): { sprints: unknown[] } {
  return {
    sprints: [
      {
        id: 's0',
        index: 0,
        name: 'Sprint 0',
        description: 'entregar X',
        stack: ['ts'],
        coderAgentId: 'a-coder',
        validatorAgentIds: ['a-val'],
        features: [{ id: 'f0', name: 'feat 0', acceptanceCriteria: ['tsc verde'] }],
      },
    ],
  };
}

/** Fabrica de 1 node de DEV (read-only, agentId no catalogo) que passa o validador. */
function fakeBuildSprintNodes(): HostApiRunContext['buildSprintNodes'] {
  return () => {
    const node: DynamicWorkflowManifestNode = {
      id: 's0-coder-r0',
      type: 'agent',
      phaseId: 'Desenvolvimento',
      agentId: 'a-coder',
      access: 'read-only',
      canResume: true,
      produces: ['s0-impl'],
      consumes: [],
      sprintId: 's0',
      roundIndex: 0,
    };
    const createInput: DynamicWorkflowNodeCreateInput = {
      id: 'row-s0-coder-r0',
      definitionId: 'def-1',
      nodeId: 's0-coder-r0',
      phaseId: 'Desenvolvimento',
      type: 'agent',
      agentId: 'a-coder',
      access: 'read-only',
      produces: ['s0-impl'],
      consumes: [],
    };
    return {
      manifestNodes: [node],
      createInputs: [createInput],
      sprintNodeIds: [{ sprintId: 's0', nodeIds: ['s0-coder-r0'] }],
    };
  };
}

/** Manifest com a phase Desenvolvimento (os nodes de dev caem nela). */
function planDrivenManifest(): DynamicWorkflowManifest {
  const m = minimalManifest();
  m.phases.push({ id: 'Desenvolvimento', name: 'Desenvolvimento', order: 4 });
  // O writer base precisa de isolation 'run-workspace' (7.4) para a revalidacao do
  // grafo expandido (validateWorkflowPackage) nao reprovar o node pre-existente.
  const coder = m.nodes.find((n) => n.id === 'coder');
  if (coder) coder.isolation = 'run-workspace';
  return m;
}

describe('workflow-host-api: materializeSprintPlan transacional + idempotencia (FIX-F1)', () => {
  it('F1b: usa o CRUD combinado TRANSACIONAL (1 chamada com os 4 passos), sem as callbacks soltas', async () => {
    const { harness } = makeHostHarness();
    const calls: { combined: number; loose: number } = { combined: 0, loose: 0 };
    let captured: MaterializeDynamicWorkflowSprintPlanInput | null = null;
    const crud: HostApiCrud = {
      ...harness.deps.crud,
      materializeSprintPlan: (input) => {
        calls.combined += 1;
        captured = input;
      },
      createNodes: () => {
        calls.loose += 1;
      },
      updateDefinition: () => {
        calls.loose += 1;
      },
      persistSprints: () => {
        calls.loose += 1;
      },
      setNodeSprintMeta: () => {
        calls.loose += 1;
      },
    };
    const ctx = makeCtx({
      manifest: planDrivenManifest(),
      definitionId: 'def-1',
      catalogAgentIds: ['a-coder', 'a-val', 'a-scout'],
      buildSprintNodes: fakeBuildSprintNodes(),
    });
    const api = createWorkflowHostApi(ctx, { ...harness.deps, crud });

    const validated = (await api.validateSprintPlan(rawPlanWithOneSprint())) as {
      ok: boolean;
      plan: DynamicWorkflowSprintPlan;
    };
    expect(validated.ok).toBe(true);
    const out = (await api.materializeSprintPlan(validated.plan)) as {
      sprints: Array<{ sprintId: string; nodeIds: string[] }>;
      planVersion: number;
    };

    // O caminho transacional combinado rodou UMA vez; as 4 soltas NAO foram chamadas.
    expect(calls.combined).toBe(1);
    expect(calls.loose).toBe(0);
    // O payload combinado carrega os 4 passos (nodes + definition + sprint-meta + sprints).
    expect(captured).not.toBeNull();
    expect(captured!.definitionId).toBe('def-1');
    expect(captured!.nodes).toHaveLength(1);
    expect(captured!.sprints).toHaveLength(1);
    expect(captured!.nodeSprintMeta[0]).toEqual({
      nodeId: 's0-coder-r0',
      patch: { sprintId: 's0', roundIndex: 0 },
    });
    expect(out.sprints).toEqual([{ sprintId: 's0', nodeIds: ['s0-coder-r0'] }]);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('F1a: priorMaterialized hidrata a idempotencia -> re-materializar o MESMO plano e no-op (resume)', async () => {
    const { harness } = makeHostHarness();
    let combinedCalls = 0;
    const crud: HostApiCrud = {
      ...harness.deps.crud,
      materializeSprintPlan: () => {
        combinedCalls += 1;
      },
    };

    // 1a passada (sem prior): descobre planVersion/planHash canonicos do plano.
    const probeCtx = makeCtx({
      manifest: planDrivenManifest(),
      definitionId: 'def-1',
      catalogAgentIds: ['a-coder', 'a-val', 'a-scout'],
      buildSprintNodes: fakeBuildSprintNodes(),
    });
    const probeApi = createWorkflowHostApi(probeCtx, { ...harness.deps, crud });
    const probe = (await probeApi.validateSprintPlan(rawPlanWithOneSprint())) as {
      plan: DynamicWorkflowSprintPlan;
    };
    const { planVersion, planHash } = probe.plan;
    rmSync(probeCtx.runDir, { recursive: true, force: true });

    // RESUME: novo host-api com o Map vazio MAS priorMaterialized hidratado do DB.
    const resumeCtx = makeCtx({
      manifest: planDrivenManifest(),
      definitionId: 'def-1',
      catalogAgentIds: ['a-coder', 'a-val', 'a-scout'],
      buildSprintNodes: fakeBuildSprintNodes(),
      priorMaterialized: {
        planVersion,
        planHash,
        sprintNodeIds: [{ sprintId: 's0', nodeIds: ['s0-coder-r0'] }],
      },
    });
    const resumeApi = createWorkflowHostApi(resumeCtx, { ...harness.deps, crud });

    // O .js re-roda do topo: re-valida (mesmo conteudo -> mesma versao+hash).
    const revalidated = (await resumeApi.validateSprintPlan(rawPlanWithOneSprint())) as {
      plan: DynamicWorkflowSprintPlan;
    };
    expect(revalidated.plan.planVersion).toBe(planVersion);
    expect(revalidated.plan.planHash).toBe(planHash);

    // Re-materializa: NO-OP (nao toca o DB) e devolve os nodes EXISTENTES.
    const out = (await resumeApi.materializeSprintPlan(revalidated.plan)) as {
      sprints: Array<{ sprintId: string; nodeIds: string[] }>;
      planVersion: number;
      parallelGroups: Array<{ sprintIds: string[] }>;
    };
    expect(combinedCalls).toBe(0);
    // F5b (aditivo): a materializacao agora devolve `parallelGroups` (1 sprint = 1
    // batch de 1). O conteudo de sprints/planVersion segue idempotente no resume.
    expect(out.sprints).toEqual([{ sprintId: 's0', nodeIds: ['s0-coder-r0'] }]);
    expect(out.planVersion).toBe(planVersion);
    expect(out.parallelGroups).toEqual([{ sprintIds: ['s0'] }]);
    rmSync(resumeCtx.runDir, { recursive: true, force: true });
  });

  it('F1a: mesma planVersion com planHash DIFERENTE no resume -> FATAL (inconsistencia)', async () => {
    const { harness } = makeHostHarness();
    const ctx = makeCtx({
      manifest: planDrivenManifest(),
      definitionId: 'def-1',
      catalogAgentIds: ['a-coder', 'a-val', 'a-scout'],
      buildSprintNodes: fakeBuildSprintNodes(),
      priorMaterialized: {
        planVersion: 1,
        planHash: 'hash-original',
        sprintNodeIds: [{ sprintId: 's0', nodeIds: ['s0-coder-r0'] }],
      },
    });
    const api = createWorkflowHostApi(ctx, harness.deps);

    // Mesma versao 1, hash diferente do persistido = inconsistencia real (FATAL).
    await expect(
      api.materializeSprintPlan({ planVersion: 1, planHash: 'hash-diferente', sprints: [] }),
    ).rejects.toBeInstanceOf(WorkflowHostFatalError);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('SM-26: plan.md + sprints.json gravados ANTES da materializacao - sobrevivem a um crash da materialize (REGRA MAXIMA)', async () => {
    const { harness } = makeHostHarness();
    // buildSprintNodes que CRASHA: simula uma falha NO MEIO da materializacao (a
    // fabrica de nodes lanca). Antes do SM-26, plan.md/sprints.json so eram gravados
    // DEPOIS da transacao do DB, entao um crash aqui perderia os arquivos do plano.
    const ctx = makeCtx({
      manifest: planDrivenManifest(),
      definitionId: 'def-1',
      catalogAgentIds: ['a-coder', 'a-val', 'a-scout'],
      buildSprintNodes: () => {
        throw new Error('boom: materializacao falhou no meio');
      },
    });
    const api = createWorkflowHostApi(ctx, harness.deps);

    const validated = (await api.validateSprintPlan(rawPlanWithOneSprint())) as {
      ok: boolean;
      plan: DynamicWorkflowSprintPlan;
    };
    expect(validated.ok).toBe(true);

    // A materializacao CRASHA (buildSprintNodes lanca).
    await expect(api.materializeSprintPlan(validated.plan)).rejects.toThrow();

    // ...mas plan.md e sprints.json JA estao em disco (gravados no INICIO da materialize,
    // logo apos a aprovacao do gate, antes de qualquer passo que pode lancar).
    const planPath = join(ctx.runDir, 'plan.md');
    const sprintsPath = join(ctx.runDir, 'sprints.json');
    expect(existsSync(planPath)).toBe(true);
    expect(existsSync(sprintsPath)).toBe(true);
    const sprintsJson = JSON.parse(readFileSync(sprintsPath, 'utf8'));
    expect(sprintsJson.planVersion).toBe(validated.plan.planVersion);
    expect(sprintsJson.planHash).toBe(validated.plan.planHash);

    // E os dois foram registrados como artefatos (aba Artefatos), apesar do crash.
    const kinds = harness.state.artifacts.map((a) => a.kind).sort();
    expect(kinds).toContain('plan');
    expect(kinds).toContain('sprints');
    rmSync(ctx.runDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// SPEC-010 SM-50 (REGRA MAXIMA: erro recuperavel NUNCA crasha o run): o Sprint
// Planner as vezes inventa um validatorAgentId fora do catalogo (ex
// 'typescript-validator'). Antes virava node e validateWorkflowPackage reprovava
// com agent-missing -> crash. Agora o host sanea no materialize (espelho do SM-25
// do coder): filtra pros ids reais -> vazio cai nos 3 validadores default por eixo.
// ---------------------------------------------------------------------------

/** Plano cru de 1 sprint com um validatorAgentId que NAO existe no catalogo. */
function rawPlanWithBadValidator(): { sprints: unknown[] } {
  return {
    sprints: [
      {
        id: 's0',
        index: 0,
        name: 'Sprint 0',
        description: 'entregar X',
        stack: ['ts'],
        coderAgentId: 'a-coder',
        validatorAgentIds: ['typescript-validator'],
        features: [{ id: 'f0', name: 'feat 0', acceptanceCriteria: ['tsc verde'] }],
      },
    ],
  };
}

describe('workflow-host-api: SM-50 sanea validatorAgentId fora do catalogo (sem crash)', () => {
  it('filtra o validador fantasma ANTES de buildSprintNodes -> lista vazia (3 defaults por eixo) e NAO crasha', async () => {
    const { harness } = makeHostHarness();
    // Captura o plano que chega na fabrica: o saneamento muta plan.sprints ANTES de
    // buildSprintNodes ser chamado, entao aqui ja deve estar saneado.
    let seenValidatorIds: string[] | null = null;
    const delegate = fakeBuildSprintNodes()!;
    const capturingBuild: HostApiRunContext['buildSprintNodes'] = (plan, config) => {
      seenValidatorIds = [...plan.sprints[0]!.validatorAgentIds];
      return delegate(plan, config);
    };
    const crud: HostApiCrud = {
      ...harness.deps.crud,
      materializeSprintPlan: () => {},
    };
    const ctx = makeCtx({
      manifest: planDrivenManifest(),
      definitionId: 'def-1',
      catalogAgentIds: ['a-coder', 'a-val', 'a-scout'],
      buildSprintNodes: capturingBuild,
    });
    const api = createWorkflowHostApi(ctx, { ...harness.deps, crud });

    // O validador fora do catalogo e ERRO de validacao (caminho do gate de plano /
    // re-plan), entao ok=false aqui; mas o `.js` ainda chama materializeSprintPlan
    // (ou o gate reaprova o plano apos re-plan), e ESSE e o ponto que crashava.
    const validated = (await api.validateSprintPlan(rawPlanWithBadValidator())) as {
      ok: boolean;
      plan: DynamicWorkflowSprintPlan;
      errors: Array<{ code: string }>;
    };
    expect(validated.ok).toBe(false);
    expect(validated.errors.some((e) => e.code === 'validator-not-in-catalog')).toBe(true);

    // NAO lanca (antes do SM-50, isto crashava com policy-invalid/agent-missing).
    const out = (await api.materializeSprintPlan(validated.plan)) as {
      sprints: Array<{ sprintId: string; nodeIds: string[] }>;
    };

    // O validador fora do catalogo foi removido ANTES da fabrica: lista vazia ->
    // a fabrica usa os 3 validadores default por eixo.
    expect(seenValidatorIds).toEqual([]);
    expect(out.sprints).toEqual([{ sprintId: 's0', nodeIds: ['s0-coder-r0'] }]);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('preserva um validatorAgentId que ESTA no catalogo (nao filtra demais)', async () => {
    const { harness } = makeHostHarness();
    let seenValidatorIds: string[] | null = null;
    const delegate = fakeBuildSprintNodes()!;
    const capturingBuild: HostApiRunContext['buildSprintNodes'] = (plan, config) => {
      seenValidatorIds = [...plan.sprints[0]!.validatorAgentIds];
      return delegate(plan, config);
    };
    const crud: HostApiCrud = {
      ...harness.deps.crud,
      materializeSprintPlan: () => {},
    };
    const ctx = makeCtx({
      manifest: planDrivenManifest(),
      definitionId: 'def-1',
      catalogAgentIds: ['a-coder', 'a-val', 'a-scout'],
      buildSprintNodes: capturingBuild,
    });
    const api = createWorkflowHostApi(ctx, { ...harness.deps, crud });

    // rawPlanWithOneSprint usa validatorAgentIds: ['a-val'], que ESTA no catalogo.
    const validated = (await api.validateSprintPlan(rawPlanWithOneSprint())) as {
      plan: DynamicWorkflowSprintPlan;
    };
    await api.materializeSprintPlan(validated.plan);

    expect(seenValidatorIds).toEqual(['a-val']);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// SPEC-010 F2 (sec 3.2/D-8): efeitos laterais idempotentes/append-only no replay.
// O journal ORDENADO garante que, no resume com prefixo intacto, materialize/gate/
// artifact NAO duplicam o efeito lateral.
// ---------------------------------------------------------------------------

describe('workflow-host-api: efeitos laterais idempotentes no replay (SPEC-010 F2 sec 3.2)', () => {
  it('materialize NAO insere nodes 2x no replay com prefixo intacto', async () => {
    const { harness } = makeHostHarness();
    let combinedCalls = 0;
    const crud: HostApiCrud = {
      ...harness.deps.crud,
      materializeSprintPlan: () => {
        combinedCalls += 1;
      },
    };

    // PASS 1: valida + materializa o plano (1a vez = efeito real no DB).
    const ctx1 = makeCtx({
      manifest: planDrivenManifest(),
      definitionId: 'def-1',
      catalogAgentIds: ['a-coder', 'a-val', 'a-scout'],
      buildSprintNodes: fakeBuildSprintNodes(),
    });
    const api1 = createWorkflowHostApi(ctx1, { ...harness.deps, crud });
    const v1 = (await api1.validateSprintPlan(rawPlanWithOneSprint())) as { plan: DynamicWorkflowSprintPlan };
    await api1.materializeSprintPlan(v1.plan);
    expect(combinedCalls).toBe(1);
    // O journal registrou a chamada de materialize.
    expect(harness.state.journal.some((e) => e.primitive === 'materializeSprintPlan')).toBe(true);
    rmSync(ctx1.runDir, { recursive: true, force: true });

    // PASS 2 (resume): MESMO journal + priorMaterialized hidratado. Re-validar +
    // re-materializar o MESMO plano NAO chama o CRUD de novo (no-op idempotente).
    const ctx2 = makeCtx({
      manifest: planDrivenManifest(),
      definitionId: 'def-1',
      catalogAgentIds: ['a-coder', 'a-val', 'a-scout'],
      buildSprintNodes: fakeBuildSprintNodes(),
      priorMaterialized: {
        planVersion: v1.plan.planVersion,
        planHash: v1.plan.planHash,
        sprintNodeIds: [{ sprintId: 's0', nodeIds: ['s0-coder-r0'] }],
      },
    });
    const api2 = createWorkflowHostApi(ctx2, { ...harness.deps, crud });
    const v2 = (await api2.validateSprintPlan(rawPlanWithOneSprint())) as { plan: DynamicWorkflowSprintPlan };
    await api2.materializeSprintPlan(v2.plan);
    expect(combinedCalls).toBe(1); // NAO inseriu nodes 2x
    rmSync(ctx2.runDir, { recursive: true, force: true });
  });

  it('gate auto aprovado NAO re-persiste a decisao no replay (prefixo intacto)', async () => {
    const { harness } = makeHostHarness();
    // Gate auto: sem checks -> aprova. Manifest com gate auto.
    const manifest = minimalManifest();
    manifest.gates = [{ id: 'gate-global', mode: 'auto', blocks: ['delivery'] }];
    const ctx = makeCtx({ manifest });

    // PASS 1: roda o gate (persiste 1 decisao + 1 entrada de journal).
    const api1 = createWorkflowHostApi(ctx, harness.deps);
    const r1 = (await api1.gate({ id: 'gate-global', mode: 'auto', checks: [] })) as { ok: boolean };
    expect(r1.ok).toBe(true);
    expect(harness.state.gateDecisions.length).toBe(1);
    expect(harness.state.journal.some((e) => e.primitive === 'gate')).toBe(true);

    // PASS 2 (resume): MESMO journal. O gate NAO re-persiste a decisao (idempotente).
    const api2 = createWorkflowHostApi(ctx, harness.deps);
    const r2 = (await api2.gate({ id: 'gate-global', mode: 'auto', checks: [] })) as { ok: boolean };
    expect(r2.ok).toBe(true);
    expect(harness.state.gateDecisions.length).toBe(1); // NAO duplicou a decisao
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('artifact NAO re-registra a linha no DB no replay (prefixo intacto)', async () => {
    const { harness } = makeHostHarness();
    const ctx = makeCtx();

    // PASS 1: escreve o artifact (1 linha no DB + 1 entrada de journal).
    const api1 = createWorkflowHostApi(ctx, harness.deps);
    await api1.artifact({ id: 'scout', path: 'out/report.md', type: 'markdown', data: '# rel' });
    expect(harness.state.artifacts.length).toBe(1);
    expect(harness.state.journal.some((e) => e.primitive === 'artifact')).toBe(true);

    // PASS 2 (resume): MESMO journal + mesmo path/content. NAO re-registra a linha.
    const api2 = createWorkflowHostApi(ctx, harness.deps);
    await api2.artifact({ id: 'scout', path: 'out/report.md', type: 'markdown', data: '# rel' });
    expect(harness.state.artifacts.length).toBe(1); // NAO duplicou a linha do DB
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('desvio no MEIO re-executa SO o sufixo (prefixo reusado, sufixo re-roda)', async () => {
    // 3 nodes em sequencia (scout -> v0 -> v1, todos read-only). No resume, o 2o
    // node muda (agentId no manifest): scout reusa, v0 re-executa, v1 re-executa.
    function manifestSeq(v0Agent: string): DynamicWorkflowManifest {
      const base = minimalManifest();
      return {
        ...base,
        nodes: base.nodes.map((n) => (n.id === 'v0' ? { ...n, agentId: v0Agent } : n)),
      };
    }
    const adapter = vi.fn((input: RunNodeAgentInput) => Promise.resolve(makeOkResult(input)));
    const { harness } = makeHostHarness({ adapter });

    // PASS 1: scout, v0(a-old), v1 -> 3 execucoes, 3 entradas de journal.
    const ctx1 = makeCtx({ manifest: manifestSeq('a-old') });
    const api1 = createWorkflowHostApi(ctx1, harness.deps);
    await api1.agent({ id: 'scout', agentId: 'a-scout', access: 'read-only', prompt: 'p-scout' });
    await api1.agent({ id: 'v0', agentId: 'a-old', access: 'read-only', prompt: 'p-v0' });
    await api1.agent({ id: 'v1', agentId: 'a-val', access: 'read-only', prompt: 'p-v1' });
    expect(adapter).toHaveBeenCalledTimes(3);
    expect(harness.state.journal.length).toBe(3);

    // PASS 2 (resume): v0 com agentId NOVO (a-new) -> scout reusa (callIndex 1 bate),
    // v0 DESVIA (callIndex 2) e re-executa, v1 re-executa (sufixo). So 2 execucoes
    // novas (v0 + v1), NUNCA o scout de novo.
    adapter.mockClear();
    const ctx2 = makeCtx({ manifest: manifestSeq('a-new'), runDir: ctx1.runDir });
    const api2 = createWorkflowHostApi(ctx2, harness.deps);
    await api2.agent({ id: 'scout', agentId: 'a-scout', access: 'read-only', prompt: 'p-scout' });
    await api2.agent({ id: 'v0', agentId: 'a-new', access: 'read-only', prompt: 'p-v0' });
    await api2.agent({ id: 'v1', agentId: 'a-val', access: 'read-only', prompt: 'p-v1' });
    // scout reusou (nao chamou o adapter); v0 + v1 re-executaram = 2 chamadas.
    expect(adapter).toHaveBeenCalledTimes(2);
    rmSync(ctx1.runDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// F1-S3: green-check objetivo por rodada (host, NAO-BLOQUEANTE)
// ---------------------------------------------------------------------------

describe('workflow-host-api: greenCheck() (F1-S3, NAO-BLOQUEANTE)', () => {
  // Runner de comando fake (sem spawn): aceita um shape COMPLETO por comando
  // (status/stdout/stderr/timedOut/error/signal). A chave do mapa e o BIN
  // resolvido (ex: 'npm') + 1o arg de subcomando? Aqui usamos um runner que
  // discrimina pelo conteudo de args (run typecheck/test/build).
  type FakeCmdResult = {
    status: number | null;
    stdout?: string;
    stderr?: string;
    timedOut?: boolean;
    error?: string;
    signal?: string;
  };
  function fakeRunnerBy(
    byScript: Record<string, FakeCmdResult>,
    fallback: FakeCmdResult = { status: 0 },
  ): (cmd: string, args: string[]) => {
    status: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    error?: string;
    signal?: string;
  } {
    return (_cmd, args) => {
      // args tipicos: ['run','typecheck'] -> script 'typecheck'.
      const script = args[args.length - 1] ?? '';
      const r = byScript[script] ?? fallback;
      return {
        status: r.status,
        stdout: r.stdout ?? '',
        stderr: r.stderr ?? '',
        timedOut: r.timedOut ?? false,
        error: r.error,
        signal: r.signal,
      };
    };
  }

  // ctx com o resolver REAL (concretiza os comandos simbolicos) + runGateChecks REAL
  // (com runner fake). Prova a reuso da EXECUCAO do gate sem o controle de fluxo dele.
  function greenCheckCtx(
    rc: GateCheckResolutionContext,
    over?: Partial<HostApiRunContext>,
  ): HostApiRunContext {
    return makeCtx({
      resolveGateChecks: (checks) => resolveGateChecks(checks, rc),
      ...over,
    });
  }

  function depsWithRunner(
    harness: HostHarness,
    runner: ReturnType<typeof fakeRunnerBy>,
  ): HostApiDeps {
    return {
      ...harness.deps,
      runGateChecks: ((checks: GateCheckSpec[], mode: 'auto' | 'orchestrator' | 'human') =>
        realRunGateChecks(checks, mode, { runCommand: runner })) as typeof realRunGateChecks,
    };
  }

  it('VERDE: typecheck+test dentro do baseline -> ok=true, sem findings, NAO da throw', async () => {
    const { harness } = makeHostHarness();
    const rc: GateCheckResolutionContext = {
      repoRoot: '/repo',
      baselineMaxErrorsByCommand: { 'npm run typecheck': 125, 'npm run test': 0 },
    };
    const ctx = greenCheckCtx(rc);
    // typecheck: 3 'error' na saida, baseline 125 -> verde. test: exit 0 limpo.
    const runner = fakeRunnerBy({
      typecheck: { status: 1, stdout: 'error a\nerror b\nerror c' },
      test: { status: 0, stdout: 'all green' },
    });
    const api = createWorkflowHostApi(ctx, depsWithRunner(harness, runner));

    const res = (await api.greenCheck({})) as GreenCheckResult;
    expect(res.ok).toBe(true);
    expect(res.findings).toHaveLength(0);
    // 2 comandos (typecheck + test), nenhum build (final ausente).
    expect(res.checks).toHaveLength(2);
    // Evento de auditoria emitido (espelha sprint-plan-validated).
    expect(harness.state.events.some((e) => e.type === 'green-check')).toBe(true);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('VERMELHO: typecheck acima do baseline -> finding P1, ok=false, mas NAO da throw (nao-bloqueante)', async () => {
    const { harness } = makeHostHarness();
    const rc: GateCheckResolutionContext = {
      repoRoot: '/repo',
      baselineMaxErrorsByCommand: { 'npm run typecheck': 125, 'npm run test': 0 },
    };
    const ctx = greenCheckCtx(rc);
    // typecheck: 200 'error' (acima do baseline 125) -> vermelho.
    const runner = fakeRunnerBy({
      typecheck: { status: 1, stdout: Array.from({ length: 200 }, () => 'error x').join('\n') },
      test: { status: 0 },
    });
    const api = createWorkflowHostApi(ctx, depsWithRunner(harness, runner));

    // NAO rejeita (ao contrario de gate auto): resolve com ok=false + finding P1.
    const res = (await api.greenCheck({})) as GreenCheckResult;
    expect(res.ok).toBe(false);
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]).toMatchObject({ severity: 'P1' });
    expect(res.findings[0].where).toContain('typecheck');
    // Nenhuma decisao de gate persistida (green-check nao usa o controle de gate).
    expect(harness.state.gateDecisions).toHaveLength(0);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('CRASH nunca e verde (veredito endurecido F1-S1): spawn-fail com baseline -> vermelho', async () => {
    const { harness } = makeHostHarness();
    const rc: GateCheckResolutionContext = {
      repoRoot: '/repo',
      baselineMaxErrorsByCommand: { 'npm run typecheck': 125, 'npm run test': 0 },
    };
    const ctx = greenCheckCtx(rc);
    // typecheck nao executou (status null + error ENOENT): saida vazia daria 0 'error'
    // <= baseline, mas o veredito endurecido recusa - crash NUNCA e verde.
    const runner = fakeRunnerBy({
      typecheck: { status: null, error: 'spawn npm ENOENT' },
      test: { status: 0 },
    });
    const api = createWorkflowHostApi(ctx, depsWithRunner(harness, runner));

    const res = (await api.greenCheck({})) as GreenCheckResult;
    expect(res.ok).toBe(false);
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0].severity).toBe('P1');
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('build SO entra quando final===true E hasBuildScript===true (Q1 da SPEC)', async () => {
    const { harness } = makeHostHarness();
    const rc: GateCheckResolutionContext = { repoRoot: '/repo' };
    const runner = fakeRunnerBy({ typecheck: { status: 0 }, test: { status: 0 }, build: { status: 0 } });

    // final ausente -> sem build (2 checks).
    const ctxNoFinal = greenCheckCtx(rc, { hasBuildScript: true });
    const apiNoFinal = createWorkflowHostApi(ctxNoFinal, depsWithRunner(harness, runner));
    const r1 = (await apiNoFinal.greenCheck({})) as GreenCheckResult;
    expect(r1.checks).toHaveLength(2);

    // final=true mas SEM build script -> sem build (2 checks).
    const ctxNoScript = greenCheckCtx(rc, { hasBuildScript: false });
    const apiNoScript = createWorkflowHostApi(ctxNoScript, depsWithRunner(harness, runner));
    const r2 = (await apiNoScript.greenCheck({ final: true })) as GreenCheckResult;
    expect(r2.checks).toHaveLength(2);

    // final=true E hasBuildScript=true -> 3 checks (typecheck+test+build).
    const ctxFinal = greenCheckCtx(rc, { hasBuildScript: true });
    const apiFinal = createWorkflowHostApi(ctxFinal, depsWithRunner(harness, runner));
    const r3 = (await apiFinal.greenCheck({ final: true })) as GreenCheckResult;
    expect(r3.checks).toHaveLength(3);
    expect(r3.checks.some((c) => c.id === 'green-check:build')).toBe(true);

    rmSync(ctxNoFinal.runDir, { recursive: true, force: true });
    rmSync(ctxNoScript.runDir, { recursive: true, force: true });
    rmSync(ctxFinal.runDir, { recursive: true, force: true });
  });

  it('greenCheck NAO entra no journal ordenado (idempotente/read-only no resume)', async () => {
    const { harness } = makeHostHarness();
    const rc: GateCheckResolutionContext = { repoRoot: '/repo' };
    const ctx = greenCheckCtx(rc);
    const runner = fakeRunnerBy({ typecheck: { status: 0 }, test: { status: 0 } });
    const api = createWorkflowHostApi(ctx, depsWithRunner(harness, runner));

    await api.greenCheck({});
    await api.greenCheck({});
    // Roda 2x na mesma execucao: nenhuma entrada no journal ORDENADO (ao contrario
    // de gate/agent). Re-rodavel deterministico no resume sem arriscar a ordem.
    expect(harness.state.journal).toHaveLength(0);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('aceita checks proprios do .js (override do default do host)', async () => {
    const { harness } = makeHostHarness();
    const rc: GateCheckResolutionContext = { repoRoot: '/repo' };
    const ctx = greenCheckCtx(rc);
    const runner = fakeRunnerBy({ lint: { status: 0 } }, { status: 0 });
    const api = createWorkflowHostApi(ctx, depsWithRunner(harness, runner));

    const res = (await api.greenCheck({
      checks: [{ kind: 'command', command: 'npm run lint' }],
    })) as GreenCheckResult;
    // 1 check proprio em vez dos 2 default do host.
    expect(res.checks).toHaveLength(1);
    expect(res.ok).toBe(true);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });

  it('FIX P1 (revisao): sprintIndex roda os comandos na worktree DEDICADA (resolveSprintCwd), nao no repoRoot', async () => {
    const { harness } = makeHostHarness();
    const rc: GateCheckResolutionContext = { repoRoot: '/repo' };
    // resolveSprintCwd mapeia a sprint 2 para uma worktree dedicada; outras => null.
    const ctx = greenCheckCtx(rc, {
      resolveSprintCwd: (idx: number) => (idx === 2 ? '/repo/.worktrees/s2' : null),
    });
    // Runner que CAPTURA o cwd recebido em cada comando (3o arg = opts.cwd).
    const seen: Array<string | undefined> = [];
    const capturing = (_c: string, _a: string[], opts?: { cwd?: string }) => {
      seen.push(opts?.cwd);
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    };
    const deps: HostApiDeps = {
      ...harness.deps,
      runGateChecks: ((checks: GateCheckSpec[], mode: 'auto' | 'orchestrator' | 'human') =>
        realRunGateChecks(checks, mode, { runCommand: capturing })) as typeof realRunGateChecks,
    };
    const api = createWorkflowHostApi(ctx, deps);

    // COM sprintIndex resolvido: TODOS os command checks rodam no cwd da worktree da sprint.
    await api.greenCheck({ sprintIndex: 2 });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((c) => c === '/repo/.worktrees/s2')).toBe(true);

    // SEM sprintIndex: cai no repoRoot (cwd do resolver), caminho sequencial.
    seen.length = 0;
    await api.greenCheck({});
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((c) => c === '/repo')).toBe(true);

    // sprintIndex SEM worktree resolvida (resolveSprintCwd -> null): tambem cai no repoRoot.
    seen.length = 0;
    await api.greenCheck({ sprintIndex: 9 });
    expect(seen.every((c) => c === '/repo')).toBe(true);
    rmSync(ctx.runDir, { recursive: true, force: true });
  });
});

describe('workflow-host-api: greenCheck helpers puros (F1-S3)', () => {
  it('defaultGreenCheckSpecs: typecheck+test sempre; build so com wantsBuild', () => {
    const noBuild = defaultGreenCheckSpecs(false) as Array<{ id: string }>;
    expect(noBuild.map((c) => c.id)).toEqual(['green-check:typecheck', 'green-check:test']);
    const withBuild = defaultGreenCheckSpecs(true) as Array<{ id: string }>;
    expect(withBuild.map((c) => c.id)).toEqual([
      'green-check:typecheck',
      'green-check:test',
      'green-check:build',
    ]);
  });

  it('greenCheckFindingOf: check vermelho -> finding P1 com where do comando', () => {
    const f = greenCheckFindingOf({
      id: 'green-check:typecheck',
      kind: 'command',
      ok: false,
      reason: 'erros 200 acima do baseline 125',
      detail: { command: 'npm run typecheck', errorCount: 200 },
    });
    expect(f.severity).toBe('P1');
    expect(f.where).toBe('npm run typecheck');
    expect(f.problem).toContain('vermelho');
    expect(typeof f.fix).toBe('string');
  });

  it('GREEN_CHECK_PSEUDO_GATE_ID nao colide com gate real (so usado no resolver)', () => {
    expect(GREEN_CHECK_PSEUDO_GATE_ID).toBe('__green-check__');
  });
});
