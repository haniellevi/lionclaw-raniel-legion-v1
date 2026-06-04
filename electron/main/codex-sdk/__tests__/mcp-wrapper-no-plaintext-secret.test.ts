/**
 * SPEC-001 Sprint 9 SP-9.8: mcp-wrapper-no-plaintext-secret.test.ts
 *
 * Guarantees the cross-sprint reviewer checklist item:
 *   "~/.codex/config.toml LIONCLAW_MANAGED block contains no plaintext
 *    secrets (SPEC #55, S9)."
 *
 * Strategy:
 *   - Configure a vault with a known secret VALUE.
 *   - Register an active MCP that lists the secret's env key.
 *   - Run syncCodexMcpConfig.
 *   - Read the generated config.toml AND the wrapper file.
 *   - Assert the secret VALUE appears in NEITHER file.
 *   - Additionally assert the env key NAME is present in the wrapper (so
 *     the wrapper knows which key to inject) but the value itself is
 *     fetched at spawn time via local IPC, never embedded.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

let SANDBOX = '';

beforeEach(() => {
  SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'lionclaw-codex-secret-'));
  vi.spyOn(os, 'homedir').mockReturnValue(SANDBOX);
});

afterEach(() => {
  vi.restoreAllMocks();
  try {
    fs.rmSync(SANDBOX, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
  vi.resetModules();
});

vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

const SECRET_KEY = 'GOOGLE_OAUTH_TOKEN';
// Synthetic but obviously-secret-shaped value. The test fails if this exact
// string appears anywhere on disk under SANDBOX.
const SECRET_VALUE = 'ya29.SECRET_VALUE_XYZ.abcdef.NEVER_TO_DISK';

interface MockServer {
  id: string;
  name: string;
  command: string;
  args: string[];
  envKeys: string[];
  isActive: boolean;
}

const mcpServers: MockServer[] = [
  {
    id: 'google-gmail',
    name: 'Gmail',
    command: 'node',
    args: ['/opt/lionclaw/mcp/google-gmail/server.js'],
    envKeys: [SECRET_KEY],
    isActive: true,
  },
];

vi.mock('../../db', () => ({
  getAllMCPServers: () => mcpServers.slice(),
}));

// The vault is mocked separately; this test does NOT actually call the vault,
// but a "real-flow" check belongs to S13 integration. Here we want to prove
// that even when the vault HAS the value, the value never lands on disk via
// syncCodexMcpConfig.
vi.mock('../../secrets-vault', () => ({
  getSecret: async (key: string) => (key === SECRET_KEY ? SECRET_VALUE : null),
}));

describe('mcp-wrapper secret safety', () => {
  it('never writes the plaintext secret value into ~/.codex/config.toml or any wrapper', async () => {
    const { syncCodexMcpConfig } = await import('../mcp-config-sync');
    await syncCodexMcpConfig();

    const tomlPath = path.join(SANDBOX, '.codex', 'config.toml');
    const wrapperPath = path.join(SANDBOX, '.lionclaw', 'mcp-wrappers', 'google-gmail.js');

    expect(fs.existsSync(tomlPath)).toBe(true);
    expect(fs.existsSync(wrapperPath)).toBe(true);

    const toml = fs.readFileSync(tomlPath, 'utf8');
    const wrapper = fs.readFileSync(wrapperPath, 'utf8');

    // No env table inline.
    expect(toml).not.toContain('env = {');
    expect(toml).not.toContain('env=');
    // Secret value never appears anywhere.
    expect(toml).not.toContain(SECRET_VALUE);
    expect(wrapper).not.toContain(SECRET_VALUE);

    // The TOML points at the wrapper, not the underlying MCP binary.
    expect(toml).toContain(wrapperPath);

    // The wrapper knows the env KEY name so it can ask local IPC for the
    // value at spawn time. Key name is metadata, not a secret.
    expect(wrapper).toContain(SECRET_KEY);
    // Wrapper must reference the local IPC endpoint file (so it fetches at
    // runtime instead of holding the value at rest).
    expect(wrapper).toContain('ipc-endpoint.json');
    expect(wrapper).toContain('get_mcp_env');
  });

  it('SPEC-001 Sprint 13 (SP-13.6): full-tree scan finds no plaintext secret under sandbox after sync', async () => {
    const { syncCodexMcpConfig } = await import('../mcp-config-sync');
    await syncCodexMcpConfig();

    // Walk every file produced under SANDBOX and assert that the secret
    // value appears nowhere. This is a stronger guarantee than the
    // per-file assertions above: any future code path that emits a new
    // file under the home (cached config, log, etc.) would be caught.
    function walk(dir: string, acc: string[]): string[] {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return acc;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, acc);
        } else if (entry.isFile()) {
          acc.push(full);
        }
      }
      return acc;
    }

    const files = walk(SANDBOX, []);
    expect(files.length).toBeGreaterThan(0);
    const hits: string[] = [];
    for (const file of files) {
      let content: string;
      try {
        content = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      if (content.includes(SECRET_VALUE)) {
        hits.push(file);
      }
    }
    expect(hits).toEqual([]);
  });
});
