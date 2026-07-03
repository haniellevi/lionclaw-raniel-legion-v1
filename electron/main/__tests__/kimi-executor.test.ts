/**
 * kimi-executor.test.ts
 *
 * SPEC-011 §6.1/§6.3/§6.4/§6.7/§6.8/§7/§8/§12 - real Kimi executor (S6: driven by
 * the ACP driver, NOT the legacy @moonshot-ai/kimi-agent-sdk turn drive).
 *
 * The executor's turn lane is now `getKimiAcpDriver().createRun(...).send(...)`. This
 * test injects a FAKE `KimiAcpDriver` (a fake `createRun` returning a fake
 * `CliRunHandle` whose `send` resolves/rejects a scripted `CliAgenticResponse`) by
 * mocking `../agent-runtime/kimi-acp/acp-driver`. Everything AROUND the turn (auth/cost
 * mode resolution, slot pool, env build, profile derivation, the subscription /
 * zero-usage / cost block, the result shape) is byte-identical in behavior and is what
 * we assert. The Kimi SDK is mocked only for `isLoggedIn` (used by kimi-availability to
 * resolve subscription vs none). Kimi is FULL SUBSCRIPTION: there is no api-key
 * fallback. No real `kimi acp` process is spawned; ../db is mocked so better-sqlite3 /
 * node-pty never load (ABI trap, GROUND-TRUTH §8).
 *
 * Covers: dispatch end-to-end result shape, callback pass-through, cost (subscription
 * flag + zero-usage defensive), cancel (abort classification),
 * no-auth throws, quota degradation (KimiQuotaError + slot released), slot-acquire-
 * before-spawn, the model THROUGH unchanged, the run options the driver receives, and
 * KI-3 (AC-S6.1b): a fake driver whose `send()` REJECTS makes the executor THROW (the
 * phase FAILS and retries; it does NOT return a success result).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type {
  CliRunHandle,
  CliRunOptions,
  CliAgenticResponse,
  CliStreamCallbacks,
} from '../agent-runtime/cli-agentic/contract';

// ---- Hoisted mock fns (referenced inside vi.mock factories) ----
const mocks = vi.hoisted(() => ({
  calculateCost: vi.fn().mockReturnValue(0.0042),
}));
const calculateCostMock = mocks.calculateCost;

// ---- Mock logger ----
vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// ---- Mock pricing (positive cost so the subscription assertions are simple) ----
vi.mock('../pricing', () => ({ calculateCost: mocks.calculateCost }));

// ---- Mock db (avoid native SQLite) ----
vi.mock('../db', () => ({ getSetting: vi.fn().mockReturnValue(undefined) }));

// ---- Mock app-version ----
vi.mock('../app-version', () => ({ getAppVersion: () => '1.2.3' }));

// ---- Mock which (used by kimi-availability resolver) ----
vi.mock('which', () => ({ default: vi.fn().mockResolvedValue('/usr/local/bin/kimi') }));

// ---- Controllable Kimi SDK fake (isLoggedIn only - the executor no longer drives the
//      SDK turn; isLoggedIn is read by kimi-availability to resolve subscription vs none) ----
const sdkState = vi.hoisted(() => ({
  loggedIn: true,
}));

vi.mock('@moonshot-ai/kimi-agent-sdk', () => ({
  isLoggedIn: () => sdkState.loggedIn,
}));

// ---- Fake ACP driver: createRun returns a fake handle whose send is scripted ----
// The holder lets each test script the handle's send (resolve a CliAgenticResponse,
// reject, or invoke the callbacks) without re-mocking the module.
type SendImpl = (
  prompt: string,
  cb?: CliStreamCallbacks,
  abortSignal?: AbortSignal,
) => Promise<CliAgenticResponse>;

const driverState = vi.hoisted(() => ({
  // Set per-test; defaults to a finished empty turn.
  sendImpl: undefined as unknown as SendImpl,
  // Captures the createRun options the executor passed (for assertions).
  lastRunOptions: undefined as unknown,
  // Spies the tests inspect.
  createRun: undefined as unknown,
  close: undefined as unknown,
}));

vi.mock('../kimi-acp/acp-driver', () => ({
  getKimiAcpDriver: () => ({
    createRun: (opts: CliRunOptions) =>
      (driverState.createRun as (o: CliRunOptions) => Promise<CliRunHandle>)(opts),
  }),
}));

// ---- Imports after mocks ----
import { kimiExecutor, KimiUnavailableError, KimiQuotaError } from '../agent-runtime/kimi-executor';
import {
  _resetKimiPoolForTests,
  _kimiPoolStateForTests,
  acquireKimiSlot,
} from '../agent-runtime/kimi-concurrency';
import { PERM_BYPASS_NO_GUARD } from '../agent-runtime/permission-profiles';
import type { AgentExecutionRequest } from '../agent-runtime/types';
import type { AgentQueryConfig } from '../agent-config-resolver';

// ---- Scripted CliAgenticResponse fixtures ----
function defaultResponse(
  overrides: Partial<CliAgenticResponse> = {},
): CliAgenticResponse {
  return {
    content: 'Hello world',
    usage: {
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 200,
      cacheCreationTokens: 50,
    },
    toolUses: 1,
    status: 'finished',
    ...overrides,
  };
}

/**
 * Build a fake `CliRunHandle`. `send` runs the per-test `sendImpl`; `close` resolves
 * (and is spied via driverState.close). `interrupt` / `reply` / `forceKillFallback`
 * are present for contract conformance but unused by the executor's live path.
 */
