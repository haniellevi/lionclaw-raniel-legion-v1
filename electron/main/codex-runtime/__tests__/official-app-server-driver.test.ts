/**
 * SPEC-011 S8 - official-app-server-driver tests (T1-T8, T4b).
 *
 * Drives a FAKE JSON-RPC app-server (a scripted AppServerTransport stub, no real binary, no native
 * deps). codex-bridge + windows-preflight + logger are mocked so nothing native loads. Asserts:
 *  (a) initialize + initialized handshake completes before any thread RPC;
 *  (b) thread/start returns a threadId;
 *  (c) turn/start is sent with correctly-cased sandboxPolicy/approval;
 *  (d) item deltas flow through to onText/onReasoning/onToolUse;
 *  (e) token usage normalizes to CodexTokenUsage;
 *  (f) turn/completed resolves a CodexResponse with all 8 fields;
 *  (g) turn/interrupt cancels the active turn and resolves interrupted;
 *  (h) thread/loaded/list round-trips for the leak check on close();
 *  (i) process exit/error -> CodexUnavailableError;
 *  (j) auth error event -> CodexAuthError;
 *  T4b: idle-timeout and hard-timeout each interrupt and resolve status:'timeout'; timers clear on
 *       a normal completion;
 *  sync-close adapter: close(): void returns undefined, invalidates threadId synchronously (a late
 *       event after close is ignored), and the dedicated process is killed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// Mock codex-bridge (values used by the driver) so no native dep loads.
const bridge = vi.hoisted(() => ({
  resolveCodexBinary: vi.fn().mockResolvedValue('/usr/local/bin/codex'),
  isCodexAvailable: vi
    .fn()
    .mockResolvedValue({ installed: true, version: '0.140.0', authenticated: true }),
  CodexUnavailableError: class CodexUnavailableError extends Error {
    constructor(m: string) {
      super(m);
      this.name = 'CodexUnavailableError';
    }
  },
  CodexAuthError: class CodexAuthError extends Error {
    constructor(m: string) {
      super(m);
      this.name = 'CodexAuthError';
    }
  },
}));
vi.mock('../../codex-bridge', () => bridge);

// Mock windows-preflight so the driver's createRun preflight is a recorded no-op on any platform.
const preflight = vi.hoisted(() => ({
  runOfficialPreFlight: vi.fn().mockReturnValue({ status: 'not-windows' }),
  resetOfficialPreparedRepos: vi.fn(),
}));
vi.mock('../windows-preflight', () => preflight);

vi.mock('../../app-version', () => ({ getAppVersion: () => '9.9.9' }));

import {
  OfficialAppServerDriver,
  DEFAULT_IDLE_TIMEOUT_MS,
  type AppServerTransport,
  type AppServerTransportFactory,
} from '../official-app-server-driver';
import type { AppServerEvent } from '../official-event-translator';
import type { CodexRunOptions, CodexRunSessionKey } from '../types';

const { CodexUnavailableError, CodexAuthError } = bridge;

/** A scripted fake transport. Tests push events; request() resolves via configured handlers. */
class FakeTransport implements AppServerTransport {
  public readonly requests: Array<{ method: string; params?: unknown }> = [];
  public readonly notifications: Array<{ method: string; params?: unknown }> = [];
  public killed: string[] = [];
  private notificationHandlers = new Set<(e: AppServerEvent) => void>();
  private errorHandlers = new Set<(e: Error) => void>();
  private exited = false;

