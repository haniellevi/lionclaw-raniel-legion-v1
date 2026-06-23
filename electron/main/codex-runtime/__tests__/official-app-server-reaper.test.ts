/**
 * SPEC-011 KI-2 - OfficialAppServerDriver leak-reaper WIRING.
 *
 * The registry-level reaper (cap/idle/same-scope + SAFETY) is unit-tested in
 * lifecycle-reaper.test.ts. This file pins that the DRIVER actually wires it:
 *  - createRun beyond the cap reaps the oldest idle handle (its dedicated process is killed);
 *  - createRun for the same production scope reaps the prior idle same-project handle;
 *  - a running ('running') in-flight handle survives a cap-triggering createRun;
 *  - the active chat handle survives a cap-triggering createRun;
 *  - the lazy idle reaper timer is armed on first createRun and cleared on shutdown.
 *
 * KEY SHAPE (KI-2 major fix): these tests build run keys EXACTLY as the driver receives them in
 * production via `agent-runtime/codex-session-factory.ts:buildRunKey` - surface/projectId/runId/
 * ownerKind/ownerId/mcpProfile, with phaseNumber/agentId UNDEFINED (those never reach the factory).
 * Injecting phaseNumber/agentId here would exercise a key shape that never occurs in production.
 *
 * Uses a scripted FAKE JSON-RPC transport (no real binary, no native deps), mirroring the existing
 * official-app-server-driver.test.ts harness.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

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

const preflight = vi.hoisted(() => ({
  runOfficialPreFlight: vi.fn().mockReturnValue({ status: 'not-windows' }),
  resetOfficialPreparedRepos: vi.fn(),
}));
vi.mock('../windows-preflight', () => preflight);

vi.mock('../../app-version', () => ({ getAppVersion: () => '9.9.9' }));

// Use the REAL registry (no mock): the function default-parameter binding for the cap references the
// module-internal MAX_LIVE_OFFICIAL_APP_SERVERS, so we exercise the genuine cap. CAP is imported and
// the cap-trip tests spawn CAP+1 handles to force a reap.
import {
  OfficialAppServerDriver,
  type AppServerTransport,
  type AppServerTransportFactory,
} from '../official-app-server-driver';
import type { AppServerEvent } from '../official-event-translator';
import type { CodexRunOptions, CodexRunSessionKey } from '../types';
import { MAX_LIVE_OFFICIAL_APP_SERVERS } from '../lifecycle-registry';

const CAP = MAX_LIVE_OFFICIAL_APP_SERVERS;

class FakeTransport implements AppServerTransport {
  public readonly requests: Array<{ method: string; params?: unknown }> = [];
  public killed: string[] = [];
  private notificationHandlers = new Set<(e: AppServerEvent) => void>();
  private errorHandlers = new Set<(e: Error) => void>();
  private exited = false;
  public turnScript: AppServerEvent[] | null = null;

  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    if (method === 'thread/start') return { threadId: `thr-${Math.random()}` };
    if (method === 'turn/start') {
      if (this.turnScript) {
        const script = this.turnScript;
        this.turnScript = null;
        queueMicrotask(() => {
          for (const e of script) this.emit(e);
        });
      }
      return { turnId: 'turn-fake-1' };
    }
    if (method === 'thread/loaded/list') return { threads: [] };
    return {};
  }

  notify(): void {
    /* handshake initialized */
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

  async waitClosed(): Promise<boolean> {
    return this.exited;
  }

  emit(event: AppServerEvent): void {
    for (const h of [...this.notificationHandlers]) h(event);
  }
}

const COMPLETED: AppServerEvent[] = [
  { method: 'turn/started', params: { turnId: 'turn-fake-1' } },
  { method: 'turn/completed', params: { status: 'completed' } },
];

function makeOpts(key: Partial<CodexRunSessionKey>): CodexRunOptions {
  return {
    key: {
      surface: 'pipeline',
      ownerKind: 'pipeline',
      mcpProfile: 'pipeline',
      runId: 'r',
      projectId: 'p1',
      ...key,
    },
    model: 'gpt-5-codex',
    cwd: '/tmp/project',
    approvalPolicy: 'never',
    sandbox: 'workspace-write',
    reasoningEffort: 'high',
    timeoutMs: 7_200_000,
  };
}

/**
 * A factory that hands out a fresh FakeTransport per spawn and records each, so a test can inspect
 * which dedicated process got killed by the reaper.
 */
function recordingDriver(): {
  driver: OfficialAppServerDriver;
  transports: FakeTransport[];
} {
  const transports: FakeTransport[] = [];
  const factory: AppServerTransportFactory = async () => {
    const t = new FakeTransport();
    transports.push(t);
    return t;
  };
  return { driver: new OfficialAppServerDriver(factory), transports };
}