function makeFakeHandle(): { handle: CliRunHandle; close: ReturnType<typeof vi.fn> } {
  const close = vi.fn().mockResolvedValue(undefined);
  const handle: CliRunHandle = {
    send: (prompt, cb, abortSignal) => driverState.sendImpl(prompt, cb, abortSignal),
    reply: (prompt, cb, abortSignal) => driverState.sendImpl(prompt, cb, abortSignal),
    interrupt: vi.fn().mockResolvedValue(undefined),
    close,
    forceKillFallback: vi.fn().mockResolvedValue(undefined),
  };
  return { handle, close };
}

/**
 * Install the default fake driver: createRun captures the options + returns a fresh
 * fake handle. Tests override driverState.sendImpl to script the turn.
 */
function installFakeDriver(): {
  createRun: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
} {
  const fake = makeFakeHandle();
  const createRun = vi.fn(async (opts: CliRunOptions): Promise<CliRunHandle> => {
    driverState.lastRunOptions = opts;
    return fake.handle;
  });
  driverState.createRun = createRun;
  driverState.close = fake.close;
  return { createRun, close: fake.close };
}

function makeReq(overrides: Partial<AgentExecutionRequest> = {}): AgentExecutionRequest {
  return {
    agentId: 'test-kimi-agent',
    prompt: 'Implement the feature',
    cwd: '/tmp/project',
    abortController: new AbortController(),
    permission: PERM_BYPASS_NO_GUARD,
    onText: vi.fn(),
    onThinking: vi.fn(),
    onToolUse: vi.fn(),
    onToolUseComplete: vi.fn(),
    onActivity: vi.fn(),
    ...overrides,
  };
}

function makeConfig(overrides: Partial<AgentQueryConfig> = {}): AgentQueryConfig {
  return {
    model: 'kimi-code/kimi-for-coding',
    systemPrompt: 'You are a helpful coding agent.',
    runtime: 'kimi',
    effort: 'high',
    thinking: 'adaptive',
    allowedTools: [],
    mcpServers: [],
    maxTurns: undefined,
    thinkingBudget: undefined,
    ...overrides,
  } as AgentQueryConfig;
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetKimiPoolForTests(3);
  sdkState.loggedIn = true;
  calculateCostMock.mockReturnValue(0.0042);
  // Default: a finished turn with the default usage, streaming the default callbacks.
  driverState.sendImpl = async (_prompt, cb) => {
    cb?.onText?.('Hello ');
    cb?.onText?.('world');
    cb?.onToolUse?.('Read');
    cb?.onToolUseComplete?.('Read', { is_error: false, output: 'file contents' });
    cb?.onActivity?.();
    return defaultResponse();
  };
  installFakeDriver();
});

