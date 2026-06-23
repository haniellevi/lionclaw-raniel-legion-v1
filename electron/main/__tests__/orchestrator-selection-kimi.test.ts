/**
 * orchestrator-selection-kimi.test.ts
 *
 * SPEC-011 S2 unit tests for the new 'kimi-sdk' OrchestratorRuntime value.
 *
 * Covers the four never-guarded selection switches plus the end-to-end
 * resolver, and asserts the REGRESSION invariant (G-06): existing kimi-* model
 * ids still resolve to lion-sdk (the frozen HTTP preset) byte-identical.
 *
 * Mocking style mirrors orchestrator-selection.test.ts: db.getSetting and
 * secrets-vault.getSecret are mocked so the test never touches the filesystem
 * or the keychain, and the logger is mocked because secrets-vault wires pino at
 * import time.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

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

vi.mock('../db', () => ({
  getSetting: vi.fn(),
}));

vi.mock('../secrets-vault', () => ({
  getSecret: vi.fn(),
}));

import { getSetting } from '../db';
import { getSecret } from '../secrets-vault';
import {
  resolveOrchestratorSelection,
  __internal,
} from '../orchestrator-selection';

const mockedGetSetting = vi.mocked(getSetting);
const mockedGetSecret = vi.mocked(getSecret);

function setSettings(map: Record<string, string | undefined>) {
  mockedGetSetting.mockImplementation((key: string) => map[key]);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedGetSecret.mockResolvedValue(null);
});

describe('SPEC-011 S2: kimi-sdk orchestrator runtime', () => {
  // T-R1 (REGRESSION, byte-identical): existing kimi-* ids stay on lion-sdk.
  // S8: the namespaced subscription id is the curated/sent-to-CLI id now; it
  // still INFERS to lion-sdk (no kimi- prefix branch, catch-all residual).
  it('T-R1: existing kimi-* ids still resolve to lion-sdk (frozen HTTP preset)', () => {
    expect(__internal.inferRuntimeFromModel('kimi-k2.7-code')).toBe('lion-sdk');
    expect(__internal.inferRuntimeFromModel('kimi-code/kimi-for-coding')).toBe('lion-sdk');
    expect(__internal.isModelInRuntime('kimi-k2.7-code', 'lion-sdk')).toBe(true);
  });

  // T-R2 (explicit-only): inference never routes a curated id to kimi-sdk.
  it('T-R2: kimi-sdk is reachable only by explicit selection, never by inference', () => {
    expect(__internal.inferRuntimeFromModel('kimi-code/kimi-for-coding')).not.toBe('kimi-sdk');
    // The only way to land on kimi-sdk membership is the explicit check.
    expect(__internal.isModelInRuntime('kimi-code/kimi-for-coding', 'kimi-sdk')).toBe(true);
  });

  // T-R3 (membership): curated Kimi id belongs to kimi-sdk and to no other
  // curated runtime, and the lion-sdk residual excludes it.
  it('T-R3: kimi-code/kimi-for-coding membership is exclusive to kimi-sdk', () => {
    expect(__internal.isModelInRuntime('kimi-code/kimi-for-coding', 'kimi-sdk')).toBe(true);
    expect(__internal.isModelInRuntime('kimi-code/kimi-for-coding', 'claude-sdk')).toBe(false);
    expect(__internal.isModelInRuntime('kimi-code/kimi-for-coding', 'codex-sdk')).toBe(false);
    expect(__internal.isModelInRuntime('kimi-code/kimi-for-coding', 'claude-compat-sdk')).toBe(false);
    // The inKimi exclusion term keeps the curated id out of the lion-sdk residual.
    expect(__internal.isModelInRuntime('kimi-code/kimi-for-coding', 'lion-sdk')).toBe(false);
  });

  // T-R4 (defaults): provider + model defaults for kimi-sdk.
  it('T-R4: defaultProviderForRuntime/defaultModelForRuntime for kimi-sdk', () => {
    expect(__internal.defaultProviderForRuntime('kimi-sdk')).toBe('kimi');
    expect(__internal.defaultModelForRuntime('kimi-sdk')).toBe('kimi-code/kimi-for-coding');
  });

  // T-R5 (resolver end-to-end, explicit settings): kimi-sdk resolves without
  // going through the claude-compat / lion-sdk credential blocks.
  it('T-R5: resolveOrchestratorSelection returns kimi-sdk from explicit settings', async () => {
    setSettings({
      orchestrator_runtime: 'kimi-sdk',
      orchestrator_provider: 'kimi',
      orchestrator_model: 'kimi-code/kimi-for-coding',
    });
    const selection = await resolveOrchestratorSelection({ surface: 'main-chat' });
    expect(selection).toEqual({
      runtime: 'kimi-sdk',
      provider: 'kimi',
      model: 'kimi-code/kimi-for-coding',
      source: 'settings',
    });
    // It must not have tried to read a vault secret (no credential block runs).
    expect(mockedGetSecret).not.toHaveBeenCalled();
  });
});
