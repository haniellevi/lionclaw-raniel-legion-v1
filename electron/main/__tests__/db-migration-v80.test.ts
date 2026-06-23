/**
 * db-migration-v80.test.ts
 *
 * Fix de duplicacao de sprints (spec-sprint-dup-fix rev2): verifica que
 * applyMigrationV80 dedup-a harness_sprints por (project_id, sprint_index),
 * corta a cauda (sprint_index >= total_sprints) e cria o UNIQUE INDEX,
 * tudo dentro de uma db.transaction PROPRIA (o runner nao envolve migrations
 * em transacao).
 *
 * STATUS: testes com banco real sao SKIPPED porque better-sqlite3 e um addon
 * nativo compilado para o Node.js do Electron (NODE_MODULE_VERSION diferente
 * do sistema). Padrao identico ao db-migration-v73.test.ts.
 *
 * O QUE E TESTADO AQUI:
 *  - Verificacao estrutural: o modulo exporta applyMigrationV80 como funcao.
 *  - Transacao: db.transaction e chamada exatamente uma vez e TODOS os
 *    db.exec acontecem dentro dela.
 *  - Ordem FK-safe: rounds deletados ANTES dos sprints (dedup e corte de cauda).
 *  - SQL literal: dedup usa o idiom deterministico de window function
 *    (ROW_NUMBER ... PARTITION BY project_id, sprint_index ORDER BY
 *    created_at DESC, rowid DESC), NUNCA DELETE com EXISTS auto-referente.
 *  - SQL literal: corte de cauda guardado por total_sprints > 0.
 *  - SQL literal: CREATE UNIQUE INDEX IF NOT EXISTS por ultimo (apos dedup,
 *    senao falharia com duplicatas; IF NOT EXISTS = idempotente).
 *  - Mock-DB: erros do db.exec propagam (rollback fica a cargo do SQLite real).
 *  - Guardrail estatico (AC-5): a V80 esta plugada no runner de db.ts
 *    (import + if (currentVersion < 80) + insert em schema_version + log).
 *  - Guardrail estatico (AC-2/AC-3, Parte A): replaceHarnessSprintsForProject
 *    em db.ts usa db.transaction com ordem rounds -> sprints -> insert;
 *    saveSprintsJson (harness-planner) usa o replace (sem loop append de
 *    insertHarnessSprint); regenerate (harness-engine) sem pre-delete.
 *
 * O comportamento real contra dados (fixtures dos casos b/c/d do par. 10 da
 * spec) foi validado manualmente com sqlite3 CLI durante a implementacao
 * (copia do DB real via VACUUM INTO + statements verbatim + idempotencia);
 * nao ha artefato versionado desse gate no repo.
 */

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { applyMigrationV80, __V80_INTERNAL } from '../db-migrations/v80-harness-sprints-dedup-unique';

// ---------------------------------------------------------------------------
// Helpers de mock
// ---------------------------------------------------------------------------

interface MockRun {
  events: string[];
  execCalls: string[];
  transactionCalls: number;
}

/**
 * Mock minimo de better-sqlite3: transaction(fn) devolve um wrapper que
 * registra inicio/fim, e exec registra o SQL na ordem de chamada.
 */
function runWithMockDb(execImpl?: (sql: string) => void): MockRun {
  const events: string[] = [];
  const execCalls: string[] = [];
  let transactionCalls = 0;

  const mockDb = {
    exec: vi.fn().mockImplementation((sql: string) => {
      events.push('exec');
      execCalls.push(sql);
      if (execImpl) execImpl(sql);
    }),
    transaction: vi.fn().mockImplementation((fn: () => void) => {
      transactionCalls += 1;
      return () => {
        events.push('tx-start');
        fn();
        events.push('tx-end');
      };
    }),
  } as unknown as import('better-sqlite3').Database;

  applyMigrationV80(mockDb);
  return { events, execCalls, transactionCalls };
}

// ---------------------------------------------------------------------------
// Structural
// ---------------------------------------------------------------------------

describe('applyMigrationV80 - structural', () => {
  it('exports applyMigrationV80 as a function', () => {
    expect(typeof applyMigrationV80).toBe('function');
  });

  it('exposes the unique index name in __V80_INTERNAL', () => {
    expect(__V80_INTERNAL.INDEX_NAME).toBe('idx_harness_sprints_project_sprint');
  });
});

// ---------------------------------------------------------------------------
// Transacao propria (B4)
// ---------------------------------------------------------------------------

