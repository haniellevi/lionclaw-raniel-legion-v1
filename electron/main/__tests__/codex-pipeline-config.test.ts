/**
 * codex-pipeline-config.test.ts
 *
 * Sprint B6 (SPEC PARTE B): frota minima de MCP nas sessoes codex de pipeline.
 *
 * Cobre:
 *  1. Unit do seam: ownerKind 'pipeline' -> args `-c mcp_servers.<name>.enabled=false`
 *     por server do config.toml (mecanismo primario decidido no gate 17.1.5:
 *     `-c mcp_servers={}` e aceito pela CLI mas MESCLA em vez de zerar);
 *     'chat'/undefined -> extras vazios (chat/orquestrador INALTERADOS).
 *  2. Unit do fallback: CODEX_HOME dedicado montado com config.toml minimo +
 *     SYMLINK de auth.json (fs mockado; auth real NUNCA copiado/tocado).
 *  3. Regressao FINDING-2 com extras REAIS: bridge importado SEM mockar o
 *     seam - fingerprint de chat (vazio) diverge do de pipeline (-c), entao
 *     chat NUNCA herda child de pipeline e fase NUNCA herda child de chat;
 *     sessoes de chat puras continuam spawnando byte-identico (['mcp-server']).
 *     codex-bridge.ts NAO tem nenhum diff nesta sprint.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

// ---- Mock fs (hoisted; usado pelo seam REAL e pelo bridge) ----
const { fsMock } = vi.hoisted(() => {
  const fns = {
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
    mkdirSync: vi.fn(),
    symlinkSync: vi.fn(),
    unlinkSync: vi.fn(),
    lstatSync: vi.fn(),
    readlinkSync: vi.fn(),
    readdirSync: vi.fn(),
  };
  return { fsMock: fns };
});

vi.mock('fs', () => ({
  default: fsMock,
  ...fsMock,
}));

// ---- Mock os: homedir deterministico ----
const { osMock } = vi.hoisted(() => {
  const fns = {
    homedir: vi.fn(() => '/home/test'),
    tmpdir: vi.fn(() => '/tmp'),
  };
  return { osMock: fns };
});

vi.mock('os', () => ({
  default: osMock,
  ...osMock,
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

// ---- Mock db (pro bridge) ----
vi.mock('../db', () => ({
  getSetting: vi.fn().mockReturnValue(undefined),
  getDb: vi.fn(() => ({
    prepare: vi.fn(() => ({
      all: vi.fn(() => []),
    })),
  })),
}));

// ---- Mock which (pro bridge) ----
vi.mock('which', () => ({
  default: vi.fn().mockResolvedValue('/usr/local/bin/codex'),
}));

// ---- Fake child process (pro bridge; mesmo harness da suite de afinidade) ----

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

// ---- Imports DEPOIS dos mocks: seam REAL (nao mockado) + bridge ----
import {
  getPipelineCodexSpawnExtras,
  getPipelineCodexHomeFallbackExtras,
  getPipelineCodexHomeDir,
  listConfiguredCodexMcpServerNames,
} from '../codex-pipeline-config';
import { createCodexSession, _resetPoolForTesting } from '../codex-bridge';

// ---- Fixtures ----

const CODEX_CONFIG_PATH = '/home/test/.codex/config.toml';
const REAL_AUTH_PATH = '/home/test/.codex/auth.json';
const FALLBACK_HOME = '/home/test/.lionclaw/runtime/codex-pipeline-home';
const FALLBACK_CONFIG_PATH = `${FALLBACK_HOME}/config.toml`;
const FALLBACK_AUTH_LINK = `${FALLBACK_HOME}/auth.json`;

/** Config com 3 servers: bare, com sub-tabela (dedupe) e com nome quoted. */
const CONFIG_THREE_SERVERS = [
  'model = "gpt-5.5"',
  '',
  '[mcp_servers.beta]',
  'command = "node"',
  'args = ["/x/beta.js"]',
  'enabled = true',
  '',
  '[mcp_servers.alpha]',
  'command = "node"',
  '',
  '[mcp_servers.alpha.env]',
  'FOO = "bar"',
  '',
  '[mcp_servers."weird name"]',
  'command = "node"',
].join('\n');

/** Config com 2 servers (cenarios do bridge ficam legiveis). */
const CONFIG_TWO_SERVERS = [
  '[mcp_servers.alpha]',
  'command = "node"',
  '',
  '[mcp_servers.beta]',
  'command = "node"',
].join('\n');

const PIPELINE_ARGS_TWO_SERVERS = [
  '-c',
  'mcp_servers.alpha.enabled=false',
  '-c',
  'mcp_servers.beta.enabled=false',
];

