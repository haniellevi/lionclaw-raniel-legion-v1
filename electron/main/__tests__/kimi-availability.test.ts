/**
 * kimi-availability.test.ts
 *
 * SPEC-011 §6.7 (binary resolver + Windows G-01), §7 (auth modes), §12.
 *
 * Resolver precedence (setting > which > Windows npm fallback), Windows `.cmd`
 * shell rule, and authMode detection (subscription / none). Kimi is FULL
 * SUBSCRIPTION: there is no api-key fallback.
 *
 * Non-native: db / which / fs / SDK are all mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import os from 'os';
import path from 'path';

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  which: vi.fn(),
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  spawn: vi.fn(),
  isLoggedIn: vi.fn(),
}));
const getSettingMock = mocks.getSetting;
const whichMock = mocks.which;
const existsSyncMock = mocks.existsSync;
const readFileSyncMock = mocks.readFileSync;
const spawnMock = mocks.spawn;
const isLoggedInMock = mocks.isLoggedIn;

vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../db', () => ({ getSetting: mocks.getSetting }));

vi.mock('which', () => ({ default: mocks.which }));

vi.mock('fs', () => ({
  default: {
    existsSync: (p: string) => mocks.existsSync(p),
    readFileSync: (p: string, enc?: unknown) => mocks.readFileSync(p, enc),
  },
  existsSync: (p: string) => mocks.existsSync(p),
  readFileSync: (p: string, enc?: unknown) => mocks.readFileSync(p, enc),
}));

vi.mock('child_process', () => ({ spawn: (...args: unknown[]) => mocks.spawn(...args) }));

vi.mock('@moonshot-ai/kimi-agent-sdk', () => ({ isLoggedIn: () => mocks.isLoggedIn() }));

import {
  resolveKimiBinary,
  isKimiAvailable,
  KimiUnavailableError,
} from '../agent-runtime/kimi-availability';

function fakeVersionProc(out: string) {
  const handlers: Record<string, (arg?: unknown) => void> = {};
  return {
    stdout: { on: (_e: string, cb: (b: Buffer) => void) => cb(Buffer.from(out)) },
    on: (event: string, cb: (arg?: unknown) => void) => {
      handlers[event] = cb;
      if (event === 'close') setTimeout(() => cb(), 0);
    },
    kill: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getSettingMock.mockReturnValue(undefined);
  existsSyncMock.mockReturnValue(false);
  readFileSyncMock.mockImplementation((p: string) => {
    throw new Error(`unexpected readFileSync: ${p}`);
  });
  whichMock.mockRejectedValue(new Error('not found'));
  isLoggedInMock.mockReturnValue(false);
  spawnMock.mockReturnValue(fakeVersionProc('kimi 0.1.8'));
});

describe('KimiUnavailableError', () => {
  it('is a named Error subclass', () => {
    const e = new KimiUnavailableError('boom');
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('KimiUnavailableError');
    expect(e.message).toBe('boom');
  });
});

describe('resolveKimiBinary precedence (SPEC-011 §6.7 G-01)', () => {
  it('1) explicit setting path wins when it exists on disk', async () => {
    getSettingMock.mockReturnValue('/opt/custom/kimi');
    existsSyncMock.mockImplementation((p: string) => p === '/opt/custom/kimi');

    expect(await resolveKimiBinary()).toBe('/opt/custom/kimi');
    expect(whichMock).not.toHaveBeenCalled();
  });

  it('2) falls back to which(kimi) when no setting', async () => {
    getSettingMock.mockReturnValue(undefined);
    whichMock.mockResolvedValue('/usr/local/bin/kimi');

    expect(await resolveKimiBinary()).toBe('/usr/local/bin/kimi');
  });

  it('ignores a setting path that does not exist on disk and uses which', async () => {
    getSettingMock.mockReturnValue('/gone/kimi');
    existsSyncMock.mockReturnValue(false);
    whichMock.mockResolvedValue('/usr/local/bin/kimi');

    expect(await resolveKimiBinary()).toBe('/usr/local/bin/kimi');
  });

  it('returns null when nothing resolves (non-Windows)', async () => {
    whichMock.mockRejectedValue(new Error('not found'));
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      expect(await resolveKimiBinary()).toBeNull();
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true });
    }
  });

  it('3) Windows npm fallback probes %APPDATA%\\npm\\kimi.cmd', async () => {
    const original = process.platform;
    const originalAppData = process.env['APPDATA'];
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    process.env['APPDATA'] = 'C:\\Users\\me\\AppData\\Roaming';
    whichMock.mockRejectedValue(new Error('not found'));
    existsSyncMock.mockImplementation((p: string) => p.endsWith('kimi.cmd'));

    try {
      const result = await resolveKimiBinary();
      expect(result).not.toBeNull();
      expect(result?.endsWith('kimi.cmd')).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true });
      if (originalAppData === undefined) delete process.env['APPDATA'];
      else process.env['APPDATA'] = originalAppData;
    }
  });
});

describe('isKimiAvailable authMode (SPEC-011 §7)', () => {
  it('logged in => subscription, installed true', async () => {
    whichMock.mockResolvedValue('/usr/local/bin/kimi');
    isLoggedInMock.mockReturnValue(true);

    const res = await isKimiAvailable();
    expect(res.installed).toBe(true);
    expect(res.authenticated).toBe(true);
    expect(res.authMode).toBe('subscription');
  });

  it('not logged in => none (no api-key fallback)', async () => {
    whichMock.mockResolvedValue('/usr/local/bin/kimi');
    isLoggedInMock.mockReturnValue(false);

    const res = await isKimiAvailable();
    expect(res.authenticated).toBe(false);
    expect(res.authMode).toBe('none');
  });

  it('installed:false when resolver returns null (no bundled bin)', async () => {
    whichMock.mockRejectedValue(new Error('not found'));
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      const res = await isKimiAvailable();
      expect(res.installed).toBe(false);
      expect(res.version).toBeNull();
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true });
    }
  });

  it('reports a best-effort version when the binary resolves', async () => {
    whichMock.mockResolvedValue('/usr/local/bin/kimi');
    isLoggedInMock.mockReturnValue(true);
    spawnMock.mockReturnValue(fakeVersionProc('kimi 0.1.8'));

    const res = await isKimiAvailable();
    expect(res.version).toBe('kimi 0.1.8');
  });
});

describe('version probe Windows .cmd shell rule (SPEC-011 §6.7)', () => {
  it('uses shell:true when the binary path ends with .cmd on win32', async () => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    getSettingMock.mockReturnValue('C:\\Users\\me\\AppData\\Roaming\\npm\\kimi.cmd');
    existsSyncMock.mockReturnValue(true);
    isLoggedInMock.mockReturnValue(true);
    spawnMock.mockReturnValue(fakeVersionProc('kimi 0.1.8'));

    try {
      await isKimiAvailable();
      const spawnOpts = spawnMock.mock.calls[0][2] as { shell: boolean };
      expect(spawnOpts.shell).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true });
    }
  });
});

/**
 * ITEM 2 (S6): when the optional `@moonshot-ai/kimi-agent-sdk` package is absent,
 * `detectKimiLogin` must NOT report a logged-in user as unauthenticated. The SDK
 * `isLoggedIn` throwing inside the try lands in the catch, which falls back to the
 * pure config.toml scan (`detectKimiLoginFromConfig`).
 *
 * `os`/`path` are NOT mocked, so the config path resolves against the REAL home;
 * we key `existsSync`/`readFileSync` by that same joined path (no hardcoded
 * literals). `existsSync` must report the resolved config present because BOTH
 * `resolveKimiHome` and `detectKimiLoginFromConfig` gate on it.
 */
