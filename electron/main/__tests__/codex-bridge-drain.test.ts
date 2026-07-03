/**
 * codex-bridge-drain.test.ts
 *
 * B4 (SPEC PARTE B): warm-up do gate-kill no codex-bridge.
 *
 * Cobre:
 *  - B4-AC1: kill (resetCodexPool, caminho do gate) + dispatch imediato ->
 *    o novo spawn SO acontece apos o exit REAL do child anterior.
 *  - Timeout do dreno: 3s sem exit -> SIGKILL no child anterior e o slot
 *    prossegue com o novo spawn.
 *  - Dreno via killSlot direto (failInflight por abort) tambem segura o
 *    proximo spawn ate o exit real.
 *  - Seam B6 no-op: com o stub real (sem mock), args e env do spawn ficam
 *    identicos aos atuais (['mcp-server'] + process.env).
 *
 * Mocks: child_process.spawn fake (sem codex real), logger, db, which, fs.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

// ---- Mock logger ----
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// ---- Mock db ----
vi.mock('../db', () => ({
  getSetting: vi.fn().mockReturnValue(undefined),
  getDb: vi.fn(() => ({
    prepare: vi.fn(() => ({
      all: vi.fn(() => []),
    })),
  })),
}));

// ---- Mock which ----
vi.mock('which', () => ({
  default: vi.fn().mockResolvedValue('/usr/local/bin/codex'),
}));

// ---- Mock fs ----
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
  public killSignals: string[] = [];
  public spawnArgs: string[];
  public spawnOptions: Record<string, unknown>;

  constructor(spawnArgs: string[], spawnOptions: Record<string, unknown>) {
    super();
    this.stdin = new FakeStdin();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.spawnArgs = spawnArgs;
    this.spawnOptions = spawnOptions;
  }

  kill(signal?: string): boolean {
    this.killSignals.push(signal ?? 'SIGTERM');
    return true;
  }

  pushLine(msg: unknown): void {
    this.stdout.emit('data', Buffer.from(JSON.stringify(msg) + '\n'));
  }

  die(code: number | null = 0): void {
    this.emit('exit', code);
  }
}

let spawnedChildren: FakeChild[] = [];

vi.mock('child_process', () => ({
  spawn: vi.fn((_cmd: string, args: string[], options: Record<string, unknown>) => {
    const child = new FakeChild(args, options);
    spawnedChildren.push(child);
    return child;
  }),
}));

// ---- Import bridge AFTER mocks ----
import {
  createCodexSession,
  resetCodexPool,
  CodexUnavailableError,
  _resetPoolForTesting,
} from '../codex-bridge';

// ---- Helpers ----

async function waitForSpawn(n: number, timeout = 3000): Promise<void> {
  await vi.waitUntil(() => spawnedChildren.length >= n, { timeout });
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
  await vi.waitUntil(() => {
    const lines = child.stdin.parsedLines();
    return lines.some((l) => l['method'] === 'tools/call');
  }, { timeout: 3000 });
}

function findLastRequestId(child: FakeChild): number {
  const lines = child.stdin.parsedLines();
  const toolsCalls = lines.filter((l) => l['method'] === 'tools/call');
  if (toolsCalls.length === 0) throw new Error('No tools/call found in stdin');
  const last = toolsCalls[toolsCalls.length - 1] as { id: number };
  return last.id;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeCodexEvent(
  requestId: number,
  threadId: string,
  msgType: string,
  extra: Record<string, unknown> = {},
): unknown {
  return {
    jsonrpc: '2.0',
    method: 'codex/event',
    params: {
      _meta: { requestId, threadId },
      msg: { type: msgType, thread_id: threadId, ...extra },
    },
  };
}

/** Sobe uma sessao viva (spawn + handshake + tools/call) e devolve o child. */
async function spawnLiveSession(opts: Parameters<typeof createCodexSession>[0]) {
  const session = await createCodexSession(opts);
  const before = spawnedChildren.length;
  const responsePromise = session.send('test prompt', {});
  await waitForSpawn(before + 1);
  const child = spawnedChildren[spawnedChildren.length - 1];
  completeHandshake(child);
  await waitForToolsCall(child);
  return { session, child, responsePromise };
}

// ---- Tests ----