  /** Per-method canned responses. Default returns {}. */
  public responder: (method: string, params?: unknown) => unknown = () => ({});
  /** If set, the next turn/start emits this script of events after a microtask. */
  public turnScript: AppServerEvent[] | null = null;

  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    if (method === 'thread/start') {
      return { threadId: 'thread-fake-1' };
    }
    if (method === 'turn/start') {
      // Emit the scripted events asynchronously, then return a turnId.
      if (this.turnScript) {
        const script = this.turnScript;
        this.turnScript = null;
        queueMicrotask(() => {
          for (const e of script) this.emit(e);
        });
      }
      return { turnId: 'turn-fake-1' };
    }
    return this.responder(method, params);
  }

  notify(method: string, params?: unknown): void {
    this.notifications.push({ method, params });
  }

  onNotification(handler: (e: AppServerEvent) => void): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onError(handler: (e: Error) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  kill(reason: string): void {
    this.killed.push(reason);
    this.exited = true;
  }

  async waitClosed(_timeoutMs: number): Promise<boolean> {
    return this.exited;
  }

  emit(event: AppServerEvent): void {
    for (const h of [...this.notificationHandlers]) h(event);
  }

  failProcess(message: string): void {
    this.exited = true;
    for (const h of [...this.errorHandlers]) h(new CodexUnavailableError(message));
  }
}

function makeKey(over: Partial<CodexRunSessionKey> = {}): CodexRunSessionKey {
  return {
    surface: 'pipeline',
    ownerKind: 'pipeline',
    mcpProfile: 'pipeline',
    runId: 'run-1',
    projectId: 'proj-1',
    ...over,
  };
}

function makeOpts(over: Partial<CodexRunOptions> = {}): CodexRunOptions {
  return {
    key: makeKey(over.key),
    model: 'gpt-5-codex',
    cwd: '/tmp/project',
    systemPrompt: 'sys',
    approvalPolicy: 'never',
    sandbox: 'workspace-write',
    reasoningEffort: 'high',
    timeoutMs: 7_200_000,
    ...over,
  };
}

function driverWith(transport: FakeTransport): {
  driver: OfficialAppServerDriver;
  factory: AppServerTransportFactory;
} {
  const factory: AppServerTransportFactory = async () => transport;
  return { driver: new OfficialAppServerDriver(factory), factory };
}

const TEXT_TURN: AppServerEvent[] = [
  { method: 'turn/started', params: { turnId: 'turn-fake-1' } },
  { method: 'item/agentMessage/delta', params: { delta: 'Hello ' } },
  { method: 'item/reasoning/delta', params: { delta: 'pondering' } },
  { method: 'commandExecution/started', params: { callId: 'c1', command: 'ls' } },
  { method: 'commandExecution/completed', params: { callId: 'c1', command: 'ls', exitCode: 0, durationMs: 12 } },
  { method: 'item/agentMessage/delta', params: { delta: 'world' } },
  {
    method: 'thread/tokenUsage/updated',
    params: { usage: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 30, reasoningOutputTokens: 4, totalTokens: 130 } },
  },
  { method: 'turn/completed', params: { status: 'completed' } },
];

describe('OfficialAppServerDriver - createRun + handshake', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bridge.resolveCodexBinary.mockResolvedValue('/usr/local/bin/codex');
  });

  it('(a) handshake: initialize request then initialized notification, BEFORE any thread RPC', async () => {
    const t = new FakeTransport();
    const { driver } = driverWith(t);
    await driver.createRun(makeOpts());
    // initialize was requested.
    expect(t.requests.map((r) => r.method)).toContain('initialize');
    // initialized notification sent.
    expect(t.notifications.map((n) => n.method)).toContain('initialized');
    // No thread/start happened during createRun (only handshake).
    expect(t.requests.map((r) => r.method)).not.toContain('thread/start');
    // preflight ran (before spawn): the driver calls it in createRun.
    expect(preflight.runOfficialPreFlight).toHaveBeenCalledWith(
      '/tmp/project',
      'proj-1',
      undefined,
    );
  });

  it('(i) null binary -> CodexUnavailableError, no spawn', async () => {
    bridge.resolveCodexBinary.mockResolvedValueOnce(null);
    const t = new FakeTransport();
    const { driver } = driverWith(t);
    await expect(driver.createRun(makeOpts())).rejects.toBeInstanceOf(CodexUnavailableError);
  });
});