/** Drive a handle to a COMPLETED turn so its status leaves 'running' (becomes reapable). */
async function runToCompletion(
  driver: OfficialAppServerDriver,
  transports: FakeTransport[],
  key: Partial<CodexRunSessionKey>,
): Promise<void> {
  const before = transports.length;
  const handle = await driver.createRun(makeOpts(key));
  transports[before].turnScript = COMPLETED;
  await handle.send('go');
  expect(handle.status).toBe('completed');
}

describe('OfficialAppServerDriver KI-2 cap wiring', () => {
  afterEach(async () => {
    vi.useRealTimers();
  });

  it('createRun beyond the cap reaps the OLDEST idle handle (kills its dedicated process)', async () => {
    const { driver, transports } = recordingDriver();
    // Spawn + complete CAP idle handles, oldest = transport[0]. DISTINCT projectId per handle: in
    // production accumulation is cross-project (the factory mints a fresh runId per resolve and the
    // pipeline lock serializes a single project), so different projects keep these in DISTINCT
    // reap-on-register scopes and they genuinely pile up to the cap.
    for (let i = 0; i < CAP; i++) {
      await runToCompletion(driver, transports, { runId: `r-${i}`, projectId: `p-${i}` });
    }
    expect(driver.hasActiveRun({ projectId: 'p-0' })).toBe(true);
    const killedBefore = transports[0].killed.length;

    // The (CAP+1)-th createRun (a fresh project) trips the cap: the OLDEST idle handle (transport[0])
    // is reaped by the cap, not by reap-on-register (different scope).
    await driver.createRun(makeOpts({ runId: 'r-over', projectId: 'p-over' }));
    await new Promise((r) => setTimeout(r, 0)); // let the fire-and-forget close() run

    // The oldest process got an extra kill (reap close()); the cap stays bounded.
    expect(transports[0].killed.length).toBeGreaterThan(killedBefore);
    expect(driver.hasActiveRun({ projectId: 'p-over' })).toBe(true);
    await driver.shutdown();
  });

  it('a RUNNING in-flight handle survives a cap-triggering createRun', async () => {
    const { driver, transports } = recordingDriver();
    // Handle 0: start a turn that never completes -> stays 'running'. Its own project.
    const h0 = await driver.createRun(makeOpts({ runId: 'r-run', projectId: 'p-run' }));
    transports[0].turnScript = [{ method: 'turn/started', params: { turnId: 'turn-fake-1' } }];
    const inflight = h0.send('long'); // do NOT await: stays running
    await Promise.resolve();
    expect(h0.status).toBe('running');

    // Fill the rest of the cap with idle handles in DISTINCT projects, then trip it.
    for (let i = 0; i < CAP; i++) {
      await runToCompletion(driver, transports, { runId: `r-${i}`, projectId: `p-${i}` });
    }
    const h0KillsBefore = transports[0].killed.length;

    await driver.createRun(makeOpts({ runId: 'r-over', projectId: 'p-over' }));
    await new Promise((r) => setTimeout(r, 0));

    // h0's process is NOT killed by the reaper (still in-flight).
    expect(transports[0].killed.length).toBe(h0KillsBefore);
    expect(h0.status).toBe('running');

    // Let the in-flight turn finish so the promise settles cleanly.
    transports[0].emit({ method: 'turn/completed', params: { status: 'completed' } });
    await inflight;
    await driver.shutdown();
  });

  it('the active chat handle survives a cap-triggering createRun', async () => {
    const { driver, transports } = recordingDriver();
    // Chat handle (idle/completed) - must NEVER be reaped by the cap.
    await runToCompletion(driver, transports, {
      surface: 'chat',
      ownerKind: 'chat',
      mcpProfile: 'chat',
      runId: 'r-chat',
      ownerId: 'owner-1',
    });
    const chatTransport = transports[0];
    const chatKillsBefore = chatTransport.killed.length;

    // Fill the rest of the cap with pipeline handles in DISTINCT projects, then blow past it.
    for (let i = 0; i < CAP; i++) {
      await runToCompletion(driver, transports, { runId: `r-${i}`, projectId: `p-${i}` });
    }
    await driver.createRun(makeOpts({ runId: 'r-over', projectId: 'p-over' }));
    await new Promise((r) => setTimeout(r, 0));

    // The chat process is never reaped.
    expect(chatTransport.killed.length).toBe(chatKillsBefore);
    await driver.shutdown();
  });
});