describe('applyMigrationV80 - transacao propria', () => {
  it('creates exactly one db.transaction and runs it', () => {
    const { transactionCalls, events } = runWithMockDb();
    expect(transactionCalls).toBe(1);
    expect(events[0]).toBe('tx-start');
    expect(events[events.length - 1]).toBe('tx-end');
  });

  it('executes ALL statements inside the transaction (5 execs)', () => {
    const { events, execCalls } = runWithMockDb();
    expect(execCalls).toHaveLength(5);
    expect(events).toEqual(['tx-start', 'exec', 'exec', 'exec', 'exec', 'exec', 'tx-end']);
  });
});

// ---------------------------------------------------------------------------
// Ordem FK-safe e conteudo SQL
// ---------------------------------------------------------------------------

describe('applyMigrationV80 - SQL content e ordem', () => {
  it('statement 1: deleta rounds dos sprints perdedores (rn > 1) via window function', () => {
    const { execCalls } = runWithMockDb();
    const sql = execCalls[0];
    expect(sql).toMatch(/DELETE FROM harness_rounds/i);
    expect(sql).toMatch(/ROW_NUMBER\(\) OVER/i);
    expect(sql).toMatch(/PARTITION BY project_id, sprint_index/i);
    expect(sql).toMatch(/ORDER BY created_at DESC, rowid DESC/i);
    expect(sql).toMatch(/rn > 1/);
  });

  it('statement 2: deleta sprints perdedores mantendo rn = 1 (rowid NOT IN)', () => {
    const { execCalls } = runWithMockDb();
    const sql = execCalls[1];
    expect(sql).toMatch(/DELETE FROM harness_sprints WHERE rowid NOT IN/i);
    expect(sql).toMatch(/ROW_NUMBER\(\) OVER/i);
    expect(sql).toMatch(/PARTITION BY project_id, sprint_index/i);
    expect(sql).toMatch(/ORDER BY created_at DESC, rowid DESC/i);
    expect(sql).toMatch(/rn = 1/);
  });

  it('dedup NAO usa DELETE com EXISTS auto-referente (semantica fragil)', () => {
    const { execCalls } = runWithMockDb();
    expect(execCalls[0]).not.toMatch(/EXISTS/i);
    expect(execCalls[1]).not.toMatch(/EXISTS/i);
  });

  it('statement 3: corte de cauda dos rounds com guard total_sprints > 0', () => {
    const { execCalls } = runWithMockDb();
    const sql = execCalls[2];
    expect(sql).toMatch(/DELETE FROM harness_rounds/i);
    expect(sql).toMatch(/JOIN harness_projects p ON p\.id = s\.project_id/i);
    expect(sql).toMatch(/p\.total_sprints > 0/);
    expect(sql).toMatch(/s\.sprint_index >= p\.total_sprints/);
  });

  it('statement 4: corte de cauda dos sprints com o mesmo guard', () => {
    const { execCalls } = runWithMockDb();
    const sql = execCalls[3];
    expect(sql).toMatch(/DELETE FROM harness_sprints WHERE id IN/i);
    expect(sql).toMatch(/p\.total_sprints > 0/);
    expect(sql).toMatch(/s\.sprint_index >= p\.total_sprints/);
  });

  it('rounds sao deletados ANTES dos sprints nos dois passos (FK sem cascade)', () => {
    const { execCalls } = runWithMockDb();
    // dedup: rounds (0) antes de sprints (1)
    expect(execCalls[0]).toMatch(/harness_rounds/i);
    expect(execCalls[1]).toMatch(/DELETE FROM harness_sprints/i);
    // corte de cauda: rounds (2) antes de sprints (3)
    expect(execCalls[2]).toMatch(/harness_rounds/i);
    expect(execCalls[3]).toMatch(/DELETE FROM harness_sprints/i);
  });

  it('statement 5 (ultimo): CREATE UNIQUE INDEX IF NOT EXISTS apos o dedup', () => {
    const { execCalls } = runWithMockDb();
    const sql = execCalls[4];
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS idx_harness_sprints_project_sprint/i);
    expect(sql).toMatch(/ON harness_sprints\(project_id, sprint_index\)/i);
    // nenhum statement antes do dedup cria o indice
    for (let i = 0; i < 4; i++) {
      expect(execCalls[i]).not.toMatch(/CREATE UNIQUE INDEX/i);
    }
  });
});

