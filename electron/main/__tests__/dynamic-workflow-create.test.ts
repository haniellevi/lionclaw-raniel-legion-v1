/**
 * Testes do servico unico de criacao (SPEC-010, S09, secao 14.2).
 *
 * ABI-safe: NAO importa db.ts nem better-sqlite3. A CRUD entra por fakes que
 * CAPTURAM os inserts (definition/run/node); o builder e injetado por um fake
 * que materializa o pacote no run dir (tmpdir real). fs/path/crypto sao builtins
 * seguros sob vitest.
 *
 * Cobre: criacao a partir de SPEC fake gera pacote completo em tmpdir + run
 * `created`; persistencia do grafo (R3-F2: produces/consumes/gate_config NAO
 * ficam no DEFAULT); vinculo chat-bound (R4-F1: chat_session_id persistido com
 * chatSessionId e null sem ele); pacote invalido recusado (secao 15).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createWorkflow,
  manifestNodeToCreateInput,
  DEFAULT_RETRY_POLICY,
  type CreateWorkflowDeps,
  type CreateWorkflowInput,
} from '../dynamic-workflows/workflow-create';
import { materializeBuilderPackage } from '../dynamic-workflows/workflow-builder';
import type {
  DynamicWorkflowAgentSummary,
  DynamicWorkflowDefinition,
  DynamicWorkflowDefinitionCreateInput,
  DynamicWorkflowManifest,
  DynamicWorkflowNode,
  DynamicWorkflowNodeCreateInput,
  DynamicWorkflowRun,
  DynamicWorkflowRunCreateInput,
} from '../dynamic-workflows/types';

const VALID_WORKFLOW_JS = `export const meta = {
  name: 'demo',
  phases: ['scout', 'build', 'review', 'gate'],
};

export default async function run(ctx) {
  await ctx.phase('scout');
  await ctx.agent('scout-node');
  await ctx.phase('build');
  await ctx.agent('coder-node');
  await ctx.phase('review');
  await ctx.parallel('review-group');
  await ctx.phase('gate');
  await ctx.gate('final-gate');
  return ctx.checkpoint('done');
}
`;

function validManifest(): DynamicWorkflowManifest {
  return {
    version: 1,
    name: 'demo',
    phases: [
      { id: 'scout', name: 'Scout', order: 0 },
      { id: 'build', name: 'Build', order: 1 },
      { id: 'review', name: 'Review', order: 2 },
      { id: 'gate', name: 'Gate', order: 3 },
    ],
    nodes: [
      {
        id: 'scout-node',
        type: 'agent',
        phaseId: 'scout',
        agentId: 'dynamic-workflow-scout',
        access: 'read-only',
        canResume: true,
        produces: ['plan'],
        consumes: [],
      },
      {
        id: 'coder-node',
        type: 'agent',
        phaseId: 'build',
        agentId: 'dynamic-workflow-coder',
        access: 'workspace-write',
        writeSet: ['src/**'],
        isolation: 'run-workspace',
        canResume: true,
        produces: ['code'],
        consumes: ['plan'],
      },
      {
        id: 'review-group',
        type: 'parallel',
        phaseId: 'review',
        canResume: false,
        produces: ['findings'],
        consumes: ['code'],
      },
      {
        id: 'final-gate',
        type: 'gate',
        phaseId: 'gate',
        canResume: false,
        produces: [],
        consumes: ['findings'],
        // gateConfig inline (o builder emite a config do gate no node).
        gateConfig: {
          checks: [{ kind: 'command', id: 'tests', command: 'npm test' }],
        },
      } as DynamicWorkflowManifest['nodes'][number],
      {
        id: 'done',
        type: 'checkpoint',
        phaseId: 'gate',
        canResume: true,
        produces: [],
        consumes: [],
      },
    ],
    parallelism: { maxConcurrentAgents: 3, parallelWritersAllowed: false },
    gates: [{ id: 'final-gate', mode: 'human', blocks: [] }],
    estimate: { minUsd: 1, maxUsd: 5, unknownCostNodes: [] },
  };
}

const CATALOG: DynamicWorkflowAgentSummary[] = [
  { id: 'dynamic-workflow-scout', name: 'Scout', runtime: 'cloud' },
  { id: 'dynamic-workflow-coder', name: 'Coder', runtime: 'cloud' },
];

/** Captura dos inserts da CRUD (fakes). */
interface Captured {
  definitions: DynamicWorkflowDefinitionCreateInput[];
  runs: DynamicWorkflowRunCreateInput[];
  nodes: DynamicWorkflowNodeCreateInput[];
}

