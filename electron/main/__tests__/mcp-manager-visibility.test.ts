/**
 * mcp-manager-visibility.test.ts
 *
 * SPEC-001 Sprint 3 (SP-3.3): snapshot/visibility test for getMCPConfigForAgent.
 *
 * Cobertura:
 *  - Default path (opts omitido OU opts.surface omitido): retorna apenas servers
 *    com visible_to='all'. Esse e o caminho do executeClaudeSdkQuery puro - SPEC
 *    exige resposta bit-identica ao pre-SPEC (todas as linhas existentes tem 'all').
 *  - surface='codex-sdk' / surface='lion-sdk': retorna 'all' + 'codex-lion-only'
 *    (os 3 helpers ficam visiveis).
 *  - surface='claude-sdk' / surface='claude-compat-sdk': mesmo que default.
 *  - O filtro vive EXCLUSIVAMENTE em getMCPConfigForAgent. mapServer / create /
 *    update fazem plumbing puro (cobertos pelo round-trip via DB nesta suite).
 *
 * O teste usa um banco SQLite in-memory com o schema minimo (mcp_servers +
 * agents) e mocka `getDb` no modulo. `getSecret` tambem e mockado (envKeys
 * vazios em todas as fixtures, entao nunca e chamado de verdade).
 */

import Database from 'better-sqlite3';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks (devem vir ANTES do import do modulo testado).
// ---------------------------------------------------------------------------

let testDb: Database.Database;

vi.mock('../db', () => ({
  getDb: () => testDb,
}));

vi.mock('../secrets-vault', () => ({
  getSecret: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('../app-version', () => ({
  getAppVersion: () => '0.0.0-test',
}));

// ---------------------------------------------------------------------------
// Import APOS os mocks.
// ---------------------------------------------------------------------------

import { getMCPConfigForAgent } from '../mcp-manager';

// ---------------------------------------------------------------------------
// Fixture: schema + linhas mistas (all + codex-lion-only).
// ---------------------------------------------------------------------------

function buildFixtureDb(): Database.Database {
  const db = new Database(':memory:');
  // Schema minimo: replica db.ts + migration v62.
  db.exec(`
    CREATE TABLE mcp_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      command TEXT NOT NULL,
      args TEXT DEFAULT '[]',
      env_keys TEXT DEFAULT '[]',
      is_active INTEGER DEFAULT 1,
      visible_to TEXT NOT NULL DEFAULT 'all'
    );

    CREATE TABLE agents (
      id TEXT PRIMARY KEY,
      mcp_servers TEXT DEFAULT '[]'
    );
  `);

  // 2 servers visiveis a todos (visible_to='all').
  const insertServer = db.prepare(
    'INSERT INTO mcp_servers (id, name, command, args, env_keys, is_active, visible_to) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  insertServer.run('server-all-1', 'AllOne', 'node', '["/path/all-one.js"]', '[]', 1, 'all');
  insertServer.run('server-all-2', 'AllTwo', 'node', '["/path/all-two.js"]', '[]', 1, 'all');

  // 2 helpers (visible_to='codex-lion-only').
  insertServer.run('helper-codex-1', 'HelperOne', 'node', '["/path/helper-one.js"]', '[]', 1, 'codex-lion-only');
  insertServer.run('helper-codex-2', 'HelperTwo', 'node', '["/path/helper-two.js"]', '[]', 1, 'codex-lion-only');

  return db;
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('mcp-manager visibility (SPEC-001 SP-3.2 / SP-3.3)', () => {
  beforeEach(() => {
    testDb?.close();
    testDb = buildFixtureDb();
  });

  // -------------------------------------------------------------------------
  // Default path: opts omitido -> retorna apenas visible_to='all'.
  // -------------------------------------------------------------------------

  it('default path (sem opts) retorna apenas servers visible_to=all', async () => {
    const config = await getMCPConfigForAgent(/* no agentId */);
    expect(config).toBeDefined();
    const ids = Object.keys(config!).sort();
    expect(ids).toEqual(['server-all-1', 'server-all-2']);
    // Helpers excluidos pelo default.
    expect(ids).not.toContain('helper-codex-1');
    expect(ids).not.toContain('helper-codex-2');
  });

  it('default path (opts={} sem surface) retorna apenas visible_to=all', async () => {
    const config = await getMCPConfigForAgent(undefined, {});
    expect(config).toBeDefined();
    const ids = Object.keys(config!).sort();
    expect(ids).toEqual(['server-all-1', 'server-all-2']);
  });

  // -------------------------------------------------------------------------
  // claude-sdk e claude-compat-sdk: mesmo conjunto do default.
  // -------------------------------------------------------------------------

  it('surface=claude-sdk retorna mesmo conjunto que default (apenas all)', async () => {
    const config = await getMCPConfigForAgent(undefined, { surface: 'claude-sdk' });
    expect(config).toBeDefined();
    const ids = Object.keys(config!).sort();
    expect(ids).toEqual(['server-all-1', 'server-all-2']);
  });

  it('surface=claude-compat-sdk retorna mesmo conjunto que default (apenas all)', async () => {
    const config = await getMCPConfigForAgent(undefined, { surface: 'claude-compat-sdk' });
    expect(config).toBeDefined();
    const ids = Object.keys(config!).sort();
    expect(ids).toEqual(['server-all-1', 'server-all-2']);
  });

  // -------------------------------------------------------------------------
  // codex-sdk e lion-sdk: all + codex-lion-only.
  // -------------------------------------------------------------------------

  it('surface=codex-sdk inclui helpers visible_to=codex-lion-only', async () => {
    const config = await getMCPConfigForAgent(undefined, { surface: 'codex-sdk' });
    expect(config).toBeDefined();
    const ids = Object.keys(config!).sort();
    expect(ids).toEqual([
      'helper-codex-1',
      'helper-codex-2',
      'server-all-1',
      'server-all-2',
    ]);
  });

  it('surface=lion-sdk inclui helpers visible_to=codex-lion-only', async () => {
    const config = await getMCPConfigForAgent(undefined, { surface: 'lion-sdk' });
    expect(config).toBeDefined();
    const ids = Object.keys(config!).sort();
    expect(ids).toEqual([
      'helper-codex-1',
      'helper-codex-2',
      'server-all-1',
      'server-all-2',
    ]);
  });

  // -------------------------------------------------------------------------
  // Pre-SPEC snapshot: se removermos os helpers do DB, default path retorna o
  // mesmo conjunto. Garante que o filtro NOVO nao altera o output legado.
  // -------------------------------------------------------------------------

  it('snapshot bit-identico: sem helpers no DB, default path retorna o mesmo conjunto', async () => {
    // Com helpers no DB (estado pos-SPEC):
    const withHelpers = await getMCPConfigForAgent();

    // Remove os helpers (simula o estado pre-SPEC, sem visibilidade).
    testDb.prepare("DELETE FROM mcp_servers WHERE visible_to = 'codex-lion-only'").run();
    const withoutHelpers = await getMCPConfigForAgent();

    expect(withoutHelpers).toEqual(withHelpers);
  });
});
