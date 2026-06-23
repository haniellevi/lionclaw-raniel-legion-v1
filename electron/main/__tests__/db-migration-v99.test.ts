/**
 * db-migration-v99.test.ts (SPEC-010 SM5-R3)
 *
 * A V99 e o TERCEIRO pass de severidade nos 3 plan-validators do workflow dinamico
 * (cobertura/topologia/criterios): re-tune para reservar BLOCKER (P1) SO ao que QUEBRA
 * a execucao do plano, com "default ZERO P1" + teste obrigatorio por eixo. Substitui o
 * bloco de severidade da versao V96 pelo da versao SM5-R3, preservando customizacao do
 * usuario via guard (UPDATE so quando o prompt armazenado ainda tem a marca V96 e nao
 * a SM5-R3 - padrao V50/V94/V96).
 *
 * STATUS: banco real e SKIPPED por causa da ABI trap do better-sqlite3 (addon nativo
 * do Electron, NODE_MODULE_VERSION != Node do vitest). Padrao identico a
 * db-migration-v97/v98.test.ts: mock-DB capturando prepare/run + guardrails estaticos
 * por leitura de source. NUNCA npm rebuild.
 *
 * O QUE E TESTADO:
 *  - O modulo exporta applyMigrationV99 como funcao e nao lanca num mock db limpo.
 *  - Ha exatamente 3 UPDATEs (um por seed), todos guardados (LIKE old marker AND NOT
 *    LIKE new marker) - preserva customizacao e e idempotente.
 *  - Cada UPDATE carrega o systemPrompt e o id do seed correspondente, e os dois
 *    markers (OLD = V96, NEW = SM5-R3) na ordem certa.
 *  - NAO ha UPDATE incondicional (sem WHERE de guarda) nem DELETE/INSERT.
 *  - Guardrail de prompt: os 3 seeds carregam o NEW marker (SM5-R3) e NAO o OLD (V96),
 *    e o NEW marker do seed casa com o usado no WHERE NOT LIKE (senao a migration
 *    reaplicaria em loop).
 *  - Guardrail estatico (R10/F7): a V99 esta plugada no runner de db.ts (import +
 *    if (currentVersion < 99) + insert em schema_version + log).
 *  - Calibragem: os 3 prompts contem o framing "default ZERO P1" e o "Teste
 *    obrigatorio" antes de marcar P1, e cada eixo rebaixa explicitamente seus nits
 *    classicos (objetividade extra / CI / sizing / inspecao visual).
 */

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { applyMigrationV99 } from '../db-migrations/v99-dynamic-workflow-plan-validator-converge2';
import {
  dynamicWorkflowPlanValidatorCoverage,
  DYNAMIC_WORKFLOW_PLAN_VALIDATOR_COVERAGE_ID,
} from '../seed-agents/dynamic-workflow-plan-validator-coverage';
import {
  dynamicWorkflowPlanValidatorTopology,
  DYNAMIC_WORKFLOW_PLAN_VALIDATOR_TOPOLOGY_ID,
} from '../seed-agents/dynamic-workflow-plan-validator-topology';
import {
  dynamicWorkflowPlanValidatorCriteria,
  DYNAMIC_WORKFLOW_PLAN_VALIDATOR_CRITERIA_ID,
} from '../seed-agents/dynamic-workflow-plan-validator-criteria';

const OLD_MARKER = 'regra DURA - leia com atencao';
const NEW_MARKER = 'regra DURISSIMA - calibragem SM5-R3';

// ---------------------------------------------------------------------------
// Mock DB: captura SQL preparado + parametros do run, sem better-sqlite3 real.
// ---------------------------------------------------------------------------

interface PreparedCall {
  sql: string;
  args: unknown[];
}

function runWithMockDb(): PreparedCall[] {
  const calls: PreparedCall[] = [];
  const mockDb = {
    prepare: vi.fn().mockImplementation((sql: string) => ({
      run: (...args: unknown[]) => {
        calls.push({ sql, args });
        return { changes: 0, lastInsertRowid: 0 };
      },
      get: () => undefined,
    })),
  } as unknown as import('better-sqlite3').Database;

  applyMigrationV99(mockDb);
  return calls;
}

// ---------------------------------------------------------------------------
// Structural + SQL content
// ---------------------------------------------------------------------------

describe('applyMigrationV99 - estrutural', () => {
  it('exporta applyMigrationV99 como funcao', () => {
    expect(typeof applyMigrationV99).toBe('function');
  });

  it('nao lanca num mock db limpo', () => {
    expect(() => runWithMockDb()).not.toThrow();
  });
});