describe('OfficialAppServerDriver KI-2 reap-on-register same scope', () => {
  it('a second run for the same PRODUCTION scope (surface+project+ownerKind+mcpProfile) reaps the first idle one', async () => {
    const { driver, transports } = recordingDriver();
    // Same project, fresh runId, phaseNumber/agentId undefined - exactly the production key shape the
    // factory emits when the pipeline re-spawns / continueSession-resets a session.
    await runToCompletion(driver, transports, { runId: 'r-old', projectId: 'p1' });
    const oldTransport = transports[0];
    const oldKills = oldTransport.killed.length;

    // Re-spawn the SAME scope with a new runId (the only field that differs in production).
    await driver.createRun(makeOpts({ runId: 'r-new', projectId: 'p1' }));
    await new Promise((r) => setTimeout(r, 0));

    // The prior idle handle's dedicated process was reaped on register.
    expect(oldTransport.killed.length).toBeGreaterThan(oldKills);
    await driver.shutdown();
  });

  it('does NOT reap a freshly-created same-scope sibling that has not yet sent its first turn (idle-window race)', async () => {
    // KI-2 major fix wired end-to-end: a real handle is registered as status==='idle' at createRun and
    // only flips to 'running' inside its first send(). Two concurrent same-scope createRuns (the
    // 3-parallel-security-audit shape: same surface/project/ownerKind/mcpProfile, fresh runId) must
    // not let the second SIGKILL the first while the first is still idle and has not started a turn.
    const { driver, transports } = recordingDriver();

    // Agent A: created but the executor has NOT called send() yet -> still 'idle', hasStartedTurn false.
    const a = await driver.createRun(makeOpts({ runId: 'r-a', projectId: 'p1' }));
    const aTransport = transports[0];
    const aKillsBefore = aTransport.killed.length;
    expect(a.status).toBe('idle');

    // Agent B: a concurrent same-scope createRun runs reap-on-register BEFORE its own send().
    const b = await driver.createRun(makeOpts({ runId: 'r-b', projectId: 'p1' }));
    await new Promise((r) => setTimeout(r, 0)); // let any fire-and-forget close() run

    // A's dedicated process is NOT killed; both siblings are still live and registered.
    expect(aTransport.killed.length).toBe(aKillsBefore);
    expect(a.status).toBe('idle');
    expect(driver.hasActiveRun({ runId: 'r-a' })).toBe(true);
    expect(driver.hasActiveRun({ runId: 'r-b' })).toBe(true);

    // Both can now run their turns to completion (no process was lost).
    transports[0].turnScript = COMPLETED;
    await a.send('go-a');
    expect(a.status).toBe('completed');
    transports[1].turnScript = COMPLETED;
    await b.send('go-b');
    expect(b.status).toBe('completed');

    await driver.shutdown();
  });
});

describe('OfficialAppServerDriver KI-2 idle reaper timer lifecycle', () => {
  it('arms a single interval on first createRun and clears it on shutdown', async () => {
    const setSpy = vi.spyOn(globalThis, 'setInterval');
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    const { driver, transports } = recordingDriver();

    const setBefore = setSpy.mock.calls.length;
    await runToCompletion(driver, transports, { runId: 'r-0', projectId: 'p-0' });
    await runToCompletion(driver, transports, { runId: 'r-1', projectId: 'p-1' });
    // Exactly one new interval armed across multiple createRuns (lazy + idempotent).
    expect(setSpy.mock.calls.length - setBefore).toBe(1);

    const clearBefore = clearSpy.mock.calls.length;
    await driver.shutdown();
    expect(clearSpy.mock.calls.length).toBeGreaterThan(clearBefore);

    setSpy.mockRestore();
    clearSpy.mockRestore();
  });

  it('the wired idle reap kills an idle handle process (the interval callback path)', async () => {
    const { driver, transports } = recordingDriver();
    await runToCompletion(driver, transports, { runId: 'r-idle', projectId: 'p-idle' });
    const idleTransport = transports[0];
    const killsBefore = idleTransport.killed.length;

    // Reach into the live registry (same instance the armed interval calls) and run the SAME idle
    // reap the interval callback runs. The real handle stamps lastActivityAt with Date.now() on
    // completion, so 'now' must be the actual epoch advanced past the idle window.
    const reg = (driver as unknown as {
      registry: import('../lifecycle-registry').CodexLifecycleRegistry;
    }).registry;
    const reaped = reg.reapIdle(120_000, Date.now() + 200_000);
    for (const h of reaped) await (h as { close: () => Promise<void> }).close();

    expect(idleTransport.killed.length).toBeGreaterThan(killsBefore);
    await driver.shutdown();
  });
});
