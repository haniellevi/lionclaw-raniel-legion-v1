/**
 * codex-bridge-ownerKind.test.ts
 *
 * SPEC-001 Sprint 3 (SP-3.10): semantic do ownerKind no codex-bridge pool.
 *
 * Cobertura (3 cenarios obrigatorios pelo SPEC):
 *  (a) Dois slots no mesmo projectId, um 'chat' e outro 'pipeline'.
 *      `resetCodexPool(projectId)` mata APENAS o slot pipeline.
 *      Rule #2 invariant: chat sobrevive a phase resets.
 *  (b) Mesmo setup. `resetCodexPool()` (sem argumento) mata AMBOS.
 *      Rule #2 invariant #2: no-arg branch e legado/inalterado.
 *  (c) Sessao criada SEM ownerKind comporta-se exatamente como pipeline
 *      (slot e atingido por `resetCodexPool(projectId)`).
 *      Rule #2 invariant #1: o default e 'pipeline'.
 *
 * Reusa o padrao de mocks de codex-pool-projectid.test.ts (FakeChild + spawn mock).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

// ---- Mocks ----

vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('../db', () => ({
  getSetting: vi.fn().mockReturnValue(undefined),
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

// ---- Fake child process ----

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
  stdin: FakeStdin;
  stdout: EventEmitter;
  stderr: EventEmitter;
  public killed = false;
  public killSignal: string | undefined;

  constructor() {
    super();
    this.stdin = new FakeStdin();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
  }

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

// ---- Import bridge AFTER mocks ----

import {
  createCodexSession,
  resetCodexPool,
  _resetPoolForTesting,
} from '../codex-bridge';

// ---- Helpers ----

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

/**
 * Cria uma sessao codex com ownerKind/ownerId/projectId, dispara o spawn (via
 * send), completa o handshake e aguarda tools/call - garantindo slot vivo
 * quando o teste chama resetCodexPool.
 */
async function spawnLiveSession(args: {
  projectId?: string;
  ownerKind?: 'chat' | 'pipeline';
  ownerId?: string;
  label: string;
}) {
  const session = await createCodexSession({
    model: 'gpt-5.5',
    cwd: `/tmp/${args.label}`,
    projectId: args.projectId,
    ownerKind: args.ownerKind,
    ownerId: args.ownerId,
  });
  const childCountBefore = spawnedChildren.length;
  void session.send('test prompt', {}).catch(() => { /* tolerate abort/reject */ });
  await waitForSpawn(childCountBefore + 1);
  const child = spawnedChildren[spawnedChildren.length - 1];
  completeHandshake(child);
  await waitForToolsCall(child);
  return { session, child };
}

// ---- Tests ----

describe('codex-bridge SPEC-001 SP-3.10 - ownerKind semantics', () => {
  beforeEach(() => {
    spawnedChildren = [];
    vi.clearAllMocks();
    _resetPoolForTesting();
  });

  // ---------------------------------------------------------------------------
  // (a) resetCodexPool(projectId) mata APENAS pipeline; chat sobrevive.
  // ---------------------------------------------------------------------------

  it('(a) reset(projectId): mata so pipeline, preserva chat no mesmo projectId', async () => {
    const chatSlot = await spawnLiveSession({
      projectId: 'X',
      ownerKind: 'chat',
      ownerId: 'chat-session-1',
      label: 'chat',
    });
    const pipelineSlot = await spawnLiveSession({
      projectId: 'X',
      ownerKind: 'pipeline',
      label: 'pipeline',
    });

    expect(spawnedChildren).toHaveLength(2);
    expect(chatSlot.child.killed).toBe(false);
    expect(pipelineSlot.child.killed).toBe(false);

    // Phase reset do projeto X
    resetCodexPool('X');

    // pipeline morre
    expect(pipelineSlot.child.killed).toBe(true);
    expect(pipelineSlot.child.killSignal).toBe('SIGTERM');
    // chat sobrevive (Rule #2 invariant)
    expect(chatSlot.child.killed).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // (b) resetCodexPool() sem argumento mata TUDO (legado, Rule #2 invariant #2).
  // ---------------------------------------------------------------------------

  it('(b) reset() sem argumento mata chat E pipeline (legado preservado)', async () => {
    const chatSlot = await spawnLiveSession({
      projectId: 'X',
      ownerKind: 'chat',
      ownerId: 'chat-session-1',
      label: 'chat',
    });
    const pipelineSlot = await spawnLiveSession({
      projectId: 'X',
      ownerKind: 'pipeline',
      label: 'pipeline',
    });

    expect(spawnedChildren).toHaveLength(2);

    // Reset global (sem projectId) - branch legado, inalterado por esta SPEC.
    resetCodexPool();

    expect(chatSlot.child.killed).toBe(true);
    expect(chatSlot.child.killSignal).toBe('SIGTERM');
    expect(pipelineSlot.child.killed).toBe(true);
    expect(pipelineSlot.child.killSignal).toBe('SIGTERM');
  });

  // ---------------------------------------------------------------------------
  // (c) Sessao sem ownerKind comporta-se como pipeline (Rule #2 invariant #1).
  // ---------------------------------------------------------------------------

  it('(c) sessao SEM ownerKind comporta-se como pipeline (default e pipeline)', async () => {
    // Slot 1: sem ownerKind, mesmo projectId.
    const noKindSlot = await spawnLiveSession({
      projectId: 'X',
      // ownerKind: undefined
      label: 'no-kind',
    });
    // Slot 2: explicitamente pipeline, mesmo projectId.
    const pipelineSlot = await spawnLiveSession({
      projectId: 'X',
      ownerKind: 'pipeline',
      label: 'pipeline',
    });
    // Slot 3: explicitamente chat, mesmo projectId, controle.
    const chatSlot = await spawnLiveSession({
      projectId: 'X',
      ownerKind: 'chat',
      label: 'chat',
    });

    expect(spawnedChildren).toHaveLength(3);

    resetCodexPool('X');

    // Sessao sem ownerKind MORRE - comporta-se como pipeline.
    expect(noKindSlot.child.killed).toBe(true);
    // Pipeline explicito MORRE.
    expect(pipelineSlot.child.killed).toBe(true);
    // Chat sobrevive.
    expect(chatSlot.child.killed).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Sanity extra: reset(projectId) que nao match nao toca nenhum slot.
  // ---------------------------------------------------------------------------

  it('reset(projectId) que nao match deixa slots intactos (chat ou pipeline)', async () => {
    const chatSlot = await spawnLiveSession({
      projectId: 'X',
      ownerKind: 'chat',
      label: 'chat',
    });
    const pipelineSlot = await spawnLiveSession({
      projectId: 'Y',
      ownerKind: 'pipeline',
      label: 'pipeline',
    });

    resetCodexPool('Z');

    expect(chatSlot.child.killed).toBe(false);
    expect(pipelineSlot.child.killed).toBe(false);
  });
});