/**
 * Monta deps com fakes de CRUD que capturam os inserts e um builder fake que
 * materializa o pacote (manifest fornecido) no run dir real do tmpdir.
 */
function makeDeps(
  captured: Captured,
  manifest: DynamicWorkflowManifest = validManifest(),
  workflowJs: string = VALID_WORKFLOW_JS,
): CreateWorkflowDeps {
  let seq = 0;
  return {
    loadAgentCatalog: () => CATALOG,
    createDefinition: (input): DynamicWorkflowDefinition => {
      captured.definitions.push(input);
      return { ...stubDefinition(input) };
    },
    createRun: (input): DynamicWorkflowRun => {
      captured.runs.push(input);
      return { ...stubRun(input) };
    },
    createNode: (input): DynamicWorkflowNode => {
      captured.nodes.push(input);
      return { ...stubNode(input) };
    },
    runBuilderFn: async (builderInput) => {
      // Materializa o pacote real no run dir (tmpdir): grava workflow.js +
      // manifest + gate schema vazio. Devolve o RunBuilderResult.
      return materializeBuilderPackage(
        builderInput.runDir,
        { workflowJs, manifest },
        'claude-opus-4-7',
        0.42,
      );
    },
    generateRunId: () => `run_${(seq += 1)}`,
    generateId: (prefix: string) => `${prefix}_${(seq += 1)}`,
    now: () => '2026-06-12T00:00:00.000Z',
  };
}

function stubDefinition(
  input: DynamicWorkflowDefinitionCreateInput,
): DynamicWorkflowDefinition {
  return {
    id: input.id,
    name: input.name,
    definitionVersion: input.definitionVersion ?? 1,
    parentDefinitionId: input.parentDefinitionId ?? null,
    supersedesDefinitionId: input.supersedesDefinitionId ?? null,
    sourceType: input.sourceType,
    projectPath: input.projectPath,
    specPath: input.specPath ?? null,
    specSha256: input.specSha256 ?? null,
    workflowJsPath: input.workflowJsPath,
    manifestPath: input.manifestPath,
    manifestJson: input.manifestJson,
    manifestHash: input.manifestHash,
    contextBundlePath: input.contextBundlePath ?? null,
    builderAgentId: input.builderAgentId ?? null,
    builderModel: input.builderModel ?? null,
    status: input.status,
    createdAt: '2026-06-12T00:00:00.000Z',
    updatedAt: '2026-06-12T00:00:00.000Z',
  };
}

function stubRun(input: DynamicWorkflowRunCreateInput): DynamicWorkflowRun {
  return {
    id: input.id,
    definitionId: input.definitionId,
    chatSessionId: input.chatSessionId ?? null,
    status: input.status ?? 'created',
    currentPhaseId: null,
    currentNodeId: null,
    workspaceMode: input.workspaceMode ?? null,
    baseBranch: input.baseBranch ?? null,
    baseCommitSha: input.baseCommitSha ?? null,
    baseWorktreeHash: input.baseWorktreeHash ?? null,
    worktreePath: input.worktreePath ?? null,
    worktreeBranch: input.worktreeBranch ?? null,
    deliveredAt: null,
    finalizedAt: null,
    closerSessionId: null,
    closerStatus: null,
    inputJson: input.inputJson ?? '{}',
    outputJson: null,
    checkpointJson: '{}',
    error: null,
    totalCostUsd: 0,
    totalDurationMs: 0,
    createdBy: input.createdBy,
    startedAt: null,
    updatedAt: '2026-06-12T00:00:00.000Z',
    completedAt: null,
  };
}

