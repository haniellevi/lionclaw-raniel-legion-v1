/**
 * SPEC-011 S7 - LegacyBridgeDriver tests.
 *
 * codex-bridge is fully MOCKED (no importOriginal) so NO native deps (better-sqlite3/node-pty)
 * load. Asserts: implementation is legacy-bridge; createRun calls createCodexSession with mapped
 * CodexBridgeOptions; the run handle's send/reply delegate to the mocked bridge session;
 * toLegacyCodexSession(handle).close is a function whose return is NOT a thenable (sync void -
 * GROUND-TRUTH §0.2/§4.1, SPEC-011 §4.2); isAvailable maps bridge availability with
 * implementation legacy-bridge.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';

// ---- Mock logger + codex-bridge (plain factory, no native load) ----
// vi.hoisted so mockSession is available inside the (hoisted) vi.mock factory below.
const { mockSession } = vi.hoisted(() => ({
  mockSession: {
    threadId: 'thread-123' as string | null,
    send: vi.fn().mockResolvedValue({ threadId: 'thread-123', content: 'sent-out' }),
    reply: vi.fn().mockResolvedValue({ threadId: 'thread-123', content: 'reply-out' }),
    close: vi.fn(),
  },
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../../codex-bridge', () => ({
  createCodexSession: vi.fn().mockResolvedValue(mockSession),
  isCodexAvailable: vi
    .fn()
    .mockResolvedValue({ installed: true, version: '0.140.0', authenticated: true }),
  resetCodexPool: vi.fn(),
}));

// ---- Imports after mocks ----
import { LegacyBridgeDriver } from '../legacy-bridge-driver';
import { createCodexSession, isCodexAvailable } from '../../codex-bridge';
import type { CodexRunOptions } from '../types';

function makeOpts(overrides: Partial<CodexRunOptions> = {}): CodexRunOptions {
  return {
    key: {
      surface: 'pipeline',
      runId: 'run-1',
      ownerKind: 'pipeline',
      mcpProfile: 'pipeline',
      projectId: 'proj-7',
      ownerId: 'owner-9',
    },
    model: 'gpt-5-codex',
    cwd: '/tmp/project',
    systemPrompt: 'sys',
    approvalPolicy: 'never',
    sandbox: 'workspace-write',
    reasoningEffort: 'high',
    timeoutMs: 7_200_000,
    ...overrides,
  };
}

describe('LegacyBridgeDriver', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.threadId = 'thread-123';
    (createCodexSession as unknown as Mock).mockResolvedValue(mockSession);
    (isCodexAvailable as unknown as Mock).mockResolvedValue({
      installed: true,
      version: '0.140.0',
      authenticated: true,
    });
  });

  it('(a) implementation === legacy-bridge', () => {
    const driver = new LegacyBridgeDriver();
    expect(driver.implementation).toBe('legacy-bridge');
  });

  it('(b) createRun calls createCodexSession once with mapped CodexBridgeOptions', async () => {
    const driver = new LegacyBridgeDriver();
    await driver.createRun(makeOpts());
    expect(createCodexSession).toHaveBeenCalledTimes(1);
    expect(createCodexSession).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-5-codex',
        cwd: '/tmp/project',
        systemPrompt: 'sys',
        approvalPolicy: 'never',
        sandbox: 'workspace-write',
        reasoningEffort: 'high',
        timeoutMs: 7_200_000,
        projectId: 'proj-7',
        ownerKind: 'pipeline',
        ownerId: 'owner-9',
      }),
    );
  });

  it('createRun maps chat ownerKind from the key', async () => {
    const driver = new LegacyBridgeDriver();
    await driver.createRun(makeOpts({ key: { surface: 'chat', runId: 'r', ownerKind: 'chat', mcpProfile: 'chat' } }));
    expect(createCodexSession).toHaveBeenCalledWith(
      expect.objectContaining({ ownerKind: 'chat' }),
    );
  });

  it('(c) handle send/reply delegate to the mocked bridge session', async () => {
    const driver = new LegacyBridgeDriver();
    const handle = await driver.createRun(makeOpts());
    const ac = new AbortController();
    const cb = { onText: vi.fn() };

    const sendRes = await handle.send('hello', cb, ac.signal);
    expect(mockSession.send).toHaveBeenCalledWith('hello', cb, ac.signal);
    expect(sendRes).toEqual({ threadId: 'thread-123', content: 'sent-out' });

    const replyRes = await handle.reply('again', cb, ac.signal);
    expect(mockSession.reply).toHaveBeenCalledWith('again', cb, ac.signal);
    expect(replyRes).toEqual({ threadId: 'thread-123', content: 'reply-out' });

    expect(handle.implementation).toBe('legacy-bridge');
    expect(handle.threadId).toBe('thread-123');
  });

  it('(d) toLegacyCodexSession(handle).close is a sync function returning void (NOT a thenable)', async () => {
    const driver = new LegacyBridgeDriver();
    const handle = await driver.createRun(makeOpts());
    const adapter = driver.toLegacyCodexSession(handle);
    expect(typeof adapter.close).toBe('function');
    const res = adapter.close();
    expect(res).toBeUndefined();
    // Must not be a Promise - pipeline calls close(): void and would ignore an await.
    expect(typeof (res as unknown as { then?: unknown })?.then).not.toBe('function');
    // The bridge session's synchronous close() must have been invoked.
    expect(mockSession.close).toHaveBeenCalledTimes(1);
  });

  it('toLegacyCodexSession adapter send/reply delegate through the handle', async () => {
    const driver = new LegacyBridgeDriver();
    const handle = await driver.createRun(makeOpts());
    const adapter = driver.toLegacyCodexSession(handle);
    expect(adapter.threadId).toBe('thread-123');
    await adapter.send('x');
    expect(mockSession.send).toHaveBeenCalledWith('x', undefined, undefined);
    await adapter.reply('y');
    expect(mockSession.reply).toHaveBeenCalledWith('y', undefined, undefined);
  });

  it('(e) isAvailable maps bridge availability to CodexAvailability with implementation legacy-bridge', async () => {
    const driver = new LegacyBridgeDriver();
    const avail = await driver.isAvailable();
    expect(avail).toEqual({
      installed: true,
      authenticated: true,
      implementation: 'legacy-bridge',
      version: '0.140.0',
    });
  });

  it('isAvailable maps a null bridge version to undefined', async () => {
    (isCodexAvailable as unknown as Mock).mockResolvedValue({
      installed: true,
      version: null,
      authenticated: false,
    });
    const driver = new LegacyBridgeDriver();
    const avail = await driver.isAvailable();
    expect(avail.version).toBeUndefined();
    expect(avail.installed).toBe(true);
    expect(avail.authenticated).toBe(false);
    expect(avail.implementation).toBe('legacy-bridge');
  });

  it('hasActiveRun is false (legacy bridge does not track by key) and lifecycle no-ops resolve', async () => {
    const driver = new LegacyBridgeDriver();
    expect(driver.hasActiveRun({})).toBe(false);
    await expect(driver.closeScope({}, 'reason')).resolves.toBeUndefined();
    await expect(driver.shutdown()).resolves.toBeUndefined();
  });
});
