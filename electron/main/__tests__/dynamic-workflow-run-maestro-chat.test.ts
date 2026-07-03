/**
 * SPEC-010 SM-1 - chat do Maestro QUE AGE (run-maestro-chat.ts).
 *
 * Prova que quando o humano fala no chat do Maestro, o Maestro e RODADO DE VERDADE
 * (executor dedicado lean, injetado) e o turno SEMPRE fecha:
 *  - ECOA a mensagem humana + persiste a resposta do Maestro (thread auditavel);
 *  - faz STREAMING da resposta como `kind: 'narrator'` (o renderer limpa o
 *    "respondendo" ao receber narrator);
 *  - SEMPRE emite ao menos uma linha narrator + persiste resposta, mesmo em
 *    resposta VAZIA, ERRO do Maestro ou TIMEOUT (liveness garantida);
 *  - distingue o chat do Maestro (marcador) do composer de intervencao S14.
 *
 * ABI-safe: zero SQLite/SDK. Todos os efeitos (CRUD, broadcast, execucao do
 * Maestro, snapshot, cwd) entram por INJECAO. So o logger e mockado.
 */

import { describe, it, expect, vi } from 'vitest';
import type { AgentExecutionResult } from '../agent-runtime/types';
import type {
  DynamicWorkflowRun,
  DynamicWorkflowMessage,
  DynamicWorkflowMessageInsertInput,
  DynamicWorkflowStreamChunk,
} from '../dynamic-workflows/types';
import type { ExecuteMaestroInput } from '../dynamic-workflows/workflow-maestro-executor';

vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  runMaestroChat,
  detectMaestroIntent,
  isMaestroChatMessage,
  isMaestroControlTool,
  deriveRealOutcome,
  buildMaestroChatPrompt,
  MAESTRO_CHAT_MARKER,
  type RunMaestroChatDeps,
  type RunMaestroChatSnapshot,
} from '../dynamic-workflows/run-maestro-chat';

function fakeResult(output: string): AgentExecutionResult {
  return {
    output,
    metrics: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      toolUses: 0,
      apiRequests: 0,
      costUsd: 0,
      durationMs: 0,
    },
    model: 'claude-sonnet-4-6',
    runtime: 'cloud',
    provider: 'anthropic',
  };
}

function fakeRun(overrides: Partial<DynamicWorkflowRun> = {}): DynamicWorkflowRun {
  // So os campos que o modulo le (id/status/worktreePath); o resto e preenchido
  // pelo cast (o teste nao depende deles). Mantem o mock enxuto e ABI-safe.
  return {
    id: 'run-1',
    definitionId: 'def-1',
    status: 'running',
    currentPhaseId: null,
    currentNodeId: null,
    worktreePath: null,
    ...overrides,
  } as DynamicWorkflowRun;
}

interface Harness {
  deps: RunMaestroChatDeps;
  messages: DynamicWorkflowMessageInsertInput[];
  chunks: DynamicWorkflowStreamChunk[];
  maestroCalls: ExecuteMaestroInput[];
  /** SM-16: chamadas a addRunCost (somatorio do custo da narracao no run). */
  costCalls: Array<{ runId: string; addUsd: number; addDurationMs: number }>;
  /** SM-47: quantas vezes buildSnapshot foi chamado (before + after). */
  snapshotCalls: () => number;
}

