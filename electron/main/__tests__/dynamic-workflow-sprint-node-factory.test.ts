/**
 * dynamic-workflow-sprint-node-factory.test.ts (SPEC-010 redesign FASE 4a-C2)
 *
 * Prova a FABRICA `buildDevSprintNodes` (sprint-node-factory.ts) + a integracao
 * com `materializeSprintPlan` (workflow-host-api.ts) via o seam `ctx.buildSprintNodes`:
 *  - ids dos nodes seguem EXATAMENTE o CONTRATO DE IDS do C1 (coder/validadores/fix
 *    por sprint+rodada, grupo paralelo), com sprintId/roundIndex explicitos;
 *  - grants do manifest = TETO compativel com o `.js` (writers workspace-write +
 *    WRITE_TOOLS + Bash + isolation run-workspace; validadores read-only);
 *  - writeSetHint vazio vira ['**'] (writer SEM writeSet reprovaria na validacao);
 *  - createInputs cobrem 1 linha por node (definitionId placeholder, CRUD sobrescreve);
 *  - materializeSprintPlan: grafo expandido valida LIMPO como pacote runtime,
 *    persiste nodes/sprints, e e IDEMPOTENTE no resume (mesma versao+hash = no-op).
 *
 * ABI-safe: zero db.ts/SDK. Fakes em memoria para CRUD/adapter.
 */

import { describe, it, expect } from 'vitest';
import {
  buildDevSprintNodes,
} from '../dynamic-workflows/sprint-node-factory';
import {
  createWorkflowHostApi,
  WorkflowHostFatalError,
  type HostApiCrud,
  type HostApiDeps,
  type HostApiRunContext,
} from '../dynamic-workflows/workflow-host-api';
import type {
  DynamicWorkflowManifest,
  DynamicWorkflowNodeCreateInput,
  DynamicWorkflowSprintPlan,
  DynamicWorkflowSprintUpsertInput,
  PlannedSprint,
} from '../dynamic-workflows/types';
import {
  DYNAMIC_WORKFLOW_SPRINT_PLANNER_ID,
} from '../seed-agents/dynamic-workflow-sprint-planner';
import { DYNAMIC_WORKFLOW_CODER_ID } from '../seed-agents/dynamic-workflow-coder';
import { DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID } from '../seed-agents/dynamic-workflow-validator-spec';
import { DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID } from '../seed-agents/dynamic-workflow-validator-regression';
import { DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID } from '../seed-agents/dynamic-workflow-validator-tests';
import { DYNAMIC_WORKFLOW_REFUTER_ID } from '../seed-agents/dynamic-workflow-refuter';
import {
  devCoderNodeId,
  devFixNodeId,
  devRefuterNodeId,
  devSprintId,
  devValidatorGroupId,
  devValidatorNodeId,
  devRoundValidatorNodeIds,
  DEV_DEFAULT_VALIDATOR_AGENT_IDS,
} from '../dynamic-workflows/templates/adversarial-feature-delivery';

// ---------------------------------------------------------------------------
// Plano de fixture: 2 sprints, uma com writeSetHint, outra SEM (testa fallback).
// ---------------------------------------------------------------------------

const SPECIALIST_CODER = DYNAMIC_WORKFLOW_CODER_ID;

function fixtureSprint(index: number, writeSetHint: string[]): PlannedSprint {
  return {
    id: devSprintId(index),
    index,
    name: `Sprint ${index}`,
    description: `entregar a parte ${index}`,
    stack: ['typescript'],
    coderAgentId: SPECIALIST_CODER,
    validatorAgentIds: [
      DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID,
      DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID,
      DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID,
    ],
    features: [
      { id: `f${index}`, name: `feature ${index}`, acceptanceCriteria: ['tsc verde'] },
    ],
    writeSetHint,
    dependencies: index > 0 ? [devSprintId(index - 1)] : [],
    maxRounds: 3,
  };
}

function fixturePlan(): DynamicWorkflowSprintPlan {
  return {
    planVersion: 1,
    planHash: 'hash-v1',
    sprints: [fixtureSprint(0, ['src/a/**']), fixtureSprint(1, [])],
  };
}

