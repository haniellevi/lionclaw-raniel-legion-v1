/**
 * kimi-acp/__tests__/acp-driver.test.ts  (S5, SPEC section 8.1)
 *
 * Native-free driver tests against a SCRIPTED `FakeAcpTransport`. Mirrors the Codex
 * `official-app-server-driver.test.ts`. Mocks `logger` + `kimi-availability`
 * (`resolveKimiBinary` -> a path, `isKimiAvailable` -> subscription) so nothing native loads.
 *
 * Covers cases (a)-(l) of SPEC section 8.1: handshake-before-session/new; session/prompt sent as
 * prompt:[{type:'text',text}]; streaming agent_message_chunk/tool_call/tool_call_update; the
 * permission auto-reply approve_always; end_turn resolve with zero usage; abort -> session/cancel
 * NOTIFICATION + resolve cancelled; transport onError -> reject; KI-3 idle backstop -> reject;
 * error-notification willRetry false/true; failure stopReason -> reject; close() bumps generation.
 *
 * Anti-invention note: the `error`-notification field names and the failure-stopReason literals
 * were UNOBSERVED on the live wire even under forced-error probing (S1 + S5 probe: a bogus
 * sessionId / malformed prompt return a JSON-RPC error ON THE session/prompt REQUEST, code -32602,
 * not a separate `error` notification and not a failure {stopReason}). The driver ships DEFENSIVE
 * readers; cases (k)/(l) use fixture constants standing in for those UNobserved shapes, exactly as
 * AC-S5.1 (k)/(l) prescribe.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const resolveKimiBinaryMock = vi.fn<() => Promise<string | null>>();
const isKimiAvailableMock = vi.fn();

vi.mock('../../agent-runtime/kimi-availability', async () => {
  // Keep the REAL KimiUnavailableError class so `instanceof` works in the tests.
  const actual = await vi.importActual<typeof import('../../agent-runtime/kimi-availability')>(
    '../../agent-runtime/kimi-availability',
  );
  return {
    ...actual,
    resolveKimiBinary: () => resolveKimiBinaryMock(),
    isKimiAvailable: () => isKimiAvailableMock(),
  };
});

import { KimiAcpDriver, KimiAcpRunHandle, getKimiAcpDriver } from '../acp-driver';
import { KimiUnavailableError } from '../../agent-runtime/kimi-availability';
import { FakeAcpTransport, fakeAcpTransportFactory } from './fake-acp-transport';
import { getKimiBridgeRegistry } from '../mcp-bridge-registry';
import type { CliStreamCallbacks } from '../../agent-runtime/cli-agentic/contract';
import type { KimiAcpRunOptions, KimiAcpMcpServerEntry } from '../types';
import type { KimiMcpBridge } from '../mcp-http-bridge';

const SESSION_ID = 'session_test_001';

function baseOpts(over: Partial<KimiAcpRunOptions> = {}): KimiAcpRunOptions {
  return {
    workDir: '/tmp/work',
    model: 'kimi-code/kimi-for-coding',
    thinking: true,
    systemPrompt: 'sys',
    surface: 'pipeline',
    ownerKind: 'pipeline',
    runId: 'run-1',
    profile: 'pipeline',
    ...over,
  };
}

/**
 * A responder that answers initialize + session/new + session/prompt. `promptResult`
 * customizes the session/prompt result; default `{stopReason:'end_turn'}`.
 */
function makeResponder(opts: {
  promptResult?: unknown;
  promptDelayMs?: number;
  onPrompt?: () => void;
} = {}) {
  return (method: string): unknown => {
    if (method === 'initialize') return { protocolVersion: 1 };
    if (method === 'session/new') return { sessionId: SESSION_ID };
    if (method === 'session/prompt') {
      opts.onPrompt?.();
      const result = opts.promptResult ?? { stopReason: 'end_turn' };
      if (opts.promptDelayMs) {
        return new Promise((resolve) => setTimeout(() => resolve(result), opts.promptDelayMs));
      }
      return result;
    }
    return {};
  };
}