function stubNode(input: DynamicWorkflowNodeCreateInput): DynamicWorkflowNode {
  return {
    id: input.id,
    definitionId: input.definitionId,
    nodeId: input.nodeId,
    phaseId: input.phaseId,
    // Metadata de sprint (V87): nodes recem-criados nascem sem sprint;
    // materializeSprintPlan preenche depois via updateDynamicWorkflowNodeSprintMeta.
    sprintId: null,
    roundIndex: null,
    type: input.type,
    agentId: input.agentId ?? null,
    label: input.label ?? null,
    access: input.access ?? null,
    readSetJson: JSON.stringify(input.readSet ?? []),
    writeSetJson: JSON.stringify(input.writeSet ?? []),
    isolation: input.isolation ?? null,
    allowedToolsJson: JSON.stringify(input.allowedTools ?? []),
    allowedMcpJson: JSON.stringify(input.allowedMcp ?? { servers: [], tools: [] }),
    policyHash: input.policyHash ?? null,
    timeoutMs: input.timeoutMs ?? null,
    costCeilingUsd: input.costCeilingUsd ?? null,
    dependenciesJson: JSON.stringify(input.dependencies ?? []),
    retryPolicyJson: JSON.stringify(input.retryPolicy ?? {}),
    gateConfigJson: JSON.stringify(input.gateConfig ?? {}),
    riskLevel: input.riskLevel ?? null,
    schemaRef: input.schemaRef ?? null,
    producesJson: JSON.stringify(input.produces),
    consumesJson: JSON.stringify(input.consumes),
  };
}

let projectDir: string;

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), 'dwf-create-'));
});

afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true });
});

function baseInput(over: Partial<CreateWorkflowInput> = {}): CreateWorkflowInput {
  return {
    projectPath: projectDir,
    specText: '# SPEC de teste\n\nFaca a feature X.',
    origin: 'menu',
    ...over,
  };
}

describe('workflow-create: criacao a partir de SPEC', () => {
  it('gera pacote completo em tmpdir e cria run `created`', async () => {
    const captured: Captured = { definitions: [], runs: [], nodes: [] };
    const result = await createWorkflow(baseInput(), makeDeps(captured));

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Run dir + artefatos materializados.
    const runDir = result.runDir;
    expect(existsSync(join(runDir, 'workflow.js'))).toBe(true);
    expect(existsSync(join(runDir, 'workflow.manifest.json'))).toBe(true);
    expect(existsSync(join(runDir, 'context-bundle.json'))).toBe(true);

    // Definition + run persistidos.
    expect(captured.definitions).toHaveLength(1);
    expect(captured.runs).toHaveLength(1);
    expect(captured.runs[0]!.status).toBe('created');
    expect(captured.definitions[0]!.status).toBe('validated');
    expect(captured.definitions[0]!.specSha256).toMatch(/^[0-9a-f]{64}$/);

    // Report de validacao OK.
    expect(result.report.ok).toBe(true);
  });

  it('falha quando nem specText nem specPath foram fornecidos', async () => {
    const captured: Captured = { definitions: [], runs: [], nodes: [] };
    const result = await createWorkflow(
      { projectPath: projectDir, origin: 'menu' },
      makeDeps(captured),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/SPEC obrigatoria/);
    expect(captured.runs).toHaveLength(0);
  });

  it('le specPath quando specText ausente (bundle calcula o sha do arquivo)', async () => {
    const specPath = join(projectDir, 'SPEC.md');
    writeFileSync(specPath, '# SPEC do arquivo\n', 'utf8');
    const captured: Captured = { definitions: [], runs: [], nodes: [] };
    const result = await createWorkflow(
      baseInput({ specText: undefined, specPath }),
      makeDeps(captured),
    );
    expect(result.ok).toBe(true);
    expect(captured.definitions[0]!.specPath).toBe(specPath);
  });
});

