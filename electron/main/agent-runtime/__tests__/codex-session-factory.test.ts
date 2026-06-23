/**
 * SPEC-011 S9 - codex-session-factory tests (resolveCodexSessionForRun).
 *
 * The SINGLE per-surface selection point. With codex-bridge + the S7 factory + official-config all
 * MOCKED (so NO native better-sqlite3/node-pty loads, GROUND-TRUTH §8 ABI note), assert:
 *  (a) flag OFF byte-identical: createCodexSession called ONCE with the exact bridgeOptions, driver
 *      never constructed;
 *  (b) flag ON official: createCodexDriver constructed + adapter returned, createCodexSession never;
 *  (c) never-mix: one call returns ONE session from ONE path;
 *  (d) sync close adapter (both branches): close() returns undefined, not a thenable;
 *  (e) fallback: official create throws + fallbackToBridge true => bridge fallback once + structured
 *      log; fallbackToBridge false => rethrows;
 *  (f) profile per surface: pipeline/chat/one-shot pass the right mcpProfile to the driver run;
 *  (j) one-shot sandbox-parity fallback: bridge fallback receives sandbox:'read-only', no swallow.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CodexBridgeOptions } from '../../codex-bridge';
import type {
  CodexOfficialConfig,
  CodexSelectableSurface,
} from '../../codex-runtime/official-config';

// ---- Mockable state ----
let officialConfig: CodexOfficialConfig;
let surfaceOfficial: (surface: CodexSelectableSurface, cfg?: CodexOfficialConfig) => boolean;

// vi.hoisted: these are referenced inside the hoisted vi.mock factories below, so they must be
// created BEFORE those factories run (vitest hoists vi.mock above all imports/consts).
const {
  createCodexSessionMock,
  createRunMock,
  toLegacyCodexSessionMock,
  createCodexDriverMock,
  warnLog,
} = vi.hoisted(() => ({
  createCodexSessionMock: vi.fn(),
  createRunMock: vi.fn(),
  toLegacyCodexSessionMock: vi.fn(),
  createCodexDriverMock: vi.fn(),
  warnLog: vi.fn(),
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

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: warnLog, error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../codex-bridge', () => ({
  createCodexSession: (opts: CodexBridgeOptions) => createCodexSessionMock(opts),
}));
vi.mock('../../codex-runtime/factory', () => ({
  createCodexDriver: (settings: unknown) => createCodexDriverMock(settings),
}));
vi.mock('../../codex-runtime/official-config', () => ({
  readCodexOfficialConfig: () => officialConfig,
  isSurfaceOfficial: (surface: CodexSelectableSurface, cfg?: CodexOfficialConfig) =>
    surfaceOfficial(surface, cfg),
  toFactorySettings: (cfg?: CodexOfficialConfig) => ({
    codexOfficialEnabled: (cfg ?? officialConfig).enabled,
    codexOfficialDriver: (cfg ?? officialConfig).driver,
  }),
}));

import { resolveCodexSessionForRun } from '../codex-session-factory';

const SYNC_ADAPTER = () => ({
  threadId: 'official-thread',
  send: vi.fn(),
  reply: vi.fn(),
  close: (): void => undefined, // SYNC void
});

beforeEach(() => {
  vi.clearAllMocks();
  officialConfig = makeConfig();
  // default: legacy unless a test flips a surface on
  surfaceOfficial = (_surface, cfg) => (cfg ?? officialConfig).enabled === true
    && ((cfg ?? officialConfig).surfaces.size === 0
      || (cfg ?? officialConfig).surfaces.has(_surface));
  const handle = { key: { runId: 'r1' }, implementation: 'official-app-server' };
  createRunMock.mockResolvedValue(handle);
  toLegacyCodexSessionMock.mockImplementation(() => SYNC_ADAPTER());
  createCodexDriverMock.mockReturnValue({
    implementation: 'official-app-server',
    createRun: createRunMock,
    toLegacyCodexSession: toLegacyCodexSessionMock,
  });
  const bridgeSession = { threadId: 'bridge-thread', send: vi.fn(), reply: vi.fn(), close: vi.fn() };
  createCodexSessionMock.mockResolvedValue(bridgeSession);
});

const PIPELINE_OPTS: CodexBridgeOptions = {
  model: 'gpt-5.5',
  cwd: '/repo',
  systemPrompt: 'sp',
  approvalPolicy: 'never',
  sandbox: 'workspace-write',
  reasoningEffort: 'high',
  timeoutMs: 7_200_000,
  projectId: 'proj-1',
};

describe('resolveCodexSessionForRun - flag OFF byte-identical (a)', () => {
  it('flag off => createCodexSession called ONCE with the exact bridgeOptions; driver never built', async () => {
    officialConfig = makeConfig({ enabled: false });
    const res = await resolveCodexSessionForRun({
      surface: 'pipeline',
      mcpProfile: 'pipeline',
      bridgeOptions: PIPELINE_OPTS,
    });
    expect(createCodexSessionMock).toHaveBeenCalledTimes(1);
    expect(createCodexSessionMock).toHaveBeenCalledWith(PIPELINE_OPTS);
    expect(createCodexDriverMock).not.toHaveBeenCalled();
    expect(res.threadId).toBe('bridge-thread');
  });
});

describe('resolveCodexSessionForRun - flag ON official (b)', () => {
  it('surface enabled => createCodexDriver + adapter; createCodexSession never called', async () => {
    officialConfig = makeConfig({ enabled: true });
    const res = await resolveCodexSessionForRun({
      surface: 'pipeline',
      mcpProfile: 'pipeline',
      bridgeOptions: PIPELINE_OPTS,
    });
    expect(createCodexDriverMock).toHaveBeenCalledTimes(1);
    expect(createRunMock).toHaveBeenCalledTimes(1);
    expect(toLegacyCodexSessionMock).toHaveBeenCalledTimes(1);
    expect(createCodexSessionMock).not.toHaveBeenCalled();
    expect(res.threadId).toBe('official-thread');
  });
});

describe('resolveCodexSessionForRun - never mix (c)', () => {
  it('a single call resolves a single session from ONE path (legacy)', async () => {
    officialConfig = makeConfig({ enabled: false });
    await resolveCodexSessionForRun({
      surface: 'chat',
      mcpProfile: 'chat',
      bridgeOptions: { ...PIPELINE_OPTS, ownerKind: 'chat', ownerId: 's1' },
    });
    expect(createCodexSessionMock).toHaveBeenCalledTimes(1);
    expect(createRunMock).not.toHaveBeenCalled();
  });

  it('a single call resolves a single session from ONE path (official)', async () => {
    officialConfig = makeConfig({ enabled: true });
    await resolveCodexSessionForRun({
      surface: 'chat',
      mcpProfile: 'chat',
      bridgeOptions: { ...PIPELINE_OPTS, ownerKind: 'chat', ownerId: 's1' },
    });
    expect(createRunMock).toHaveBeenCalledTimes(1);
    expect(createCodexSessionMock).not.toHaveBeenCalled();
  });
});

describe('resolveCodexSessionForRun - sync close adapter (d)', () => {
  it('legacy branch close() returns undefined, not a thenable', async () => {
    officialConfig = makeConfig({ enabled: false });
    const res = await resolveCodexSessionForRun({
      surface: 'pipeline',
      mcpProfile: 'pipeline',
      bridgeOptions: PIPELINE_OPTS,
    });
    const ret = res.close() as unknown;
    expect(ret).toBeUndefined();
    expect((ret as { then?: unknown })?.then).toBeUndefined();
  });

  it('official branch close() returns undefined, not a thenable', async () => {
    officialConfig = makeConfig({ enabled: true });
    const res = await resolveCodexSessionForRun({
      surface: 'pipeline',
      mcpProfile: 'pipeline',
      bridgeOptions: PIPELINE_OPTS,
    });
    const ret = res.close() as unknown;
    expect(ret).toBeUndefined();
    expect(typeof (ret as { then?: () => void } | undefined)?.then).not.toBe('function');
  });
});

describe('resolveCodexSessionForRun - fallback (e) + sandbox parity (j)', () => {
  it('official create throws + fallbackToBridge:true => bridge fallback once + structured log', async () => {
    officialConfig = makeConfig({ enabled: true, fallbackToBridge: true });
    createRunMock.mockRejectedValueOnce(new Error('app-server spawn failed'));
    const res = await resolveCodexSessionForRun({
      surface: 'pipeline',
      mcpProfile: 'pipeline',
      bridgeOptions: PIPELINE_OPTS,
    });
    // fell back to the bridge ONCE
    expect(createCodexSessionMock).toHaveBeenCalledTimes(1);
    expect(res.threadId).toBe('bridge-thread');
    // structured log: implementation_original + implementation_used + reason
    expect(warnLog).toHaveBeenCalledTimes(1);
    const [payload] = warnLog.mock.calls[0];
    expect(payload).toMatchObject({
      surface: 'pipeline',
      implementation_original: 'official-app-server',
      implementation_used: 'legacy-bridge',
    });
    expect(payload.reason).toContain('app-server spawn failed');
  });

  it('official create throws + fallbackToBridge:false => rethrows, no bridge fallback', async () => {
    officialConfig = makeConfig({ enabled: true, fallbackToBridge: false });
    const authErr = new Error('unauthorized');
    createRunMock.mockRejectedValueOnce(authErr);
    await expect(
      resolveCodexSessionForRun({
        surface: 'pipeline',
        mcpProfile: 'pipeline',
        bridgeOptions: PIPELINE_OPTS,
      }),
    ).rejects.toThrow('unauthorized');
    expect(createCodexSessionMock).not.toHaveBeenCalled();
  });

  it('(j) one-shot fallback preserves sandbox:read-only verbatim into the bridge call', async () => {
    officialConfig = makeConfig({ enabled: true, fallbackToBridge: true });
    createRunMock.mockRejectedValueOnce(new Error('one-shot official failure'));
    const oneShotOpts: CodexBridgeOptions = {
      model: 'gpt-5.5',
      cwd: '/bg',
      systemPrompt: 'min',
      approvalPolicy: 'never',
      sandbox: 'read-only',
      reasoningEffort: 'low',
      ownerKind: 'chat',
      ownerId: 'lionclaw-compaction',
    };
    await resolveCodexSessionForRun({
      surface: 'one-shot',
      mcpProfile: 'one-shot',
      bridgeOptions: oneShotOpts,
    });
    expect(createCodexSessionMock).toHaveBeenCalledTimes(1);
    const [calledWith] = createCodexSessionMock.mock.calls[0];
    expect(calledWith.sandbox).toBe('read-only');
    // owner fields survive into the fallback bridge call too (read-only containment + protection).
    expect(calledWith.ownerKind).toBe('chat');
    expect(calledWith.ownerId).toBe('lionclaw-compaction');
  });
});

describe('resolveCodexSessionForRun - profile per surface (f)', () => {
  it('pipeline / chat / one-shot pass the right mcpProfile into the driver run key', async () => {
    officialConfig = makeConfig({ enabled: true });
    for (const profile of ['pipeline', 'chat', 'one-shot'] as const) {
      createRunMock.mockClear();
      await resolveCodexSessionForRun({
        surface: profile,
        mcpProfile: profile,
        bridgeOptions: PIPELINE_OPTS,
      });
      const [runOpts] = createRunMock.mock.calls[0];
      expect(runOpts.key.mcpProfile).toBe(profile);
    }
  });

  it('agent-scoped surface maps to the codex-agents-mcp lifecycle surface with agent-scoped profile', async () => {
    officialConfig = makeConfig({ enabled: true });
    await resolveCodexSessionForRun({
      surface: 'agent-scoped',
      mcpProfile: 'agent-scoped',
      bridgeOptions: PIPELINE_OPTS, // no ownerKind => pipeline default in the key
    });
    const [runOpts] = createRunMock.mock.calls[0];
    expect(runOpts.key.mcpProfile).toBe('agent-scoped');
    expect(runOpts.key.surface).toBe('codex-agents-mcp');
    expect(runOpts.key.ownerKind).toBe('pipeline');
  });
});
