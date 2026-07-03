/**
 * Testes do validador do PACOTE pre-execucao (SPEC-010, S09, secao 15).
 *
 * ABI-safe: importa SO o modulo de servico (workflow-validator -> compiler S03)
 * + tipos. Sem db.ts, sem better-sqlite3, sem tmpdir (validacao e pura sobre
 * string/objeto). Cada regra da secao 15 e exercida por uma mutacao do pacote
 * de exemplo valido.
 */

import { describe, it, expect } from 'vitest';
import {
  validateWorkflowPackage,
  extractReferencedNodeIds,
  DETERMINISTIC_GATE_CHECK_KINDS,
  type ValidateWorkflowPackageInput,
} from '../dynamic-workflows/workflow-validator';
import type { DynamicWorkflowManifest } from '../dynamic-workflows/types';

/** workflow.js de exemplo (subset ESM valido; deterministico). */
const VALID_WORKFLOW_JS = `export const meta = {
  name: 'demo',
  phases: ['scout', 'build', 'review', 'gate'],
};

export default async function run(ctx) {
  await ctx.phase('scout');
  const map = await ctx.agent('scout-node');
  await ctx.phase('build');
  const impl = await ctx.agent('coder-node');
  await ctx.phase('review');
  const findings = await ctx.parallel('review-group');
  await ctx.phase('gate');
  await ctx.gate('final-gate');
  return ctx.checkpoint('done');
}
`;

/** Manifest de exemplo coerente com o workflow.js acima. */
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
      },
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

const CATALOG = [
  'dynamic-workflow-scout',
  'dynamic-workflow-coder',
  'dynamic-workflow-validator-spec',
];

function baseInput(
  over: Partial<ValidateWorkflowPackageInput> = {},
): ValidateWorkflowPackageInput {
  return {
    workflowJsSource: VALID_WORKFLOW_JS,
    manifest: validManifest(),
    catalogAgentIds: CATALOG,
    schemaFileNames: [],
    ...over,
  };
}

const FIXED_NOW = (): string => '2026-06-12T00:00:00.000Z';

