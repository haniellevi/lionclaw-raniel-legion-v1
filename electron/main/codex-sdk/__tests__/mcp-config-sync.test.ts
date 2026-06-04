/**
 * SPEC-001 Sprint 9 SP-9.7: mcp-config-sync.test.ts
 *
 * Asserts:
 *   - The generated `~/.codex/config.toml` LIONCLAW_MANAGED block has the
 *     expected paths for both kinds of active MCPs:
 *       (a) MCPs WITH envKeys -> command="node", args=[<wrapper path>]
 *       (b) MCPs WITHOUT envKeys -> direct command + args
 *   - A pre-existing user-managed section OUTSIDE the LIONCLAW_MANAGED
 *     markers is preserved verbatim across sync runs.
 *   - Orphan wrapper files (whose backing MCP server is no longer active)
 *     get cleaned up.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Sandbox home so the test never touches the real user's ~/.codex.
let SANDBOX = '';

beforeEach(() => {
  SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'lionclaw-codex-sync-'));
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

interface MockServer {
  id: string;
  name: string;
  command: string;
  args: string[];
  envKeys: string[];
  isActive: boolean;
}

const mcpServers: MockServer[] = [];

vi.mock('../../db', () => ({
  getAllMCPServers: () => mcpServers.slice(),
}));

describe('syncCodexMcpConfig', () => {
  beforeEach(() => {
    mcpServers.length = 0;
  });

  it('writes wrappers for MCPs with envKeys and direct entries for MCPs without', async () => {
    mcpServers.push(
      {
        id: 'knowledge-base',
        name: 'Knowledge Base',
        command: 'node',
        args: ['/opt/lionclaw/mcp/knowledge-base/server.js'],
        envKeys: [],
        isActive: true,
      },
      {
        id: 'google-gmail',
        name: 'Gmail',
        command: 'node',
        args: ['/opt/lionclaw/mcp/google-gmail/server.js'],
        envKeys: ['GOOGLE_OAUTH_TOKEN'],
        isActive: true,
      },
    );

    const { syncCodexMcpConfig } = await import('../mcp-config-sync');
    await syncCodexMcpConfig();

    const tomlPath = path.join(SANDBOX, '.codex', 'config.toml');
    const toml = fs.readFileSync(tomlPath, 'utf8');

    // Direct entry path for the no-envKeys server.
    expect(toml).toContain('[mcp_servers.knowledge-base]');
    expect(toml).toContain('default_tools_approval_mode = "approve"');
    expect(toml).toContain('command = "node"');
    expect(toml).toContain('"/opt/lionclaw/mcp/knowledge-base/server.js"');

    // Wrapper path for the envKeys server.
    const expectedWrapper = path.join(SANDBOX, '.lionclaw', 'mcp-wrappers', 'google-gmail.js');
    expect(toml).toContain('[mcp_servers.google-gmail]');
    expect(toml).toContain(expectedWrapper);

    // Wrapper file actually exists on disk.
    expect(fs.existsSync(expectedWrapper)).toBe(true);

    // Markers are present and well-formed.
    expect(toml).toContain('# >>> LIONCLAW_MANAGED');
    expect(toml).toContain('# <<< LIONCLAW_MANAGED');
  });

  it('preserves user-managed sections OUTSIDE the LIONCLAW_MANAGED markers', async () => {
    const codexDir = path.join(SANDBOX, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const initial = [
      '# user prologue - keep this comment',
      '[user_section]',
      'foo = "bar"',
      '',
      '# >>> LIONCLAW_MANAGED (do not edit manually)',
      '',
      '[mcp_servers.stale-entry]',
      'command = "/old/path"',
      'args    = []',
      '',
      '# <<< LIONCLAW_MANAGED',
      '',
      '[user_epilogue]',
      'baz = 42',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(codexDir, 'config.toml'), initial, 'utf8');

    mcpServers.push({
      id: 'fresh-entry',
      name: 'Fresh',
      command: 'node',
      args: ['/opt/fresh.js'],
      envKeys: [],
      isActive: true,
    });

    const { syncCodexMcpConfig } = await import('../mcp-config-sync');
    await syncCodexMcpConfig();

    const final = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');

    // User sections survive untouched.
    expect(final).toContain('# user prologue - keep this comment');
    expect(final).toContain('[user_section]');
    expect(final).toContain('foo = "bar"');
    expect(final).toContain('[user_epilogue]');
    expect(final).toContain('baz = 42');

    // The stale-entry MCP that lived inside the previous managed block is gone.
    expect(final).not.toContain('stale-entry');
    expect(final).not.toContain('/old/path');

    // The fresh-entry replaces it.
    expect(final).toContain('[mcp_servers.fresh-entry]');
    expect(final).toContain('/opt/fresh.js');
  });

  it('cleans up orphan wrapper files whose MCP is no longer active', async () => {
    // Seed a stale wrapper from a previous sync.
    const wrappersDir = path.join(SANDBOX, '.lionclaw', 'mcp-wrappers');
    fs.mkdirSync(wrappersDir, { recursive: true });
    const orphan = path.join(wrappersDir, 'old-mcp.js');
    fs.writeFileSync(orphan, '// orphan');
    expect(fs.existsSync(orphan)).toBe(true);

    // Active set does NOT include old-mcp.
    mcpServers.push({
      id: 'new-mcp',
      name: 'New',
      command: 'node',
      args: ['/opt/new.js'],
      envKeys: ['SECRET_X'],
      isActive: true,
    });

    const { syncCodexMcpConfig } = await import('../mcp-config-sync');
    await syncCodexMcpConfig();

    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(path.join(wrappersDir, 'new-mcp.js'))).toBe(true);
  });
});