describe('applyMigrationV99 - UPDATE guardado por seed (preserva customizacao)', () => {
  const calls = runWithMockDb();
  const updates = calls.filter((c) => /^\s*UPDATE agents SET system_prompt/.test(c.sql));

  it('faz exatamente 3 UPDATEs (um por plan-validator)', () => {
    expect(updates.length).toBe(3);
  });

  it('todo UPDATE e guardado: LIKE marca antiga AND NOT LIKE marca nova', () => {
    for (const u of updates) {
      expect(u.sql).toMatch(/system_prompt LIKE '%' \|\| \? \|\| '%'/);
      expect(u.sql).toMatch(/system_prompt NOT LIKE '%' \|\| \? \|\| '%'/);
    }
  });

  it('cada UPDATE carrega systemPrompt + id + markers do seed correto', () => {
    const bySeed = (id: string) => updates.find((u) => u.args[1] === id);

    const cov = bySeed(DYNAMIC_WORKFLOW_PLAN_VALIDATOR_COVERAGE_ID);
    const top = bySeed(DYNAMIC_WORKFLOW_PLAN_VALIDATOR_TOPOLOGY_ID);
    const cri = bySeed(DYNAMIC_WORKFLOW_PLAN_VALIDATOR_CRITERIA_ID);

    for (const [u, seed] of [
      [cov, dynamicWorkflowPlanValidatorCoverage],
      [top, dynamicWorkflowPlanValidatorTopology],
      [cri, dynamicWorkflowPlanValidatorCriteria],
    ] as const) {
      expect(u).toBeDefined();
      // args: [systemPrompt, id, OLD_MARKER, NEW_MARKER]
      expect(u!.args[0]).toBe(seed.systemPrompt);
      expect(u!.args[2]).toBe(OLD_MARKER);
      expect(u!.args[3]).toBe(NEW_MARKER);
    }
  });

  it('NAO ha UPDATE incondicional nem DELETE/INSERT (so UPDATE guardado)', () => {
    for (const c of calls) {
      // todo write e UPDATE e todo UPDATE tem as duas clausulas de guarda
      expect(/DELETE|INSERT/.test(c.sql)).toBe(false);
      expect(c.sql).toMatch(/WHERE/);
    }
  });
});

// ---------------------------------------------------------------------------
// Guardrail de prompt: marcadores e convergencia da migration
// ---------------------------------------------------------------------------

describe('applyMigrationV99 - markers nos seeds (convergencia da migration)', () => {
  const seeds = [
    dynamicWorkflowPlanValidatorCoverage,
    dynamicWorkflowPlanValidatorTopology,
    dynamicWorkflowPlanValidatorCriteria,
  ];

  it('todo seed novo contem o NEW marker (SM5-R3) e NAO o OLD marker (V96)', () => {
    for (const seed of seeds) {
      expect(seed.systemPrompt).toContain(NEW_MARKER);
      expect(seed.systemPrompt).not.toContain(OLD_MARKER);
    }
  });

  it('o NEW marker do WHERE NOT LIKE casa com o prompt do seed (sem reaplicar em loop)', () => {
    // Se o NEW_MARKER nao estivesse no prompt do seed, o UPDATE casaria de novo apos
    // aplicado e a migration ficaria reaplicando. Aqui garantimos a convergencia.
    for (const seed of seeds) {
      expect(seed.systemPrompt.includes(NEW_MARKER)).toBe(true);
    }
  });
});

describe('applyMigrationV99 - calibragem de severidade nos prompts', () => {
  const cov = dynamicWorkflowPlanValidatorCoverage.systemPrompt;
  const top = dynamicWorkflowPlanValidatorTopology.systemPrompt;
  const cri = dynamicWorkflowPlanValidatorCriteria.systemPrompt;

  it('os 3 framam "default ZERO P1" e tem teste obrigatorio antes de marcar P1', () => {
    for (const p of [cov, top, cri]) {
      expect(p).toContain('O default e ZERO P1');
      expect(p).toMatch(/Teste obrigatorio antes de marcar QUALQUER P1/);
      expect(p).toMatch(/lista FECHADA, exaustiva/);
    }
  });

  it('cobertura: "poderia cobrir mais"/CI viram P3, nunca P1', () => {
    expect(cov).toMatch(/poderia cobrir mais.*->\s*P3/i);
    expect(cov).toMatch(/inspecao manual.*CI.*->\s*P3/i);
  });

  it('topologia: sizing JAMAIS bloqueia (sempre P2/P3)', () => {
    expect(top).toMatch(/Sizing JAMAIS bloqueia/);
    expect(top).toMatch(/grande\/pequena demais/);
  });

  it('criterios: "mais objetivo"/"sem seletor"/"falta CI" rebaixados (nunca P1)', () => {
    expect(cri).toMatch(/poderia ser MAIS objetivo.*->\s*P2/i);
    expect(cri).toMatch(/Inspecao visual.*->\s*P3/i);
    expect(cri).toMatch(/Falta verificacao automatizada \/ em CI.*->\s*P3/i);
  });
});

// ---------------------------------------------------------------------------
// Guardrail estatico: integracao no runner (F7)
// ---------------------------------------------------------------------------

const MAIN_DIR = join(__dirname, '..');

function readMainSource(relPath: string): string {
  return readFileSync(join(MAIN_DIR, relPath), 'utf8');
}

describe('applyMigrationV99 - integracao no runner de db.ts (F7, guardrail estatico)', () => {
  const dbSrc = readMainSource('db.ts');

  it('db.ts importa applyMigrationV99 do arquivo da migration', () => {
    expect(dbSrc).toContain(
      "import { applyMigrationV99 } from './db-migrations/v99-dynamic-workflow-plan-validator-converge2'",
    );
  });

  it('runMigrations tem o bloco if (currentVersion < 99) que aplica e versiona', () => {
    const start = dbSrc.indexOf('if (currentVersion < 99) {');
    expect(start).toBeGreaterThan(-1);
    const block = dbSrc.slice(start, start + 700);
    expect(block).toContain('applyMigrationV99(db)');
    expect(block).toContain(
      "db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(99)",
    );
    expect(block).toMatch(/Applied migration v99/);
  });
});