function makeHarness(opts: {
  run?: DynamicWorkflowRun | undefined;
  runMaestro?: RunMaestroChatDeps['runMaestro'];
  snapshot?: RunMaestroChatSnapshot | undefined;
  /**
   * SM-47: snapshots POR chamada (before na 1a, after na 2a, ...). Quando presente,
   * tem prioridade sobre `snapshot`; a ultima entrada se repete para chamadas extras.
   */
  snapshotSequence?: Array<RunMaestroChatSnapshot | undefined>;
  timeoutMs?: number;
}): Harness {
  const messages: DynamicWorkflowMessageInsertInput[] = [];
  const chunks: DynamicWorkflowStreamChunk[] = [];
  const maestroCalls: ExecuteMaestroInput[] = [];
  const costCalls: Array<{ runId: string; addUsd: number; addDurationMs: number }> = [];
  let snapCallCount = 0;

  const deps: RunMaestroChatDeps = {
    getRun: () => (opts.run === undefined ? fakeRun() : opts.run),
    insertMessage: (input) => {
      messages.push(input);
      return {
        id: messages.length,
        runId: input.runId,
        nodeId: input.nodeId ?? null,
        role: input.role,
        source: input.source,
        kind: input.kind,
        content: input.content,
        toolCallsJson: input.toolCallsJson ?? null,
        agentId: input.agentId ?? null,
        createdAt: '2026-01-01T00:00:00Z',
      } as DynamicWorkflowMessage;
    },
    listMessages: () => [],
    broadcast: (chunk) => {
      chunks.push(chunk);
    },
    runMaestro: async (input) => {
      maestroCalls.push(input);
      if (opts.runMaestro) return opts.runMaestro(input);
      return fakeResult('Tudo certo: o run esta na fase de desenvolvimento.');
    },
    addRunCost: (runId, addUsd, addDurationMs) => {
      costCalls.push({ runId, addUsd, addDurationMs });
    },
    buildSnapshot: () => {
      const i = snapCallCount;
      snapCallCount += 1;
      if (opts.snapshotSequence) {
        const seq = opts.snapshotSequence;
        return seq[Math.min(i, seq.length - 1)];
      }
      return (
        opts.snapshot ?? {
          status: 'running',
          currentPhaseId: 'Desenvolvimento',
          recentEvents: [],
        }
      );
    },
    resolveCwd: () => '/tmp/run-1',
  };
  if (typeof opts.timeoutMs === 'number') deps.timeoutMs = opts.timeoutMs;

  return {
    deps,
    messages,
    chunks,
    maestroCalls,
    costCalls,
    snapshotCalls: () => snapCallCount,
  };
}

/** SM-16: AgentExecutionResult com custo/duracao da narracao para somar no run. */
function fakeResultWithCost(
  output: string,
  costUsd: number,
  durationMs: number,
): AgentExecutionResult {
  const base = fakeResult(output);
  return { ...base, metrics: { ...base.metrics, costUsd, durationMs } };
}

describe('isMaestroChatMessage / marcador dedicado', () => {
  it('reconhece o marcador no slot de attachments', () => {
    expect(isMaestroChatMessage([MAESTRO_CHAT_MARKER])).toBe(true);
    expect(isMaestroChatMessage(['outro', MAESTRO_CHAT_MARKER])).toBe(true);
  });
  it('nao reconhece sem o marcador (caminho do composer S14)', () => {
    expect(isMaestroChatMessage(undefined)).toBe(false);
    expect(isMaestroChatMessage([])).toBe(false);
    expect(isMaestroChatMessage(['anexo.png'])).toBe(false);
  });
});

describe('detectMaestroIntent', () => {
  it('control para perguntas/conducao', () => {
    expect(detectMaestroIntent('como esta o run?')).toBe('control');
    expect(detectMaestroIntent('pode pausar e retomar depois?')).toBe('control');
  });
  it('edit-coordinator quando pede reescrever o workflow/topologia', () => {
    expect(detectMaestroIntent('reescreve o workflow pra rodar testes antes')).toBe(
      'edit-coordinator',
    );
    expect(detectMaestroIntent('muda a topologia do grafo')).toBe('edit-coordinator');
  });
});

describe('buildMaestroChatPrompt', () => {
  it('injeta estado do run + a fala do humano', () => {
    const prompt = buildMaestroChatPrompt(
      'por que travou?',
      { status: 'blocked', currentNodeId: 'coder-s1', recentEvents: [] },
      [],
    );
    expect(prompt).toContain('status: blocked');
    expect(prompt).toContain('node atual: coder-s1');
    expect(prompt).toContain('por que travou?');
  });
});

