/**
 * spec011-both-runtimes-byte-identical.test.ts
 *
 * SPEC-011 S10 - the consolidated availability-OFF byte-identical proof for
 * BOTH new runtimes (Codex official + Kimi). This is the BLOCKING acceptance
 * gate (SPEC-011 §0.1): with the flag OFF and no runtime:'kimi' agent present,
 * every frozen path behaves exactly as before SPEC-011.
 *
 * All native-free (every heavy dep mocked, GROUND-TRUTH §8 ABI note):
 *   (a) Codex flag OFF: getActiveCodexImplementation({}) and
 *       getActiveCodexImplementation({ codexOfficialEnabled:false }) both return
 *       'legacy-bridge'; createCodexDriver({}) returns a legacy driver
 *       (implementation==='legacy-bridge'); the official App Server driver
 *       constructor is NEVER invoked (mocked, 0 calls). (SPEC-011 §0.1; SPEC-009
 *       §5.3; GROUND-TRUTH §0.)
 *   (b) Kimi availability OFF: with resolveAgentQueryConfig returning a NON-kimi
 *       runtime, executeAgent dispatches and kimiExecutor.run has ZERO calls.
 *       (SPEC-011 §0.1, §13.)
 *   (c) Frozen HTTP preset: the REAL pure orchestrator-selection routes
 *       inferRuntimeFromModel('kimi-k2.7-code') and ('kimi-for-coding') to
 *       'lion-sdk' (G-06: kimi-* ids are NOT rerouted to 'kimi-sdk'). (SPEC-011
 *       §6.5 G-06, §13; GROUND-TRUTH §5.)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Shared mocks (logger + db + secrets-vault + codex-bridge) so the imported
// modules load NO better-sqlite3 / node-pty.
// ---------------------------------------------------------------------------

vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  }),
  rootLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  },
}));

vi.mock('../db', () => ({ getSetting: vi.fn() }));
vi.mock('../secrets-vault', () => ({ getSecret: vi.fn().mockResolvedValue(null) }));

// codex-runtime/factory.ts imports legacy-bridge-driver (which imports
// codex-bridge -> native) and official-app-server-driver. Mock codex-bridge so
// the legacy driver loads native-free, and SPY on the official driver
// constructor so we can prove it is NEVER constructed with the flag OFF.
vi.mock('../codex-bridge', () => ({
  createCodexSession: vi.fn(),
  isCodexAvailable: vi
    .fn()
    .mockResolvedValue({ installed: false, version: null, authenticated: false }),
  resetCodexPool: vi.fn(),
  resolveCodexBinary: vi.fn().mockResolvedValue(null),
  CodexUnavailableError: class extends Error {},
  CodexAuthError: class extends Error {},
}));
vi.mock('../app-version', () => ({ getAppVersion: () => '9.9.9' }));

// Spies are declared with vi.hoisted so they exist BEFORE the hoisted vi.mock
// factories run (avoids "Cannot access X before initialization").
const { officialDriverCtor, kimiRun, cloudRun } = vi.hoisted(() => ({
  officialDriverCtor: vi.fn(),
  kimiRun: vi.fn(),
  cloudRun: vi.fn(),
}));

vi.mock('../codex-runtime/official-app-server-driver', () => ({
  // Spy class: records every construction. With the flag OFF the factory must
  // never reach this branch (createCodexDriver({}) -> new LegacyBridgeDriver()).
  OfficialAppServerDriver: class {
    public readonly implementation = 'official-app-server' as const;
    constructor(...args: unknown[]) {
      officialDriverCtor(...args);
    }
  },
  createOfficialAppServerDriver: vi.fn(),
}));

// Kimi executor spy for the availability-OFF dispatch proof.
vi.mock('../agent-runtime/kimi-executor', () => ({ kimiExecutor: { run: kimiRun } }));

// Other executors used by executeAgent (so the dispatch resolves native-free).
vi.mock('../agent-runtime/cloud-executor', () => ({ cloudExecutor: { run: cloudRun } }));
vi.mock('../agent-runtime/local-executor', () => ({ localExecutor: { run: vi.fn() } }));
vi.mock('../agent-runtime/external-executor', () => ({ externalExecutor: { run: vi.fn() } }));
vi.mock('../agent-runtime/codex-executor', () => ({ codexExecutor: { run: vi.fn() } }));
vi.mock('../agent-runtime/zai-executor', () => ({ zaiExecutor: { run: vi.fn() } }));
vi.mock('../agent-runtime/minimax-tokenplan-executor', () => ({
  minimaxTokenplanExecutor: { run: vi.fn() },
}));

const mockResolveAgentQueryConfig = vi.fn();
vi.mock('../agent-config-resolver', () => ({
  resolveAgentQueryConfig: (...args: unknown[]) => mockResolveAgentQueryConfig(...args),
}));
vi.mock('../agent-runtime/watchdog', () => ({
  WATCHDOG_TIMEOUT_MS: 180_000,
  createWatchdog: () => ({
    wrapOnText: (cb: unknown) => cb,
    wrapOnThinking: (cb: unknown) => cb,
    wrapOnToolUse: (cb: unknown) => cb,
    wrapOnToolUseComplete: (cb: unknown) => cb,
    wrapOnActivity: (cb: unknown) => cb,
    stop: vi.fn(),
  }),
}));

// Imports AFTER mocks.
import {
  getActiveCodexImplementation,
  createCodexDriver,
} from '../codex-runtime/factory';
import { LegacyBridgeDriver } from '../codex-runtime/legacy-bridge-driver';
import { executeAgent } from '../agent-runtime/execute';
import { __internal } from '../orchestrator-selection';
import type { AgentExecutionRequest } from '../agent-runtime/types';

beforeEach(() => {
  vi.clearAllMocks();
  cloudRun.mockResolvedValue({ output: 'ok' });
  kimiRun.mockResolvedValue({ output: 'ok' });
});

function fakeRequest(): AgentExecutionRequest {
  return {
    agentId: 'agent-x',
    prompt: 'hello',
    cwd: '/tmp',
    abortController: new AbortController(),
    permission: { mode: 'bypassPermissions', dangerouslySkipPermissions: true },
  } as unknown as AgentExecutionRequest;
}

// ---------------------------------------------------------------------------
// (a) Codex flag OFF -> legacy, official driver never constructed
// ---------------------------------------------------------------------------

describe('SPEC-011 §0.1: Codex flag OFF is byte-identical legacy', () => {
  it("getActiveCodexImplementation({}) === 'legacy-bridge'", () => {
    expect(getActiveCodexImplementation({})).toBe('legacy-bridge');
  });

  it("getActiveCodexImplementation({ codexOfficialEnabled:false }) === 'legacy-bridge'", () => {
    expect(getActiveCodexImplementation({ codexOfficialEnabled: false })).toBe('legacy-bridge');
  });

  it("createCodexDriver({}) returns the legacy driver and NEVER constructs the official driver", () => {
    const driver = createCodexDriver({});
    expect(driver).toBeInstanceOf(LegacyBridgeDriver);
    expect(driver.implementation).toBe('legacy-bridge');
    expect(officialDriverCtor).not.toHaveBeenCalled();
  });

  it("createCodexDriver({ codexOfficialEnabled:false }) is legacy + official ctor 0 calls", () => {
    const driver = createCodexDriver({ codexOfficialEnabled: false });
    expect(driver.implementation).toBe('legacy-bridge');
    expect(officialDriverCtor).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// (b) Kimi availability OFF -> non-kimi dispatch never calls kimiExecutor.run
// ---------------------------------------------------------------------------

describe('SPEC-011 §0.1/§13: Kimi OFF never enters the kimi dispatch branch', () => {
  it("executeAgent for a NON-kimi runtime does NOT call kimiExecutor.run", async () => {
    mockResolveAgentQueryConfig.mockResolvedValue({
      runtime: 'cloud',
      model: 'claude-sonnet-4-6',
      systemPrompt: 'sp',
    });
    await executeAgent(fakeRequest());
    expect(cloudRun).toHaveBeenCalledTimes(1);
    expect(kimiRun).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// (c) Frozen HTTP preset: kimi-* ids still resolve to lion-sdk (G-06)
// ---------------------------------------------------------------------------

describe('SPEC-011 §6.5 G-06: kimi-* model ids stay on lion-sdk (frozen HTTP preset)', () => {
  it("inferRuntimeFromModel('kimi-k2.7-code') === 'lion-sdk'", () => {
    expect(__internal.inferRuntimeFromModel('kimi-k2.7-code')).toBe('lion-sdk');
  });

  it("inferRuntimeFromModel('kimi-for-coding') === 'lion-sdk'", () => {
    expect(__internal.inferRuntimeFromModel('kimi-for-coding')).toBe('lion-sdk');
  });

  it("kimi-* ids are NOT rerouted to kimi-sdk by inference (explicit selection only)", () => {
    expect(__internal.inferRuntimeFromModel('kimi-k2.7-code')).not.toBe('kimi-sdk');
    expect(__internal.inferRuntimeFromModel('kimi-for-coding')).not.toBe('kimi-sdk');
  });
});
