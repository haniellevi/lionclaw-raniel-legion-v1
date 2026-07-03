/**
 * kimi-acp/__tests__/acp-pipeline-integration.test.ts  (S7, SPEC section 8.4)
 *
 * The acceptance that matters (GROUND-TRUTH section 5): "a Kimi-runtime agent
 * completes a pipeline auto phase end-to-end". Drives the REAL driver against the
 * SCRIPTED `FakeAcpTransport` (no process, no native deps) through a LONG agentic
 * turn: N `tool_call`/`tool_call_update` pairs interleaved with `agent_message_chunk`
 * notifications, then the `session/prompt` result `{stopReason:'end_turn'}`.
 *
 * Asserts (AC-S7.3):
 *   - INCREMENTAL streaming: every `onText`/`onToolUse` fires BEFORE the final resolve
 *     (proven by snapshotting the callback log at the moment the prompt request resolves
 *     and showing it already holds all N tool/text events, not a buffered-to-end dump).
 *   - CLEAN termination with a `CliAgenticResponse` (status:'finished', accumulated
 *     content + tool count).
 *   - The process is REAPED on `close()` (transport `kill` + `waitClosed` called).
 *
 * PLUS the KI-3 wedge/error retriability cases the happy path does NOT cover:
 *   - a WEDGED turn (one notification then silence, tiny injected `idleTimeoutMs`)
 *     REJECTS `send()` with `KimiUnavailableError` (NOT resolve-cancelled), so the
 *     executor's catch runs and the pipeline phase fails+retries.
 *   - an `error`-notification turn (`willRetry:false`) REJECTS `send()`.
 *
 * EXECUTOR-LEVEL note (AC-S7.3 last bullet): `kimi-executor.ts` calls
 * `await handle.send(...)` inside its `try` (L274) and its `catch` (L366) re-throws
 * (`throw err` / re-wrap as KimiUnavailableError|KimiQuotaError) - it NEVER swallows a
 * `send()` rejection into a success `AgentExecutionResult`. So a driver-level wedge/error
 * rejection (proven here) propagates as an executor THROW, failing+retrying the phase. The
 * standalone executor-with-fake-driver test the SPEC section 8.4 also mentions targets the
 * cost/subscription/zero-usage result block (a sibling sprint's executor test); S7's
 * authoritative Files/Tests scope is the driver acceptance + the isolation update, so the
 * KI-3 "throws so the phase retries" contract is gated here at the driver settle boundary it
 * actually originates from.
 *
 * Mocks the SAME native-free set as S5 (`logger`, `kimi-availability`) so it stays off the
 * ABI path. The `app-version` reference in the sprint note is the executor's surface, not the
 * driver's; the driver only needs logger + kimi-availability mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const resolveKimiBinaryMock = vi.fn<() => Promise<string | null>>();
const isKimiAvailableMock = vi.fn();

vi.mock('../../agent-runtime/kimi-availability', async () => {
  // Keep the REAL KimiUnavailableError class so `instanceof` works.
  const actual = await vi.importActual<typeof import('../../agent-runtime/kimi-availability')>(
    '../../agent-runtime/kimi-availability',
  );
  return {
    ...actual,
    resolveKimiBinary: () => resolveKimiBinaryMock(),
    isKimiAvailable: () => isKimiAvailableMock(),
  };
});

import { KimiAcpDriver } from '../acp-driver';
import { KimiUnavailableError } from '../../agent-runtime/kimi-availability';
import { FakeAcpTransport, fakeAcpTransportFactory } from './fake-acp-transport';
import type { CliStreamCallbacks } from '../../agent-runtime/cli-agentic/contract';
import type { KimiAcpRunOptions } from '../types';

const SESSION_ID = 'session_pipeline_001';

function pipelineOpts(over: Partial<KimiAcpRunOptions> = {}): KimiAcpRunOptions {
  return {
    workDir: '/repo',
    model: 'kimi-code/kimi-for-coding',
    thinking: true,
    systemPrompt: 'sys',
    surface: 'pipeline',
    ownerKind: 'pipeline',
    runId: 'run-pipe-1',
    profile: 'pipeline',
    ...over,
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
});

describe('Kimi ACP pipeline acceptance (HAPPY long agentic turn, AC-S7.3)', () => {
  it('streams N tool/text events INCREMENTALLY, terminates cleanly, and reaps on close()', async () => {
    const TOOL_COUNT = 4;
    const fake = new FakeAcpTransport();

    // An ordered log of EVERY streamed callback, in the order the driver fired it. We snapshot
    // this log at the moment the session/prompt request is about to resolve to prove the events
    // arrived BEFORE the final resolve (incremental), not buffered to the end.
    const callbackLog: string[] = [];
    let logAtPromptResolve: string[] | null = null;

    const cb: CliStreamCallbacks = {
      onText: (t) => callbackLog.push(`text:${t}`),
      onThinking: (t) => callbackLog.push(`think:${t}`),
      onToolUse: (t) => callbackLog.push(`tool:${t}`),
      onToolUseComplete: (t) => callbackLog.push(`toolDone:${t}`),
    };

    fake.responder = (method: string): unknown => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: SESSION_ID };
      if (method === 'session/prompt') {
        // Emit a LONG interleaved stream of N tool_call/tool_call_update pairs and text chunks
        // while the prompt request is in flight, THEN resolve end_turn after a tick.
        for (let i = 0; i < TOOL_COUNT; i++) {
          fake.pushNotification('session/update', {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `step ${i} ` },
            },
          });
          fake.pushNotification('session/update', {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `tc${i}`,
              title: `Tool${i}`,
              kind: 'execute',
              status: 'pending',
            },
          });
          fake.pushNotification('session/update', {
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: `tc${i}`,
              status: 'in_progress',
              rawInput: { idx: i },
            },
          });
          fake.pushNotification('session/update', {
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: `tc${i}`,
              status: 'completed',
              rawOutput: `out${i}`,
            },
          });
        }
        fake.pushNotification('session/update', {
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
        });
        return new Promise((resolve) =>
          setTimeout(() => {
            // Snapshot the streamed callbacks at the instant the prompt result lands.
            logAtPromptResolve = [...callbackLog];
            resolve({ stopReason: 'end_turn' });
          }, 10),
        );
      }
      return {};
    };

    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(pipelineOpts());
    const res = await handle.send('run the pipeline phase', cb);

    // INCREMENTAL: at the moment the prompt resolved, the streamed callbacks were ALL already
    // present (not buffered-to-end). The snapshot equals the full log (nothing fired after resolve).
    expect(logAtPromptResolve).not.toBeNull();
    expect(logAtPromptResolve).toEqual(callbackLog);
    // ...and it actually contains every tool + the first text chunk (proves streaming, not a
    // single end-of-turn dump).
    expect(logAtPromptResolve!).toContain('tool:Tool0');
    expect(logAtPromptResolve!).toContain('tool:Tool3');
    expect(logAtPromptResolve!).toContain('text:step 0 ');

    // CLEAN termination: a CliAgenticResponse with accumulated content + tool count.
    expect(res.status).toBe('finished');
    expect(res.toolUses).toBe(TOOL_COUNT);
    expect(res.content).toBe('step 0 step 1 step 2 step 3 done');
    expect(res.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });

    // REAPED on close(): kill + waitClosed both called.
    await handle.close();
    expect(fake.killSpy).toHaveBeenCalled();
    expect(fake.waitClosedSpy).toHaveBeenCalled();
    expect(fake.killed.length).toBeGreaterThan(0);
  });
});

describe('Kimi ACP pipeline wedge/error retriability (KI-3, AC-S7.3)', () => {
  it('a WEDGED turn (silence after one update, tiny idleTimeoutMs) REJECTS send() (not resolve-cancelled)', async () => {
    const fake = new FakeAcpTransport();
    fake.responder = (method: string): unknown => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: SESSION_ID };
      if (method === 'session/prompt') {
        // ONE update, then silence: the no-progress idle backstop must fire.
        fake.pushNotification('session/update', {
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } },
        });
        // Never resolves within the test window.
        return new Promise((resolve) => setTimeout(() => resolve({ stopReason: 'end_turn' }), 5000));
      }
      return {};
    };

    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(pipelineOpts({ idleTimeoutMs: 30 }));

    // KI-3: a wedged turn REJECTS (so the executor's catch fails+retries the phase), it does
    // NOT resolve-cancelled (which a status-resolve would have passed green while being broken).
    await expect(handle.send('go')).rejects.toBeInstanceOf(KimiUnavailableError);

    // The idle backstop best-effort cancels via a session/cancel NOTIFICATION (not a request).
    const cancel = fake.notifications.find((n) => n.method === 'session/cancel');
    expect(cancel).toEqual({ method: 'session/cancel', params: { sessionId: SESSION_ID } });
    expect(fake.requests.some((r) => r.method === 'session/cancel')).toBe(false);

    await handle.close();
  });

  it('an error-notification turn (willRetry:false) REJECTS send()', async () => {
    const fake = new FakeAcpTransport();
    fake.responder = (method: string): unknown => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: SESSION_ID };
      if (method === 'session/prompt') {
        // A terminal error notification arrives mid-turn; the prompt result never lands.
        fake.pushNotification('error', { error: { code: 'forced_failure' }, willRetry: false });
        return new Promise((resolve) => setTimeout(() => resolve({ stopReason: 'end_turn' }), 5000));
      }
      return {};
    };

    const driver = new KimiAcpDriver(fakeAcpTransportFactory(fake));
    const handle = await driver.createRun(pipelineOpts({ idleTimeoutMs: 5000 }));

    await expect(handle.send('go')).rejects.toBeInstanceOf(KimiUnavailableError);

    await handle.close();
  });
});
