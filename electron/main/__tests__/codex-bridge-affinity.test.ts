/**
 * codex-bridge-affinity.test.ts
 *
 * FINDING-2 (SPEC PARTE B): afinidade de slot por fingerprint de spawn-extras.
 *
 * Motivo (verificado no codigo): close() mantem o child vivo ate o
 * resetCodexPool; sem afinidade uma sessao de chat herdaria child spawnado
 * para pipeline (sem nenhum MCP, quando B6 entrar) e uma fase herdaria child
 * de chat (com os 21 servers).
 *
 * Cobre (getPipelineCodexSpawnExtras MOCKADO):
 *  - fingerprints IGUAIS (caso do stub no-op): reuso do child vivo sem
 *    respawn - comportamento atual preservado, inclusive cruzando ownerKind.
 *  - chat apos pipeline no MESMO slot com extras divergentes -> drain (B4) +
 *    respawn com os args de chat. (Divergencia descoberta no dispatch, o
 *    cenario residual que o ensureSlotAlive cobre.)
 *  - vice-versa: pipeline apos chat -> drain + respawn com args de pipeline.
 *  - preferencia do pickAvailableSlot: com extras divergentes desde o inicio,
 *    a sessao entrante NAO herda o child de outro ownerKind - vai pra outro
 *    slot e o child antigo nem e tocado.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

// ---- Seam mockado (hoisted) ----
const { spawnExtrasMock } = vi.hoisted(() => ({
  spawnExtrasMock: vi.fn<(ownerKind?: 'chat' | 'pipeline') => { args: string[]; env?: NodeJS.ProcessEnv }>(
    () => ({ args: [] }),
  ),
}));

vi.mock('../codex-pipeline-config', () => ({
  getPipelineCodexSpawnExtras: spawnExtrasMock,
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

  constructor(spawnArgs: string[]) {
    super();
    this.stdin = new FakeStdin();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.spawnArgs = spawnArgs;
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
  spawn: vi.fn((_cmd: string, args: string[]) => {
    const child = new FakeChild(args);
    spawnedChildren.push(child);
    return child;
  }),
}));

// ---- Import bridge AFTER mocks ----
import {
  createCodexSession,
  _resetPoolForTesting,
} from '../codex-bridge';

// ---- Extras usados nos cenarios ----

const PIPELINE_EXTRAS = { args: ['-c', 'mcp_servers={}'] };
const CHAT_EXTRAS = { args: [] as string[] };

// ---- Helpers ----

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

async function waitForToolsCall(child: FakeChild, count = 1): Promise<void> {
  await vi.waitUntil(() => {
    const lines = child.stdin.parsedLines();
    return lines.filter((l) => l['method'] === 'tools/call').length >= count;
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

/** Conclui o turno corrente do child (task_complete) e resolve o send. */
function completeTurn(child: FakeChild, threadId: string): void {
  const reqId = findLastRequestId(child);
  child.pushLine(makeCodexEvent(reqId, threadId, 'task_complete', { last_agent_message: 'done' }));
}

/**
 * Sobe uma sessao, roda um turno completo e fecha (close mantem o child vivo
 * no slot - e exatamente o estado que dispara a afinidade).
 */
async function runAndCloseSession(ownerKind: 'chat' | 'pipeline', threadId: string): Promise<FakeChild> {
  const session = await createCodexSession({ model: 'gpt-5.5', cwd: '/tmp/test', ownerKind });
  const before = spawnedChildren.length;
  const responsePromise = session.send('first turn', {});
  await waitForSpawn(before + 1);
  const child = spawnedChildren[spawnedChildren.length - 1];
  completeHandshake(child);
  await waitForToolsCall(child);
  completeTurn(child, threadId);
  await responsePromise;
  session.close();
  return child;
}

// ---- Tests ----