/** readFileSync padrao: config do codex existe; resto = ENOENT. */
function installDefaultReadFile(codexConfig: string | null): void {
  fsMock.readFileSync.mockImplementation((p: unknown) => {
    if (codexConfig !== null && p === CODEX_CONFIG_PATH) return codexConfig;
    const err = new Error(`ENOENT: ${String(p)}`) as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  });
}

beforeEach(() => {
  spawnedChildren = [];
  vi.clearAllMocks();
  delete process.env.CODEX_HOME;
  osMock.homedir.mockReturnValue('/home/test');
  osMock.tmpdir.mockReturnValue('/tmp');
  fsMock.existsSync.mockReturnValue(true);
  fsMock.readdirSync.mockReturnValue([]);
  fsMock.lstatSync.mockImplementation(() => {
    throw new Error('ENOENT');
  });
  installDefaultReadFile(CONFIG_TWO_SERVERS);
});

// ===========================================================================
// 1. Unit do seam: mapeamento por ownerKind
// ===========================================================================

describe('getPipelineCodexSpawnExtras - mapeamento por ownerKind', () => {
  it("ownerKind 'pipeline': um par -c mcp_servers.<name>.enabled=false por server, ordenado e com dedupe de sub-tabela", () => {
    installDefaultReadFile(CONFIG_THREE_SERVERS);

    const extras = getPipelineCodexSpawnExtras('pipeline');

    expect(extras.args).toEqual([
      '-c',
      'mcp_servers.alpha.enabled=false',
      '-c',
      'mcp_servers.beta.enabled=false',
      '-c',
      'mcp_servers."weird name".enabled=false',
    ]);
    expect(extras.env).toBeUndefined();
  });

  it("ownerKind 'chat': extras vazios e SEM leitura do config (chat byte-identico)", () => {
    const extras = getPipelineCodexSpawnExtras('chat');

    expect(extras).toEqual({ args: [] });
    expect(fsMock.readFileSync).not.toHaveBeenCalled();
  });

  it('ownerKind ausente: extras vazios (orquestrador/chamadores legados inalterados)', () => {
    const extras = getPipelineCodexSpawnExtras(undefined);

    expect(extras).toEqual({ args: [] });
    expect(fsMock.readFileSync).not.toHaveBeenCalled();
  });

  it('config.toml ilegivel/ausente: pipeline degrada para extras vazios (nunca lanca)', () => {
    installDefaultReadFile(null);

    const extras = getPipelineCodexSpawnExtras('pipeline');

    expect(extras).toEqual({ args: [] });
  });

  it('config.toml sem [mcp_servers.*]: extras vazios', () => {
    installDefaultReadFile('model = "gpt-5.5"\n[history]\nmax = 1\n');

    const extras = getPipelineCodexSpawnExtras('pipeline');

    expect(extras).toEqual({ args: [] });
  });

  it('respeita CODEX_HOME do ambiente ao localizar o config.toml', () => {
    process.env.CODEX_HOME = '/custom/codex-home';
    fsMock.readFileSync.mockImplementation((p: unknown) => {
      if (p === '/custom/codex-home/config.toml') return CONFIG_TWO_SERVERS;
      throw new Error('ENOENT');
    });

    const extras = getPipelineCodexSpawnExtras('pipeline');

    expect(extras.args).toEqual(PIPELINE_ARGS_TWO_SERVERS);
  });
});

describe('listConfiguredCodexMcpServerNames', () => {
  it('lista nomes ordenados, com quoted e dedupe de sub-tabelas', () => {
    installDefaultReadFile(CONFIG_THREE_SERVERS);

    expect(listConfiguredCodexMcpServerNames()).toEqual(['alpha', 'beta', 'weird name']);
  });
});

// ===========================================================================
// 2. Unit do fallback: CODEX_HOME dedicado + symlink de auth.json
// ===========================================================================