describe('kimi-executor dispatch end-to-end (SPEC-011 §6.1)', () => {
  it('returns the correct AgentExecutionResult shape and calls createRun+close once', async () => {
    const res = await kimiExecutor.run(makeReq(), makeConfig());

    expect(res.runtime).toBe('kimi');
    expect(res.provider).toBe('kimi');
    expect(res.model).toBe('kimi-code/kimi-for-coding');
    expect(res.output).toBe('Hello world');
    expect(res.metrics.inputTokens).toBe(1000);
    expect(res.metrics.outputTokens).toBe(500);
    expect(res.metrics.cacheReadTokens).toBe(200);
    expect(res.metrics.cacheCreationTokens).toBe(50);
    expect(res.metrics.toolUses).toBe(1);
    expect(res.metrics.apiRequests).toBe(1);
    expect(driverState.createRun as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
    expect(driverState.close as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
    // Slot released: pool back to idle.
    expect(_kimiPoolStateForTests().active).toBe(0);
  });

  it('callbacks fire through the driver handle send (onText/onToolUse/onToolUseComplete/onActivity)', async () => {
    const req = makeReq();
    await kimiExecutor.run(req, makeConfig());

    expect(req.onText).toHaveBeenCalledWith('Hello ');
    expect(req.onText).toHaveBeenCalledWith('world');
    expect(req.onToolUse).toHaveBeenCalledWith('Read');
    expect(req.onToolUseComplete).toHaveBeenCalledWith('Read', {
      is_error: false,
      output: 'file contents',
    });
    expect(req.onActivity).toHaveBeenCalled();
  });

  it('passes config.model + a one-shot profile + abortSignal THROUGH to createRun', async () => {
    await kimiExecutor.run(makeReq(), makeConfig({ model: 'kimi-code/kimi-for-coding' }));

    const opts = driverState.lastRunOptions as {
      model: string;
      profile: string;
      surface: string;
      ownerKind: string;
      systemPrompt: string;
      abortSignal?: AbortSignal;
      mcpServers?: unknown[];
    };
    expect(opts.model).toBe('kimi-code/kimi-for-coding');
    // allowedTools empty + no pipeline signal => one-shot profile.
    expect(opts.profile).toBe('one-shot');
    expect(opts.surface).toBe('agent');
    expect(opts.ownerKind).toBe('agent');
    // The executor composes the leading prompt itself; the driver gets an empty system prompt.
    expect(opts.systemPrompt).toBe('');
    expect(opts.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('a pipeline-injected projectId yields a pipeline profile + pipeline surface', async () => {
    await kimiExecutor.run(makeReq({ projectId: 'proj-9' }), makeConfig());

    const opts = driverState.lastRunOptions as {
      profile: string;
      surface: string;
      ownerKind: string;
      projectId?: string;
      runId: string;
    };
    expect(opts.profile).toBe('pipeline');
    expect(opts.surface).toBe('pipeline');
    expect(opts.ownerKind).toBe('pipeline');
    expect(opts.projectId).toBe('proj-9');
    expect(opts.runId).toBe('proj-9:test-kimi-agent');
  });
});

describe('kimi-executor cost (SPEC-011 §7, decision 8)', () => {
  it('subscription: costEstimationKind set + costUsd>0 + cost priced via remapped kimi-k2.7-code while result model stays kimi-code/kimi-for-coding', async () => {
    sdkState.loggedIn = true;

    const res = await kimiExecutor.run(makeReq(), makeConfig({ model: 'kimi-code/kimi-for-coding' }));

    expect(res.metadata?.costEstimationKind).toBe('subscription-equivalent-payg');
    expect(res.metrics.costUsd).toBeGreaterThan(0);
    expect(res.model).toBe('kimi-code/kimi-for-coding');
    // calculateCost was called with the REMAPPED pricing id, not the subscription id.
    expect(calculateCostMock).toHaveBeenCalledWith('kimi-k2.7-code', 1000, 500, 200, 50);
  });

  it('subscription zero-usage defensive: costStatus unknown + tokenStatus not_reported + reason, flag present', async () => {
    sdkState.loggedIn = true;
    // Text but zero usage -> the defensive subscription early return.
    driverState.sendImpl = async (_prompt, cb) => {
      cb?.onText?.('produced some text');
      return defaultResponse({
        content: 'produced some text',
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
        toolUses: 0,
      });
    };

    const res = await kimiExecutor.run(makeReq(), makeConfig());

    expect(res.metrics.costStatus).toBe('unknown');
    expect(res.metrics.tokenStatus).toBe('not_reported');
    expect(res.metrics.costUnknownReason).toBe('no-usage-reported');
    expect(res.metrics.costUsd).toBe(0);
    expect(res.metadata?.costEstimationKind).toBe('subscription-equivalent-payg');
  });

});

describe('kimi-executor no-auth (SPEC-011 §6.7)', () => {
  it('not logged in => KimiUnavailableError, no run created, no $0 result (no api-key fallback)', async () => {
    sdkState.loggedIn = false;

    await expect(kimiExecutor.run(makeReq(), makeConfig())).rejects.toBeInstanceOf(
      KimiUnavailableError,
    );
    expect(driverState.createRun as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
    // Slot was never permanently consumed.
    expect(_kimiPoolStateForTests().active).toBe(0);
  });
});

describe('kimi-executor cancel (SPEC-011 §8, §4.2, §6.1 deferral #5)', () => {
  it('abort mid-stream => run rejects (cancel classification wins), handle.close() still called', async () => {
    const req = makeReq();
    // A turn that aborts mid-stream then rejects (the driver REJECTS on the wedge/error
    // net; for an abort the executor's `aborted` flag wins the catch classification).
    driverState.sendImpl = async (_prompt, cb) => {
      cb?.onText?.('partial');
      req.abortController.abort();
      throw new KimiUnavailableError('kimi acp turn idle-timeout (no progress)');
    };

    await expect(kimiExecutor.run(req, makeConfig())).rejects.toBeInstanceOf(KimiUnavailableError);
    // The driver owns abort internally; the executor must NOT call handle.interrupt (§6.1
    // deferral #5). It DOES still close in finally.
    expect((driverState.close as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
    expect(_kimiPoolStateForTests().active).toBe(0);
  });

  it('already aborted before start => throws and never creates a run', async () => {
    const req = makeReq();
    req.abortController.abort();

    await expect(kimiExecutor.run(req, makeConfig())).rejects.toBeInstanceOf(KimiUnavailableError);
    expect(driverState.createRun as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });
});

describe('kimi-executor KI-3 wedge/error => phase FAILS (AC-S6.1b, SPEC §8.4)', () => {
  it('driver send() REJECTS (idle-timeout) => executor THROWS, does NOT return a success result, slot released, handle closed', async () => {
    driverState.sendImpl = async () => {
      throw new KimiUnavailableError('kimi acp turn idle-timeout (no progress for 1200000ms)');
    };

    const result = kimiExecutor.run(makeReq(), makeConfig());
    await expect(result).rejects.toBeInstanceOf(KimiUnavailableError);
    // The reject is NOT swallowed into a truncated success AgentExecutionResult.
    await expect(result).rejects.toThrow(/idle-timeout/);
    expect((driverState.close as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
    expect(_kimiPoolStateForTests().active).toBe(0);
  });

  it('driver send() REJECTS (error notification) => executor THROWS (phase retries)', async () => {
    driverState.sendImpl = async () => {
      throw new KimiUnavailableError('kimi acp error notification: model_error');
    };

    await expect(kimiExecutor.run(makeReq(), makeConfig())).rejects.toBeInstanceOf(
      KimiUnavailableError,
    );
    expect(_kimiPoolStateForTests().active).toBe(0);
  });
});

describe('kimi-executor quota degradation (SPEC-011 §6.8 G-08)', () => {
  it('429/rate-limit error => throws KimiQuotaError, slot released, no silent $0', async () => {
    driverState.sendImpl = async () => {
      throw Object.assign(new Error('429 Too Many Requests'), { status: 429 });
    };

    await expect(kimiExecutor.run(makeReq(), makeConfig())).rejects.toBeInstanceOf(KimiQuotaError);
    // Slot released: a fresh acquire resolves immediately.
    expect(_kimiPoolStateForTests().active).toBe(0);
    const release = await acquireKimiSlot();
    expect(typeof release).toBe('function');
    release();
    expect((driverState.close as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
  });

  it('a generic (non-quota) error propagates as-is (not wrapped in KimiQuotaError)', async () => {
    driverState.sendImpl = async () => {
      throw new Error('disk full');
    };

    await expect(kimiExecutor.run(makeReq(), makeConfig())).rejects.toThrow('disk full');
    expect(_kimiPoolStateForTests().active).toBe(0);
  });
});

describe('kimi-executor slot ordering (SPEC-011 §6.8)', () => {
  it('acquires a slot BEFORE createRun (queued run holds no subprocess)', async () => {
    // Fill the pool (cap=1) so the run must queue before spawning.
    _resetKimiPoolForTests(1);
    const blockingRelease = await acquireKimiSlot();
    expect(_kimiPoolStateForTests().active).toBe(1);

    const runPromise = kimiExecutor.run(makeReq(), makeConfig());

    // Give the microtask queue a tick; the run is queued, so createRun must NOT have
    // been called yet.
    await Promise.resolve();
    await Promise.resolve();
    expect(driverState.createRun as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();

    // Free the blocking slot; the run proceeds and creates the run.
    blockingRelease();
    await runPromise;
    expect(driverState.createRun as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
    expect(_kimiPoolStateForTests().active).toBe(0);
  });
});
