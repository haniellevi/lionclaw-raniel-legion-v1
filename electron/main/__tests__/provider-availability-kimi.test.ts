/**
 * provider-availability-kimi.test.ts
 *
 * SPEC-011 unit tests for the kimi-sdk availability surface (real probe).
 *
 * checkKimiSdk() now routes through the real isKimiAvailable() (binary
 * resolution + isLoggedIn subscription detection), mirroring checkCodexOfficial().
 * Kimi is FULL SUBSCRIPTION: there is no api-key fallback. These tests mock
 * agent-runtime/kimi-availability and assert the real connected/reason/models
 * behavior across the not-installed, not-authenticated, and subscription paths,
 * plus that no existing probe was dropped from listProviderStatuses.
 *
 * Mocking style mirrors provider-availability.test.ts: db.getSetting,
 * secrets-vault.getSecret, codex-bridge.isCodexAvailable, and the logger are
 * mocked so the test never touches the keychain, the codex binary, the SQLite
 * settings table, or the network.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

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

vi.mock('../codex-bridge', () => ({
  isCodexAvailable: vi.fn(),
}));

vi.mock('../agent-runtime/kimi-availability', () => ({
  isKimiAvailable: vi.fn(),
}));

import { getSetting } from '../db';
import { getSecret } from '../secrets-vault';
import { isCodexAvailable } from '../codex-bridge';
import { isKimiAvailable } from '../agent-runtime/kimi-availability';
import {
  checkProvider,
  listProviderStatuses,
  invalidateProviderStatusCache,
} from '../provider-availability';

const mockedGetSetting = vi.mocked(getSetting);
const mockedGetSecret = vi.mocked(getSecret);
const mockedIsCodexAvailable = vi.mocked(isCodexAvailable);
const mockedIsKimiAvailable = vi.mocked(isKimiAvailable);

let fetchSpy: ReturnType<typeof vi.spyOn> | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  // No settings configured: every probe short-circuits to connected:false
  // without touching the network.
  mockedGetSetting.mockImplementation(() => undefined);
  mockedGetSecret.mockResolvedValue(null);
  mockedIsCodexAvailable.mockResolvedValue({
    installed: false,
    version: null,
    authenticated: false,
  });
  // Default: kimi binary missing -> not connected. Individual tests override.
  mockedIsKimiAvailable.mockResolvedValue({
    installed: false,
    version: null,
    authenticated: false,
    authMode: 'none',
  });
  invalidateProviderStatusCache();
  // Defensive: nothing should hit the network, but stub fetch to fail loudly.
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async () => {
    throw new Error('network not expected in this test');
  }) as never);
});

afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = null;
  invalidateProviderStatusCache();
});

describe('SPEC-011: kimi-sdk availability surface (real probe)', () => {
  // T-P1a (binary not installed -> not connected)
  it('T-P1a: checkProvider(kimi-sdk, kimi) reports not-connected when the binary is missing', async () => {
    mockedIsKimiAvailable.mockResolvedValue({
      installed: false,
      version: null,
      authenticated: false,
      authMode: 'none',
    });
    const status = await checkProvider('kimi-sdk', 'kimi');
    expect(status.runtime).toBe('kimi-sdk');
    expect(status.provider).toBe('kimi');
    expect(status.connected).toBe(false);
    expect(status.reason).toMatch(/nao encontrado/i);
    expect(status.models).toBeUndefined();
  });

  // T-P1b (installed but unauthenticated -> not connected)
  it('T-P1b: reports not-connected when installed but no auth', async () => {
    mockedIsKimiAvailable.mockResolvedValue({
      installed: true,
      version: '1.2.3',
      authenticated: false,
      authMode: 'none',
    });
    const status = await checkProvider('kimi-sdk', 'kimi');
    expect(status.connected).toBe(false);
    expect(status.reason).toMatch(/nao autenticado/i);
  });

  // T-P1c (subscription login -> connected with models)
  it('T-P1c: reports connected with the model catalog under subscription login', async () => {
    mockedIsKimiAvailable.mockResolvedValue({
      installed: true,
      version: '1.2.3',
      authenticated: true,
      authMode: 'subscription',
    });
    const status = await checkProvider('kimi-sdk', 'kimi');
    expect(status.connected).toBe(true);
    expect(status.reason).toBeUndefined();
    expect(status.models?.length).toBeGreaterThan(0);
    expect(status.models?.map(m => m.id)).toContain('kimi-code/kimi-for-coding');
  });

  // T-P1d removed: the api-key fallback auth mode was deleted entirely (Kimi is
  // FULL SUBSCRIPTION). The "installed but no subscription login" case is the
  // not-connected path already covered by T-P1b (authMode 'none').

  // T-P2 (probe list inclusion + no existing probe dropped)
  it('T-P2: listProviderStatuses includes exactly one kimi-sdk entry and drops no existing probe', async () => {
    const statuses = await listProviderStatuses();
    const kimiEntries = statuses.filter(s => s.runtime === 'kimi-sdk');
    expect(kimiEntries).toHaveLength(1);
    expect(kimiEntries[0]?.provider).toBe('kimi');

    // The pre-existing probes (claude-sdk + the two compat presets + the four
    // lion-sdk providers) are still present. Assert claude-sdk stays first
    // (the spread ordering the implementation depends on) and the previously
    // covered runtimes are all present.
    expect(statuses[0]?.runtime).toBe('claude-sdk');
    const runtimes = statuses.map(s => s.runtime);
    expect(runtimes).toContain('claude-sdk');
    expect(runtimes).toContain('claude-compat-sdk');
    expect(runtimes).toContain('codex-sdk');
    expect(runtimes).toContain('lion-sdk');
    expect(runtimes).toContain('kimi-sdk');
    // The lion-sdk providers (4) are all still probed.
    const lionProviders = statuses
      .filter(s => s.runtime === 'lion-sdk')
      .map(s => s.provider)
      .sort();
    expect(lionProviders).toEqual(
      ['lmstudio', 'ollama', 'openai-compatible', 'vertex-ai'].sort(),
    );
  });
});