beforeEach(() => {
  resolveKimiBinaryMock.mockReset();
  resolveKimiBinaryMock.mockResolvedValue('/home/u/.kimi-code/bin/kimi');
  isKimiAvailableMock.mockReset();
  isKimiAvailableMock.mockResolvedValue({
    installed: true,
    version: '0.15.0',
    authenticated: true,
    authMode: 'subscription',
  });
  vi.useRealTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('KimiAcpDriver.createRun + handle wiring', () => {
  it('(a) runs initialize (clientCapabilities:{}) before any session/new', async () => {
    const fake = new FakeAcpTransport();
    fake.responder = makeResponder();
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(baseOpts());

    // handshake happened in createRun.
    expect(fake.requests[0]?.method).toBe('initialize');
    expect(fake.requests[0]?.params).toEqual({ protocolVersion: 1, clientCapabilities: {} });
    // session/new not yet sent (it happens lazily on send()).
    expect(fake.requests.some((r) => r.method === 'session/new')).toBe(false);

    await handle.close();
  });

  it('(b)+(c) session/new returns a sessionId (mcpServers passed empty for non-chat); session/prompt sent as prompt:[{type:text,text}]', async () => {
    const fake = new FakeAcpTransport();
    fake.responder = makeResponder();
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(baseOpts());

    await handle.send('hello world');

    const newReq = fake.requests.find((r) => r.method === 'session/new');
    expect(newReq?.params).toEqual({ cwd: '/tmp/work', mcpServers: [] });

    const promptReq = fake.requests.find((r) => r.method === 'session/prompt');
    expect(promptReq?.params).toEqual({
      sessionId: SESSION_ID,
      prompt: [{ type: 'text', text: 'hello world' }],
    });

    await handle.close();
  });

  it('(d) streaming updates map to callbacks; rawInput rides in_progress and is stashed for completed', async () => {
    const fake = new FakeAcpTransport();
    const seen: { texts: string[]; thinking: string[]; tools: string[]; completes: Array<[string, unknown]> } = {
      texts: [],
      thinking: [],
      tools: [],
      completes: [],
    };
    const cb: CliStreamCallbacks = {
      onText: (t) => seen.texts.push(t),
      onThinking: (t) => seen.thinking.push(t),
      onToolUse: (t) => seen.tools.push(t),
      onToolUseComplete: (t, i) => seen.completes.push([t, i]),
    };
    fake.responder = makeResponder({
      promptDelayMs: 10,
      onPrompt: () => {
        // Stream while the prompt request is in flight.
        fake.pushNotification('session/update', {
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } },
        });
        fake.pushNotification('session/update', {
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'reasoning' } },
        });
        fake.pushNotification('session/update', {
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } },
        });
        fake.pushNotification('session/update', {
          update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Bash', kind: 'execute', status: 'pending' },
        });
        fake.pushNotification('session/update', {
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'in_progress', rawInput: { cmd: 'echo hi' } },
        });
        fake.pushNotification('session/update', {
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed', rawOutput: 'hi' },
        });
      },
    });

    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(baseOpts());
    const res = await handle.send('go', cb);

    expect(seen.texts).toEqual(['Hello ', 'world']);
    expect(res.content).toBe('Hello world'); // thinking NOT in content
    expect(seen.thinking).toEqual(['reasoning']);
    expect(seen.tools).toEqual(['Bash']);
    expect(res.toolUses).toBe(1);
    // rawInput stashed from in_progress, NOT undefined from completed.
    expect(seen.completes).toEqual([['Bash', { cmd: 'echo hi' }]]);

    await handle.close();
  });

  it('(e) session/request_permission server request -> auto-reply approve_always via respond', async () => {
    const fake = new FakeAcpTransport();
    fake.responder = makeResponder();
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(baseOpts());

    fake.pushServerRequest('req-7', 'session/request_permission', {
      sessionId: SESSION_ID,
      options: [
        { optionId: 'approve_once', kind: 'allow_once' },
        { optionId: 'approve_always', kind: 'allow_always' },
        { optionId: 'reject', kind: 'reject_once' },
      ],
    });

    expect(fake.responses).toEqual([
      { id: 'req-7', result: { outcome: { outcome: 'selected', optionId: 'approve_always' } } },
    ]);

    await handle.close();
  });

  it('(e2) session/request_permission for AgentSwarm is DENIED (native swarm hangs over ACP); other tools approved', async () => {
    const fake = new FakeAcpTransport();
    fake.responder = makeResponder();
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(baseOpts());

    // kimi-code's native AgentSwarm -> rejected at the driver (it would hang our ACP client).
    fake.pushServerRequest('req-swarm', 'session/request_permission', {
      sessionId: SESSION_ID,
      toolCall: { toolCallId: 'tc-sw', title: 'AgentSwarm' },
      options: [
        { optionId: 'approve_once', kind: 'allow_once' },
        { optionId: 'approve_always', kind: 'allow_always' },
        { optionId: 'reject', kind: 'reject_once' },
      ],
    });
    // A normal tool (Bash) -> still auto-approved.
    fake.pushServerRequest('req-bash', 'session/request_permission', {
      sessionId: SESSION_ID,
      toolCall: { toolCallId: 'tc-bash', title: 'Bash' },
      options: [
        { optionId: 'approve_always', kind: 'allow_always' },
        { optionId: 'reject', kind: 'reject_once' },
      ],
    });

    expect(fake.responses).toEqual([
      { id: 'req-swarm', result: { outcome: { outcome: 'selected', optionId: 'reject' } } },
      { id: 'req-bash', result: { outcome: { outcome: 'selected', optionId: 'approve_always' } } },
    ]);

    await handle.close();
  });

  it('(e3) sets session mode to yolo right after session/new (autonomous, no manual pause)', async () => {
    const fake = new FakeAcpTransport();
    fake.responder = makeResponder();
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(baseOpts());
    await handle.send('oi'); // session/new is lazy: the first turn triggers it + the mode set

    const idxNew = fake.requests.findIndex((r) => r.method === 'session/new');
    const idxMode = fake.requests.findIndex((r) => r.method === 'session/set_mode');
    expect(idxNew).toBeGreaterThanOrEqual(0);
    expect(idxMode).toBeGreaterThan(idxNew); // mode is set AFTER session/new
    expect(fake.requests[idxMode]?.params).toEqual({ sessionId: SESSION_ID, modeId: 'yolo' });

    await handle.close();
  });

  it('(e4) session/set_mode failure is best-effort (the turn still completes in default mode)', async () => {
    const fake = new FakeAcpTransport();
    fake.responder = (method: string) => {
      if (method === 'session/set_mode') throw new Error('mode not supported by this kimi version');
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: SESSION_ID };
      if (method === 'session/prompt') return { stopReason: 'end_turn' };
      return {};
    };
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(baseOpts());
    const res = await handle.send('go'); // must NOT throw despite set_mode rejecting
    expect(res.status).toBe('finished');
    await handle.close();
  });

  it('(f) end_turn resolves status:finished with zero usage + accumulated content + tool count', async () => {
    const fake = new FakeAcpTransport();
    fake.responder = makeResponder({
      promptDelayMs: 5,
      onPrompt: () => {
        fake.pushNotification('session/update', {
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
        });
        fake.pushNotification('session/update', {
          update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Read', status: 'pending' },
        });
      },
    });
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(baseOpts());
    const res = await handle.send('go');

    expect(res.status).toBe('finished');
    expect(res.content).toBe('done');
    expect(res.toolUses).toBe(1);
    expect(res.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });

    await handle.close();
  });

  it('(g) abort -> session/cancel NOTIFICATION (not request/respond) + resolves status:cancelled', async () => {
    const fake = new FakeAcpTransport();
    const ac = new AbortController();
    fake.responder = makeResponder({
      promptDelayMs: 1000, // hang so the abort wins
      onPrompt: () => {
        setTimeout(() => ac.abort(), 5);
      },
    });
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(baseOpts());
    const res = await handle.send('go', undefined, ac.signal);

    expect(res.status).toBe('cancelled');
    const cancel = fake.notifications.find((n) => n.method === 'session/cancel');
    expect(cancel).toEqual({ method: 'session/cancel', params: { sessionId: SESSION_ID } });
    // cancel was a NOTIFICATION, never a request or respond.
    expect(fake.requests.some((r) => r.method === 'session/cancel')).toBe(false);
    expect(fake.responses).toEqual([]);

    await handle.close();
  });

  it('(h) transport onError (process exit) -> send() REJECTS KimiUnavailableError', async () => {
    const fake = new FakeAcpTransport();
    fake.responder = makeResponder({
      promptDelayMs: 1000,
      onPrompt: () => {
        setTimeout(() => fake.triggerError(new Error('kimi acp exited (code=1)')), 5);
      },
    });
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(baseOpts());

    await expect(handle.send('go')).rejects.toBeInstanceOf(KimiUnavailableError);

    await handle.close();
  });

  it('(i) KI-3 idle backstop: silent turn -> session/cancel NOTIFICATION + REJECTS; timers clear on normal completion', async () => {
    // idle path: emit ONE notification then go silent; tiny idleTimeoutMs.
    const fake = new FakeAcpTransport();
    fake.responder = makeResponder({
      promptDelayMs: 5000, // never resolves within the test window
      onPrompt: () => {
        fake.pushNotification('session/update', {
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } },
        });
        // then silence -> the idle backstop fires
      },
    });
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(baseOpts({ idleTimeoutMs: 30 }));

    await expect(handle.send('go')).rejects.toBeInstanceOf(KimiUnavailableError);
    const cancel = fake.notifications.find((n) => n.method === 'session/cancel');
    expect(cancel).toEqual({ method: 'session/cancel', params: { sessionId: SESSION_ID } });
    expect(fake.requests.some((r) => r.method === 'session/cancel')).toBe(false);

    await handle.close();

    // No spurious cancel on a normal completion (timers cleared).
    const fake2 = new FakeAcpTransport();
    fake2.responder = makeResponder();
    const driver2 = new KimiAcpDriver(fakeAcpTransportFactory(fake2));
    const handle2 = await driver2.createRun(baseOpts({ idleTimeoutMs: 50 }));
    const res = await handle2.send('go');
    expect(res.status).toBe('finished');
    // wait past the idle window to prove no late cancel fires.
    await new Promise((r) => setTimeout(r, 80));
    expect(fake2.notifications.some((n) => n.method === 'session/cancel')).toBe(false);
    await handle2.close();
  });

  it('(k) error notification willRetry:false REJECTS; willRetry:true keeps waiting until a terminal signal', async () => {
    // willRetry:false -> terminal reject.
    const fakeA = new FakeAcpTransport();
    fakeA.responder = makeResponder({
      promptDelayMs: 5000,
      onPrompt: () => {
        fakeA.pushNotification('error', { error: { code: 'forced_failure' }, willRetry: false });
      },
    });
    const driverA = new KimiAcpDriver(fakeAcpTransportFactory(fakeA));
    const handleA = await driverA.createRun(baseOpts());
    await expect(handleA.send('go')).rejects.toBeInstanceOf(KimiUnavailableError);
    await handleA.close();

    // willRetry:true -> NOT terminal; the turn waits until the prompt result lands.
    const fakeB = new FakeAcpTransport();
    let resolvePrompt: ((v: unknown) => void) | null = null;
    fakeB.responder = (method: string): unknown => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: SESSION_ID };
      if (method === 'session/prompt') {
        // emit a retryable error, then complete later via the deferred resolve.
        setTimeout(() => {
          fakeB.pushNotification('error', { error: { code: 'transient' }, willRetry: true });
        }, 5);
        return new Promise((resolve) => {
          resolvePrompt = resolve;
          setTimeout(() => resolvePrompt?.({ stopReason: 'end_turn' }), 30);
        });
      }
      return {};
    };
    const driverB = new KimiAcpDriver(fakeAcpTransportFactory(fakeB));
    const handleB = await driverB.createRun(baseOpts({ idleTimeoutMs: 5000 }));
    const res = await handleB.send('go'); // resolves because willRetry:true did NOT settle it
    expect(res.status).toBe('finished');
    await handleB.close();
  });

  it('(l) failure stopReason -> send() REJECTS (not resolve-as-success)', async () => {
    const fake = new FakeAcpTransport();
    fake.responder = makeResponder({ promptResult: { stopReason: 'refusal' } });
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(baseOpts());

    await expect(handle.send('go')).rejects.toBeInstanceOf(KimiUnavailableError);

    await handle.close();
  });

  it('(j) close() resolves, kills the transport, and a late session/update after close fires no callback', async () => {
    const fake = new FakeAcpTransport();
    fake.responder = makeResponder();
    const onText = vi.fn();
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(baseOpts());
    await handle.send('go', { onText });
    onText.mockClear();

    await expect(handle.close()).resolves.toBeUndefined();
    expect(fake.killed.length).toBeGreaterThan(0);

    // A late notification after close (generation bumped) fires no callback.
    fake.pushNotification('session/update', {
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } },
    });
    expect(onText).not.toHaveBeenCalled();
  });
});

