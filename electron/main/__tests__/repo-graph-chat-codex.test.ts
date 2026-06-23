/**
 * Sprint A3 — FINDING-1 / AC-6 (linha codex da matriz, SPEC
 * spec-chat-repo-codegraph.md secao 10.4):
 *
 *  - COM repo ativo (RepoChatContext setado pelo hook F6): sessao codex do CHAT
 *    criada com opts.cwd = canonical root VALIDADO (via o cwd JA EXISTENTE do
 *    bridge; getAgentCwd INTOCADO, Y3; codex-bridge.ts sem diff) + baseline
 *    renderedMarkdown injetado no turno + linha em repo_graph_turn_usage com
 *    source 'prefetch' + chunk repo_graph emitido.
 *  - SEM repo: cwd e prompt BYTE-IDENTICOS aos atuais (regressao).
 *  - Graph ausente/building (sessao sem ctx): sem cwdOverride e sem baseline.
 *  - Montagem da secao de prompt: variante 'codex' referencia o CONTEXTO
 *    PRECOMPUTADO (sem anunciar as 7 tools MCP); variante default ('mcp')
 *    inalterada (claude/compat/lion).
 *
 * codex-bridge MOCKADO (createCodexSession captura opts.cwd/systemPrompt e o
 * prompt do send); db/paths/translator mockados (ABI-safe).
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const insertRepoGraphTurnUsageMock = vi.fn();
vi.mock('../db', () => ({
  createSession: vi.fn(),
  getActiveChatSession: vi.fn(() => null),
  getSessionMessages: vi.fn(() => []),
  getSetting: vi.fn((key: string) => (key === 'onboarding_completed' ? 'true' : null)),
  getTurnIndexForUserMessage: vi.fn(() => 1),
  getLatestUserTurnIndex: vi.fn(() => 1),
  insertAuditEntry: vi.fn(),
  insertMessage: vi.fn(() => 'msg-1'),
  getAllMCPServers: vi.fn(() => []),
  getPermissionBypass: () => false,
  insertRepoGraphTurnUsage: (input: unknown) => insertRepoGraphTurnUsageMock(input),
}));

// codex-bridge: captura da sessao (cwd/systemPrompt) e do prompt do send.
interface CapturedSession {
  opts: Record<string, unknown>;
  sendPrompts: string[];
}
const capturedSessions: CapturedSession[] = [];
vi.mock('../codex-bridge', () => ({
  createCodexSession: vi.fn(async (opts: Record<string, unknown>) => {
    const captured: CapturedSession = { opts, sendPrompts: [] };
    capturedSessions.push(captured);
    return {
      send: vi.fn(async (prompt: string) => {
        captured.sendPrompts.push(prompt);
        return {
          status: 'completed',
          threadId: 'thread-1',
          content: 'resposta do codex',
          usage: { totalTokens: 42 },
        };
      }),
      close: vi.fn(),
    };
  }),
}));

vi.mock('../prompt-builder', () => ({
  buildSystemPrompt: () => 'LION-PROMPT',
  // These tests assert repo-graph cwd/prompt behavior, not persona; '' keeps the composed
  // systemPrompt byte-identical (agentContext is filtered out when empty).
  loadGeneratedAgentContext: () => '',
}));
vi.mock('../paths', () => ({
  getAgentCwd: () => '/lionclaw/agents-home',
  getBackgroundCwd: () => '/lionclaw/agents-home',
  getLionClawHome: () => '/lionclaw',
}));
vi.mock('../codex-sdk/stream-translator', () => ({
  createCodexStreamTranslator: () => ({
    callbacks: {},
    finalize: vi.fn(),
    fail: vi.fn(),
  }),
}));
vi.mock('../dreaming-turn-engine', () => ({ recordCompletedMainChatTurn: vi.fn() }));
vi.mock('../onboarding', () => ({
  completeOnboardingFromPersistedProfile: vi.fn(),
  extractAndProcessOnboardingData: vi.fn(() => null),
  resolveOnboardingCompletedFromState: vi.fn(() => false),
}));

// reader do engine para o baseline prefetch
const minimalContextMock = vi.fn();
vi.mock('../ipc/repo-graph', () => ({
  getRepoGraphEngine: () => ({
    asReader: () => ({ minimalContext: minimalContextMock }),
  }),
}));

import { executeCodexSdkQuery } from '../codex-sdk';
import {
  setRepoGraphTurnSession,
  clearRepoGraphTurnSession,
  setRepoGraphTurnContext,
} from '../repo-graph/turn-context';
import { buildRepoGraphSection, appendRepoGraphSection } from '../prompt-builder-repo-graph';
import type { OrchestratorSelection } from '../orchestrator-selection';
import type { StreamChunk } from '../../../src/types';

// repo REAL no tmpdir (validateRepoRootPath exige pasta existente, 13.2)
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-graph-chat-codex-'));
fs.mkdirSync(path.join(base, 'repo'), { recursive: true });
const repoDir = fs.realpathSync(path.join(base, 'repo'));

afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const selection = {
  runtime: 'codex-sdk',
  model: 'gpt-5.5',
  provider: 'codex',
  source: 'settings',
} as unknown as OrchestratorSelection;

const RENDERED = `## Contexto do repositorio (CodeGraph)\nRepo: ${repoDir}\n- arquivo central`;

const sentChunks: StreamChunk[] = [];
const fakeWindow = {
  isDestroyed: () => false,
  webContents: {
    send: (_channel: string, chunk: StreamChunk) => {
      sentChunks.push(chunk);
    },
  },
};
const getWindow = () => fakeWindow as never;

function setTurnComRepo(): void {
  setRepoGraphTurnSession('sess-1', 'codex-sdk');
  setRepoGraphTurnContext({
    repositoryId: 'repo-1',
    canonicalRootPath: repoDir,
    status: 'ready',
    statsResumo: '5 arquivos, 12 simbolos',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  clearRepoGraphTurnSession();
  capturedSessions.length = 0;
  sentChunks.length = 0;
  minimalContextMock.mockResolvedValue({
    repositoryId: 'repo-1',
    rootPath: repoDir,
    files: [{ path: `${repoDir}/a.ts`, reason: 'define a' }],
    symbols: [{ name: 'a', kind: 'function', file: `${repoDir}/a.ts`, line: 1 }],
    renderedMarkdown: RENDERED,
  });
});

describe('FINDING-1 — chat codex COM repo ativo (AC-6 linha codex)', () => {
  it('sessao criada com opts.cwd = canonical root validado + baseline + turn_usage prefetch', async () => {
    setTurnComRepo();
    await executeCodexSdkQuery(
      'onde a funcao a() e definida?',
      { sessionId: 'sess-1' },
      getWindow,
      selection,
    );

    // (b) cwd EXPLICITO = canonical root, via opts.cwd existente do bridge
    expect(capturedSessions.length).toBe(1);
    const session = capturedSessions[0]!;
    expect(session.opts['cwd']).toBe(repoDir);
    expect(session.opts['ownerKind']).toBe('chat');

    // (c) baseline renderedMarkdown injetado ANTES da mensagem do turno
    expect(session.sendPrompts.length).toBe(1);
    expect(session.sendPrompts[0]).toBe(`${RENDERED}\n\nonde a funcao a() e definida?`);

    // (d) turn_usage com source 'prefetch'
    expect(insertRepoGraphTurnUsageMock).toHaveBeenCalledTimes(1);
    const row = insertRepoGraphTurnUsageMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(row['source']).toBe('prefetch');
    expect(row['used']).toBe(true);
    expect(row['runtime']).toBe('codex-sdk');

    // chunk repo_graph emitido (1 por uso, secao 8)
    const repoChunks = sentChunks.filter((c) => c.type === 'repo_graph');
    expect(repoChunks.length).toBe(1);
    expect(repoChunks[0]!.repoGraph?.source).toBe('prefetch');

    // variante codex no systemPrompt: contexto precomputado, SEM anunciar tools MCP
    const systemPrompt = session.opts['systemPrompt'] as string;
    expect(systemPrompt).toContain('CONTEXTO PRECOMPUTADO');
    expect(systemPrompt).not.toContain('repo_graph_impact');
  });
});

describe('FINDING-1 — regressao SEM repo (cwd e prompt byte-identicos)', () => {
  it('sem repo ativo: cwd = getAgentCwd, prompt = mensagem crua, zero turn_usage', async () => {
    await executeCodexSdkQuery(
      'pergunta qualquer',
      { sessionId: 'sess-1' },
      getWindow,
      selection,
    );

    const session = capturedSessions[0]!;
    expect(session.opts['cwd']).toBe('/lionclaw/agents-home');
    expect(session.sendPrompts[0]).toBe('pergunta qualquer');
    const systemPrompt = session.opts['systemPrompt'] as string;
    expect(systemPrompt).not.toContain('Repositorio ativo da conversa');
    expect(insertRepoGraphTurnUsageMock).not.toHaveBeenCalled();
    expect(sentChunks.filter((c) => c.type === 'repo_graph').length).toBe(0);
    expect(minimalContextMock).not.toHaveBeenCalled();
  });

  it('graph ausente/building (turno SEM ctx do hook F6): sem cwdOverride e sem baseline', async () => {
    // hook F6 so seta o ctx com graph ready/stale; aqui simulamos turno com
    // sessao mas SEM contexto (graph absent/building)
    setRepoGraphTurnSession('sess-1', 'codex-sdk');
    await executeCodexSdkQuery(
      'pergunta qualquer',
      { sessionId: 'sess-1' },
      getWindow,
      selection,
    );

    const session = capturedSessions[0]!;
    expect(session.opts['cwd']).toBe('/lionclaw/agents-home');
    expect(session.sendPrompts[0]).toBe('pergunta qualquer');
    expect(insertRepoGraphTurnUsageMock).not.toHaveBeenCalled();
    expect(minimalContextMock).not.toHaveBeenCalled();
  });
});

describe('Montagem da secao por variante (teste de montagem do AC)', () => {
  const ctx = {
    repositoryId: 'repo-1',
    canonicalRootPath: '/abs/fake-repo',
    status: 'ready' as const,
    statsResumo: null,
  };
  const SEVEN_TOOLS = [
    'repo_graph_status',
    'repo_graph_search',
    'repo_graph_minimal_context',
    'repo_graph_impact',
    'repo_graph_node',
    'repo_graph_callers',
    'repo_graph_callees',
  ];

  it("variante default ('mcp') segue anunciando as 7 tools (claude/compat/lion inalterados)", () => {
    const section = buildRepoGraphSection(ctx);
    for (const tool of SEVEN_TOOLS) {
      expect(section).toContain(tool);
    }
    expect(section).not.toContain('CONTEXTO PRECOMPUTADO');
  });

  it("variante 'codex' referencia o contexto precomputado e NAO anuncia as tools MCP", () => {
    const section = buildRepoGraphSection(ctx, 'codex');
    expect(section).toContain('CONTEXTO PRECOMPUTADO');
    expect(section).toContain('/abs/fake-repo');
    for (const tool of SEVEN_TOOLS.filter((t) => t !== 'repo_graph_status')) {
      expect(section).not.toContain(tool);
    }
    // nem a categoria MCP e anunciada como disponivel
    expect(section).toContain('NAO estao disponiveis');
  });

  it('appendRepoGraphSection sem ctx do turno e byte-identico nas duas variantes', () => {
    clearRepoGraphTurnSession();
    expect(appendRepoGraphSection('# Base')).toBe('# Base');
    expect(appendRepoGraphSection('# Base', 'codex')).toBe('# Base');
  });
});