describe('OfficialAppServerDriver - turn lifecycle', () => {
  beforeEach(() => vi.clearAllMocks());

  it('(b,c,d,e,f) send: thread/start -> turn/start (cased policies) -> deltas -> usage -> CodexResponse(8 fields)', async () => {
    const t = new FakeTransport();
    t.turnScript = TEXT_TURN;
    const { driver } = driverWith(t);
    const handle = await driver.createRun(makeOpts());

    const onText = vi.fn();
    const onReasoning = vi.fn();
    const onToolUse = vi.fn();
    const res = await handle.send('do it', { onText, onReasoning, onToolUse });

    // (b) thread/start happened and threadId captured.
    expect(t.requests.map((r) => r.method)).toContain('thread/start');
    expect(handle.threadId).toBe('thread-fake-1');

    // (b2) thread/start carries the REAL ThreadStartParams `sandbox` field as the DASH-case
    // SandboxMode ('workspace-write'), NOT the bogus `sandboxPolicy:'workspaceWrite'` that codex
    // dropped as unknown (-> read-only default -> broken images + zero usage). Pinned vs the
    // installed `codex app-server generate-json-schema`.
    const threadStart = t.requests.find((r) => r.method === 'thread/start');
    expect(threadStart?.params).toMatchObject({
      cwd: '/tmp/project',
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
    });
    expect(threadStart?.params).not.toHaveProperty('sandboxPolicy');

    // (c) turn/start sent with the REAL app-server shape: input is a sequence of items, and
    // sandbox/approval are thread-scoped (set at thread/start) - the real server rejects them here.
    const turnStart = t.requests.find((r) => r.method === 'turn/start');
    expect(turnStart?.params).toMatchObject({
      threadId: 'thread-fake-1',
      // The system prompt ('sys' from makeOpts) is prepended to the FIRST turn input, mirroring the
      // legacy bridge (codex-bridge.ts:1755). Without it the official orchestrator loses its
      // LionClaw persona and Codex answers as its stock "I'm Codex/GPT-5" identity.
      input: [{ type: 'text', text: 'sys\n\ndo it' }],
      // `effort` (ReasoningEffort) + `model` are valid per-turn fields; without `effort` the server
      // defaults to 'xhigh' (slowest). makeOpts sets reasoningEffort:'high', model:'gpt-5-codex'.
      effort: 'high',
      model: 'gpt-5-codex',
    });
    expect(turnStart?.params).not.toHaveProperty('sandboxPolicy');
    expect(turnStart?.params).not.toHaveProperty('approvalPolicy');

    // (d) deltas flowed.
    expect(onText).toHaveBeenCalledWith('Hello ');
    expect(onText).toHaveBeenCalledWith('world');
    expect(onReasoning).toHaveBeenCalledWith('pondering');
    expect(onToolUse).toHaveBeenCalledWith('Bash', expect.objectContaining({ kind: 'bash' }));

    // (e) usage normalized.
    expect(res.usage).toEqual({
      inputTokens: 100,
      cachedInputTokens: 10,
      outputTokens: 30,
      reasoningOutputTokens: 4,
      totalTokens: 130,
    });

    // (f) CodexResponse has all 8 fields.
    expect(Object.keys(res).sort()).toEqual(
      [
        'applyPatchFailures',
        'applyPatchFailureSamples',
        'commandsRun',
        'content',
        'filesChanged',
        'status',
        'threadId',
        'usage',
      ].sort(),
    );
    expect(res.content).toBe('Hello world');
    expect(res.status).toBe('completed');
    expect(res.commandsRun).toEqual([{ cmd: 'ls', exitCode: 0, durationMs: 12 }]);
  });

  it('reply continues on the SAME thread without a new thread/start', async () => {
    const t = new FakeTransport();
    t.turnScript = TEXT_TURN;
    const { driver } = driverWith(t);
    const handle = await driver.createRun(makeOpts());
    await handle.send('first');
    const startsAfterFirst = t.requests.filter((r) => r.method === 'thread/start').length;

    t.turnScript = [{ method: 'turn/completed', params: { status: 'completed' } }];
    await handle.reply('second');
    const startsAfterReply = t.requests.filter((r) => r.method === 'thread/start').length;
    expect(startsAfterReply).toBe(startsAfterFirst); // no new thread/start on reply
  });

  it('ALLOWS approvalPolicy:never + sandbox:danger-full-access (LionClaw bypass = full autonomy)', async () => {
    // SPEC-009 §10.2 used to REJECT this combo pre-RPC. In LionClaw the permission:bypass toggle
    // (default ON) is the user's explicit consent to full autonomy, and chat selects
    // danger-full-access precisely so Codex never escalates an approval. So it must PROCEED.
    const t = new FakeTransport();
    t.turnScript = TEXT_TURN;
    const { driver } = driverWith(t);
    const handle = await driver.createRun(
      makeOpts({ approvalPolicy: 'never', sandbox: 'danger-full-access' }),
    );
    const res = await handle.send('x');
    expect(res.status).toBe('completed');
    expect(t.requests.map((r) => r.method)).toContain('thread/start');
    const ts = t.requests.find((r) => r.method === 'thread/start');
    expect(ts?.params).toMatchObject({ sandbox: 'danger-full-access' });
  });

  it('(g) AbortSignal -> turn/interrupt cancels the active turn and resolves interrupted', async () => {
    const t = new FakeTransport();
    // A turn that never completes on its own.
    t.turnScript = [{ method: 'turn/started', params: { turnId: 'turn-fake-1' } }];
    const { driver } = driverWith(t);
    const handle = await driver.createRun(makeOpts());
    const ac = new AbortController();
    const p = handle.send('long', {}, ac.signal);
    // Let the turn start, then abort.
    await Promise.resolve();
    ac.abort();
    const res = await p;
    expect(t.requests.some((r) => r.method === 'turn/interrupt')).toBe(true);
    // interrupted resolves as status failed (T12 maps interrupt-by-error/terminal to failed).
    expect(res.status).toBe('failed');
  });

  it('(j) auth error event -> CodexAuthError', async () => {
    const t = new FakeTransport();
    t.turnScript = [
      { method: 'turn/started', params: { turnId: 'turn-fake-1' } },
      { method: 'turn/failed', params: { reason: 'unauthorized' } },
    ];
    const { driver } = driverWith(t);
    const handle = await driver.createRun(makeOpts());
    await expect(handle.send('x')).rejects.toBeInstanceOf(CodexAuthError);
  });

  it('(i) process error during turn -> CodexUnavailableError', async () => {
    const t = new FakeTransport();
    t.turnScript = [{ method: 'turn/started', params: { turnId: 'turn-fake-1' } }];
    const { driver } = driverWith(t);
    const handle = await driver.createRun(makeOpts());
    const p = handle.send('x');
    await Promise.resolve();
    t.failProcess('app-server crashed');
    await expect(p).rejects.toBeInstanceOf(CodexUnavailableError);
  });
});