describe('getKimiAcpDriver singleton (AC-S5.2)', () => {
  it('returns the SAME instance across calls', () => {
    expect(getKimiAcpDriver()).toBe(getKimiAcpDriver());
  });
});

describe('createRun runs KI-2 reaping BEFORE register (AC-S5.3)', () => {
  it('reaps the prior same-scope idle handle before registering the new one', async () => {
    // A fresh fake per spawned handle (each Kimi handle owns its own process).
    const tf = async () => {
      const fake = new FakeAcpTransport();
      fake.responder = makeResponder();
      return fake;
    };
    const driver = new KimiAcpDriver(tf);

    const sameScope = baseOpts({
      surface: 'pipeline',
      ownerKind: 'pipeline',
      projectId: 'p1',
      ownerId: 'o1',
      runId: 'run-A',
    });
    const handleA = (await driver.createRun(sameScope)) as KimiAcpRunHandle;
    // Make A reapable: it must have started a turn and not be running.
    await handleA.send('go');
    expect(handleA.status).toBe('completed');

    // A second run in the SAME scope (different runId) triggers reapSameScope -> closes A.
    const handleB = (await driver.createRun(
      baseOpts({
        surface: 'pipeline',
        ownerKind: 'pipeline',
        projectId: 'p1',
        ownerId: 'o1',
        runId: 'run-B',
      }),
    )) as KimiAcpRunHandle;

    // A was reaped (fire-and-forget close); give the microtask queue a tick.
    await new Promise((r) => setTimeout(r, 0));
    expect(handleA.status).toBe('closed');
    expect(handleB.status).toBe('idle');

    await handleB.close();
    await driver.shutdown();
  });

  it('createRun aborts before start when the signal is already aborted', async () => {
    const fake = new FakeAcpTransport();
    fake.responder = makeResponder();
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const ac = new AbortController();
    ac.abort();
    await expect(driver.createRun(baseOpts({ abortSignal: ac.signal }))).rejects.toBeInstanceOf(
      KimiUnavailableError,
    );
  });

  it('createRun throws when the binary is not resolvable', async () => {
    resolveKimiBinaryMock.mockResolvedValueOnce(null);
    const fake = new FakeAcpTransport();
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    await expect(driver.createRun(baseOpts())).rejects.toBeInstanceOf(KimiUnavailableError);
  });
});

