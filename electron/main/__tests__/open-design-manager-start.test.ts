import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

/**
 * Tests for `manager.start()` (Sprint 1 + Sprint 3, SPEC L1050-1052, L1090).
 *
 *  - R-NO-ENV negative: ignora `process.env.OPEN_DESIGN_ROOT`.
 *  - env filtering: remove prefixos OD_/OPEN_DESIGN_/NEXT_ e injeta OD_DATA_DIR global.
 *  - readiness web timeout: daemon OK + web `/` falhando -> error 'web UI timeout'.
 *  - Sprint 3: injeta `OD_EMBED_HOST=lionclaw` no env do spawn (SPEC L951, L1090).
 */

vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const APPROOT = '/tmp/lc-test-approot';
const USERDATA = '/tmp/lc-test-userdata';
const VENDOR_ROOT = `${APPROOT}/vendor/open-design`;

vi.mock('electron', () => ({
  app: {
    getAppPath: () => APPROOT,
    getPath: () => USERDATA,
  },
  BrowserWindow: class { static getAllWindows() { return []; } },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}));

// child_process: spawn used by pnpm-runner; execFile used by pnpm probe.
type ProbeCallback = (err: Error | null, stdout: string) => void;
const mockExecFile = vi.fn();
const mockSpawn = vi.fn();
const mockExec = vi.fn((_cmd: string, _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
  cb(null, '', '');
});
vi.mock('child_process', () => ({
  exec: (...args: unknown[]) => mockExec(...args),
  execFile: (...args: unknown[]) => mockExecFile(...args),
  spawn: (...args: unknown[]) => mockSpawn(...args),
  execFileSync: vi.fn(),
}));

// DB stubs
const mockGetHarnessProject = vi.fn();
const mockUpdateHarnessProject = vi.fn();
vi.mock('../db', () => ({
  getHarnessProject: (...args: unknown[]) => mockGetHarnessProject(...args),
  updateHarnessProject: (...args: unknown[]) => mockUpdateHarnessProject(...args),
}));

// fs.mkdirSync / WriteStream no-ops
import fs from 'fs';

// fetch global mock
const mockFetch = vi.fn();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).fetch = mockFetch;

function makeFakeProcess(): EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; exitCode: number | null; kill: (s?: string) => boolean } {
  const proc = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; exitCode: number | null; kill: (s?: string) => boolean };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  // pipe is called by manager; minimal stub
  (proc.stdout as unknown as { pipe: (target: unknown) => void }).pipe = () => undefined;
  (proc.stderr as unknown as { pipe: (target: unknown) => void }).pipe = () => undefined;
  proc.exitCode = null;
  proc.kill = () => true;
  return proc;
}