describe('codex-bridge B4 - drain do killSlot (warm-up do gate-kill)', () => {
  beforeEach(() => {
    spawnedChildren = [];
    vi.clearAllMocks();
    _resetPoolForTesting();
  });

  // ---------------------------------------------------------------------------
  // B4-AC1: kill + dispatch imediato -> spawn novo SO apos exit real
  // ---------------------------------------------------------------------------

  it('B4-AC1: kill no gate + dispatch imediato so spawna apos o exit REAL do child anterior', async () => {
    const first = await spawnLiveSession({
      model: 'gpt-5.5',
      cwd: '/tmp/test',
      projectId: 'proj-gate',
      ownerKind: 'pipeline',
    });
    first.responsePromise.catch(() => { /* rejeitado pelo reset */ });
    const oldChild = first.child;

    // Kill no gate (mesmo caminho do maybeKillIdleCodexOnGate)
    resetCodexPool('proj-gate');
    expect(oldChild.killSignals).toContain('SIGTERM');

    // Dispatch imediato (fase seguinte) no mesmo projeto
    const second = await createCodexSession({
      model: 'gpt-5.5',
      cwd: '/tmp/test',
      projectId: 'proj-gate',
      ownerKind: 'pipeline',
    });
    const secondResponse = second.send('next phase', {});

    // Janela de dreno: NENHUM spawn novo enquanto o child antigo nao deu exit
    await delay(150);
    expect(spawnedChildren).toHaveLength(1);

    // Exit REAL do child antigo libera o slot
    oldChild.die(0);
    await waitForSpawn(2);
    const newChild = spawnedChildren[1];
    expect(newChild).not.toBe(oldChild);

    // Exit veio ANTES do timeout do dreno: sem SIGKILL
    expect(oldChild.killSignals).not.toContain('SIGKILL');

    // A nova fase roda normalmente no processo novo
    completeHandshake(newChild);
    await waitForToolsCall(newChild);
    const reqId = findLastRequestId(newChild);
    newChild.pushLine(makeCodexEvent(reqId, 'thread_drain_ok', 'agent_message_content_delta', { delta: 'ok' }));
    newChild.pushLine(makeCodexEvent(reqId, 'thread_drain_ok', 'task_complete', {}));

    const response = await secondResponse;
    expect(response.content).toBe('ok');
  });

  // ---------------------------------------------------------------------------
  // Timeout do dreno: 3s sem exit -> SIGKILL e prossegue
  // ---------------------------------------------------------------------------

  it('dreno com timeout: sem exit em 3s -> SIGKILL no anterior e o spawn novo prossegue', async () => {
    const first = await spawnLiveSession({
      model: 'gpt-5.5',
      cwd: '/tmp/test',
      projectId: 'proj-stuck',
      ownerKind: 'pipeline',
    });
    first.responsePromise.catch(() => { /* rejeitado pelo reset */ });
    const oldChild = first.child;

    resetCodexPool('proj-stuck');

    const second = await createCodexSession({
      model: 'gpt-5.5',
      cwd: '/tmp/test',
      projectId: 'proj-stuck',
      ownerKind: 'pipeline',
    });
    void second.send('next phase', {}).catch(() => { /* nao concluimos o turno */ });

    // O child antigo NUNCA emite exit -> aos 3s o dreno SIGKILLa e libera
    await waitForSpawn(2, 5000);
    expect(oldChild.killSignals).toContain('SIGKILL');
    expect(spawnedChildren[1]).not.toBe(oldChild);
  }, 10000);

  // ---------------------------------------------------------------------------
  // Dreno via killSlot direto (failInflight por abort)
  // ---------------------------------------------------------------------------

  it('killSlot via abort tambem drena: proximo dispatch aguarda o exit real', async () => {
    const session = await createCodexSession({ model: 'gpt-5.5', cwd: '/tmp/test' });
    const controller = new AbortController();
    const responsePromise = session.send('abort me', {}, controller.signal);

    await waitForSpawn(1);
    const oldChild = spawnedChildren[0];
    completeHandshake(oldChild);
    await waitForToolsCall(oldChild);

    // Abort -> failInflight -> killSlot (dreno registrado no slot)
    controller.abort();
    await expect(responsePromise).rejects.toBeInstanceOf(CodexUnavailableError);
    expect(oldChild.killSignals).toContain('SIGTERM');
    // Libera o slot (sessionCount) pra que o dispatch novo caia no MESMO
    // slot que esta drenando - e o cenario que o B4 protege.
    session.close();

    // Dispatch novo no pool: deve aguardar o exit real do child abortado
    const second = await createCodexSession({ model: 'gpt-5.5', cwd: '/tmp/test' });
    void second.send('after abort', {}).catch(() => { /* nao concluimos o turno */ });

    await delay(150);
    expect(spawnedChildren).toHaveLength(1);

    oldChild.die(0);
    await waitForSpawn(2);
    expect(spawnedChildren).toHaveLength(2);
  });

  // ---------------------------------------------------------------------------
  // Seam B6 no-op: spawn identico ao atual (AC "Seam no-op")
  // ---------------------------------------------------------------------------

  it('seam no-op: com o stub real, args e env do spawn ficam identicos aos atuais', async () => {
    const { spawn: spawnFn } = await import('child_process');
    const spawnMock = spawnFn as unknown as ReturnType<typeof vi.fn>;

    const { child } = await spawnLiveSession({ model: 'gpt-5.5', cwd: '/tmp/test' });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [cmd, args, options] = spawnMock.mock.calls[0] as [string, string[], Record<string, unknown>];
    expect(cmd).toBe('/usr/local/bin/codex');
    // Stub retorna { args: [] } -> argv exatamente como antes do seam
    expect(args).toEqual(['mcp-server']);
    // Stub nao define env -> bridge usa process.env (comportamento atual)
    expect(options['env']).toBe(process.env);
    expect(options['stdio']).toEqual(['pipe', 'pipe', 'pipe']);
    expect(child.spawnArgs).toEqual(['mcp-server']);
  });
});