describe('isAvailable (contract-mandated delegate)', () => {
  it('maps isKimiAvailable() onto the contract shape (version null -> undefined)', async () => {
    isKimiAvailableMock.mockResolvedValueOnce({
      installed: true,
      version: null,
      authenticated: true,
      authMode: 'subscription',
    });
    const driver = new KimiAcpDriver();
    const a = await driver.isAvailable();
    expect(a).toEqual({
      installed: true,
      authenticated: true,
      authMode: 'subscription',
      version: undefined,
    });
  });
});

describe('KimiAcpDriver.shutdown() reaps registered MCP bridges (AC-B3.4 backstop)', () => {
  function fakeBridge(bridgeId: string, stop: () => Promise<void>): KimiMcpBridge {
    const url = 'http://127.0.0.1:54000/mcp';
    const mcpServerEntry: KimiAcpMcpServerEntry = {
      id: 'lionbridge',
      name: 'LionClaw Bridge',
      type: 'http',
      url,
      headers: [{ name: 'Authorization', value: 'Bearer tok-' + bridgeId }],
      env: [],
    };
    return { url, token: 'tok-' + bridgeId, mcpServerEntry, bridgeId, stop };
  }

  it('a registered live bridge is stopped by driver.shutdown() (no real kimi process)', async () => {
    const registry = getKimiBridgeRegistry();
    await registry.stopAll(); // clean baseline (singleton may carry bridges from earlier suites)

    const stop = vi.fn(async () => undefined);
    registry.register(fakeBridge('b-shutdown', stop));
    expect(registry.size()).toBe(1);

    // A bare driver (no createRun => no transport spawn => no kimi binary) still reaps the registry.
    const driver = new KimiAcpDriver(fakeAcpTransportFactory(new FakeAcpTransport()));
    await driver.shutdown();

    expect(stop).toHaveBeenCalledTimes(1);
    expect(registry.size()).toBe(0);
  });
});
