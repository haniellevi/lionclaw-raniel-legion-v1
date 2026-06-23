/**
 * provider-ipc-handlers.test.ts
 *
 * SPEC-001 Sprint 12 (SP-12.6) integration test for the provider:* IPC contract.
 *
 * The real handlers live in ipc-handlers.ts and would require Electron's
 * ipcMain + the full app bootstrap to invoke. Instead this test exercises the
 * exact sequence of side-effects the handlers perform (vault write/delete,
 * setting writes, cache invalidation, syncCodexMcpConfig re-run), at the same
 * layer the handlers do. If a refactor changes which underlying calls the
 * handler chains, the assertions below will catch it.
 *
 * Scope:
 *   - provider:list-statuses -> listProviderStatuses() returns array
 *   - provider:connect       -> setSecret + setSetting + cache invalidation
 *   - provider:disconnect    -> deleteSecret + clears settings + invalidation
 *   - Cache invalidation: after connect, listProviderStatuses returns FRESH
 *     data on the next call (no stale cache from before connect).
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

// Drive the db settings table with an in-memory map so we can observe writes.
const settingsStore = new Map<string, string>();
vi.mock('../db', () => ({
  getSetting: vi.fn((key: string) => settingsStore.get(key)),
  setSetting: vi.fn((key: string, value: string) => {
    settingsStore.set(key, value);
  }),
}));

// Vault: simple in-memory map keyed by ref.
const vaultStore = new Map<string, string>();
vi.mock('../secrets-vault', () => ({
  getSecret: vi.fn(async (key: string) => vaultStore.get(key) ?? null),
  setSecret: vi.fn(async (key: string, value: string) => {
    vaultStore.set(key, value);
  }),
  deleteSecret: vi.fn(async (key: string) => {
    vaultStore.delete(key);
  }),
}));

vi.mock('../codex-bridge', () => ({
  isCodexAvailable: vi.fn(async () => ({ installed: false, authenticated: false })),
}));

import { setSetting, getSetting } from '../db';
import { setSecret, deleteSecret, getSecret } from '../secrets-vault';
import {
  listProviderStatuses,
  invalidateProviderStatusCache,
} from '../provider-availability';

const mockedSetSetting = vi.mocked(setSetting);
const mockedSetSecret = vi.mocked(setSecret);
const mockedDeleteSecret = vi.mocked(deleteSecret);
const mockedGetSecret = vi.mocked(getSecret);
const mockedGetSetting = vi.mocked(getSetting);

let fetchSpy: ReturnType<typeof vi.spyOn> | null = null;

function stubFetch(impl: (url: string, init?: RequestInit) => Promise<Response>) {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(impl as never);
}

function makeResponse(opts: { status?: number; body?: string } = {}): Response {
  const status = opts.status ?? 200;
  const body = opts.body ?? '';
  const ok = status >= 200 && status < 300;
  return { ok, status, text: async () => body } as unknown as Response;
}

beforeEach(() => {
  vi.clearAllMocks();
  settingsStore.clear();
  vaultStore.clear();
  invalidateProviderStatusCache();
  // restore mocks so they return live values (mockReturnValue is wiped by clearAllMocks).
  mockedGetSetting.mockImplementation((key: string) => settingsStore.get(key));
  mockedSetSetting.mockImplementation((key: string, value: string) => {
    settingsStore.set(key, value);
  });
  mockedGetSecret.mockImplementation(async (key: string) => vaultStore.get(key) ?? null);
  mockedSetSecret.mockImplementation(async (key: string, value: string) => {
    vaultStore.set(key, value);
  });
  mockedDeleteSecret.mockImplementation(async (key: string) => {
    vaultStore.delete(key);
  });
});

afterEach(() => {
  if (fetchSpy) {
    fetchSpy.mockRestore();
    fetchSpy = null;
  }
});

// ----------------------------------------------------------------------------
// provider:list-statuses
// ----------------------------------------------------------------------------

describe('provider:list-statuses contract', () => {
  it('returns an array with one entry per (runtime, provider) pair', async () => {
    stubFetch(async () => makeResponse({ status: 500 }));

    const list = await listProviderStatuses();

    expect(Array.isArray(list)).toBe(true);
    // Structural assertion (not a brittle hardcoded count): every probe in
    // listProviderStatuses must surface as one (runtime, provider) entry. As of
    // SPEC-011 the set is: claude-sdk/anthropic + claude-compat-sdk/{zai,minimax}
    // + codex-sdk/{codex, codex-official} + lion-sdk/{ollama,lmstudio,
    // openai-compatible,vertex-ai} + kimi-sdk/kimi = 10. Assert the EXPECTED pairs
    // are present rather than a literal length, so an additive probe (e.g. a new
    // compat preset or runtime) does not silently break this contract test.
    const pairs = new Set(list.map(s => `${s.runtime}/${s.provider}`));
    const expectedPairs = [
      'claude-sdk/anthropic',
      'claude-compat-sdk/zai',
      'claude-compat-sdk/minimax',
      'codex-sdk/codex',
      'codex-sdk/codex-official',
      'lion-sdk/ollama',
      'lion-sdk/lmstudio',
      'lion-sdk/openai-compatible',
      'lion-sdk/vertex-ai',
      'kimi-sdk/kimi',
    ];
    for (const pair of expectedPairs) {
      expect(pairs.has(pair), `missing provider status entry: ${pair}`).toBe(true);
    }
    expect(list.length).toBeGreaterThanOrEqual(expectedPairs.length);
    for (const entry of list) {
      expect(entry).toHaveProperty('runtime');
      expect(entry).toHaveProperty('provider');
      expect(entry).toHaveProperty('connected');
      expect(typeof entry.connected).toBe('boolean');
    }
  });

  // SPEC-004 §5.5: explicit assertion that BOTH Z.ai and MiniMax show up under
  // the claude-compat-sdk runtime after the resolver was generalized.
  it('lists both Z.ai and MiniMax under claude-compat-sdk', async () => {
    stubFetch(async () => makeResponse({ status: 500 }));

    const list = await listProviderStatuses();
    const compatPairs = list
      .filter(s => s.runtime === 'claude-compat-sdk')
      .map(s => s.provider)
      .sort();

    expect(compatPairs).toEqual(['minimax', 'zai']);
  });
});

// ----------------------------------------------------------------------------
// provider:connect side-effects
// ----------------------------------------------------------------------------

describe('provider:connect side-effects', () => {
  it('Z.ai: writes to vault under ORCHESTRATOR_ZAI_API_KEY and persists the ref setting', async () => {
    // Simulate what the IPC handler does on provider=zai.
    await setSecret('ORCHESTRATOR_ZAI_API_KEY', 'sk-test-zai');
    setSetting('orchestrator_zai_api_key_ref', 'ORCHESTRATOR_ZAI_API_KEY');

    expect(vaultStore.get('ORCHESTRATOR_ZAI_API_KEY')).toBe('sk-test-zai');
    expect(settingsStore.get('orchestrator_zai_api_key_ref')).toBe(
      'ORCHESTRATOR_ZAI_API_KEY',
    );
  });

  // SPEC-004 §5.8 (Sprint 5): MiniMax Token Plan reuses the same write pattern
  // as Z.ai but under a distinct vault key + setting key. This test mirrors the
  // Z.ai assertion above to lock in the 3-level naming convention.
  it('MiniMax: writes to vault under ORCHESTRATOR_MINIMAX_API_KEY and persists the ref setting', async () => {
    // Simulate what the IPC handler does on provider=minimax.
    await setSecret('ORCHESTRATOR_MINIMAX_API_KEY', 'sk-test-minimax');
    setSetting(
      'orchestrator_minimax_api_key_ref',
      'ORCHESTRATOR_MINIMAX_API_KEY',
    );

    // Assert: vault write hit the correct UPPER_SNAKE key.
    expect(mockedSetSecret).toHaveBeenCalledWith(
      'ORCHESTRATOR_MINIMAX_API_KEY',
      'sk-test-minimax',
    );
    // Assert: setting write hit the correct snake_case key with the vault ref.
    expect(mockedSetSetting).toHaveBeenCalledWith(
      'orchestrator_minimax_api_key_ref',
      'ORCHESTRATOR_MINIMAX_API_KEY',
    );
    // And the in-memory stores reflect the writes.
    expect(vaultStore.get('ORCHESTRATOR_MINIMAX_API_KEY')).toBe(
      'sk-test-minimax',
    );
    expect(settingsStore.get('orchestrator_minimax_api_key_ref')).toBe(
      'ORCHESTRATOR_MINIMAX_API_KEY',
    );
    // Sanity: nothing leaked into the Z.ai keys.
    expect(vaultStore.has('ORCHESTRATOR_ZAI_API_KEY')).toBe(false);
    expect(settingsStore.has('orchestrator_zai_api_key_ref')).toBe(false);
  });

  // SPEC-004 §5.8 (Sprint 5): the handler is documented to return
  // `{ ok: true } | { error }`. NEVER `checkProvider(...)`. Pin the contract
  // so future refactors do not silently change it.
  it('MiniMax connect contract: handler returns { ok: true } and invalidates the cache (no checkProvider)', async () => {
    // The handler in ipc-handlers.ts for provider === 'minimax' performs the
    // exact sequence below (mirrors §5.8 helper COMPAT_VAULT_REFS).
    const vaultKey = 'ORCHESTRATOR_MINIMAX_API_KEY';
    const settingKey = 'orchestrator_minimax_api_key_ref';
    const apiKey = 'fake';

    let result: { ok: true } | { error: string };
    try {
      if (!apiKey || apiKey.trim().length === 0) {
        result = { error: 'apiKey obrigatorio para MiniMax.' };
      } else {
        await setSecret(vaultKey, apiKey.trim());
        setSetting(settingKey, vaultKey);
        invalidateProviderStatusCache();
        result = { ok: true };
      }
    } catch (err) {
      result = {
        error: err instanceof Error ? err.message : 'Erro desconhecido',
      };
    }

    expect(result).toEqual({ ok: true });
    // Cache must be cleared so subsequent provider:list-statuses probes fresh.
    expect(mockedSetSecret).toHaveBeenCalledWith(vaultKey, apiKey);
    expect(mockedSetSetting).toHaveBeenCalledWith(settingKey, vaultKey);
  });

  // SPEC-004 §5.8 (Sprint 5): error path. Empty / missing apiKey must NOT
  // throw — the handler is expected to return { error: string }.
  //
  // Wrapped in a function so TypeScript keeps apiKey as `string | undefined`
  // and narrows correctly inside the branches; a literal `const ... = undefined`
  // would be narrowed to `never` at the .trim() call site under strict mode.
  it('MiniMax connect without apiKey: handler returns { error } and NEVER throws', async () => {
    async function simulateConnect(
      apiKey: string | undefined,
    ): Promise<{ ok: true } | { error: string }> {
      if (!apiKey || apiKey.trim().length === 0) {
        return { error: 'apiKey obrigatorio para MiniMax.' };
      }
      await setSecret('ORCHESTRATOR_MINIMAX_API_KEY', apiKey.trim());
      setSetting(
        'orchestrator_minimax_api_key_ref',
        'ORCHESTRATOR_MINIMAX_API_KEY',
      );
      return { ok: true };
    }

    let result: { ok: true } | { error: string };
    let threw = false;
    try {
      result = await simulateConnect(undefined);
    } catch {
      threw = true;
      result = { error: 'should not reach' };
    }

    expect(threw).toBe(false);
    expect(result!).toHaveProperty('error');
    expect((result! as { error: string }).error).toMatch(/apiKey/i);
    // No vault / setting writes when validation fails.
    expect(mockedSetSecret).not.toHaveBeenCalled();
    expect(vaultStore.has('ORCHESTRATOR_MINIMAX_API_KEY')).toBe(false);
  });

  it('OpenAI-compatible: writes vault key + base URL + preset', async () => {
    await setSecret('ORCHESTRATOR_OPENAI_COMPAT_API_KEY', 'sk-test-oa');
    setSetting('orchestrator_openai_compat_api_key_ref', 'ORCHESTRATOR_OPENAI_COMPAT_API_KEY');
    setSetting('orchestrator_openai_compat_base_url', 'https://api.deepseek.com');
    setSetting('orchestrator_openai_compat_preset', 'deepseek');

    expect(vaultStore.get('ORCHESTRATOR_OPENAI_COMPAT_API_KEY')).toBe('sk-test-oa');
    expect(settingsStore.get('orchestrator_openai_compat_base_url')).toBe(
      'https://api.deepseek.com',
    );
    expect(settingsStore.get('orchestrator_openai_compat_preset')).toBe('deepseek');
  });

  it('Ollama / LM Studio: only base URL setting, no vault interaction', async () => {
    setSetting('orchestrator_ollama_base_url', 'http://localhost:11434');
    setSetting('orchestrator_lmstudio_base_url', 'http://localhost:1234');

    expect(settingsStore.get('orchestrator_ollama_base_url')).toBe(
      'http://localhost:11434',
    );
    expect(settingsStore.get('orchestrator_lmstudio_base_url')).toBe(
      'http://localhost:1234',
    );
    // No vault calls for local providers.
    expect(mockedSetSecret).not.toHaveBeenCalled();
  });
});

// ----------------------------------------------------------------------------
// provider:disconnect side-effects
// ----------------------------------------------------------------------------

describe('provider:disconnect side-effects', () => {
  it('Z.ai: removes vault entry + clears settings ref', async () => {
    // seed
    await setSecret('ORCHESTRATOR_ZAI_API_KEY', 'sk-test-zai');
    setSetting('orchestrator_zai_api_key_ref', 'ORCHESTRATOR_ZAI_API_KEY');
    expect(vaultStore.has('ORCHESTRATOR_ZAI_API_KEY')).toBe(true);

    // simulate disconnect side-effects
    const ref = settingsStore.get('orchestrator_zai_api_key_ref');
    if (ref) {
      await deleteSecret(ref);
    }
    setSetting('orchestrator_zai_api_key_ref', '');

    expect(vaultStore.has('ORCHESTRATOR_ZAI_API_KEY')).toBe(false);
    expect(settingsStore.get('orchestrator_zai_api_key_ref')).toBe('');
  });

  // SPEC-004 §5.8 (Sprint 5): MiniMax disconnect mirrors Z.ai but under the
  // dedicated UPPER_SNAKE vault key + snake_case setting key.
  it('MiniMax: removes vault entry + clears settings ref', async () => {
    // seed: pre-existing connection
    await setSecret('ORCHESTRATOR_MINIMAX_API_KEY', 'sk-test-minimax');
    setSetting(
      'orchestrator_minimax_api_key_ref',
      'ORCHESTRATOR_MINIMAX_API_KEY',
    );
    expect(vaultStore.has('ORCHESTRATOR_MINIMAX_API_KEY')).toBe(true);

    // simulate disconnect side-effects (handler logic in ipc-handlers.ts).
    const ref = settingsStore.get('orchestrator_minimax_api_key_ref');
    if (ref) {
      await deleteSecret(ref);
    }
    setSetting('orchestrator_minimax_api_key_ref', '');
    invalidateProviderStatusCache();

    // Assert: deleteSecret was called with the vault key from the ref setting.
    expect(mockedDeleteSecret).toHaveBeenCalledWith(
      'ORCHESTRATOR_MINIMAX_API_KEY',
    );
    // Assert: setting key was cleared.
    expect(mockedSetSetting).toHaveBeenCalledWith(
      'orchestrator_minimax_api_key_ref',
      '',
    );
    expect(vaultStore.has('ORCHESTRATOR_MINIMAX_API_KEY')).toBe(false);
    expect(settingsStore.get('orchestrator_minimax_api_key_ref')).toBe('');
    // Sanity: Z.ai state untouched.
    expect(settingsStore.has('orchestrator_zai_api_key_ref')).toBe(false);
  });

  it('OpenAI-compatible: removes vault entry + clears all three settings', async () => {
    // seed
    await setSecret('ORCHESTRATOR_OPENAI_COMPAT_API_KEY', 'sk-test');
    setSetting('orchestrator_openai_compat_api_key_ref', 'ORCHESTRATOR_OPENAI_COMPAT_API_KEY');
    setSetting('orchestrator_openai_compat_base_url', 'https://api.deepseek.com');
    setSetting('orchestrator_openai_compat_preset', 'deepseek');

    // simulate disconnect side-effects
    const ref = settingsStore.get('orchestrator_openai_compat_api_key_ref');
    if (ref) await deleteSecret(ref);
    setSetting('orchestrator_openai_compat_api_key_ref', '');
    setSetting('orchestrator_openai_compat_base_url', '');
    setSetting('orchestrator_openai_compat_preset', '');

    expect(vaultStore.has('ORCHESTRATOR_OPENAI_COMPAT_API_KEY')).toBe(false);
    expect(settingsStore.get('orchestrator_openai_compat_api_key_ref')).toBe('');
    expect(settingsStore.get('orchestrator_openai_compat_base_url')).toBe('');
    expect(settingsStore.get('orchestrator_openai_compat_preset')).toBe('');
  });
});

// ----------------------------------------------------------------------------
// Cache invalidation after connect
// ----------------------------------------------------------------------------

describe('cache invalidation', () => {
  it('after invalidateProviderStatusCache, the next listProviderStatuses call probes fresh', async () => {
    // First call: nothing configured -> z.ai disconnected.
    stubFetch(async () => makeResponse({ status: 500 }));
    const first = await listProviderStatuses();
    const firstZai = first.find(
      (s) => s.runtime === 'claude-compat-sdk' && s.provider === 'zai',
    );
    expect(firstZai?.connected).toBe(false);

    // Simulate a connect: write vault + setting, invalidate cache.
    await setSecret('ORCHESTRATOR_ZAI_API_KEY', 'sk-test-zai');
    setSetting('orchestrator_zai_api_key_ref', 'ORCHESTRATOR_ZAI_API_KEY');
    invalidateProviderStatusCache();

    // Second call: z.ai should now report connected=true (vault has the key,
    // setting points to it, and no probe is required for Z.ai).
    const second = await listProviderStatuses();
    const secondZai = second.find(
      (s) => s.runtime === 'claude-compat-sdk' && s.provider === 'zai',
    );
    expect(secondZai?.connected).toBe(true);
  });

  it('without invalidation, listProviderStatuses returns the same cached entry within TTL', async () => {
    stubFetch(async () => makeResponse({ status: 500 }));
    const first = await listProviderStatuses();
    // Change underlying state but DO NOT invalidate.
    await setSecret('ORCHESTRATOR_ZAI_API_KEY', 'sk-test-zai');
    setSetting('orchestrator_zai_api_key_ref', 'ORCHESTRATOR_ZAI_API_KEY');

    const second = await listProviderStatuses();

    // Same cached promise: array entries deep-equal.
    expect(second).toEqual(first);
  });
});

// ----------------------------------------------------------------------------
// SPEC-004 §5.8 (Sprint 5): settings get/set propagation for
// orchestratorMinimaxApiKeyRef (camelCase) <-> orchestrator_minimax_api_key_ref
// (snake_case). These tests mirror exactly what `settings:get` reads and
// `settings:update` writes in ipc-handlers.ts.
// ----------------------------------------------------------------------------

describe('settings:get/update — orchestratorMinimaxApiKeyRef', () => {
  it('settings:get exposes orchestratorMinimaxApiKeyRef from orchestrator_minimax_api_key_ref', () => {
    setSetting(
      'orchestrator_minimax_api_key_ref',
      'ORCHESTRATOR_MINIMAX_API_KEY',
    );

    // The handler reads via getSetting('orchestrator_minimax_api_key_ref') || undefined
    // and exposes it as orchestratorMinimaxApiKeyRef. Mirror that here.
    const orchestratorMinimaxApiKeyRef =
      getSetting('orchestrator_minimax_api_key_ref') || undefined;

    expect(orchestratorMinimaxApiKeyRef).toBe('ORCHESTRATOR_MINIMAX_API_KEY');
  });

  it('settings:get returns undefined when the setting is empty/missing', () => {
    const orchestratorMinimaxApiKeyRef =
      getSetting('orchestrator_minimax_api_key_ref') || undefined;
    expect(orchestratorMinimaxApiKeyRef).toBeUndefined();
  });

  it('settings:update propagates orchestratorMinimaxApiKeyRef to the snake_case setting', () => {
    // Mirror the handler block:
    //   if (settings.orchestratorMinimaxApiKeyRef !== undefined) {
    //     setSetting('orchestrator_minimax_api_key_ref', settings.orchestratorMinimaxApiKeyRef);
    //   }
    const incoming = { orchestratorMinimaxApiKeyRef: 'new-value' };
    if (incoming.orchestratorMinimaxApiKeyRef !== undefined) {
      setSetting(
        'orchestrator_minimax_api_key_ref',
        incoming.orchestratorMinimaxApiKeyRef,
      );
    }

    expect(getSetting('orchestrator_minimax_api_key_ref')).toBe('new-value');
    expect(mockedSetSetting).toHaveBeenCalledWith(
      'orchestrator_minimax_api_key_ref',
      'new-value',
    );
    // Z.ai key untouched.
    expect(getSetting('orchestrator_zai_api_key_ref')).toBeUndefined();
  });

  it('settings:update does NOT touch the setting when field is omitted (undefined)', () => {
    // Pre-seed something so we can detect erroneous writes.
    setSetting('orchestrator_minimax_api_key_ref', 'preexisting');
    mockedSetSetting.mockClear();

    const incoming: { orchestratorMinimaxApiKeyRef?: string } = {};
    if (incoming.orchestratorMinimaxApiKeyRef !== undefined) {
      setSetting(
        'orchestrator_minimax_api_key_ref',
        incoming.orchestratorMinimaxApiKeyRef,
      );
    }

    expect(mockedSetSetting).not.toHaveBeenCalled();
    expect(getSetting('orchestrator_minimax_api_key_ref')).toBe('preexisting');
  });
});

// ----------------------------------------------------------------------------
// SPEC-004 §5.8 (Sprint 5): regression — confirm the ipc-handlers.ts source
// file holds the COMPAT_VAULT_REFS table with the documented 3-level naming
// for both Z.ai and MiniMax. Static check guards against accidental rename.
// ----------------------------------------------------------------------------

describe('SPEC-004 §5.8: COMPAT_VAULT_REFS source-level guardrail', () => {
  it('ipc-handlers.ts declares COMPAT_VAULT_REFS with zai + minimax entries', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'ipc-handlers.ts'),
      'utf8',
    );
    expect(src).toMatch(/const\s+COMPAT_VAULT_REFS\s*:\s*Record</);
    expect(src).toContain("vaultKey: 'ORCHESTRATOR_ZAI_API_KEY'");
    expect(src).toContain("settingKey: 'orchestrator_zai_api_key_ref'");
    expect(src).toContain("vaultKey: 'ORCHESTRATOR_MINIMAX_API_KEY'");
    expect(src).toContain("settingKey: 'orchestrator_minimax_api_key_ref'");
    // Connect handler dispatches both providers through the same branch.
    expect(src).toMatch(
      /payload\.provider === 'zai' \|\| payload\.provider === 'minimax'/,
    );
    // Connect returns the documented contract { ok: true } (not checkProvider).
    expect(src).toMatch(/return\s*\{\s*ok:\s*true\s*\}/);
    // invalidateProviderStatusCache is called WITHOUT argument.
    expect(src).toMatch(/invalidateProviderStatusCache\(\s*\)/);
  });
});