describe('open-design/manager.start (Sprint 1)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    // Default ENOENT for pnpm probe — corepack succeeds
    mockExecFile.mockImplementation((bin: string, _args: string[], _opts: unknown, cb: ProbeCallback) => {
      if (bin === 'pnpm') cb(new Error('ENOENT'), '');
      else cb(null, '10.33.2\n');
    });
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined as never);
    vi.spyOn(fs, 'createWriteStream').mockImplementation(() => ({
      end: vi.fn(),
      on: vi.fn(),
    } as never));

    const { resetPnpmCache } = await import('../open-design/pnpm-runner');
    resetPnpmCache();
    const { resetPathsCache } = await import('../open-design/paths');
    resetPathsCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('R-NO-ENV: ignores process.env.OPEN_DESIGN_ROOT, spawns with cwd=vendor (SPEC L1050)', async () => {
    process.env['OPEN_DESIGN_ROOT'] = '/tmp/should-be-ignored';
    try {
      mockGetHarnessProject.mockReturnValue({
        id: 'p',
        config: { openDesign: { enabled: true, runId: 'r1', runDir: '/tmp/rundir' } },
      });
      mockUpdateHarnessProject.mockReturnValue({ id: 'p' });

      // daemon health passes, web readiness passes
      mockFetch.mockResolvedValue({ ok: true, status: 200 });

      const proc = makeFakeProcess();
      mockSpawn.mockReturnValue(proc);

      const { start } = await import('../open-design/manager');
      void start('p');

      // Give microtasks a chance to run, then check spawn options
      await new Promise((r) => setTimeout(r, 0));
      expect(mockSpawn).toHaveBeenCalled();
      const [, , opts] = mockSpawn.mock.calls[0] as [string, string[], { cwd: string; env: Record<string, string> }];
      expect(opts.cwd).toBe(VENDOR_ROOT);
      expect(opts.cwd).not.toBe('/tmp/should-be-ignored');
    } finally {
      delete process.env['OPEN_DESIGN_ROOT'];
    }
  });

  it('filters OD_/OPEN_DESIGN_/NEXT_ envs and injects OD_DATA_DIR (SPEC L1051)', async () => {
    process.env['OD_SIDECAR_BASE'] = 'http://leaky';
    process.env['NEXT_PORT'] = '9999';
    process.env['OPEN_DESIGN_FOO'] = 'leaky';
    process.env['PATH'] = process.env['PATH'] ?? '/usr/bin';
    try {
      mockGetHarnessProject.mockReturnValue({
        id: 'p',
        config: { openDesign: { enabled: true, runId: 'r1', runDir: '/tmp/rundir' } },
      });
      mockUpdateHarnessProject.mockReturnValue({ id: 'p' });
      mockFetch.mockResolvedValue({ ok: true, status: 200 });
      const proc = makeFakeProcess();
      mockSpawn.mockReturnValue(proc);

      const { start } = await import('../open-design/manager');
      void start('p');
      await new Promise((r) => setTimeout(r, 0));

      const [, , opts] = mockSpawn.mock.calls[0] as [string, string[], { env: Record<string, string> }];
      expect(opts.env).not.toHaveProperty('OD_SIDECAR_BASE');
      expect(opts.env).not.toHaveProperty('NEXT_PORT');
      expect(opts.env).not.toHaveProperty('OPEN_DESIGN_FOO');
      expect(opts.env).toHaveProperty('PATH');
      // OD_DATA_DIR must be reinjected pointing to global data dir
      expect(opts.env).toHaveProperty('OD_DATA_DIR');
      expect(opts.env['OD_DATA_DIR']).toContain('open-design/runtime/.od');
      expect(opts.env['OD_DATA_DIR']).toContain(USERDATA);
    } finally {
      delete process.env['OD_SIDECAR_BASE'];
      delete process.env['NEXT_PORT'];
      delete process.env['OPEN_DESIGN_FOO'];
    }
  });

  it('injects OD_EMBED_HOST=lionclaw in spawn env (Sprint 3, SPEC L951 + L1090)', async () => {
    // Mesmo se o usuario setar OD_EMBED_HOST=outra-coisa no shell, o filtro
    // de prefixo `OD_*` em buildSidecarBaseEnv apaga; em seguida
    // buildSidecarRuntimeEnv reinjeta o valor controlado 'lionclaw'.
    process.env['OD_EMBED_HOST'] = 'should-be-overwritten';
    try {
      mockGetHarnessProject.mockReturnValue({
        id: 'p',
        config: { openDesign: { enabled: true, runId: 'r1', runDir: '/tmp/rundir' } },
      });
      mockUpdateHarnessProject.mockReturnValue({ id: 'p' });
      mockFetch.mockResolvedValue({ ok: true, status: 200 });
      const proc = makeFakeProcess();
      mockSpawn.mockReturnValue(proc);

      const { start } = await import('../open-design/manager');
      void start('p');
      await new Promise((r) => setTimeout(r, 0));

      const [, , opts] = mockSpawn.mock.calls[0] as [string, string[], { env: Record<string, string> }];
      expect(opts.env).toHaveProperty('OD_EMBED_HOST');
      expect(opts.env['OD_EMBED_HOST']).toBe('lionclaw');
    } finally {
      delete process.env['OD_EMBED_HOST'];
    }
  });

  it('returns web UI timeout when daemon healthy but web / fails (SPEC L1052)', async () => {
    mockGetHarnessProject.mockReturnValue({
      id: 'p',
      config: { openDesign: { enabled: true, runId: 'r1', runDir: '/tmp/rundir' } },
    });
    mockUpdateHarnessProject.mockReturnValue({ id: 'p' });

    // First call: daemon /api/health — ok
    // Subsequent calls: web / — fail
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/api/health')) {
        return { ok: true, status: 200 };
      }
      throw new Error('ECONNREFUSED');
    });

    const proc = makeFakeProcess();
    mockSpawn.mockReturnValue(proc);

    const { start } = await import('../open-design/manager');
    const resultPromise = start('p');

    // Help time advance.
    const result = await resultPromise;
    expect(result).toEqual({ error: 'web UI timeout' });
  }, 45000);
});
