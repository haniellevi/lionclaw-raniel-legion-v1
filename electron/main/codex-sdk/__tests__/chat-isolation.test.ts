/**
 * SPEC-001 Sprint 9 SP-9.9: chat-isolation.test.ts
 *
 * SPEC §11.2 + cross-sprint reviewer checklist guarantee: a chat-owned
 * Codex session (ownerKind='chat') MUST survive a pipeline-scoped
 * `resetCodexPool(projectId)` call. This protects active chat turns from
 * pipeline phase boundary churn.
 *
 * Strategy:
 *   - Spawn a chat session via `createChatCodexSession` (the SP-9.2 helper
 *     that injects ownerKind='chat').
 *   - Call `resetCodexPool('any-pipeline-id')`.
 *   - Assert the underlying child process is still alive.
 *
 * Mocks mirror codex-bridge-ownerKind.test.ts so we run against the real
 * codex-bridge module without a live `codex` binary on disk.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('../../db', () => ({
  getSetting: vi.fn().mockReturnValue(undefined),
  getAgent: vi.fn().mockReturnValue(undefined),
  getAllAgents: () => [],
  getActiveAgent: () => undefined,
  getAllMCPServers: () => [],
  getPermissionBypass: () => false,
}));

vi.mock('../../paths', () => ({
  getLionClawHome: () => '/tmp/lionclaw-chat-isolation',
  getAgentCwd: () => '/tmp/lionclaw-chat-isolation',
  getBackgroundCwd: () => '/tmp/lionclaw-chat-isolation/background',
}));

vi.mock('../../prompt-builder', () => ({
  buildSystemPrompt: () => 'lion-system-prompt-stub',
  loadGeneratedAgentContext: () => 'claude-md-persona-stub',
}));

vi.mock('which', () => ({
  default: vi.fn().mockResolvedValue('/usr/local/bin/codex'),
}));

vi.mock('fs', () => ({
  default: {
    existsSync: vi.fn().mockReturnValue(true),
  },
  existsSync: vi.fn().mockReturnValue(true),
}));

class FakeStdin {
  public written: string[] = [];
  write(data: string): boolean {
    this.written.push(data);
    return true;
  }
  parsedLines(): Array<Record<string, unknown>> {
    return this.written
      .join('')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  }
}

class FakeChild extends EventEmitter {
  stdin = new FakeStdin();
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  public killed = false;
  public killSignal: string | undefined;

  kill(signal?: string): boolean {
    this.killed = true;
    this.killSignal = signal;
    return true;
  }

  pushLine(msg: unknown): void {
    this.stdout.emit('data', Buffer.from(JSON.stringify(msg) + '\n'));
  }
}

let spawnedChildren: FakeChild[] = [];

vi.mock('child_process', () => ({
  spawn: vi.fn(() => {
    const child = new FakeChild();
    spawnedChildren.push(child);
    return child;
  }),
}));

import { resetCodexPool, _resetPoolForTesting } from '../../codex-bridge';
import { createChatCodexSession } from '../session';

async function waitForSpawn(n: number): Promise<void> {
  await vi.waitFor(() => spawnedChildren.length >= n, { timeout: 3000 });
}

function completeHandshake(child: FakeChild): void {
  child.pushLine({
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      serverInfo: { name: 'codex-mcp-server', version: '0.1.0' },
    },
  });
}

async function waitForToolsCall(child: FakeChild): Promise<void> {
  await vi.waitFor(() => {
    const lines = child.stdin.parsedLines();
    return lines.some((l) => l['method'] === 'tools/call');
  }, { timeout: 3000 });
}

function getFirstToolsCall(child: FakeChild): Record<string, unknown> {
  const call = child.stdin.parsedLines().find((l) => l['method'] === 'tools/call');
  if (!call) throw new Error('tools/call not found');
  return call;
}

describe('Codex SDK chat isolation (SP-9.9)', () => {
  beforeEach(() => {
    spawnedChildren = [];
    vi.clearAllMocks();
    _resetPoolForTesting();
  });

  it('chat session survives resetCodexPool(<pipeline-id>)', async () => {
    // Spawn the chat session via the SP-9.2 helper.
    const session = await createChatCodexSession({
      sessionId: 'chat-session-1',
      model: 'gpt-5.5',
    });

    // Trigger spawn by issuing a send. We do not await completion - the
    // fake child never resolves a final response; we only need the slot
    // to exist in the pool.
    const sendPromise = session
      .send('hello', {})
      .catch(() => { /* expected: never settles in this test */ });
    await waitForSpawn(1);
    const chatChild = spawnedChildren[0];
    completeHandshake(chatChild);
    await waitForToolsCall(chatChild);

    // Pipeline phase boundary in some OTHER project.
    resetCodexPool('some-pipeline-project-id');

    // Chat must survive (Rule #2 invariant #4 / SPEC §11.2).
    expect(chatChild.killed).toBe(false);

    // Cleanup: explicit close + tolerate the lingering send.
    session.close();
    void sendPromise;
  });

  it('uses read-only sandbox for onboarding chat sessions', async () => {
    const session = await createChatCodexSession({
      sessionId: 'onboarding-session-1',
      model: 'gpt-5.5',
      isOnboarding: true,
    });

    const sendPromise = session
      .send('hello', {})
      .catch(() => { /* expected: never settles in this test */ });
    await waitForSpawn(1);
    const chatChild = spawnedChildren[0];
    completeHandshake(chatChild);
    await waitForToolsCall(chatChild);

    const call = getFirstToolsCall(chatChild);
    const params = call['params'] as Record<string, unknown>;
    const args = params['arguments'] as Record<string, unknown>;
    expect(args['sandbox']).toBe('read-only');
    expect(args['prompt']).not.toContain('## Capabilities');

    session.close();
    void sendPromise;
  });
});