// ---------------------------------------------------------------------------
// Mock-DB: erros
// ---------------------------------------------------------------------------

describe('applyMigrationV80 - mock DB (erros)', () => {
  it('does not throw on a clean mock db', () => {
    expect(() => runWithMockDb()).not.toThrow();
  });

  it('propagates unexpected errors from db.exec', () => {
    expect(() =>
      runWithMockDb(() => {
        throw new Error('disk I/O error');
      }),
    ).toThrow('disk I/O error');
  });
});

// ---------------------------------------------------------------------------
// Guardrail estatico: integracao no runner (AC-5)
// ---------------------------------------------------------------------------
// Padrao do repo (ver provider-ipc-handlers.test.ts, bloco COMPAT_VAULT_REFS):
// leitura do source como texto, sem carregar better-sqlite3 (ABI trap).

const MAIN_DIR = join(__dirname, '..');

function readMainSource(relPath: string): string {
  return readFileSync(join(MAIN_DIR, relPath), 'utf8');
}

describe('applyMigrationV80 - integracao no runner de db.ts (AC-5, guardrail estatico)', () => {
  const dbSrc = readMainSource('db.ts');

  it('db.ts importa applyMigrationV80 do arquivo da migration', () => {
    expect(dbSrc).toContain(
      "import { applyMigrationV80 } from './db-migrations/v80-harness-sprints-dedup-unique'",
    );
  });

  it('runMigrations tem o bloco if (currentVersion < 80)', () => {
    expect(dbSrc).toContain('if (currentVersion < 80) {');
  });

  it('o bloco V80 chama applyMigrationV80, insere em schema_version e loga', () => {
    const start = dbSrc.indexOf('if (currentVersion < 80) {');
    expect(start).toBeGreaterThan(-1);
    // janela curta apos o if: o bloco do runner tem ~4 linhas
    const block = dbSrc.slice(start, start + 400);
    expect(block).toContain('applyMigrationV80(db)');
    expect(block).toContain("db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(80)");
    expect(block).toMatch(/Applied migration v80/);
  });
});

// ---------------------------------------------------------------------------
// Guardrail estatico: Parte A (persist idempotente, AC-2/AC-3)
// ---------------------------------------------------------------------------

describe('Parte A - persist idempotente (AC-2/AC-3, guardrail estatico)', () => {
  it('db.ts: replaceHarnessSprintsForProject usa db.transaction com ordem rounds -> sprints -> insert', () => {
    const dbSrc = readMainSource('db.ts');
    const fnStart = dbSrc.indexOf('export function replaceHarnessSprintsForProject');
    expect(fnStart).toBeGreaterThan(-1);
    // corpo = ate a proxima funcao exportada
    const fnEnd = dbSrc.indexOf('export function', fnStart + 1);
    const body = dbSrc.slice(fnStart, fnEnd === -1 ? undefined : fnEnd);

    // atomico: tudo dentro de db.transaction
    expect(body).toContain('db.transaction');

    // ordem FK-safe: deleta rounds (filhos) antes dos sprints, e o insert do
    // plano novo vem por ultimo
    const iRounds = body.indexOf('DELETE FROM harness_rounds');
    const iSprints = body.indexOf('DELETE FROM harness_sprints');
    const iInsert = body.indexOf('INSERT INTO harness_sprints');
    expect(iRounds).toBeGreaterThan(-1);
    expect(iSprints).toBeGreaterThan(iRounds);
    expect(iInsert).toBeGreaterThan(iSprints);
  });

  it('harness-planner.ts: saveSprintsJson usa o replace idempotente (sem loop append)', () => {
    const plannerSrc = readMainSource('harness-planner.ts');
    expect(plannerSrc).toContain('replaceHarnessSprintsForProject(');
    // o caminho antigo (loop de insertHarnessSprint) nao pode voltar
    expect(plannerSrc).not.toContain('insertHarnessSprint');
  });

  it('harness-engine.ts: regenerate sem pre-delete de sprints/rounds (B1)', () => {
    const engineSrc = readMainSource('harness-engine.ts');
    // o pre-delete removido (linhas 802-805 da spec) nao pode voltar: o engine
    // nao roda DELETE algum em harness_rounds/harness_sprints (replace e a
    // unica via, dentro de saveSprintsJson -> db.ts)
    expect(engineSrc).not.toMatch(/DELETE FROM harness_rounds/);
    expect(engineSrc).not.toMatch(/DELETE FROM harness_sprints/);
  });
});