describe('workflow-validator: pacote valido', () => {
  it('aprova um pacote coerente (sem erros, checkedAt e manifestHash presentes)', () => {
    const report = validateWorkflowPackage(baseInput(), FIXED_NOW);
    const errors = report.issues.filter((i) => i.severity === 'error');
    expect(errors).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.checkedAt).toBe('2026-06-12T00:00:00.000Z');
    expect(report.manifestHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('workflow-validator: subset ESM / compiler (secao 15)', () => {
  it('reprova workflow.js com API proibida (process)', () => {
    const bad = VALID_WORKFLOW_JS.replace(
      "await ctx.phase('scout');",
      "const p = process.cwd();",
    );
    const report = validateWorkflowPackage(baseInput({ workflowJsSource: bad }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'forbidden-api')).toBe(true);
  });

  it('reprova quando falta export default run', () => {
    const bad = VALID_WORKFLOW_JS.replace(
      'export default async function run(ctx) {',
      'async function run(ctx) {',
    );
    const report = validateWorkflowPackage(baseInput({ workflowJsSource: bad }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'missing-run')).toBe(true);
  });

  it('reprova Date.now() (quebra resume; nao deterministico)', () => {
    const bad = VALID_WORKFLOW_JS.replace(
      "await ctx.gate('final-gate');",
      "const t = Date.now(); await ctx.gate('final-gate');",
    );
    const report = validateWorkflowPackage(baseInput({ workflowJsSource: bad }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'nondeterministic')).toBe(true);
  });
});

describe('workflow-validator: manifest como contrato (15/22.3)', () => {
  it('reprova manifest que nao e objeto', () => {
    const report = validateWorkflowPackage(baseInput({ manifest: 'nope' }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'manifest-invalid')).toBe(true);
  });

  it('reprova manifest com version != 1', () => {
    const m = validManifest();
    (m as unknown as { version: number }).version = 2;
    const report = validateWorkflowPackage(baseInput({ manifest: m }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'manifest-version')).toBe(true);
  });
});

describe('workflow-validator: fases e nodes referenciados (15)', () => {
  it('reprova fase em meta.phases fora do manifest.phases', () => {
    const js = VALID_WORKFLOW_JS.replace(
      "phases: ['scout', 'build', 'review', 'gate'],",
      "phases: ['scout', 'build', 'review', 'gate', 'ghost'],",
    );
    const report = validateWorkflowPackage(baseInput({ workflowJsSource: js }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'phase-not-in-manifest')).toBe(true);
  });

  it('reprova node referenciado no JS que nao existe no manifest', () => {
    const js = VALID_WORKFLOW_JS.replace(
      "await ctx.gate('final-gate');",
      "await ctx.agent('ghost-node'); await ctx.gate('final-gate');",
    );
    const report = validateWorkflowPackage(baseInput({ workflowJsSource: js }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'node-not-in-manifest')).toBe(true);
  });

  it('extractReferencedNodeIds captura ids de chamadas e formas objeto', () => {
    const ids = extractReferencedNodeIds(
      "ctx.agent('a'); ctx.gate(\"b\"); ctx.parallel({ id: 'c' }); foo({ node: 'd' });",
    );
    expect(ids.has('a')).toBe(true);
    expect(ids.has('b')).toBe(true);
    expect(ids.has('c')).toBe(true);
    expect(ids.has('d')).toBe(true);
  });

  it('NAO captura id construido por concatenacao dinamica (regressao falso-positivo fix-r)', () => {
    // `id: 'fix-r' + round` e id dinamico; capturar o prefixo literal 'fix-r'
    // dispararia node-not-in-manifest falso-positivo (o manifest pre-expande
    // fix-r0/r1/r2, nao 'fix-r'). O runner barra id fora do conjunto em runtime.
    const ids = extractReferencedNodeIds(
      "agent({ id: 'fix-r' + round }); agent({ id: 'validator-r' + r }); agent('scout-' + i);",
    );
    expect(ids.has('fix-r')).toBe(false);
    expect(ids.has('validator-r')).toBe(false);
    expect(ids.has('scout-')).toBe(false);
    // ids estaticos legitimos no MESMO source continuam capturados.
    const mixed = extractReferencedNodeIds(
      "agent({ id: 'scout' }); agent({ id: 'fix-r' + round });",
    );
    expect(mixed.has('scout')).toBe(true);
    expect(mixed.has('fix-r')).toBe(false);
  });
});

describe('workflow-validator: nodes (agentId, access, writer, schema)', () => {
  it('reprova node agent sem agentId', () => {
    const m = validManifest();
    delete (m.nodes[0] as { agentId?: string }).agentId;
    const report = validateWorkflowPackage(baseInput({ manifest: m }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'agent-id-missing')).toBe(true);
  });

  it('reprova agentId inexistente no catalogo (risco 10)', () => {
    const m = validManifest();
    m.nodes[0].agentId = 'agente-fantasma';
    const report = validateWorkflowPackage(baseInput({ manifest: m }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'agent-missing')).toBe(true);
  });

  it('reprova access invalido', () => {
    const m = validManifest();
    (m.nodes[0] as unknown as { access: string }).access = 'danger-full-access';
    const report = validateWorkflowPackage(baseInput({ manifest: m }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'access-invalid')).toBe(true);
  });

  it('reprova node workspace-write sem writeSet', () => {
    const m = validManifest();
    delete (m.nodes[1] as { writeSet?: string[] }).writeSet;
    const report = validateWorkflowPackage(baseInput({ manifest: m }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'writeset-missing')).toBe(true);
  });

  it('reprova node workspace-write sem isolation run-workspace', () => {
    const m = validManifest();
    delete (m.nodes[1] as { isolation?: string }).isolation;
    const report = validateWorkflowPackage(baseInput({ manifest: m }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'isolation-invalid')).toBe(true);
  });

  it('reprova schemaRef que nao existe no pacote', () => {
    const m = validManifest();
    m.nodes[0].schemaRef = 'schemas/scout.schema.json';
    // schemaFileNames vazio -> schema ausente.
    const report = validateWorkflowPackage(baseInput({ manifest: m }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'schema-missing')).toBe(true);
  });

  it('aceita schemaRef quando o schema esta presente (match por basename)', () => {
    const m = validManifest();
    m.nodes[0].schemaRef = 'schemas/scout.schema.json';
    const report = validateWorkflowPackage(
      baseInput({ manifest: m, schemaFileNames: ['scout.schema.json'] }),
      FIXED_NOW,
    );
    expect(report.issues.some((i) => i.code === 'schema-missing')).toBe(false);
  });
});

describe('workflow-validator: writer paralelo (15)', () => {
  it('reprova parallelWritersAllowed=true (proibido fora do Apendice A)', () => {
    const m = validManifest();
    (m.parallelism as unknown as { parallelWritersAllowed: boolean }).parallelWritersAllowed = true;
    const report = validateWorkflowPackage(baseInput({ manifest: m }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'parallel-writer-forbidden')).toBe(true);
  });

  // SPEC-010 redesign sec 7: budget e METRICA, nunca trava. O validador NAO
  // reprova mais por estimate.maxUsd (a regra 'budget-exceeded' foi removida).
  it('NAO reprova por custo: nenhum issue budget-exceeded mesmo com estimate alto', () => {
    const report = validateWorkflowPackage(baseInput(), FIXED_NOW);
    expect(report.issues.some((i) => i.code === 'budget-exceeded')).toBe(false);
  });
});

describe('workflow-validator: gate auto exige check deterministico (15)', () => {
  it('reprova gate auto sem checks declarados', () => {
    const m = validManifest();
    m.gates[0].mode = 'auto';
    // O node final-gate nao tem gateConfig.checks.
    const report = validateWorkflowPackage(baseInput({ manifest: m }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'gate-auto-no-checks')).toBe(true);
  });

  it('reprova gate auto com check de kind nao deterministico', () => {
    const m = validManifest();
    m.gates[0].mode = 'auto';
    (m.nodes[3] as unknown as { gateConfig: unknown }).gateConfig = {
      checks: [{ kind: 'vibes', id: 'looks-good' }],
    };
    const report = validateWorkflowPackage(baseInput({ manifest: m }), FIXED_NOW);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === 'gate-auto-nondeterministic')).toBe(true);
  });

  it('aceita gate auto com checks deterministicos (schema/command/containment/expected-files)', () => {
    const m = validManifest();
    m.gates[0].mode = 'auto';
    (m.nodes[3] as unknown as { gateConfig: unknown }).gateConfig = {
      checks: DETERMINISTIC_GATE_CHECK_KINDS.map((kind, i) => ({ kind, id: `c${i}` })),
    };
    const report = validateWorkflowPackage(baseInput({ manifest: m }), FIXED_NOW);
    expect(report.issues.some((i) => i.code === 'gate-auto-nondeterministic')).toBe(false);
    expect(report.issues.some((i) => i.code === 'gate-auto-no-checks')).toBe(false);
  });
});

describe('workflow-validator: catalogo ausente (risco 10)', () => {
  it('sinaliza warning quando catalogo nao foi fornecido (nao reprova sozinho)', () => {
    const report = validateWorkflowPackage(
      { workflowJsSource: VALID_WORKFLOW_JS, manifest: validManifest() },
      FIXED_NOW,
    );
    expect(report.issues.some((i) => i.code === 'agent-catalog-absent')).toBe(true);
    // Warning nao zera o ok por si so (o resto do pacote e valido).
    expect(report.ok).toBe(true);
  });
});