const MAX_DEV_ROUNDS = 3;
let idSeq = 0;
const genId = (prefix: string): string => `${prefix}_${idSeq++}`;

// ---------------------------------------------------------------------------
// 1. buildDevSprintNodes - contrato de ids, ordem, grants, fallback
// ---------------------------------------------------------------------------

describe('buildDevSprintNodes: contrato de ids do C1', () => {
  it('expande coder/validadores/fix por sprint+rodada com os ids EXATOS do C1', () => {
    const plan = fixturePlan();
    const { sprintNodeIds } = buildDevSprintNodes(plan, { maxDevRounds: MAX_DEV_ROUNDS }, genId);

    expect(sprintNodeIds.map((s) => s.sprintId)).toEqual(['s0', 's1']);

    // Para cada sprint, a ordem executavel e coder -> validadores (1 por agente em
    // validatorAgentIds) -> refuter -> fix por rodada (F2-S7: o refuter entra entre os
    // validadores e o fix). O fixture declara os 3 de codigo.
    for (const sprint of plan.sprints) {
      const expected: string[] = [];
      const vCount = sprint.validatorAgentIds.length;
      for (let r = 0; r < MAX_DEV_ROUNDS; r++) {
        expected.push(devCoderNodeId(sprint.index, r));
        for (const v of devRoundValidatorNodeIds(sprint.index, r, vCount)) expected.push(v);
        expected.push(devRefuterNodeId(sprint.index, r));
        expected.push(devFixNodeId(sprint.index, r));
      }
      const got = sprintNodeIds.find((s) => s.sprintId === devSprintId(sprint.index));
      expect(got?.nodeIds).toEqual(expected);
    }
  });

  it('manifestNodes carregam sprintId/roundIndex explicitos (sem regex, sec 9.5)', () => {
    const { manifestNodes } = buildDevSprintNodes(fixturePlan(), { maxDevRounds: 2 }, genId);
    for (const node of manifestNodes) {
      expect(node.sprintId).toMatch(/^s\d+$/);
      expect(typeof node.roundIndex).toBe('number');
    }
    // r0 e r1 presentes para a sprint 0.
    const s0r0Coder = manifestNodes.find((n) => n.id === devCoderNodeId(0, 0));
    const s0r1Coder = manifestNodes.find((n) => n.id === devCoderNodeId(0, 1));
    expect(s0r0Coder?.roundIndex).toBe(0);
    expect(s0r1Coder?.roundIndex).toBe(1);
  });

  it('coder/fix sao writers (TETO compativel com o .js); validadores read-only', () => {
    const { manifestNodes } = buildDevSprintNodes(fixturePlan(), { maxDevRounds: 1 }, genId);
    const coder = manifestNodes.find((n) => n.id === devCoderNodeId(0, 0))!;
    expect(coder.access).toBe('workspace-write');
    expect(coder.isolation).toBe('run-workspace');
    expect(coder.allowBash).toBe(true);
    expect(coder.allowedTools).toEqual(['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash']);
    // SM-39: o writer valida com rede/deps controlados (npm install/ci + typecheck/test).
    expect(coder.allowedCommands).toEqual([
      'npm run typecheck',
      'npm run test',
      'npm install',
      'npm ci',
    ]);
    expect(coder.allowNetwork).toBe(true);
    expect(coder.agentId).toBe(SPECIALIST_CODER);
    // F1 HOTFIX (sec 3.1 / D-7): writer NUNCA declara schemaRef (schema forcado num
    // produtor de codigo trava o run -> stall). Coder/fix rodam livres (texto cru).
    expect(coder.schemaRef).toBeUndefined();

    const fix = manifestNodes.find((n) => n.id === devFixNodeId(0, 0))!;
    expect(fix.access).toBe('workspace-write');
    expect(fix.agentId).toBe(SPECIALIST_CODER);
    expect(fix.schemaRef).toBeUndefined();
    // SM-39: o fix tambem valida com rede/deps controlados (mesmo TETO do coder).
    expect(fix.allowedCommands).toEqual([
      'npm run typecheck',
      'npm run test',
      'npm install',
      'npm ci',
    ]);
    expect(fix.allowNetwork).toBe(true);

    // UM validador node por agente em validatorAgentIds (id por indice, D-3).
    const s0 = fixturePlan().sprints[0];
    s0.validatorAgentIds.forEach((validatorAgentId, vi) => {
      const v = manifestNodes.find((n) => n.id === devValidatorNodeId(vi, 0, 0))!;
      expect(v.access).toBe('read-only');
      expect(v.agentId).toBe(validatorAgentId);
      expect(v.allowedTools).toEqual(['Read', 'Glob', 'Grep']);
      expect(v.allowBash).toBeUndefined();
      // SM-39: validadores read-only NUNCA recebem rede nem comandos (so o writer).
      expect(v.allowNetwork).toBeUndefined();
      expect(v.allowedCommands).toBeUndefined();
      // Validadores devolvem DATA (findings) -> MANTEM schemaRef (sec 3.1).
      expect(v.schemaRef).toBe('schemas/validator.schema.json');
    });

    const group = manifestNodes.find((n) => n.id === devValidatorGroupId(0, 0))!;
    expect(group.type).toBe('parallel');
  });

  it('F2-S7: o no refuter e read-only, agentId FIXO dynamic-workflow-refuter, declara schemaRef de refute', () => {
    const { manifestNodes } = buildDevSprintNodes(fixturePlan(), { maxDevRounds: 1 }, genId);
    const refuter = manifestNodes.find((n) => n.id === devRefuterNodeId(0, 0))!;
    expect(refuter).toBeTruthy();
    expect(refuter.type).toBe('agent');
    expect(refuter.access).toBe('read-only');
    // agentId FIXO (nao trocavel por sprint como os validadores): o seed F2-S6.
    expect(refuter.agentId).toBe(DYNAMIC_WORKFLOW_REFUTER_ID);
    // Read-only puro: READ_TOOLS, sem Bash/rede/comandos (consome a saida do host).
    expect(refuter.allowedTools).toEqual(['Read', 'Glob', 'Grep']);
    expect(refuter.allowBash).toBeUndefined();
    expect(refuter.allowNetwork).toBeUndefined();
    expect(refuter.allowedCommands).toBeUndefined();
    // Devolve DATA estruturada (refutacoes) -> DECLARA schemaRef de refute (F2-S5).
    expect(refuter.schemaRef).toBe('schemas/refute.schema.json');
    // Metadata de sprint/rodada explicita (sec 9.5; sem regex).
    expect(refuter.sprintId).toBe(devSprintId(0));
    expect(refuter.roundIndex).toBe(0);
  });

  it('writeSet = writeSetHint do plano + globs de teste sempre permitidos (writer SEM writeSet reprovaria, 7.4)', () => {
    const { manifestNodes } = buildDevSprintNodes(fixturePlan(), { maxDevRounds: 1 }, genId);
    // s0 tem writeSetHint ['src/a/**']; a fabrica anexa os globs de teste (o
    // validator-tests cobra testes, entao o coder precisa poder escreve-los).
    const s0coder = manifestNodes.find((n) => n.id === devCoderNodeId(0, 0))!;
    expect(s0coder.writeSet).toEqual([
      'src/a/**',
      'tests/**',
      'test/**',
      '**/tests/**',
      '**/test/**',
      '**/__tests__/**',
      '**/*.test.*',
      '**/*.spec.*',
    ]);
    // s1 esta vazio -> ['**'] (fronteira total do workspace ja cobre testes; nao anexa).
    const s1coder = manifestNodes.find((n) => n.id === devCoderNodeId(1, 0))!;
    expect(s1coder.writeSet).toEqual(['**']);
  });

  it('FASE 4b-D3: honra sprint.validatorAgentIds - 1 validador node por agente, agentId casa, id por indice', () => {
    // Sprint com 2 validadores CUSTOM (nao os 3 fixos): a fabrica deve materializar
    // EXATAMENTE 2 validador nodes por rodada (validator-0/-1), com o agentId do plano.
    const custom: PlannedSprint = {
      ...fixtureSprint(0, ['src/**']),
      validatorAgentIds: ['agente-validador-A', 'agente-validador-B'],
    };
    const plan: DynamicWorkflowSprintPlan = {
      planVersion: 1,
      planHash: 'hash-custom',
      sprints: [custom],
    };
    const { manifestNodes, sprintNodeIds } = buildDevSprintNodes(
      plan,
      { maxDevRounds: 1 },
      genId,
    );

    // Apenas validator-0 e validator-1 existem (id por indice, agnostico ao agente).
    expect(manifestNodes.find((n) => n.id === devValidatorNodeId(0, 0, 0))?.agentId).toBe(
      'agente-validador-A',
    );
    expect(manifestNodes.find((n) => n.id === devValidatorNodeId(1, 0, 0))?.agentId).toBe(
      'agente-validador-B',
    );
    // Nenhum terceiro validador (os 3 eixos fixos NAO sao mais o teto).
    expect(manifestNodes.some((n) => n.id === devValidatorNodeId(2, 0, 0))).toBe(false);

    // Ordem executavel: coder -> validator-0 -> validator-1 -> refuter -> fix (sem
    // terceiro validador; o refuter entra entre os validadores e o fix, F2-S7).
    const s0 = sprintNodeIds.find((s) => s.sprintId === devSprintId(0))!;
    expect(s0.nodeIds).toEqual([
      devCoderNodeId(0, 0),
      devValidatorNodeId(0, 0, 0),
      devValidatorNodeId(1, 0, 0),
      devRefuterNodeId(0, 0),
      devFixNodeId(0, 0),
    ]);
  });

  it('FASE 4b-D3: validatorAgentIds vazio cai no default dos 3 de codigo (defensivo)', () => {
    // O normalize ja preenche o default; aqui provamos a defesa da fabrica.
    const empty: PlannedSprint = {
      ...fixtureSprint(0, ['src/**']),
      validatorAgentIds: [],
    };
    const plan: DynamicWorkflowSprintPlan = {
      planVersion: 1,
      planHash: 'hash-empty',
      sprints: [empty],
    };
    const { manifestNodes } = buildDevSprintNodes(plan, { maxDevRounds: 1 }, genId);
    DEV_DEFAULT_VALIDATOR_AGENT_IDS.forEach((agentId, vi) => {
      expect(manifestNodes.find((n) => n.id === devValidatorNodeId(vi, 0, 0))?.agentId).toBe(
        agentId,
      );
    });
    // Exatamente o tamanho do default (sem validador extra).
    expect(
      manifestNodes.some(
        (n) => n.id === devValidatorNodeId(DEV_DEFAULT_VALIDATOR_AGENT_IDS.length, 0, 0),
      ),
    ).toBe(false);
  });

  it('createInputs: 1 por node, definitionId placeholder (a CRUD do runner sobrescreve)', () => {
    const { manifestNodes, createInputs } = buildDevSprintNodes(
      fixturePlan(),
      { maxDevRounds: MAX_DEV_ROUNDS },
      genId,
    );
    expect(createInputs.length).toBe(manifestNodes.length);
    for (const ci of createInputs) {
      expect(ci.definitionId).toBe('');
      expect(ci.nodeId.length).toBeGreaterThan(0);
    }
    // O node coder mapeou access/writeSet; F1 HOTFIX: writer SEM schemaRef (o
    // mapper devolve null quando o node nao declara). Schema forcado num produtor
    // de codigo trava o run (sec 3.1/D-7).
    const coderInput = createInputs.find((c) => c.nodeId === devCoderNodeId(0, 0))!;
    expect(coderInput.access).toBe('workspace-write');
    expect(coderInput.schemaRef).toBeNull();
  });

  it('DETERMINISTICO: mesma entrada -> mesma saida (modulo o id de row opaco)', () => {
    const a = buildDevSprintNodes(fixturePlan(), { maxDevRounds: 2 }, (p) => `${p}_X`);
    const b = buildDevSprintNodes(fixturePlan(), { maxDevRounds: 2 }, (p) => `${p}_X`);
    expect(a.manifestNodes).toEqual(b.manifestNodes);
    expect(a.sprintNodeIds).toEqual(b.sprintNodeIds);
  });

  // -------------------------------------------------------------------------
  // FIX-F2b: pre-expansao POR SPRINT usando sprint.maxRounds (clampado ao teto
  // global maxDevRounds). Cada sprint tem coder/validators/fix materializados ate
  // o SEU maxRounds; o `.js` clampa o loop igual (min(sprint.maxRounds, maxDev)).
  // -------------------------------------------------------------------------

  it('FIX-F2b: cada sprint pre-expande ate o SEU maxRounds (abaixo do teto global)', () => {
    // s0.maxRounds=1, s1.maxRounds=3; teto global maxDevRounds=3.
    const plan: DynamicWorkflowSprintPlan = {
      planVersion: 1,
      planHash: 'hash-f2b',
      sprints: [
        { ...fixtureSprint(0, ['src/a/**']), maxRounds: 1 },
        { ...fixtureSprint(1, ['src/b/**']), maxRounds: 3 },
      ],
    };
    const { manifestNodes, sprintNodeIds } = buildDevSprintNodes(
      plan,
      { maxDevRounds: 3 },
      genId,
    );

    // s0: SO a rodada 0 (maxRounds=1). r1/r2 NAO existem no manifest.
    expect(manifestNodes.some((n) => n.id === devCoderNodeId(0, 0))).toBe(true);
    expect(manifestNodes.some((n) => n.id === devCoderNodeId(0, 1))).toBe(false);
    expect(manifestNodes.some((n) => n.id === devFixNodeId(0, 1))).toBe(false);

    // s1: rodadas 0,1,2 (maxRounds=3 = teto global).
    expect(manifestNodes.some((n) => n.id === devCoderNodeId(1, 2))).toBe(true);
    expect(manifestNodes.some((n) => n.id === devFixNodeId(1, 2))).toBe(true);

    // sprintNodeIds: s0 so tem os ids de 1 rodada; s1 tem os de 3 rodadas.
    const vCount = plan.sprints[0].validatorAgentIds.length; // 3
    const idsPerRound = 1 + vCount + 1 + 1; // coder + validadores + refuter + fix (F2-S7)
    const s0 = sprintNodeIds.find((s) => s.sprintId === devSprintId(0))!;
    const s1 = sprintNodeIds.find((s) => s.sprintId === devSprintId(1))!;
    expect(s0.nodeIds.length).toBe(idsPerRound * 1);
    expect(s1.nodeIds.length).toBe(idsPerRound * 3);
  });

  it('FIX-F2b: sprint.maxRounds ACIMA do teto global e clampado (nunca chama node fora do manifest)', () => {
    // sprint.maxRounds=10 mas teto global=2 -> pre-expande SO 2 rodadas.
    const plan: DynamicWorkflowSprintPlan = {
      planVersion: 1,
      planHash: 'hash-clamp',
      sprints: [{ ...fixtureSprint(0, ['src/**']), maxRounds: 10 }],
    };
    const { manifestNodes } = buildDevSprintNodes(plan, { maxDevRounds: 2 }, genId);
    expect(manifestNodes.some((n) => n.id === devCoderNodeId(0, 1))).toBe(true);
    expect(manifestNodes.some((n) => n.id === devCoderNodeId(0, 2))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Integracao com materializeSprintPlan (host-api) via ctx.buildSprintNodes
// ---------------------------------------------------------------------------

/** Manifest de PLANEJAMENTO minimo (planner + estimate folgada). */
function planningManifest(): DynamicWorkflowManifest {
  return {
    version: 1,
    name: 'wf-mat-test',
    phases: [
      { id: 'Planejamento', name: 'Planejamento', order: 0 },
      { id: 'Desenvolvimento', name: 'Desenvolvimento', order: 1 },
      { id: 'Entrega', name: 'Entrega', order: 2 },
    ],
    nodes: [
      {
        id: 'planner-r0',
        type: 'agent',
        phaseId: 'Planejamento',
        agentId: DYNAMIC_WORKFLOW_SPRINT_PLANNER_ID,
        access: 'read-only',
        allowedTools: ['Read', 'Glob', 'Grep'],
        canResume: true,
        produces: ['sprint-plan-r0'],
        consumes: ['spec'],
      },
    ],
    parallelism: { maxConcurrentAgents: 3, parallelWritersAllowed: false },
    gates: [],
    estimate: { minUsd: 0, maxUsd: 60, unknownCostNodes: [] },
  };
}

interface MatHarness {
  deps: HostApiDeps;
  createdNodes: DynamicWorkflowNodeCreateInput[];
  persistedSprints: DynamicWorkflowSprintUpsertInput[];
  definitionPatches: Array<Record<string, unknown>>;
  events: string[];
}

function makeMatHarness(): MatHarness {
  const createdNodes: DynamicWorkflowNodeCreateInput[] = [];
  const persistedSprints: DynamicWorkflowSprintUpsertInput[] = [];
  const definitionPatches: Array<Record<string, unknown>> = [];
  const events: string[] = [];

  const crud: HostApiCrud = {
    upsertNodeRun: () => {
      throw new Error('nao usado neste teste');
    },
    updateNodeRun: () => undefined,
    insertEvent: () => ({}) as never,
    insertGateDecision: () => ({}) as never,
    registerArtifact: () => ({}) as never,
    getRunCheckpoint: () => '{}',
    persistRunCheckpoint: () => undefined,
    runSpentUsd: () => 0,
    addRunCost: () => undefined,
    patchRun: () => undefined,
    createNodes: (_definitionId, nodes) => {
      for (const n of nodes) createdNodes.push(n);
    },
    updateDefinition: (_definitionId, patch) =>
      definitionPatches.push({ ...patch }),
    persistSprints: (sprints) => {
      for (const s of sprints) persistedSprints.push(s);
    },
  };

  return {
    deps: {
      crud,
      gateGate: { awaitDecision: () => new Promise(() => {}) },
      emit: (input) => events.push(input.type),
      generateId: genId,
      now: () => '2026-06-13T00:00:00.000Z',
    },
    createdNodes,
    persistedSprints,
    definitionPatches,
    events,
  };
}

function makeMatCtx(over?: Partial<HostApiRunContext>): HostApiRunContext {
  return {
    runId: 'run-mat',
    manifest: planningManifest(),
    workspaceRoot: '/tmp/ws',
    runDir: '/tmp/ws/.lionclaw/workflows/run-mat',
    definitionId: 'def-1',
    projectPath: '/tmp/ws',
    sprintPlanConfig: { maxDevRounds: MAX_DEV_ROUNDS },
    catalogAgentIds: [
      DYNAMIC_WORKFLOW_SPRINT_PLANNER_ID,
      SPECIALIST_CODER,
      DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID,
      DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID,
      DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID,
      // F2-S7: o no refuter materializado declara agentId FIXO = dynamic-workflow-refuter
      // (seed F2-S6). Tem que estar no catalogo, senao validateWorkflowPackage reprova
      // com agent-missing na materializacao.
      DYNAMIC_WORKFLOW_REFUTER_ID,
    ],
    // Schemas do pacote: validator (referenciado pelos validadores de dev) +
    // refute (referenciado pelo no refuter, F2-S7) + os de planejamento.
    // impl.schema.json segue no pacote (template) mas NENHUM node o referencia mais
    // (F1 HOTFIX: writer roda sem schema).
    schemaFileNames: [
      'sprint-plan.schema.json',
      'plan-findings.schema.json',
      'impl.schema.json',
      'validator.schema.json',
      'refute.schema.json',
    ],
    buildSprintNodes: (plan, cfg) => buildDevSprintNodes(plan, cfg, genId),
    budgetTotalUsd: 0,
    abortSignal: new AbortController().signal,
    ...over,
  };
}

describe('materializeSprintPlan + buildDevSprintNodes (integracao)', () => {
  it('materializa o grafo de DEV, valida LIMPO como pacote runtime e persiste', async () => {
    const harness = makeMatHarness();
    const ctx = makeMatCtx();
    const api = createWorkflowHostApi(ctx, harness.deps);

    const out = (await api.materializeSprintPlan(fixturePlan())) as {
      sprints: Array<{ sprintId: string; nodeIds: string[] }>;
      planVersion: number;
    };

    expect(out.planVersion).toBe(1);
    expect(out.sprints.map((s) => s.sprintId)).toEqual(['s0', 's1']);

    // Nodes de DEV entraram no manifest em memoria (o agent() de dev clampa contra eles).
    const idsInManifest = new Set(ctx.manifest.nodes.map((n) => n.id));
    expect(idsInManifest.has(devCoderNodeId(0, 0))).toBe(true);
    expect(idsInManifest.has(devFixNodeId(1, MAX_DEV_ROUNDS - 1))).toBe(true);

    // CRUD: nodes criados + sprints persistidas + definition atualizada.
    expect(harness.createdNodes.length).toBeGreaterThan(0);
    expect(harness.persistedSprints.map((s) => s.sprintId)).toEqual(['s0', 's1']);
    expect(harness.definitionPatches.length).toBe(1);
    expect(harness.events).toContain('sprint-plan-materialized');
  });

  it('IDEMPOTENTE no resume: mesma versao+hash = no-op (nao re-cria nodes)', async () => {
    const harness = makeMatHarness();
    const ctx = makeMatCtx();
    const api = createWorkflowHostApi(ctx, harness.deps);

    await api.materializeSprintPlan(fixturePlan());
    const nodesAfterFirst = harness.createdNodes.length;
    const out2 = (await api.materializeSprintPlan(fixturePlan())) as {
      sprints: Array<{ sprintId: string }>;
    };

    // Segunda chamada nao cria mais nodes (no-op idempotente).
    expect(harness.createdNodes.length).toBe(nodesAfterFirst);
    expect(out2.sprints.map((s) => s.sprintId)).toEqual(['s0', 's1']);
  });

  it('mesma planVersion com planHash DIFERENTE = FATAL (inconsistencia, sec 5.1)', async () => {
    const harness = makeMatHarness();
    const ctx = makeMatCtx();
    const api = createWorkflowHostApi(ctx, harness.deps);

    await api.materializeSprintPlan(fixturePlan());
    const tampered: DynamicWorkflowSprintPlan = { ...fixturePlan(), planHash: 'hash-OUTRO' };
    await expect(api.materializeSprintPlan(tampered)).rejects.toBeInstanceOf(
      WorkflowHostFatalError,
    );
  });

  it('agentId fora do catalogo no plano -> REMAPEIA pro coder fallback (SM-25, regra maxima: NAO crasha)', async () => {
    const harness = makeMatHarness();
    const ctx = makeMatCtx();
    const api = createWorkflowHostApi(ctx, harness.deps);

    const badPlan: DynamicWorkflowSprintPlan = {
      planVersion: 1,
      planHash: 'hash-bad',
      sprints: [{ ...fixtureSprint(0, ['src/**']), coderAgentId: 'agente-fantasma' }],
    };
    // SM-25 (regra maxima: erro recuperavel != dead-end): um coderAgentId fora do
    // catalogo (ex 'general-purpose' que o planner as vezes emite) NAO pode matar o
    // run num crash. O host faz a checagem estrutural deterministica ANTES de virar
    // node e REMAPEIA pro coder fallback do dominio (dynamic-workflow-coder).
    await expect(api.materializeSprintPlan(badPlan)).resolves.toBeTruthy();
    expect(harness.createdNodes.length).toBeGreaterThan(0);
    // nenhum node ficou com o agente fantasma; os writers usam o coder fallback.
    expect(harness.createdNodes.some((n) => n.agentId === 'agente-fantasma')).toBe(false);
    expect(harness.createdNodes.some((n) => n.agentId === DYNAMIC_WORKFLOW_CODER_ID)).toBe(true);
  });
});