describe('getPipelineCodexHomeFallbackExtras - home dedicado (fs mockado)', () => {
  it('home virgem: cria dir recursive, gera config.toml minimo e symlinka o auth real', () => {
    const extras = getPipelineCodexHomeFallbackExtras();

    expect(fsMock.mkdirSync).toHaveBeenCalledWith(FALLBACK_HOME, { recursive: true });
    expect(fsMock.writeFileSync).toHaveBeenCalledTimes(1);
    const [writePath, writeContent] = fsMock.writeFileSync.mock.calls[0] as [string, string, string];
    expect(writePath).toBe(FALLBACK_CONFIG_PATH);
    // Nenhum header de tabela [mcp_servers.*] declarado (comentarios podem citar)
    expect(writeContent).not.toMatch(/^\s*\[mcp_servers/m);
    // Symlink correto: target = auth REAL, link DENTRO do home dedicado
    expect(fsMock.symlinkSync).toHaveBeenCalledWith(REAL_AUTH_PATH, FALLBACK_AUTH_LINK);
    // Auth real NUNCA copiado: nenhuma escrita fora do config.toml do home
    expect(fsMock.writeFileSync).not.toHaveBeenCalledWith(REAL_AUTH_PATH, expect.anything(), expect.anything());
    expect(extras.args).toEqual([]);
    expect(extras.env?.CODEX_HOME).toBe(FALLBACK_HOME);
    expect(getPipelineCodexHomeDir()).toBe(FALLBACK_HOME);
  });

  it('idempotente: config identico + symlink correto -> nenhuma escrita/recriacao', () => {
    // 1a chamada captura o conteudo canonico do config minimo
    getPipelineCodexHomeFallbackExtras();
    const canonicalConfig = (fsMock.writeFileSync.mock.calls[0] as [string, string])[1];
    vi.clearAllMocks();

    fsMock.readFileSync.mockImplementation((p: unknown) => {
      if (p === FALLBACK_CONFIG_PATH) return canonicalConfig;
      throw new Error('ENOENT');
    });
    fsMock.lstatSync.mockReturnValue({ isSymbolicLink: () => true } as unknown as import('fs').Stats);
    fsMock.readlinkSync.mockReturnValue(REAL_AUTH_PATH);

    const extras = getPipelineCodexHomeFallbackExtras();

    expect(fsMock.writeFileSync).not.toHaveBeenCalled();
    expect(fsMock.unlinkSync).not.toHaveBeenCalled();
    expect(fsMock.symlinkSync).not.toHaveBeenCalled();
    expect(extras.env?.CODEX_HOME).toBe(FALLBACK_HOME);
  });

  it('symlink apontando pra outro lugar: unlink + recria pro auth real', () => {
    fsMock.lstatSync.mockReturnValue({ isSymbolicLink: () => true } as unknown as import('fs').Stats);
    fsMock.readlinkSync.mockReturnValue('/outro/lugar/auth.json');

    getPipelineCodexHomeFallbackExtras();

    expect(fsMock.unlinkSync).toHaveBeenCalledWith(FALLBACK_AUTH_LINK);
    expect(fsMock.symlinkSync).toHaveBeenCalledWith(REAL_AUTH_PATH, FALLBACK_AUTH_LINK);
  });

  it('arquivo regular no lugar do link: volta a ser symlink (invariante: auth so por symlink)', () => {
    fsMock.lstatSync.mockReturnValue({ isSymbolicLink: () => false } as unknown as import('fs').Stats);

    getPipelineCodexHomeFallbackExtras();

    expect(fsMock.unlinkSync).toHaveBeenCalledWith(FALLBACK_AUTH_LINK);
    expect(fsMock.symlinkSync).toHaveBeenCalledWith(REAL_AUTH_PATH, FALLBACK_AUTH_LINK);
  });
});

// ===========================================================================
// 3. Regressao FINDING-2 com extras REAIS (bridge + seam real, sem mock do seam)
// ===========================================================================

// ---- Helpers do harness (mesmo protocolo da suite codex-bridge-affinity) ----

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

function completeTurn(child: FakeChild, threadId: string): void {
  const reqId = findLastRequestId(child);
  child.pushLine(makeCodexEvent(reqId, threadId, 'task_complete', { last_agent_message: 'done' }));
}

/** Sobe sessao, roda 1 turno e fecha (close mantem o child vivo no slot). */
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

describe('regressao FINDING-2 - afinidade com os extras REAIS do B6 (codex-bridge.ts sem diff)', () => {
  beforeEach(() => {
    _resetPoolForTesting();
  });

  it("child de fase (ownerKind 'pipeline') sobe com os overrides -c reais; chat puro sobe byte-identico (['mcp-server'])", async () => {
    const pipeChild = await runAndCloseSession('pipeline', 'thread_pipe_real');
    expect(pipeChild.spawnArgs).toEqual([...PIPELINE_ARGS_TWO_SERVERS, 'mcp-server']);

    _resetPoolForTesting();
    spawnedChildren = [];

    const chatChild = await runAndCloseSession('chat', 'thread_chat_real');
    // Sessao de chat codex pura: NADA mudou no spawn (sem -c, sem env override)
    expect(chatChild.spawnArgs).toEqual(['mcp-server']);
  });

  it('chat NUNCA herda child de pipeline: fingerprints reais divergem e o chat vai pra outro slot (child de pipeline intocado)', async () => {
    const pipeChild = await runAndCloseSession('pipeline', 'thread_pipe');
    expect(pipeChild.spawnArgs).toEqual([...PIPELINE_ARGS_TWO_SERVERS, 'mcp-server']);
    expect(spawnedChildren).toHaveLength(1);

    const chatSession = await createCodexSession({ model: 'gpt-5.5', cwd: '/tmp/test', ownerKind: 'chat' });
    const responsePromise = chatSession.send('chat turn', {});

    // Fresh spawn em OUTRO slot com extras de chat; child de pipeline (sem
    // nenhum MCP) jamais atende o chat e nem e tocado.
    await waitForSpawn(2);
    const chatChild = spawnedChildren[1];
    expect(chatChild).not.toBe(pipeChild);
    expect(chatChild.spawnArgs).toEqual(['mcp-server']);
    expect(pipeChild.killSignals).toHaveLength(0);

    completeHandshake(chatChild);
    await waitForToolsCall(chatChild);
    completeTurn(chatChild, 'thread_chat');
    const response = await responsePromise;
    expect(response.status).toBe('completed');
  });

  it('fase NUNCA herda child de chat (que sobe com a frota inteira): pipeline vai pra outro slot com os -c reais', async () => {
    const chatChild = await runAndCloseSession('chat', 'thread_chat');
    expect(chatChild.spawnArgs).toEqual(['mcp-server']);
    expect(spawnedChildren).toHaveLength(1);

    const pipeSession = await createCodexSession({ model: 'gpt-5.5', cwd: '/tmp/test', ownerKind: 'pipeline' });
    const responsePromise = pipeSession.send('phase turn', {});

    await waitForSpawn(2);
    const pipeChild = spawnedChildren[1];
    expect(pipeChild).not.toBe(chatChild);
    expect(pipeChild.spawnArgs).toEqual([...PIPELINE_ARGS_TWO_SERVERS, 'mcp-server']);
    expect(chatChild.killSignals).toHaveLength(0);

    completeHandshake(pipeChild);
    await waitForToolsCall(pipeChild);
    completeTurn(pipeChild, 'thread_pipe');
    const response = await responsePromise;
    expect(response.status).toBe('completed');
  });
});

// ===========================================================================
// 4. Colateral B6 ACEITO - sessao SEM ownerKind (caminho run_codex_agent)
// ===========================================================================

describe('colateral B6 ACEITO - sessao SEM ownerKind (subagente codex do chat) e classe pipeline', () => {
  beforeEach(() => {
    _resetPoolForTesting();
  });

  it('createCodexSession sem ownerKind sobe com a frota MCP lean (-c reais), igual a fase de pipeline', async () => {
    // DECISAO REGISTRADA (spec spec-chat-repo-codegraph.md, B6 "NOTA DE
    // COLATERAL ACEITO"): subagentes codex do chat (run_codex_agent em
    // codex-agents-mcp.ts) chegam aqui via executeAgent -> codex-executor
    // SEM ownerKind; o default do bridge e 'pipeline' (SPEC-001 Rule #2
    // invariant #1), entao o B6 desliga TODOS os mcp_servers do config.toml
    // no spawn dessas sessoes - incluindo o bloco LIONCLAW_MANAGED do
    // mcp-config-sync. Colateral ACEITO: subagente codex e classe pipeline
    // desde SPEC-001 e o passthrough de ownerKind exigiria tocar
    // agent-runtime (zona intocavel). Este teste DOCUMENTA o comportamento;
    // se ele quebrar, ou o default do bridge mudou ou alguem implementou o
    // passthrough - nos dois casos a nota da spec precisa ser revisitada.
    const session = await createCodexSession({ model: 'gpt-5.5', cwd: '/tmp/test' });
    const responsePromise = session.send('first turn', {});
    await waitForSpawn(1);
    const child = spawnedChildren[0];

    // Mesmo spawn lean de uma fase de pipeline (e NAO o ['mcp-server'] do chat).
    expect(child.spawnArgs).toEqual([...PIPELINE_ARGS_TWO_SERVERS, 'mcp-server']);

    completeHandshake(child);
    await waitForToolsCall(child);
    completeTurn(child, 'thread_sem_ownerkind');
    const response = await responsePromise;
    expect(response.status).toBe('completed');
    session.close();
  });

  it("contraste: orquestrador codex (ownerKind 'chat' explicito) permanece byte-identico", async () => {
    // A unica sessao codex que conserva a frota inteira e a do ORQUESTRADOR,
    // que passa ownerKind 'chat' explicitamente (codex-sdk/session.ts).
    const chatChild = await runAndCloseSession('chat', 'thread_chat_contraste');
    expect(chatChild.spawnArgs).toEqual(['mcp-server']);
  });
});
