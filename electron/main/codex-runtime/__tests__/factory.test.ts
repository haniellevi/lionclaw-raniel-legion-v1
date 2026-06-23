/**
 * SPEC-011 S7 - codex-runtime factory tests.
 *
 * Asserts the feature-flag selection: default (flag off/absent) => 'legacy-bridge'; flag on with
 * no driver => 'official-app-server'; explicit 'official-sdk-ts' honored; createCodexDriver returns
 * a LegacyBridgeDriver by default. After S8 the 'official-app-server' branch resolves the real
 * OfficialAppServerDriver (the S7 stub is filled); only the unimplemented 'official-sdk-ts' branch
 * still THROWS CodexOfficialNotImplementedError. codex-bridge is mocked so no native deps load
 * (GROUND-TRUTH §8 ABI note).
 */

import { describe, it, expect, vi } from 'vitest';

// ---- Mock logger + codex-bridge so NO native deps (better-sqlite3/node-pty) load ----
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../codex-bridge', () => ({
  createCodexSession: vi.fn(),
  isCodexAvailable: vi.fn().mockResolvedValue({ installed: false, version: null, authenticated: false }),
  resetCodexPool: vi.fn(),
  resolveCodexBinary: vi.fn().mockResolvedValue(null),
  CodexUnavailableError: class extends Error {},
  CodexAuthError: class extends Error {},
}));
vi.mock('../../app-version', () => ({ getAppVersion: () => '9.9.9' }));

// ---- Imports after mocks ----
import {
  getActiveCodexImplementation,
  createCodexDriver,
  CodexOfficialNotImplementedError,
} from '../factory';
import { LegacyBridgeDriver } from '../legacy-bridge-driver';
import { OfficialAppServerDriver } from '../official-app-server-driver';

describe('getActiveCodexImplementation', () => {
  it('(a) empty settings => legacy-bridge', () => {
    expect(getActiveCodexImplementation({})).toBe('legacy-bridge');
  });

  it('(b) codexOfficialEnabled:false => legacy-bridge', () => {
    expect(getActiveCodexImplementation({ codexOfficialEnabled: false })).toBe('legacy-bridge');
  });

  it('(c) codexOfficialEnabled:undefined => legacy-bridge', () => {
    expect(getActiveCodexImplementation({ codexOfficialEnabled: undefined })).toBe('legacy-bridge');
  });

  it('(d) codexOfficialEnabled:true with no driver => official-app-server', () => {
    expect(getActiveCodexImplementation({ codexOfficialEnabled: true })).toBe('official-app-server');
  });

  it('(e) codexOfficialEnabled:true + driver official-sdk-ts => official-sdk-ts', () => {
    expect(
      getActiveCodexImplementation({
        codexOfficialEnabled: true,
        codexOfficialDriver: 'official-sdk-ts',
      }),
    ).toBe('official-sdk-ts');
  });

  it('codexOfficialEnabled:true + unknown driver string => official-app-server', () => {
    expect(
      getActiveCodexImplementation({
        codexOfficialEnabled: true,
        codexOfficialDriver: 'something-else',
      }),
    ).toBe('official-app-server');
  });
});

describe('createCodexDriver', () => {
  it('(f) empty settings => LegacyBridgeDriver instance with implementation legacy-bridge', () => {
    const driver = createCodexDriver({});
    expect(driver).toBeInstanceOf(LegacyBridgeDriver);
    expect(driver.implementation).toBe('legacy-bridge');
  });

  it('(g) codexOfficialEnabled:true => resolves the real OfficialAppServerDriver (S8 filled the stub)', () => {
    const driver = createCodexDriver({ codexOfficialEnabled: true });
    expect(driver).toBeInstanceOf(OfficialAppServerDriver);
    expect(driver.implementation).toBe('official-app-server');
  });

  it('codexOfficialEnabled:true + official-sdk-ts => throws CodexOfficialNotImplementedError', () => {
    expect(() =>
      createCodexDriver({ codexOfficialEnabled: true, codexOfficialDriver: 'official-sdk-ts' }),
    ).toThrow(CodexOfficialNotImplementedError);
  });
});
