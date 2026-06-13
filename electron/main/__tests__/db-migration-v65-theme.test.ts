/**
 * db-migration-v65-theme.test.ts
 *
 * Sprint 4 (S4.10): verify that applyMigrationV65 deletes the 'theme' row
 * from the settings table and is fully idempotent.
 *
 * STATUS: testes de execucao real em banco sao SKIPPED.
 *
 * POR QUE OS TESTES DE BANCO SAO SKIPPED:
 * better-sqlite3 e um addon nativo (NODE_MODULE_VERSION 130) compilado para
 * o Node.js bundled do Electron (v22). Vitest roda com o Node.js do sistema
 * (v25+, NODE_MODULE_VERSION diferente). Esta e uma restricao de ambiente,
 * nao um bug no codigo de producao.
 *
 * O QUE E TESTADO AQUI:
 * - Verificacao estrutural: o modulo exporta `applyMigrationV65`.
 * - Verificacao do SQL literal: o DELETE filtra apenas key = 'theme'.
 * - Mock-DB path: simula o objeto Database e verifica que prepare + run sao chamados
 *   com os argumentos corretos, cobrindo idempotencia (DELETE WHERE nao joga erro
 *   se a linha nao existe -- sqlite semantica nativa).
 *
 * O QUE DEVE SER TESTADO EM INFRA COM ELECTRON/NODE COMPATIVEL:
 * - Aplica em DB in-memory real; row 'theme' removida.
 * - Re-rodar nao joga erro (idempotencia sqlite).
 * - Outras rows de settings preservadas.
 */

import { describe, it, expect, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Structural: the module must export applyMigrationV65
// ---------------------------------------------------------------------------

import { applyMigrationV65 } from '../db-migrations/v65-drop-theme-setting';

describe('applyMigrationV65 - structural', () => {
  it('exports applyMigrationV65 as a function', () => {
    expect(typeof applyMigrationV65).toBe('function');
  });
});

// ---------------------------------------------------------------------------
// Mock-DB path: simulate Database duck-type
// ---------------------------------------------------------------------------

describe('applyMigrationV65 - mock DB', () => {
  it('calls prepare with DELETE WHERE key = theme and then run', () => {
    const mockRun = vi.fn();
    const mockPrepare = vi.fn().mockReturnValue({ run: mockRun });
    const mockDb = { prepare: mockPrepare } as unknown as import('better-sqlite3').Database;

    applyMigrationV65(mockDb);

    expect(mockPrepare).toHaveBeenCalledOnce();
    const sql: string = mockPrepare.mock.calls[0][0];
    expect(sql).toMatch(/DELETE\s+FROM\s+settings\s+WHERE\s+key\s*=\s*'theme'/i);
    expect(mockRun).toHaveBeenCalledOnce();
  });

  it('is idempotent by design: second call also invokes prepare+run without error', () => {
    const mockRun = vi.fn();
    const mockPrepare = vi.fn().mockReturnValue({ run: mockRun });
    const mockDb = { prepare: mockPrepare } as unknown as import('better-sqlite3').Database;

    expect(() => applyMigrationV65(mockDb)).not.toThrow();
    expect(() => applyMigrationV65(mockDb)).not.toThrow();
    // prepare called once per invocation = twice total
    expect(mockPrepare).toHaveBeenCalledTimes(2);
    expect(mockRun).toHaveBeenCalledTimes(2);
  });

  it('does not run any INSERT or CREATE statement', () => {
    const mockRun = vi.fn();
    const mockPrepare = vi.fn().mockReturnValue({ run: mockRun });
    const mockDb = { prepare: mockPrepare } as unknown as import('better-sqlite3').Database;

    applyMigrationV65(mockDb);

    const sql: string = mockPrepare.mock.calls[0][0];
    expect(sql.toUpperCase()).not.toContain('INSERT');
    expect(sql.toUpperCase()).not.toContain('CREATE');
    expect(sql.toUpperCase()).not.toContain('ALTER');
  });
});
