/**
 * codex-bridge-stillborn.test.ts
 *
 * B5 (SPEC PARTE B): watchdog de natimorto por rollout no codex-bridge.
 *
 * Assinatura: sessao saudavel cria ~/.codex/sessions/YYYY/MM/DD/
 * rollout-*-<threadId>.jsonl logo apos o task_started; natimorto ACKa o
 * session_configured e NUNCA cria o arquivo.
 *
 * Cobre os 3 cenarios do B5-AC1 (fs e timers mockados):
 *  1. configured + SEM rollout + SEM eventos em 3min -> kill do child +
 *     failInflight('codex natimorto: sessao nunca iniciou').
 *  2. configured + rollout EXISTE -> nada acontece (sessao viva pensando).
 *     Inclui variante do rollout no dia ANTERIOR (virada de meia-noite).
 *  3. configured + evento real posterior -> check cancelado (nem o fs e
 *     consultado), pensamento longo legitimo nao e morto.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

// ---- fs.readdirSync controlavel (hoisted por causa do vi.mock) ----
const { readdirMock } = vi.hoisted(() => ({
  readdirMock: vi.fn<(dir: string) => string[]>(() => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }),
}));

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

// ---- Mock fs (existsSync p/ deteccao de binario + readdirSync p/ rollout) ----
vi.mock('fs', () => ({
  default: {
    existsSync: vi.fn().mockReturnValue(true),
    readdirSync: (dir: string) => readdirMock(dir),
  },
  existsSync: vi.fn().mockReturnValue(true),
  readdirSync: (dir: string) => readdirMock(dir),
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

  constructor() {
    super();
    this.stdin = new FakeStdin();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
  }

  kill(signal?: string): boolean {
    this.killSignals.push(signal ?? 'SIGTERM');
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
  CodexUnavailableError,
  _resetPoolForTesting,
} from '../codex-bridge';

// ---- Helpers ----

const STILLBORN_DELAY_MS = 180_000; // 3min (espelha a constante do bridge)

async function waitForSpawn(n: number): Promise<void> {
  await vi.waitUntil(() => spawnedChildren.length >= n, { timeout: 3000 });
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

/**
 * Setup com timers REAIS: sessao + spawn + handshake + tools/call.
 * Os timers fake sao ligados pelo teste ANTES de empurrar o session_configured
 * (e o que cria o setTimeout de 3min do watchdog).
 */
async function setupSession(threadId: string) {
  const session = await createCodexSession({ model: 'gpt-5.5', cwd: '/tmp/test' });
  const responsePromise = session.send('test prompt', {});
  await waitForSpawn(1);
  const child = spawnedChildren[0];
  completeHandshake(child);
  await waitForToolsCall(child);
  const reqId = findLastRequestId(child);
  return { session, child, reqId, threadId, responsePromise };
}

// ---- Tests ----

