/**
 * SPEC-011 S7 - Codex official settings round-trip + flag-off byte-identical gate.
 *
 * Mocks db (getSetting/setSetting), electron (ipcMain.handle capture), and every engine the
 * settings IPC imports, so NO native deps (better-sqlite3/node-pty) load (GROUND-TRUTH §8).
 *
 * Asserts:
 *  (a) settings:get returns the 5 codexOfficial* fields with documented defaults when the
 *      underlying keys are absent (enabled=false, fallbackToBridge=true, canaryPercent=0,
 *      driver='official-app-server', surfaces='');
 *  (b) round-trip: settings:update { codexOfficialEnabled:true, codexOfficialCanaryPercent:25 }
 *      calls setSetting('codex_official_enabled','true') and ('codex_official_canary_percent','25');
 *  (c) BYTE-IDENTICAL: with NO codex_official_* keys set, every PRE-EXISTING settings:get field is
 *      identical to a baseline (the new fields are purely additive).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- In-memory settings store the mocked db reads/writes ----
// vi.hoisted so these are available inside the (hoisted) vi.mock factories below.
const { store, getSetting, setSetting } = vi.hoisted(() => {
  const s = new Map<string, string>();
  return {
    store: s,
    getSetting: vi.fn((key: string): string | undefined => s.get(key)),
    setSetting: vi.fn((key: string, value: string): void => {
      s.set(key, value);
    }),
  };
});

// ---- Mocks (no native deps) ----
vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../db', () => ({
  getSetting,
  setSetting,
  getAuthRow: vi.fn(() => null),
  getDreamingTurnInterval: vi.fn(() => 20),
}));
vi.mock('../voice-engine', () => ({ DEFAULT_ELEVENLABS_VOICE_ID: 'default-voice' }));
vi.mock('../cartesia-engine', () => ({
  DEFAULT_CARTESIA_MODEL: 'sonic',
  DEFAULT_CARTESIA_SPEED: 1.0,
  DEFAULT_CARTESIA_VOICE_ID: 'cartesia-voice',
  DEFAULT_CARTESIA_LANGUAGE: 'pt',
}));
vi.mock('./_shared/chat-compaction', () => ({
  compactActiveChatSession: vi.fn().mockResolvedValue({ reason: 'noop' }),
}));
vi.mock('../agent-sync', () => ({ syncAgentsToOrchestrator: vi.fn() }));
vi.mock('../seed-agents', () => ({ listSeedAgentIds: vi.fn(() => []) }));

// The rollback hook the settings:update handler lazily imports on a true -> false flip. Mocked so
// no native deps load; the test asserts WHEN the real handler invokes it (MAJOR fix - the rollback
// is wired into the REAL production path, not a mock-only tautology).
const { rollbackOfficialCodexSurfaces } = vi.hoisted(() => ({
  rollbackOfficialCodexSurfaces: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../agent-runtime/codex-session-factory', () => ({
  rollbackOfficialCodexSurfaces,
}));
vi.mock('../../../src/constants/transcription-models', () => ({
  DEFAULT_VOICE_TRANSCRIPTION_MODEL: 'whisper-1',
  isVoiceTranscriptionModel: vi.fn(() => true),
}));

// ---- electron ipcMain.handle capture ----
const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
  },
}));

// ---- Import after mocks ----
import { registerSettingsHandlers } from '../ipc/settings';
import type { AppSettings } from '../../../src/types';

function register(): void {
  registerSettingsHandlers({
    getMainWindow: () => null,
    getHarnessEngine: () => null,
  } as never);
}

async function callGet(): Promise<AppSettings> {
  const fn = handlers.get('settings:get');
  if (!fn) throw new Error('settings:get not registered');
  return (await fn()) as AppSettings;
}

async function callUpdate(patch: Partial<AppSettings>): Promise<void> {
  const fn = handlers.get('settings:update');
  if (!fn) throw new Error('settings:update not registered');
  await fn({} as never, patch);
}

describe('codex official settings', () => {
  beforeEach(() => {
    store.clear();
    handlers.clear();
    vi.clearAllMocks();
    register();
  });

  it('(a) settings:get returns codexOfficial* defaults when keys are absent', async () => {
    const s = await callGet();
    expect(s.codexOfficialEnabled).toBe(false);
    expect(s.codexOfficialDriver).toBe('official-app-server');
    expect(s.codexOfficialSurfaces).toBe('');
    expect(s.codexOfficialFallbackToBridge).toBe(true);
    expect(s.codexOfficialCanaryPercent).toBe(0);
  });

  it('settings:get reflects stored codexOfficial* values', async () => {
    store.set('codex_official_enabled', 'true');
    store.set('codex_official_driver', 'official-sdk-ts');
    store.set('codex_official_surfaces', 'chat,pipeline');
    store.set('codex_official_fallback_to_bridge', 'false');
    store.set('codex_official_canary_percent', '25');
    const s = await callGet();
    expect(s.codexOfficialEnabled).toBe(true);
    expect(s.codexOfficialDriver).toBe('official-sdk-ts');
    expect(s.codexOfficialSurfaces).toBe('chat,pipeline');
    expect(s.codexOfficialFallbackToBridge).toBe(false);
    expect(s.codexOfficialCanaryPercent).toBe(25);
  });

  it('(b) round-trip: settings:update writes the expected setSetting keys', async () => {
    await callUpdate({ codexOfficialEnabled: true, codexOfficialCanaryPercent: 25 });
    expect(setSetting).toHaveBeenCalledWith('codex_official_enabled', 'true');
    expect(setSetting).toHaveBeenCalledWith('codex_official_canary_percent', '25');

    // The written values are then read back consistently.
    const s = await callGet();
    expect(s.codexOfficialEnabled).toBe(true);
    expect(s.codexOfficialCanaryPercent).toBe(25);
  });

  it('settings:update writes driver/surfaces/fallback flags', async () => {
    await callUpdate({
      codexOfficialDriver: 'official-sdk-ts',
      codexOfficialSurfaces: 'chat',
      codexOfficialFallbackToBridge: false,
    });
    expect(setSetting).toHaveBeenCalledWith('codex_official_driver', 'official-sdk-ts');
    expect(setSetting).toHaveBeenCalledWith('codex_official_surfaces', 'chat');
    expect(setSetting).toHaveBeenCalledWith('codex_official_fallback_to_bridge', 'false');
  });

  it('settings:update does NOT touch codex_official_* keys when fields are absent', async () => {
    await callUpdate({ defaultModel: 'claude-sonnet-4-6' });
    const codexWrites = setSetting.mock.calls.filter((c) =>
      String(c[0]).startsWith('codex_official_'),
    );
    expect(codexWrites).toHaveLength(0);
  });

  it('(c) byte-identical: every pre-existing field is unchanged vs a baseline with no codex keys', async () => {
    const s = await callGet();
    const { codexOfficialEnabled, codexOfficialDriver, codexOfficialSurfaces, codexOfficialFallbackToBridge, codexOfficialCanaryPercent, ...preExisting } = s;

    // Baseline of the pre-existing fields (matches the documented defaults for an empty store).
    const expectedPreExisting: AppSettings = {
      defaultModel: 'claude-sonnet-4-6',
      orchestratorRuntime: 'claude-sdk',
      orchestratorProvider: 'anthropic',
      orchestratorModel: 'claude-opus-4-7',
      orchestratorEffort: 'high',
      orchestratorOllamaBaseUrl: undefined,
      orchestratorLmStudioBaseUrl: undefined,
      orchestratorOpenAiCompatPreset: undefined,
      orchestratorOpenAiCompatBaseUrl: undefined,
      orchestratorOpenAiCompatApiKeyRef: undefined,
      orchestratorZaiApiKeyRef: undefined,
      orchestratorMinimaxApiKeyRef: undefined,
      orchestratorVertexApiKeyRef: undefined,
      orchestratorVertexLocation: undefined,
      orchestratorVertexProjectId: undefined,
      orchestratorVertexAuthMode: undefined,
      orchestratorCompactionRuntime: undefined,
      orchestratorCompactionProvider: undefined,
      orchestratorCompactionModel: undefined,
      orchestratorContextWindowTokens: undefined,
      orchestratorCompactionThresholdPercent: 70,
      orchestratorSetupCompleted: false,
      language: 'pt-BR',
      sessionTimeoutMinutes: 60,
      compactionSchedule: '0 23 * * *',
      maxWorkingMemoryTokens: 2000,
      rawMessageRetentionDays: 7,
      maxSessionTokens: 200000,
      voiceResponseEnabled: false,
      voiceId: 'default-voice',
      voiceLiveProvider: 'elevenlabs',
      cartesiaVoiceId: 'cartesia-voice',
      cartesiaVoiceLanguage: 'pt',
      cartesiaModel: 'sonic',
      cartesiaSpeed: 1.0,
      voiceTranscriptionModel: 'whisper-1',
      ollamaEnabled: false,
      ollamaBaseUrl: 'http://localhost:11434',
      ollamaEmbeddingModel: 'nomic-embed-text',
      ollamaCompactionModel: '',
      mgraphMode: false,
      dreamingTurnBasedEnabled: false,
      dreamingTurnBasedInterval: 20,
      dreamingTurnBasedModel: '',
    };
    const { codexOfficialEnabled: _a, codexOfficialDriver: _b, codexOfficialSurfaces: _c, codexOfficialFallbackToBridge: _d, codexOfficialCanaryPercent: _e, ...expectedBase } = expectedPreExisting;

    expect(preExisting).toEqual(expectedBase);

    // And the new fields are present (additive), proving they did not displace anything.
    expect(codexOfficialEnabled).toBe(false);
    expect(codexOfficialDriver).toBe('official-app-server');
    expect(codexOfficialSurfaces).toBe('');
    expect(codexOfficialFallbackToBridge).toBe(true);
    expect(codexOfficialCanaryPercent).toBe(0);
  });

  // ---- Rollback hook wired into the REAL settings:update path (MAJOR fix) ----

  it('true -> false flip calls the rollback hook (close active official runs by scope)', async () => {
    store.set('codex_official_enabled', 'true'); // currently ON
    await callUpdate({ codexOfficialEnabled: false }); // flip OFF
    expect(setSetting).toHaveBeenCalledWith('codex_official_enabled', 'false');
    expect(rollbackOfficialCodexSurfaces).toHaveBeenCalledTimes(1);
    expect(rollbackOfficialCodexSurfaces).toHaveBeenCalledWith('codex-official-disabled');
  });

  it('false -> true flip does NOT call the rollback hook (only a disable rolls back)', async () => {
    store.set('codex_official_enabled', 'false'); // currently OFF
    await callUpdate({ codexOfficialEnabled: true }); // flip ON
    expect(setSetting).toHaveBeenCalledWith('codex_official_enabled', 'true');
    expect(rollbackOfficialCodexSurfaces).not.toHaveBeenCalled();
  });

  it('false -> false (no real flip) does NOT call the rollback hook', async () => {
    store.set('codex_official_enabled', 'false');
    await callUpdate({ codexOfficialEnabled: false });
    expect(rollbackOfficialCodexSurfaces).not.toHaveBeenCalled();
  });

  it('updating an unrelated field while OFF does NOT call the rollback hook', async () => {
    await callUpdate({ defaultModel: 'claude-sonnet-4-6' });
    expect(rollbackOfficialCodexSurfaces).not.toHaveBeenCalled();
  });
});