describe('OfficialAppServerDriver - T4b timeout enforcement', () => {
  beforeEach(() => vi.clearAllMocks());

  it('idle timeout: an idle turn is interrupted at idleTimeoutMs, resolves status:timeout', async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    // Turn starts but never sends more events (idle).
    t.turnScript = [{ method: 'turn/started', params: { turnId: 'turn-fake-1' } }];
    const { driver } = driverWith(t);
    const handle = await driver.createRun(makeOpts({ idleTimeoutMs: 50, timeoutMs: 10_000 }));
    const p = handle.send('idle');
    await vi.advanceTimersByTimeAsync(60);
    const res = await p;
    expect(res.status).toBe('timeout');
    expect(t.requests.some((r) => r.method === 'turn/interrupt')).toBe(true);
    vi.useRealTimers();
  });

  it('hard timeout: a runaway turn is interrupted at timeoutMs, resolves status:timeout', async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    const { driver } = driverWith(t);
    const handle = await driver.createRun(makeOpts({ timeoutMs: 100 }));
    // A turn that keeps emitting (busy) but never completes - the hard cap must still fire.
    t.turnScript = [{ method: 'turn/started', params: { turnId: 'turn-fake-1' } }];
    const p = handle.send('runaway');
    // Keep it "busy" with periodic events so idle never triggers (no idle set anyway).
    await vi.advanceTimersByTimeAsync(40);
    t.emit({ method: 'item/agentMessage/delta', params: { delta: 'x' } });
    await vi.advanceTimersByTimeAsync(80);
    const res = await p;
    expect(res.status).toBe('timeout');
    vi.useRealTimers();
  });

  it('KI-3 default idle backstop: a wedged turn with NO idleTimeoutMs times out (not the 2h hard cap)', async () => {
    // The live wedge: the app-server starts the turn, emits ONE event, then goes completely silent.
    // The pipeline path passes no idleTimeoutMs, so before this fix the only backstop was the 2h hard
    // cap and the phase hung for 90min+. Now the default idle backstop resolves it in minutes.
    vi.useFakeTimers();
    const t = new FakeTransport();
    t.turnScript = [{ method: 'turn/started', params: { turnId: 'turn-wedge' } }];
    const { driver } = driverWith(t);
    // No idleTimeoutMs override; makeOpts default timeoutMs is the 2h hard cap.
    const handle = await driver.createRun(makeOpts({ idleTimeoutMs: undefined }));
    const p = handle.send('wedge');
    // Advance past the default idle backstop but FAR short of 2h: must resolve, not hang.
    await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS + 10);
    const res = await p;
    expect(res.status).toBe('timeout');
    expect(t.requests.some((r) => r.method === 'turn/interrupt')).toBe(true);
    // The handle left 'running' (so the KI-2 reaper can reclaim its process).
    expect(handle.status).not.toBe('running');
    vi.useRealTimers();
  });

  it('timers clear on a normal turn/completed (no late timeout fires)', async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    t.turnScript = TEXT_TURN;
    const { driver } = driverWith(t);
    const handle = await driver.createRun(makeOpts({ idleTimeoutMs: 1000, timeoutMs: 2000 }));
    const p = handle.send('quick');
    await vi.advanceTimersByTimeAsync(1); // let the microtask-scripted events flush
    const res = await p;
    expect(res.status).toBe('completed');
    // Advancing past the timers must NOT change the resolved status.
    await vi.advanceTimersByTimeAsync(5000);
    expect(res.status).toBe('completed');
    vi.useRealTimers();
  });
});