describe('workflow-create: persistencia do grafo (R3-F2)', () => {
  it('persiste produces/consumes NAO-vazios e gate_config NAO-vazio (nada no DEFAULT)', async () => {
    const captured: Captured = { definitions: [], runs: [], nodes: [] };
    const result = await createWorkflow(baseInput(), makeDeps(captured));
    expect(result.ok).toBe(true);

    expect(captured.nodes).toHaveLength(5);

    // scout-node: produces ['plan'], consumes [].
    const scout = captured.nodes.find((n) => n.nodeId === 'scout-node')!;
    expect(scout.produces).toEqual(['plan']);

    // coder-node: produces ['code'], consumes ['plan'] - ambos NAO-vazios.
    const coder = captured.nodes.find((n) => n.nodeId === 'coder-node')!;
    expect(coder.produces).toEqual(['code']);
    expect(coder.consumes).toEqual(['plan']);
    expect(coder.writeSet).toEqual(['src/**']);
    expect(coder.isolation).toBe('run-workspace');

    // final-gate: gateConfig com checks NAO-vazio (nao fica no DEFAULT '{}').
    const gate = captured.nodes.find((n) => n.nodeId === 'final-gate')!;
    expect(gate.gateConfig).toBeTruthy();
    const checks = (gate.gateConfig as { checks?: unknown[] }).checks;
    expect(Array.isArray(checks) && checks.length > 0).toBe(true);

    // retryPolicy populado com os defaults da plataforma (10.4), nunca '{}'.
    expect(scout.retryPolicy).toEqual(DEFAULT_RETRY_POLICY);
  });

  it('manifestNodeToCreateInput nunca deixa produces/consumes/gate_config orfaos', () => {
    const m = validManifest();
    const gateInput = manifestNodeToCreateInput(m.nodes[3], 'def1', 'row1');
    expect((gateInput.gateConfig as { checks?: unknown[] }).checks).toBeDefined();
    const agentInput = manifestNodeToCreateInput(m.nodes[0], 'def1', 'row2');
    expect(agentInput.produces).toEqual(['plan']);
    expect(agentInput.retryPolicy).toEqual(DEFAULT_RETRY_POLICY);
  });
});

describe('workflow-create: vinculo chat-bound (R4-F1)', () => {
  it('persiste chat_session_id no insert do run quando chatSessionId vem do chat', async () => {
    const captured: Captured = { definitions: [], runs: [], nodes: [] };
    const result = await createWorkflow(
      baseInput({ chatSessionId: 'chat-123', origin: 'orchestrator' }),
      makeDeps(captured),
    );
    expect(result.ok).toBe(true);
    expect(captured.runs[0]!.chatSessionId).toBe('chat-123');
  });

  it('deixa chat_session_id null quando criado pelo menu (sem chatSessionId)', async () => {
    const captured: Captured = { definitions: [], runs: [], nodes: [] };
    const result = await createWorkflow(baseInput(), makeDeps(captured));
    expect(result.ok).toBe(true);
    // null OU undefined: o create passa `?? null`; a CRUD real grava null.
    expect(captured.runs[0]!.chatSessionId ?? null).toBeNull();
  });
});

describe('workflow-create: pacote invalido recusado (secao 15)', () => {
  it('recusa quando o manifest tem agentId fora do catalogo (risco 10)', async () => {
    const captured: Captured = { definitions: [], runs: [], nodes: [] };
    const bad = validManifest();
    bad.nodes[0].agentId = 'agente-fantasma';
    const result = await createWorkflow(baseInput(), makeDeps(captured, bad));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/secao 15/);
    expect(result.report?.issues.some((i) => i.code === 'agent-missing')).toBe(true);
    // Nada persistido quando o pacote e invalido.
    expect(captured.definitions).toHaveLength(0);
    expect(captured.runs).toHaveLength(0);
    expect(captured.nodes).toHaveLength(0);
  });

  it('recusa quando o workflow.js viola o subset ESM (process)', async () => {
    const captured: Captured = { definitions: [], runs: [], nodes: [] };
    const badJs = VALID_WORKFLOW_JS.replace(
      "await ctx.phase('scout');",
      'const x = process.env.HOME;',
    );
    const result = await createWorkflow(
      baseInput(),
      makeDeps(captured, validManifest(), badJs),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.report?.issues.some((i) => i.code === 'forbidden-api')).toBe(true);
    expect(captured.runs).toHaveLength(0);
  });
});

describe('workflow-create: pendingStart (generate-and-start)', () => {
  it('marca pendingStart em input_json quando pedido (start real e da S11)', async () => {
    const captured: Captured = { definitions: [], runs: [], nodes: [] };
    const result = await createWorkflow(
      baseInput({ pendingStart: true }),
      makeDeps(captured),
    );
    expect(result.ok).toBe(true);
    const inputJson = JSON.parse(captured.runs[0]!.inputJson ?? '{}');
    expect(inputJson.pendingStart).toBe(true);
    expect(inputJson.autonomy).toBe('semi');
  });
});