describe('detectKimiLogin config.toml fallback when SDK throws (ITEM 2 / S6)', () => {
  // Real home: matches what `resolveKimiHome` / `detectKimiLoginFromConfig` join.
  const kimiCodeConfig = path.join(os.homedir(), '.kimi-code', 'config.toml');

  // Force the SDK probe to throw so the catch fallback runs (simulates the package
  // being absent from node_modules). The `await import` succeeds against the mocked
  // module; calling `isLoggedIn` then throws and lands in the catch.
  function makeSdkThrow(): void {
    isLoggedInMock.mockImplementation(() => {
      throw new Error('Cannot find module @moonshot-ai/kimi-agent-sdk');
    });
  }

  // Report only the resolved kimi-code config.toml as present, and resolve the
  // binary so the snapshot is installed:true (auth signal is what we assert).
  function wireConfigPresent(content: string): void {
    whichMock.mockResolvedValue('/usr/local/bin/kimi');
    existsSyncMock.mockImplementation((p: string) => p === kimiCodeConfig);
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === kimiCodeConfig) return content;
      throw new Error(`unexpected readFileSync: ${p}`);
    });
  }

  it('case 1: SDK throws + provider section with api_key => authenticated true', async () => {
    makeSdkThrow();
    wireConfigPresent(
      [
        '[providers."managed:kimi-code"]',
        'base_url = "https://api.moonshot.cn"',
        'api_key = "sk-secret-value"',
        '',
        '[models.kimi]',
        'context = 200000',
        '',
      ].join('\n'),
    );

    const res = await isKimiAvailable();
    expect(res.installed).toBe(true);
    expect(res.authenticated).toBe(true);
    expect(res.authMode).toBe('subscription');
  });

  it('case 2: SDK throws + no provider / empty api_key / no oauth => authenticated false (no false positive)', async () => {
    makeSdkThrow();
    wireConfigPresent(
      [
        '[providers."managed:kimi-code"]',
        'base_url = "https://api.moonshot.cn"',
        'api_key = ""',
        '',
        '[models.kimi]',
        // api_key leaked outside the provider block must NOT count.
        'api_key = "leaked-but-wrong-section"',
        'context = 200000',
        '',
      ].join('\n'),
    );

    const res = await isKimiAvailable();
    expect(res.installed).toBe(true);
    expect(res.authenticated).toBe(false);
    expect(res.authMode).toBe('none');
  });

  it('case 3: SDK throws + oauth-only (no api_key) => authenticated true', async () => {
    makeSdkThrow();
    wireConfigPresent(
      [
        '[providers."managed:kimi-code"]',
        'base_url = "https://api.moonshot.cn"',
        '',
        '[providers."managed:kimi-code".oauth]',
        'access_token = "tok-123"',
        'refresh_token = "ref-456"',
        '',
        '[models.kimi]',
        'context = 200000',
        '',
      ].join('\n'),
    );

    const res = await isKimiAvailable();
    expect(res.installed).toBe(true);
    expect(res.authenticated).toBe(true);
    expect(res.authMode).toBe('subscription');
  });
});