describe('OfficialAppServerDriver - KI-3 ErrorNotification (the REAL turn-error terminal signal)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('error(willRetry:false) resolves status:failed IMMEDIATELY (not the idle/hard cap)', async () => {
    // turn/failed does NOT exist in the app-server protocol; an errored turn (contextWindowExceeded
    // from an oversized prompt, httpConnectionFailed / stream disconnect, ...) arrives as method
    // 'error'. Before the fix the driver ignored it and hung until the timeout.
    vi.useFakeTimers();
    const t = new FakeTransport();
    t.turnScript = [
      { method: 'turn/started', params: { turnId: 'turn-err' } },
      {
        method: 'error',
        params: { error: 'contextWindowExceeded', threadId: 'thr', turnId: 'turn-err', willRetry: false },
      },
    ];
    const { driver } = driverWith(t);
    const handle = await driver.createRun(makeOpts({}));
    const p = handle.send('huge prompt');
    await vi.advanceTimersByTimeAsync(1); // flush scripted events only; NO long timer advance
    const res = await p;
    expect(res.status).toBe('failed');
    expect(handle.status).not.toBe('running'); // left 'running' -> the KI-2 reaper can reclaim it
    vi.useRealTimers();
  });

  it('error(willRetry:true) does NOT kill the turn; a retry that completes resolves normally', async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    t.turnScript = [
      { method: 'turn/started', params: { turnId: 'turn-retry' } },
      { method: 'error', params: { error: 'serverOverloaded', threadId: 'thr', turnId: 'turn-retry', willRetry: true } },
    ];
    const { driver } = driverWith(t);
    const handle = await driver.createRun(makeOpts({}));
    const p = handle.send('retry me');
    await vi.advanceTimersByTimeAsync(1); // the willRetry error must NOT settle the turn
    // The app-server retries the SAME turn and completes; that must win.
    t.emit({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    const res = await p;
    expect(res.status).toBe('completed');
    vi.useRealTimers();
  });

  it('error(unauthorized) rejects with CodexAuthError (matches the auth throw path)', async () => {
    vi.useFakeTimers();
    const t = new FakeTransport();
    t.turnScript = [
      { method: 'turn/started', params: { turnId: 'turn-auth' } },
      { method: 'error', params: { error: 'unauthorized', threadId: 'thr', turnId: 'turn-auth', willRetry: false } },
    ];
    const { driver } = driverWith(t);
    const handle = await driver.createRun(makeOpts({}));
    const p = handle.send('whoami');
    // Attach the rejection handler BEFORE flushing the scripted error, so it is never momentarily
    // unhandled (the error fires inside advanceTimersByTimeAsync, before any later await).
    const assertion = expect(p).rejects.toBeInstanceOf(CodexAuthError);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    vi.useRealTimers();
  });
});