describe('runMaestroChat - happy path', () => {
  it('eco humano + roda Maestro + streaming narrator + persiste resposta', async () => {
    const h = makeHarness({
      runMaestro: async (input) => {
        input.onText?.('Tudo ');
        input.onText?.('certo.');
        return fakeResult('Tudo certo.');
      },
    });
    const res = await runMaestroChat({ runId: 'run-1', message: 'como esta?' }, h.deps);

    expect(res).toEqual({ ok: true, reply: 'Tudo certo.', intent: 'control' });
    // rodou o Maestro de verdade.
    expect(h.maestroCalls).toHaveLength(1);
    expect(h.maestroCalls[0]?.cwd).toBe('/tmp/run-1');
    // (a) eco do humano (role user, source human, kind maestro-chat).
    expect(h.messages[0]).toMatchObject({
      role: 'user',
      source: 'human',
      kind: 'maestro-chat',
      content: 'como esta?',
    });
    // resposta do Maestro persistida (kind maestro-reply).
    expect(h.messages[1]).toMatchObject({
      role: 'assistant',
      kind: 'maestro-reply',
      content: 'Tudo certo.',
    });
    // streaming AO VIVO como narrator (limpa o "respondendo" no renderer).
    const narratorTexts = h.chunks
      .filter((c) => c.kind === 'narrator' && c.type === 'text')
      .map((c) => c.content);
    expect(narratorTexts).toContain('Tudo ');
    expect(narratorTexts).toContain('certo.');
  });
});

describe('runMaestroChat - SEMPRE fecha (liveness)', () => {
  it('resposta vazia ainda emite narrator + persiste fallback', async () => {
    const h = makeHarness({ runMaestro: async () => fakeResult('   ') });
    const res = await runMaestroChat({ runId: 'run-1', message: 'oi' }, h.deps);
    expect('ok' in res && res.ok).toBe(true);
    // emitiu ao menos um narrator (nada foi transmitido ao vivo).
    const narrator = h.chunks.filter((c) => c.kind === 'narrator' && c.type === 'text');
    expect(narrator.length).toBeGreaterThanOrEqual(1);
    // persistiu a resposta (fallback de vazio).
    expect(h.messages.some((m) => m.kind === 'maestro-reply')).toBe(true);
  });

  it('erro do Maestro nao trava: emite narrator de fallback + retorna ok', async () => {
    const h = makeHarness({
      runMaestro: async () => {
        throw new Error('boom');
      },
    });
    const res = await runMaestroChat({ runId: 'run-1', message: 'oi' }, h.deps);
    expect('ok' in res && res.ok).toBe(true);
    const narrator = h.chunks.filter((c) => c.kind === 'narrator' && c.type === 'text');
    expect(narrator.length).toBeGreaterThanOrEqual(1);
    expect(h.messages.some((m) => m.kind === 'maestro-reply')).toBe(true);
  });

  it('timeout aborta o executor + emite narrator + retorna ok', async () => {
    let aborted = false;
    const h = makeHarness({
      timeoutMs: 20,
      runMaestro: (input) =>
        new Promise<AgentExecutionResult>((resolve) => {
          input.abortController?.signal.addEventListener('abort', () => {
            aborted = true;
            resolve(fakeResult('tarde demais'));
          });
          // nunca resolve por conta propria dentro do teto.
        }),
    });
    const res = await runMaestroChat({ runId: 'run-1', message: 'oi' }, h.deps);
    expect('ok' in res && res.ok).toBe(true);
    expect(aborted).toBe(true);
    const narrator = h.chunks.filter((c) => c.kind === 'narrator' && c.type === 'text');
    expect(narrator.length).toBeGreaterThanOrEqual(1);
  });
});

describe('runMaestroChat - pre-condicoes', () => {
  it('mensagem vazia retorna erro sem rodar o Maestro', async () => {
    const h = makeHarness({});
    const res = await runMaestroChat({ runId: 'run-1', message: '   ' }, h.deps);
    expect(res).toEqual({ error: 'mensagem vazia' });
    expect(h.maestroCalls).toHaveLength(0);
  });

  it('run inexistente retorna erro sem rodar o Maestro', async () => {
    const h = makeHarness({ run: undefined });
    h.deps.getRun = () => undefined;
    const res = await runMaestroChat({ runId: 'x', message: 'oi' }, h.deps);
    expect('error' in res).toBe(true);
    expect(h.maestroCalls).toHaveLength(0);
  });
});