describe('codex-bridge FINDING-2 - afinidade de slot por spawn-extras', () => {
  beforeEach(() => {
    spawnedChildren = [];
    vi.clearAllMocks();
    // Default: stub no-op (fingerprint identico pra todos os ownerKinds)
    spawnExtrasMock.mockImplementation(() => ({ args: [] }));
    _resetPoolForTesting();
  });

  // ---------------------------------------------------------------------------
  // Caso do stub: fingerprints iguais -> reuso sem respawn (comportamento atual)
  // ---------------------------------------------------------------------------

  it('fingerprints IGUAIS (stub no-op): sessao nova reusa o child vivo sem respawn, mesmo cruzando ownerKind', async () => {
    const firstChild = await runAndCloseSession('pipeline', 'thread_stub_1');
    expect(spawnedChildren).toHaveLength(1);

    // Sessao de CHAT depois da de pipeline: com fingerprints identicos o
    // comportamento atual (reuso do slot/child) e preservado byte-identico.
    const chatSession = await createCodexSession({ model: 'gpt-5.5', cwd: '/tmp/test', ownerKind: 'chat' });
    const responsePromise = chatSession.send('second turn', {});

    // tools/call #2 chega no MESMO child, sem novo spawn
    await waitForToolsCall(firstChild, 2);
    expect(spawnedChildren).toHaveLength(1);
    expect(firstChild.killSignals).toHaveLength(0);

    completeTurn(firstChild, 'thread_stub_2');
    const response = await responsePromise;
    expect(response.status).toBe('completed');
  });

  // ---------------------------------------------------------------------------
  // Divergencia no dispatch: chat apos pipeline no MESMO slot
  // ---------------------------------------------------------------------------

  it('chat apos pipeline no MESMO slot com extras divergentes: drain + respawn com args de chat', async () => {
    // Fase 1: extras uniformes (estilo pipeline) -> a sessao de chat e
    // roteada pro MESMO slot do child de pipeline no acquire.
    spawnExtrasMock.mockImplementation(() => PIPELINE_EXTRAS);
    const pipelineChild = await runAndCloseSession('pipeline', 'thread_pipe');
    expect(pipelineChild.spawnArgs).toEqual(['-c', 'mcp_servers={}', 'mcp-server']);

    const chatSession = await createCodexSession({ model: 'gpt-5.5', cwd: '/tmp/test', ownerKind: 'chat' });

    // Fase 2: extras passam a divergir por ownerKind (descoberto no dispatch,
    // o cenario residual que o ensureSlotAlive precisa cobrir).
    spawnExtrasMock.mockImplementation((ownerKind?: 'chat' | 'pipeline') =>
      ownerKind === 'chat' ? CHAT_EXTRAS : PIPELINE_EXTRAS,
    );

    const responsePromise = chatSession.send('chat turn', {});

    // Drain (B4): child de pipeline recebe SIGTERM e NADA spawna por cima
    await vi.waitUntil(() => pipelineChild.killSignals.includes('SIGTERM'), { timeout: 3000 });
    await delay(100);
    expect(spawnedChildren).toHaveLength(1);

    // Exit real libera o respawn com os extras CERTOS (chat)
    pipelineChild.die(0);
    await waitForSpawn(2);
    const chatChild = spawnedChildren[1];
    expect(chatChild.spawnArgs).toEqual(['mcp-server']);

    completeHandshake(chatChild);
    await waitForToolsCall(chatChild);
    completeTurn(chatChild, 'thread_chat');
    const response = await responsePromise;
    expect(response.status).toBe('completed');
  });

  // ---------------------------------------------------------------------------
  // Vice-versa: pipeline apos chat
  // ---------------------------------------------------------------------------

  it('pipeline apos chat no MESMO slot com extras divergentes: drain + respawn com args de pipeline', async () => {
    // Fase 1: extras uniformes (estilo chat)
    spawnExtrasMock.mockImplementation(() => CHAT_EXTRAS);
    const chatChild = await runAndCloseSession('chat', 'thread_chat');
    expect(chatChild.spawnArgs).toEqual(['mcp-server']);

    const pipeSession = await createCodexSession({ model: 'gpt-5.5', cwd: '/tmp/test', ownerKind: 'pipeline' });

    // Fase 2: divergencia por ownerKind
    spawnExtrasMock.mockImplementation((ownerKind?: 'chat' | 'pipeline') =>
      ownerKind === 'chat' ? CHAT_EXTRAS : PIPELINE_EXTRAS,
    );

    const responsePromise = pipeSession.send('phase turn', {});

    await vi.waitUntil(() => chatChild.killSignals.includes('SIGTERM'), { timeout: 3000 });
    await delay(100);
    expect(spawnedChildren).toHaveLength(1);

    chatChild.die(0);
    await waitForSpawn(2);
    const pipeChild = spawnedChildren[1];
    expect(pipeChild.spawnArgs).toEqual(['-c', 'mcp_servers={}', 'mcp-server']);

    completeHandshake(pipeChild);
    await waitForToolsCall(pipeChild);
    completeTurn(pipeChild, 'thread_pipe');
    const response = await responsePromise;
    expect(response.status).toBe('completed');
  });

  // ---------------------------------------------------------------------------
  // Preferencia do pickAvailableSlot: nao herdar child de outro ownerKind
  // ---------------------------------------------------------------------------

  it('pick preference: com extras divergentes, sessao entrante NAO herda child de outro ownerKind (vai pra outro slot, sem drain desnecessario)', async () => {
    // Extras divergentes desde o inicio
    spawnExtrasMock.mockImplementation((ownerKind?: 'chat' | 'pipeline') =>
      ownerKind === 'chat' ? CHAT_EXTRAS : PIPELINE_EXTRAS,
    );

    const chatChild = await runAndCloseSession('chat', 'thread_chat');
    expect(chatChild.spawnArgs).toEqual(['mcp-server']);

    // Sessao de pipeline entra: o slot do chat esta livre (close), mas o
    // fingerprint diverge -> pick prefere outro slot (fresh spawn) e o child
    // de chat continua intocado.
    const pipeSession = await createCodexSession({ model: 'gpt-5.5', cwd: '/tmp/test', ownerKind: 'pipeline' });
    const responsePromise = pipeSession.send('phase turn', {});

    await waitForSpawn(2);
    const pipeChild = spawnedChildren[1];
    expect(pipeChild).not.toBe(chatChild);
    expect(pipeChild.spawnArgs).toEqual(['-c', 'mcp_servers={}', 'mcp-server']);
    // Reuso nunca cruzou ownerKind e nenhum drain/kill aconteceu
    expect(chatChild.killSignals).toHaveLength(0);

    completeHandshake(pipeChild);
    await waitForToolsCall(pipeChild);
    completeTurn(pipeChild, 'thread_pipe');
    const response = await responsePromise;
    expect(response.status).toBe('completed');
  });
});