describe('OfficialAppServerDriver - close + leak check + sync adapter', () => {
  beforeEach(() => vi.clearAllMocks());

  it('(h) async close(): interrupt(if running) -> unsubscribe -> archive -> loaded/list -> kill', async () => {
    const t = new FakeTransport();
    t.turnScript = TEXT_TURN;
    // loaded/list reports no owned thread loaded => no leak.
    t.responder = (method) => {
      if (method === 'thread/loaded/list') return { threads: [] };
      return {};
    };
    const { driver } = driverWith(t);
    const handle = await driver.createRun(makeOpts());
    await handle.send('do');
    await handle.close();

    const methods = t.requests.map((r) => r.method);
    expect(methods).toContain('thread/unsubscribe');
    expect(methods).toContain('thread/archive'); // pipeline ownerKind => ephemeral archive
    expect(methods).toContain('thread/loaded/list');
    expect(t.killed.length).toBeGreaterThan(0); // dedicated process killed at scope boundary
    expect(handle.status).toBe('closed');
  });

  it('loaded/list reports a still-loaded owned thread => forceKillFallback runs', async () => {
    const t = new FakeTransport();
    t.turnScript = TEXT_TURN;
    t.responder = (method) => {
      if (method === 'thread/loaded/list') return { threads: [{ threadId: 'thread-fake-1' }] };
      return {};
    };
    const { driver } = driverWith(t);
    const handle = await driver.createRun(makeOpts());
    await handle.send('do');
    const killsBefore = t.killed.length;
    await handle.close();
    // forceKillFallback kills again (leak detected) - more than the single scope-close kill.
    expect(t.killed.length).toBeGreaterThan(killsBefore);
  });

  it('sync-close adapter: close(): void returns undefined, invalidates threadId, kills process, ignores late events', async () => {
    const t = new FakeTransport();
    t.turnScript = TEXT_TURN;
    const { driver } = driverWith(t);
    const handle = await driver.createRun(makeOpts());
    await handle.send('do');

    const adapter = driver.toLegacyCodexSession(handle);
    expect(adapter.threadId).toBe('thread-fake-1');

    const ret = adapter.close();
    // Returns undefined (NOT a thenable) - the pipeline calls close(): void.
    expect(ret).toBeUndefined();
    expect(typeof (ret as unknown as { then?: unknown })?.then).not.toBe('function');
    // Process killed as the synchronous backstop.
    expect(t.killed.length).toBeGreaterThan(0);
    // A late event after close is ignored (generation bumped); status stays closed.
    t.emit({ method: 'item/agentMessage/delta', params: { delta: 'LATE' } });
    expect(handle.status).toBe('closed');
  });

  it('hasActiveRun / closeScope route through the registry', async () => {
    const t = new FakeTransport();
    t.turnScript = TEXT_TURN;
    t.responder = (m) => (m === 'thread/loaded/list' ? { threads: [] } : {});
    const { driver } = driverWith(t);
    await driver.createRun(makeOpts());
    expect(driver.hasActiveRun({ projectId: 'proj-1' })).toBe(true);
    await driver.closeScope({ surface: 'pipeline', projectId: 'proj-1' }, 'phase-boundary');
    expect(driver.hasActiveRun({ projectId: 'proj-1' })).toBe(false);
  });
});