describe('codex-bridge B5 - watchdog de natimorto por rollout', () => {
  beforeEach(() => {
    spawnedChildren = [];
    vi.clearAllMocks();
    // default: nenhuma pasta de sessoes existe (sem rollout)
    readdirMock.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    _resetPoolForTesting();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ---------------------------------------------------------------------------
  // Cenario 1: natimorto -> kill + fail
  // ---------------------------------------------------------------------------

  it('natimorto: configured + sem rollout + sem eventos em 3min -> kill do child + failInflight', async () => {
    const { child, reqId, responsePromise } = await setupSession('thread_stillborn');
    // Handler anexado ANTES do disparo do watchdog (a rejeicao acontece
    // dentro do tick fake; sem handler viraria unhandled rejection).
    const settledWith = responsePromise.then(
      () => new Error('esperava rejeicao'),
      (err: unknown) => err,
    );

    vi.useFakeTimers();
    child.pushLine(makeCodexEvent(reqId, 'thread_stillborn', 'session_configured', {}));

    await vi.advanceTimersByTimeAsync(STILLBORN_DELAY_MS);
    vi.useRealTimers();

    const err = await settledWith;
    expect(err).toBeInstanceOf(CodexUnavailableError);
    expect((err as Error).message).toBe('codex natimorto: sessao nunca iniciou');

    // O check consultou o fs (dia local + dia anterior) e matou o child
    expect(readdirMock).toHaveBeenCalled();
    const firstDir = readdirMock.mock.calls[0][0];
    expect(firstDir).toContain('.codex');
    expect(firstDir).toContain('sessions');
    expect(child.killSignals).toContain('SIGTERM');
  });

  // ---------------------------------------------------------------------------
  // Cenario 2: rollout existe -> nada acontece
  // ---------------------------------------------------------------------------

  it('rollout existe: configured + arquivo presente -> nada e morto, turno conclui depois', async () => {
    // Qualquer pasta de dia retorna o rollout do thread (evita flake de meia-noite)
    readdirMock.mockImplementation(() => [
      'rollout-2026-06-10T12-00-00-thread_alive.jsonl',
    ]);

    const { child, reqId, responsePromise } = await setupSession('thread_alive');

    vi.useFakeTimers();
    child.pushLine(makeCodexEvent(reqId, 'thread_alive', 'session_configured', {}));

    await vi.advanceTimersByTimeAsync(STILLBORN_DELAY_MS);
    vi.useRealTimers();

    // Check rodou, achou o rollout e NAO matou a sessao
    expect(readdirMock).toHaveBeenCalled();
    expect(child.killSignals).toHaveLength(0);

    // O turno conclui normalmente depois (pensamento longo legitimo)
    child.pushLine(makeCodexEvent(reqId, 'thread_alive', 'agent_message_content_delta', { delta: 'pronto' }));
    child.pushLine(makeCodexEvent(reqId, 'thread_alive', 'task_complete', {}));
    const response = await responsePromise;
    expect(response.content).toBe('pronto');
    expect(response.status).toBe('completed');
  });

  it('virada de meia-noite: rollout apenas na pasta do dia ANTERIOR tambem conta como vivo', async () => {
    // 1a chamada (dia local): pasta inexistente; 2a (dia anterior): rollout la
    readdirMock
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      })
      .mockImplementationOnce(() => ['rollout-2026-06-09T23-59-59-thread_midnight.jsonl']);

    const { child, reqId, responsePromise } = await setupSession('thread_midnight');

    vi.useFakeTimers();
    child.pushLine(makeCodexEvent(reqId, 'thread_midnight', 'session_configured', {}));

    await vi.advanceTimersByTimeAsync(STILLBORN_DELAY_MS);
    vi.useRealTimers();

    expect(readdirMock).toHaveBeenCalledTimes(2);
    expect(child.killSignals).toHaveLength(0);

    child.pushLine(makeCodexEvent(reqId, 'thread_midnight', 'task_complete', { last_agent_message: 'fim' }));
    const response = await responsePromise;
    expect(response.status).toBe('completed');
  });

  // ---------------------------------------------------------------------------
  // Cenario 3: evento posterior cancela o check
  // ---------------------------------------------------------------------------

  it('evento real pos-configured cancela o check (fs nem e consultado)', async () => {
    const { child, reqId, responsePromise } = await setupSession('thread_busy');

    vi.useFakeTimers();
    child.pushLine(makeCodexEvent(reqId, 'thread_busy', 'session_configured', {}));
    // Evento REAL depois do configured: sessao viva
    child.pushLine(makeCodexEvent(reqId, 'thread_busy', 'agent_reasoning_delta', { delta: 'pensando...' }));

    await vi.advanceTimersByTimeAsync(STILLBORN_DELAY_MS);
    vi.useRealTimers();

    // Check cancelado: rollout NUNCA foi procurado e nada foi morto
    expect(readdirMock).not.toHaveBeenCalled();
    expect(child.killSignals).toHaveLength(0);

    child.pushLine(makeCodexEvent(reqId, 'thread_busy', 'agent_message_content_delta', { delta: 'resultado' }));
    child.pushLine(makeCodexEvent(reqId, 'thread_busy', 'task_complete', {}));
    const response = await responsePromise;
    expect(response.content).toBe('resultado');
  });

  it('task_complete antes dos 3min: check nao dispara (settle limpa o timer)', async () => {
    const { child, reqId, responsePromise } = await setupSession('thread_fast');

    vi.useFakeTimers();
    child.pushLine(makeCodexEvent(reqId, 'thread_fast', 'session_configured', {}));
    child.pushLine(makeCodexEvent(reqId, 'thread_fast', 'agent_message_content_delta', { delta: 'rapido' }));
    child.pushLine(makeCodexEvent(reqId, 'thread_fast', 'task_complete', {}));

    await vi.advanceTimersByTimeAsync(STILLBORN_DELAY_MS);
    vi.useRealTimers();

    const response = await responsePromise;
    expect(response.content).toBe('rapido');
    expect(readdirMock).not.toHaveBeenCalled();
    expect(child.killSignals).toHaveLength(0);
  });
});
