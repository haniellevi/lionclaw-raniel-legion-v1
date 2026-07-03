/**
 * db-migration-v106.test.ts
 *
 * SPEC-011 §6.1 / §13: verify that applyMigrationV106 recreates the `agents`
 * table with an expanded CHECK constraint that includes 'kimi' (plus all
 * previous runtimes).
 *
 * STATUS: testes com banco real sao SKIPPED porque better-sqlite3 e um addon
 * nativo compilado para o Node.js do Electron (NODE_MODULE_VERSION diferente
 * do sistema). Padrao identico ao db-migration-v73.test.ts.
 *
 * O QUE E TESTADO AQUI:
 *  - Verificacao estrutural: o modulo exporta applyMigrationV106 como funcao.
 *  - SQL literal: CREATE TABLE agents_new inclui 'kimi' no CHECK.
 *  - SQL literal: todas as colunas esperadas estao presentes (espelho do V73).
 *  - SQL literal: a sequencia INSERT/DROP/RENAME esta presente.
 *  - Mock-DB: db.exec e chamado exatamente uma vez com o SQL completo.
 */

import { describe, it, expect, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Structural
// ---------------------------------------------------------------------------

import { applyMigrationV106 } from '../db-migrations/v106-kimi-agent-runtime';

describe('applyMigrationV106 - structural', () => {
  it('exports applyMigrationV106 as a function', () => {
    expect(typeof applyMigrationV106).toBe('function');
  });
});

// ---------------------------------------------------------------------------
// SQL content validation
// ---------------------------------------------------------------------------

describe('applyMigrationV106 - SQL content', () => {
  function captureSql(): string {
    let capturedSql = '';
    const mockExec = vi.fn().mockImplementation((sql: string) => {
      capturedSql = sql;
    });
    const mockDb = { exec: mockExec } as unknown as import('better-sqlite3').Database;
    applyMigrationV106(mockDb);
    return capturedSql;
  }

  it('CHECK constraint includes kimi', () => {
    const sql = captureSql();
    expect(sql).toContain("'kimi'");
    expect(sql).toMatch(
      /CHECK\s*\(runtime IN \('cloud', 'local', 'external', 'codex', 'zai', 'minimax-tp', 'kimi'\)\)/,
    );
  });

  it('CHECK constraint still includes all previous runtimes', () => {
    const sql = captureSql();
    expect(sql).toContain("'cloud'");
    expect(sql).toContain("'local'");
    expect(sql).toContain("'external'");
    expect(sql).toContain("'codex'");
    expect(sql).toContain("'zai'");
    expect(sql).toContain("'minimax-tp'");
  });

  it('creates agents_new table', () => {
    const sql = captureSql();
    expect(sql).toMatch(/CREATE TABLE agents_new/i);
  });

  it('copies all columns via INSERT ... SELECT', () => {
    const sql = captureSql();
    expect(sql).toMatch(/INSERT INTO agents_new/i);
    expect(sql).toMatch(/SELECT/i);
    expect(sql).toMatch(/FROM agents/i);
    // All expected columns present in INSERT list
    const expectedCols = [
      'id', 'name', 'description', 'system_prompt', 'model',
      'allowed_tools', 'mcp_servers', 'is_active', 'sort_order',
      'effort', 'thinking', 'thinking_budget', 'max_turns',
      'skills', 'kb_enabled', 'runtime', 'local_config',
      'external_config', 'codex_config', 'local_mode', 'max_tool_rounds',
      'squad', 'created_at', 'updated_at',
    ];
    for (const col of expectedCols) {
      expect(sql).toContain(col);
    }
  });

  it('drops old agents table', () => {
    const sql = captureSql();
    expect(sql).toMatch(/DROP TABLE agents/i);
  });

  it('renames agents_new to agents', () => {
    const sql = captureSql();
    expect(sql).toMatch(/ALTER TABLE agents_new RENAME TO agents/i);
  });

  it('executes exactly one db.exec call', () => {
    const mockExec = vi.fn();
    const mockDb = { exec: mockExec } as unknown as import('better-sqlite3').Database;
    applyMigrationV106(mockDb);
    expect(mockExec).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Mock-DB: normal execution
// ---------------------------------------------------------------------------

describe('applyMigrationV106 - mock DB (normal execution)', () => {
  it('does not throw on a clean mock db', () => {
    const mockExec = vi.fn();
    const mockDb = { exec: mockExec } as unknown as import('better-sqlite3').Database;
    expect(() => applyMigrationV106(mockDb)).not.toThrow();
  });

  it('propagates unexpected errors from db.exec', () => {
    const mockExec = vi.fn().mockImplementation(() => {
      throw new Error('disk I/O error');
    });
    const mockDb = { exec: mockExec } as unknown as import('better-sqlite3').Database;
    expect(() => applyMigrationV106(mockDb)).toThrow('disk I/O error');
  });
});