describe('runMaestroChat - SM-16: custo da narracao entra no total do run', () => {
  it('soma costUsd/durationMs da narracao via addRunCost no caminho de sucesso', async () => {
    const h = makeHarness({
      runMaestro: async () => fakeResultWithCost('resposta', 0.012, 3400),
    });
    const res = await runMaestroChat({ runId: 'run-1', message: 'como esta?' }, h.deps);
    expect('ok' in res && res.ok).toBe(true);
    expect(h.costCalls).toEqual([{ runId: 'run-1', addUsd: 0.012, addDurationMs: 3400 }]);
  });

  it('nao chama addRunCost quando custo e duracao sao zero (turno gratis)', async () => {
    const h = makeHarness({ runMaestro: async () => fakeResultWithCost('resp', 0, 0) });
    await runMaestroChat({ runId: 'run-1', message: 'oi' }, h.deps);
    expect(h.costCalls).toHaveLength(0);
  });

  it('NAO soma custo quando o turno do Maestro FALHA (sem resultado de custo)', async () => {
    const h = makeHarness({
      runMaestro: async () => {
        throw new Error('boom');
      },
    });
    const res = await runMaestroChat({ runId: 'run-1', message: 'oi' }, h.deps);
    expect('ok' in res && res.ok).toBe(true);
    // o turno fechou (fallback), mas nao houve custo confiavel para somar.
    expect(h.costCalls).toHaveLength(0);
  });

  it('falha do addRunCost nao derruba o turno (best-effort)', async () => {
    const h = makeHarness({
      runMaestro: async () => fakeResultWithCost('resp', 0.005, 1000),
    });
    h.deps.addRunCost = () => {
      throw new Error('db down');
    };
    const res = await runMaestroChat({ runId: 'run-1', message: 'oi' }, h.deps);
    expect('ok' in res && res.ok).toBe(true);
    expect(h.messages.some((m) => m.kind === 'maestro-reply')).toBe(true);
  });
});

describe('SM-47: isMaestroControlTool', () => {
  it('reconhece tools de controle (com e sem prefixo MCP)', () => {
    expect(isMaestroControlTool('dynamic_workflow_approve')).toBe(true);
    expect(isMaestroControlTool('mcp__dynamic-workflow__approve')).toBe(true);
    expect(isMaestroControlTool('dynamic_workflow_abort')).toBe(true);
    expect(isMaestroControlTool('dynamic_workflow_intervene')).toBe(true);
    expect(isMaestroControlTool('dynamic_workflow_edit_coordinator')).toBe(true);
  });
  it('NAO reconhece leitura / inspect (nao mudam estado)', () => {
    expect(isMaestroControlTool('dynamic_workflow_inspect')).toBe(false);
    expect(isMaestroControlTool('Read')).toBe(false);
    expect(isMaestroControlTool('Glob')).toBe(false);
    expect(isMaestroControlTool('Grep')).toBe(false);
    expect(isMaestroControlTool('dynamic_workflow_reply')).toBe(false);
  });
});

describe('SM-47: deriveRealOutcome (estado antes vs depois)', () => {
  it('sem tool de controle disparada -> undefined (so respondeu/leu)', () => {
    const snap: RunMaestroChatSnapshot = { status: 'running', recentEvents: [] };
    expect(deriveRealOutcome([], snap, snap)).toBeUndefined();
  });

  it('relata mudanca REAL de status + node + gate reaberto + eventos novos', () => {
    const before: RunMaestroChatSnapshot = {
      status: 'paused',
      currentNodeId: 'coder-s1-r0',
      recentEvents: [{ type: 'gate-approved', summary: 'plano aprovado', at: '2026-01-01T00:00:00Z' }],
    };
    const after: RunMaestroChatSnapshot = {
      status: 'running',
      currentNodeId: 'planner-replan-1',
      pendingDecision: { type: 'plan-review', id: 'gate-plan-review' },
      recentEvents: [
        { type: 'gate-approved', summary: 'plano aprovado', at: '2026-01-01T00:00:00Z' },
        { type: 'node-started', summary: 'planner-replan-1 iniciado', at: '2026-01-01T00:01:00Z' },
      ],
    };
    const out = deriveRealOutcome(['dynamic_workflow_approve'], before, after);
    expect(out).toBeDefined();
    expect(out).toContain('Resultado real');
    expect(out).toContain('status mudou de paused para running');
    expect(out).toContain('planner-replan-1');
    expect(out).toContain('plan-review');
    expect(out).toContain('planner-replan-1 iniciado');
  });

  it('tool disparou mas NADA mudou -> relata honestamente "nenhuma mudanca observavel"', () => {
    const same: RunMaestroChatSnapshot = {
      status: 'running',
      currentNodeId: 'coder-s1-r0',
      recentEvents: [{ type: 'x', summary: 'y', at: 't' }],
    };
    const out = deriveRealOutcome(['dynamic_workflow_approve'], same, same);
    expect(out).toContain('Resultado real');
    expect(out).toContain('nenhuma mudanca observavel');
  });

  it('decisao pendente resolvida (gate fechou apos a acao)', () => {
    const before: RunMaestroChatSnapshot = {
      status: 'paused',
      pendingDecision: { type: 'delivery', id: 'gate-delivery-human' },
      recentEvents: [],
    };
    const after: RunMaestroChatSnapshot = {
      status: 'delivered',
      recentEvents: [{ type: 'run-delivered', summary: 'mergeado', at: 't1' }],
    };
    const out = deriveRealOutcome(['dynamic_workflow_approve'], before, after);
    expect(out).toContain('status mudou de paused para delivered');
    expect(out).toContain('foi resolvida');
  });
});

