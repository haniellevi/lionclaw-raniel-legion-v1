/**
 * SPEC-011 S9 - four-surface wiring + invariant gate.
 *
 * Drives the REAL `resolveCodexSessionForRun` through each surface with the bridge + S7 factory +
 * S8 official driver + official-config MOCKED, so NO native better-sqlite3/node-pty loads
 * (GROUND-TRUTH §8 ABI note). Asserts the four surfaces select the right path per flag, the BLOCKER
 * ownerKind/ownerId byte-identical block, and the isolation / frozen-path gate.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import type { CodexBridgeOptions } from '../codex-bridge';
import type {
  CodexOfficialConfig,
  CodexSelectableSurface,
} from '../codex-runtime/official-config';

// ---- hoisted mock state ----
let officialConfig: CodexOfficialConfig;
const {
  createCodexSessionMock,
  createRunMock,
  toLegacyCodexSessionMock,
  createCodexDriverMock,
} = vi.hoisted(() => ({
  createCodexSessionMock: vi.fn(),
  createRunMock: vi.fn(),
  toLegacyCodexSessionMock: vi.fn(),
  createCodexDriverMock: vi.fn(),
}));

function makeConfig(over: Partial<CodexOfficialConfig> = {}): CodexOfficialConfig {
  return {
    enabled: false,
    driver: 'official-app-server',
    surfaces: new Set<CodexSelectableSurface>(),
    fallbackToBridge: true,
    canaryPercent: 0,
    ...over,
  };
}

vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../codex-bridge', () => ({
  createCodexSession: (opts: CodexBridgeOptions) => createCodexSessionMock(opts),
  CodexAuthError: class extends Error {},
  CodexUnavailableError: class extends Error {},
}));
vi.mock('../codex-runtime/factory', () => ({
  createCodexDriver: (settings: unknown) => createCodexDriverMock(settings),
}));
vi.mock('../codex-runtime/official-config', () => ({
  readCodexOfficialConfig: () => officialConfig,
  isSurfaceOfficial: (surface: CodexSelectableSurface, cfg?: CodexOfficialConfig) => {
    const c = cfg ?? officialConfig;
    if (!c.enabled) return false;
    return c.surfaces.size === 0 || c.surfaces.has(surface);
  },
  toFactorySettings: (cfg?: CodexOfficialConfig) => ({
    codexOfficialEnabled: (cfg ?? officialConfig).enabled,
    codexOfficialDriver: (cfg ?? officialConfig).driver,
  }),
}));

import {
  resolveCodexSessionForRun,
  rollbackOfficialCodexSurfaces,
  __resetOfficialCodexDriverCacheForTests,
} from '../agent-runtime/codex-session-factory';
import { keyMatchesScope } from '../codex-runtime/lifecycle-registry';
import type { CodexRunSessionKey } from '../codex-runtime/types';

const REPO_ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf8',
}).trim();

const BRIDGE_SESSION = () => ({
  threadId: 'bridge-thread',
  send: vi.fn().mockResolvedValue({
    threadId: 't',
    content: 'ok',
    filesChanged: [],
    commandsRun: [],
    usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0, totalTokens: 2 },
    status: 'completed',
    applyPatchFailures: 0,
    applyPatchFailureSamples: [],
  }),
  reply: vi.fn(),
  close: vi.fn(),
});

const OFFICIAL_ADAPTER = () => ({
  threadId: 'official-thread',
  send: vi.fn(),
  reply: vi.fn(),
  close: (): void => undefined,
});

beforeEach(() => {
  vi.clearAllMocks();
  // Reset the process-level official-driver singleton so each test starts from a clean registry
  // (the production cache memoizes per driver name across resolves - MAJOR fix).
  __resetOfficialCodexDriverCacheForTests();
  officialConfig = makeConfig();
  createCodexSessionMock.mockImplementation(() => Promise.resolve(BRIDGE_SESSION()));
  createRunMock.mockImplementation((opts: { key: CodexRunSessionKey }) =>
    Promise.resolve({ key: opts.key }),
  );
  toLegacyCodexSessionMock.mockImplementation(() => OFFICIAL_ADAPTER());
  createCodexDriverMock.mockReturnValue({
    implementation: 'official-app-server',
    createRun: createRunMock,
    toLegacyCodexSession: toLegacyCodexSessionMock,
  });
});

// ---------------------------------------------------------------------------
// (a) agent-runtime surface: pipeline vs agent-scoped selection
// ---------------------------------------------------------------------------

describe('(a) agent-runtime surface selection', () => {
  it('onCodexSessionCreated present => factory routes the official run with surface pipeline', async () => {
    officialConfig = makeConfig({ enabled: true });
    await resolveCodexSessionForRun({
      surface: 'pipeline',
      mcpProfile: 'pipeline',
      bridgeOptions: { model: 'm', cwd: '/r', projectId: 'p1' },
    });
    const [runOpts] = createRunMock.mock.calls[0];
    expect(runOpts.key.surface).toBe('pipeline');
    expect(runOpts.key.mcpProfile).toBe('pipeline');
  });

  it('standalone (no onCodexSessionCreated) => surface agent-scoped maps to codex-agents-mcp lifecycle', async () => {
    officialConfig = makeConfig({ enabled: true });
    await resolveCodexSessionForRun({
      surface: 'agent-scoped',
      mcpProfile: 'agent-scoped',
      bridgeOptions: { model: 'm', cwd: '/r' },
    });
    const [runOpts] = createRunMock.mock.calls[0];
    expect(runOpts.key.surface).toBe('codex-agents-mcp');
    expect(runOpts.key.mcpProfile).toBe('agent-scoped');
  });

  it('flag off => agent-runtime surface is byte-identical legacy bridge', async () => {
    officialConfig = makeConfig({ enabled: false });
    await resolveCodexSessionForRun({
      surface: 'pipeline',
      mcpProfile: 'pipeline',
      bridgeOptions: { model: 'm', cwd: '/r', projectId: 'p1' },
    });
    expect(createCodexSessionMock).toHaveBeenCalledTimes(1);
    expect(createCodexDriverMock).not.toHaveBeenCalled();
  });

  it('codex-executor wires surface from req.onCodexSessionCreated presence (pipeline vs agent-scoped)', () => {
    // The executor selects pipeline when the caller claims the session (pipeline-owned) else
    // agent-scoped (standalone). Confirm the single selection ternary is wired (the behavioral
    // mapping is exercised through the factory above; this guards the executor call site).
    const src = fs.readFileSync(
      path.join(REPO_ROOT, 'electron/main/agent-runtime/codex-executor.ts'),
      'utf8',
    );
    expect(src).toContain('resolveCodexSessionForRun({');
    expect(src).toMatch(/surface:\s*req\.onCodexSessionCreated\s*\?\s*'pipeline'\s*:\s*'agent-scoped'/);
    expect(src).toMatch(/mcpProfile:\s*req\.onCodexSessionCreated\s*\?\s*'pipeline'\s*:\s*'agent-scoped'/);
    // The executor must NOT inject a top-level ownerKind into the factory call (BLOCKER T3).
    expect(src).not.toMatch(/resolveCodexSessionForRun\([^)]*\n\s*ownerKind:/);
  });
});

// ---------------------------------------------------------------------------
// (b) chat surface, (c) one-shot surface (flag toggles)
// ---------------------------------------------------------------------------

describe('(b) chat surface', () => {
  it('flag off => bridge session with the unchanged chat options', async () => {
    officialConfig = makeConfig({ enabled: false });
    await resolveCodexSessionForRun({
      surface: 'chat',
      mcpProfile: 'chat',
      bridgeOptions: { model: 'm', cwd: '/r', ownerKind: 'chat', ownerId: 's1', sandbox: 'workspace-write' },
    });
    expect(createCodexSessionMock).toHaveBeenCalledTimes(1);
    expect(createCodexDriverMock).not.toHaveBeenCalled();
  });

  it('flag on (chat surface) => routes to the official driver with surface chat', async () => {
    officialConfig = makeConfig({ enabled: true, surfaces: new Set(['chat']) });
    await resolveCodexSessionForRun({
      surface: 'chat',
      mcpProfile: 'chat',
      bridgeOptions: { model: 'm', cwd: '/r', ownerKind: 'chat', ownerId: 's1' },
    });
    const [runOpts] = createRunMock.mock.calls[0];
    expect(runOpts.key.surface).toBe('chat');
    expect(createCodexSessionMock).not.toHaveBeenCalled();
  });

  it('createChatCodexSession wires the factory with surface chat + ownerKind:chat inside bridgeOptions', () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, 'electron/main/codex-sdk/session.ts'),
      'utf8',
    );
    expect(src).toContain('resolveCodexSessionForRun({');
    expect(src).toMatch(/surface:\s*'chat'/);
    expect(src).toMatch(/mcpProfile:\s*'chat'/);
    // ownerKind:'chat' + ownerId ride INSIDE bridgeOptions (BLOCKER T4).
    expect(src).toMatch(/ownerKind:\s*'chat'/);
    expect(src).toMatch(/ownerId:\s*opts\.sessionId/);
  });
});

describe('(c) one-shot surface', () => {
  it('flag off => bridge with sandbox read-only', async () => {
    officialConfig = makeConfig({ enabled: false });
    await resolveCodexSessionForRun({
      surface: 'one-shot',
      mcpProfile: 'one-shot',
      bridgeOptions: { model: 'm', cwd: '/bg', sandbox: 'read-only', ownerKind: 'chat', ownerId: 'lionclaw-compaction' },
    });
    const [opts] = createCodexSessionMock.mock.calls[0];
    expect(opts.sandbox).toBe('read-only');
    expect(createCodexDriverMock).not.toHaveBeenCalled();
  });

  it('flag on (one-shot surface) + fallbackToBridge honors §8.2 order', async () => {
    officialConfig = makeConfig({ enabled: true, surfaces: new Set(['one-shot']), fallbackToBridge: true });
    createRunMock.mockRejectedValueOnce(new Error('official one-shot down'));
    await resolveCodexSessionForRun({
      surface: 'one-shot',
      mcpProfile: 'one-shot',
      bridgeOptions: { model: 'm', cwd: '/bg', sandbox: 'read-only', ownerKind: 'chat', ownerId: 'lionclaw-compaction' },
    });
    // official tried first, then bridge once (fallback order).
    expect(createCodexDriverMock).toHaveBeenCalledTimes(1);
    expect(createCodexSessionMock).toHaveBeenCalledTimes(1);
  });

  it('runCodexOneShot wires the factory with surface one-shot + sandbox read-only + chat owner', () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, 'electron/main/memory-pipeline/oneshot-subscription.ts'),
      'utf8',
    );
    expect(src).toContain("await import('../agent-runtime/codex-session-factory')");
    expect(src).toMatch(/surface:\s*'one-shot'/);
    expect(src).toMatch(/mcpProfile:\s*'one-shot'/);
    expect(src).toMatch(/sandbox:\s*'read-only'/);
    expect(src).toMatch(/ownerKind:\s*'chat'/);
    expect(src).toMatch(/ownerId:\s*'lionclaw-compaction'/);
  });
});

// ---------------------------------------------------------------------------
// (d) cleanup-by-scope on rollback never kills chat; no accumulation.
// ---------------------------------------------------------------------------

describe('(d) rollback cleanup by scope never kills chat', () => {
  it('the PRODUCTION rollback hook closes pipeline scopes on the SAME singleton, never chat', async () => {
    // MAJOR fix: drive the REAL wiring, not a mock tautology. A registry-backed driver mock records
    // every key resolveCodexSessionForRun registers and every closeScope the production rollback
    // issues, and exposes hasActiveRun via the REAL keyMatchesScope so the assertion links the
    // S9-produced keys to the S8 scope-match logic.
    const registered: CodexRunSessionKey[] = [];
    const closeScopes: Array<Partial<CodexRunSessionKey>> = [];
    createCodexDriverMock.mockReturnValue({
      implementation: 'official-app-server',
      createRun: (opts: { key: CodexRunSessionKey }) => {
        registered.push(opts.key);
        return Promise.resolve({ key: opts.key });
      },
      toLegacyCodexSession: toLegacyCodexSessionMock,
      hasActiveRun: (scope: Partial<CodexRunSessionKey>) =>
        registered.some((k) => keyMatchesScope(k, scope)),
      closeScope: (scope: Partial<CodexRunSessionKey>) => {
        closeScopes.push(scope);
        // Remove every registered key matching the closed scope (mirrors the real registry).
        for (let i = registered.length - 1; i >= 0; i -= 1) {
          if (keyMatchesScope(registered[i], scope)) registered.splice(i, 1);
        }
        return Promise.resolve();
      },
    });

    // Resolve a chat official run AND a pipeline official run through the REAL factory; both land in
    // the SAME singleton driver (the production memoization), so its registry now holds both keys.
    officialConfig = makeConfig({ enabled: true });
    await resolveCodexSessionForRun({
      surface: 'chat',
      mcpProfile: 'chat',
      bridgeOptions: { model: 'm', cwd: '/r', ownerKind: 'chat', ownerId: 's1' },
    });
    await resolveCodexSessionForRun({
      surface: 'pipeline',
      mcpProfile: 'pipeline',
      bridgeOptions: { model: 'm', cwd: '/r', projectId: 'p1' },
    });
    const chatKey = registered.find((k) => k.surface === 'chat');
    const pipelineKey = registered.find((k) => k.surface === 'pipeline');
    expect(chatKey?.ownerKind).toBe('chat');
    expect(pipelineKey?.ownerKind).toBe('pipeline');

    // Now flip the flag to OFF: the PRODUCTION rollback hook runs (the same one ipc/settings.ts
    // calls). No mock tautology - this is resolveCodexSessionForRun's own driver being closed.
    officialConfig = makeConfig({ enabled: false });
    await rollbackOfficialCodexSurfaces('codex-official-disabled');

    // The rollback closed pipeline + one-shot + codex-agents-mcp scopes, NEVER a chat scope.
    expect(closeScopes.some((s) => s.surface === 'pipeline')).toBe(true);
    expect(closeScopes.some((s) => s.surface === 'chat')).toBe(false);
    expect(closeScopes.some((s) => s.ownerKind === 'chat')).toBe(false);

    // Link the S9-produced keys to the S8 scope-match logic: the chat key the factory built does
    // NOT match the pipeline rollback scope, so it provably survives; the pipeline key DID match.
    expect(keyMatchesScope(chatKey as CodexRunSessionKey, { surface: 'pipeline' })).toBe(false);
    expect(keyMatchesScope(pipelineKey as CodexRunSessionKey, { surface: 'pipeline' })).toBe(true);

    // After the gate: zero active official PIPELINE runs remain (no accumulation), and the chat run
    // is STILL registered (never closed by the rollback - the chat session keeps its lifetime).
    expect(
      registered.some((k) => keyMatchesScope(k, { surface: 'pipeline' })),
    ).toBe(false);
    expect(registered.some((k) => k.surface === 'chat')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// (e) fresh context per phase: distinct resolves yield distinct sessions.
// ---------------------------------------------------------------------------

describe('(e) fresh context per phase', () => {
  it('two sequential official resolves each create a NEW run (no reuse)', async () => {
    officialConfig = makeConfig({ enabled: true });
    await resolveCodexSessionForRun({ surface: 'pipeline', mcpProfile: 'pipeline', bridgeOptions: { model: 'm', cwd: '/r', projectId: 'p1' } });
    await resolveCodexSessionForRun({ surface: 'pipeline', mcpProfile: 'pipeline', bridgeOptions: { model: 'm', cwd: '/r', projectId: 'p1' } });
    expect(createRunMock).toHaveBeenCalledTimes(2);
    const keyA = createRunMock.mock.calls[0][0].key.runId;
    const keyB = createRunMock.mock.calls[1][0].key.runId;
    expect(keyA).not.toBe(keyB); // distinct runIds => distinct sessions
  });
});

// ---------------------------------------------------------------------------
// (f) rollback without migration: flipping the flag changes selection, no DB schema call.
// ---------------------------------------------------------------------------

describe('(f) rollback without migration', () => {
  it('flipping enabled false => selection routes to the bridge with NO migration', async () => {
    officialConfig = makeConfig({ enabled: true });
    await resolveCodexSessionForRun({ surface: 'pipeline', mcpProfile: 'pipeline', bridgeOptions: { model: 'm', cwd: '/r' } });
    expect(createCodexDriverMock).toHaveBeenCalledTimes(1);

    officialConfig = makeConfig({ enabled: false }); // a plain setting flip, no DB migration
    await resolveCodexSessionForRun({ surface: 'pipeline', mcpProfile: 'pipeline', bridgeOptions: { model: 'm', cwd: '/r' } });
    expect(createCodexSessionMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// BLOCKER ownerKind/ownerId byte-identical block (g/h/i) - acceptance-blocking.
// ---------------------------------------------------------------------------

describe('BLOCKER: flag-off ownerKind/ownerId byte-identical (g/h/i)', () => {
  it('(g) chat: flag-off createCodexSession receives ownerKind:chat AND ownerId:s1', async () => {
    officialConfig = makeConfig({ enabled: false });
    await resolveCodexSessionForRun({
      surface: 'chat',
      mcpProfile: 'chat',
      bridgeOptions: {
        cwd: '/r', model: 'm', systemPrompt: 'sp', approvalPolicy: 'never',
        sandbox: 'workspace-write', reasoningEffort: 'high',
        ownerKind: 'chat', ownerId: 's1',
      },
    });
    expect(createCodexSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ ownerKind: 'chat', ownerId: 's1' }),
    );
  });

  it('(h) one-shot: flag-off createCodexSession receives ownerKind:chat AND ownerId:lionclaw-compaction', async () => {
    officialConfig = makeConfig({ enabled: false });
    await resolveCodexSessionForRun({
      surface: 'one-shot',
      mcpProfile: 'one-shot',
      bridgeOptions: {
        cwd: '/bg', model: 'm', systemPrompt: 'min', approvalPolicy: 'never',
        sandbox: 'read-only', reasoningEffort: 'low',
        ownerKind: 'chat', ownerId: 'lionclaw-compaction',
      },
    });
    expect(createCodexSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ ownerKind: 'chat', ownerId: 'lionclaw-compaction' }),
    );
  });

  it('(i) agent-runtime standalone: flag-off createCodexSession has ownerKind OMITTED (legacy pipeline default)', async () => {
    officialConfig = makeConfig({ enabled: false });
    // The standalone (agent-scoped) surface intentionally OMITS ownerKind so the bridge default
    // 'pipeline' applies (SPEC-009 §8.1). S9 must NOT inject ownerKind:'chat' here.
    await resolveCodexSessionForRun({
      surface: 'agent-scoped',
      mcpProfile: 'agent-scoped',
      bridgeOptions: { model: 'm', cwd: '/r', sandbox: 'workspace-write', projectId: 'p1' },
    });
    const [opts] = createCodexSessionMock.mock.calls[0];
    expect(opts.ownerKind).toBeUndefined();
    expect(opts.ownerId).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Isolation / byte-identical gate (acceptance-blocking).
// ---------------------------------------------------------------------------

describe('isolation: frozen paths byte-identical (git-diff gate)', () => {
  function gitDiffEmpty(relPath: string): { empty: boolean; diff: string } {
    try {
      const out = execFileSync('git', ['diff', 'HEAD', '--', relPath], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      return { empty: out.trim().length === 0, diff: out };
    } catch (err) {
      const e = err as { stdout?: string };
      return { empty: false, diff: e.stdout ?? String(err) };
    }
  }

  const FROZEN = [
    'electron/main/pipeline-engine',
    'electron/main/codex-bridge.ts',
    'electron/main/codex-runtime/factory.ts',
    'electron/main/codex-runtime/types.ts',
    'electron/main/codex-runtime/legacy-bridge-driver.ts',
    'electron/main/codex-runtime/official-app-server-driver.ts',
    'electron/main/codex-runtime/lifecycle-registry.ts',
    'electron/main/codex-runtime/mcp-profiles.ts',
    'electron/main/agent-runtime/execute.ts',
    'electron/main/codex-sdk/index.ts',
    'electron/main/agent-runtime/cloud-executor.ts',
    'electron/main/harness-engine.ts',
    'electron/main/lion-sdk',
    'mcp-servers',
  ];

  for (const p of FROZEN) {
    it(`git diff HEAD is empty for frozen path ${p}`, () => {
      const { empty, diff } = gitDiffEmpty(p);
      expect(empty, `frozen path changed:\n${diff.slice(0, 3000)}`).toBe(true);
    });
  }
});

describe('isolation: union + factory-call-site containment', () => {
  it('src/types/index.ts: public runtime unions unchanged; only OrchestratorProvider gained codex-official', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'src/types/index.ts'), 'utf8');
    // additive provider label present
    expect(src).toContain("'codex-official'");
    // public agent runtime union still has 'codex' and was NOT given 'codex-official'
    expect(src).toMatch(/runtime:\s*'cloud'[^\n]*'codex'/);
    expect(src).not.toMatch(/runtime:\s*'cloud'[^\n]*'codex-official'/);
    // OrchestratorRuntime union (no codex-official runtime literal)
    expect(src).not.toContain("| 'codex-official-sdk'");
  });

  it('createCodexDriver/getActiveCodexImplementation/resolveCodexSessionForRun never appear in frozen engines', () => {
    const grep = (needle: string, dirOrFile: string): string => {
      try {
        return execFileSync('grep', ['-rn', needle, dirOrFile], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
        });
      } catch {
        return ''; // grep exits 1 on no match
      }
    };
    for (const needle of ['createCodexDriver', 'getActiveCodexImplementation', 'resolveCodexSessionForRun']) {
      expect(grep(needle, 'electron/main/pipeline-engine')).toBe('');
      expect(grep(needle, 'electron/main/harness-engine.ts')).toBe('');
      expect(grep(needle, 'electron/main/agent-runtime/cloud-executor.ts')).toBe('');
    }
  });
});