describe('SM-47: runMaestroChat anexa o Resultado real apos acao de controle', () => {
  it('reinspeciona e anexa "Resultado real" quando uma tool de controle disparou', async () => {
    const before: RunMaestroChatSnapshot = {
      status: 'paused',
      currentNodeId: 'coder-s1-r0',
      recentEvents: [],
    };
    const after: RunMaestroChatSnapshot = {
      status: 'running',
      currentNodeId: 'planner-replan-1',
      recentEvents: [{ type: 'node-started', summary: 'planner-replan-1', at: 't1' }],
    };
    const h = makeHarness({
      snapshotSequence: [before, after],
      runMaestro: async (input) => {
        // o Maestro narra a INTENCAO (texto livre)...
        input.onText?.('Rejeitei e mandei pro planner.');
        // ...e DISPARA a tool de controle de verdade.
        input.onToolUseComplete?.('dynamic_workflow_approve', { replan: true });
        return fakeResult('Rejeitei e mandei pro planner.');
      },
    });
    const res = await runMaestroChat({ runId: 'run-1', message: 'rejeita e replaneja' }, h.deps);
    expect('ok' in res && res.ok).toBe(true);
    if ('ok' in res) {
      // a resposta final carrega a INTENCAO do modelo MAIS o resultado real derivado.
      expect(res.reply).toContain('Rejeitei e mandei pro planner.');
      expect(res.reply).toContain('Resultado real');
      expect(res.reply).toContain('status mudou de paused para running');
      expect(res.reply).toContain('planner-replan-1');
    }
    // reinspecionou: buildSnapshot chamado 2x (before + after).
    expect(h.snapshotCalls()).toBe(2);
    // o addendum tambem foi para o stream (texto ja transmitido ao vivo).
    const narratorTexts = h.chunks
      .filter((c) => c.kind === 'narrator' && c.type === 'text')
      .map((c) => c.content)
      .join('');
    expect(narratorTexts).toContain('Resultado real');
    // a resposta persistida tambem carrega o resultado real.
    const reply = h.messages.find((m) => m.kind === 'maestro-reply');
    expect(reply?.content).toContain('Resultado real');
  });

  it('NAO anexa Resultado real quando nenhuma tool de controle disparou (so respondeu)', async () => {
    const h = makeHarness({
      runMaestro: async (input) => {
        input.onText?.('O run esta na fase de desenvolvimento.');
        return fakeResult('O run esta na fase de desenvolvimento.');
      },
    });
    const res = await runMaestroChat({ runId: 'run-1', message: 'como esta?' }, h.deps);
    expect('ok' in res && res.ok).toBe(true);
    if ('ok' in res) {
      expect(res.reply).toBe('O run esta na fase de desenvolvimento.');
      expect(res.reply).not.toContain('Resultado real');
    }
    // sem acao de controle: NAO reinspeciona (so o snapshot do prompt = 1 chamada).
    expect(h.snapshotCalls()).toBe(1);
  });
});
