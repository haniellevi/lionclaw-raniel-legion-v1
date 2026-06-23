import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

/**
 * src/__tests__/dynamic-workflow-store.test.ts (SPEC-010 S07)
 *
 * Cobre o store do shell de Workflows Dinamicos:
 * - loadRuns popula a lista via IPC mockado;
 * - deriveWorkflowUIStatus (funcao pura) aplica a precedencia 10.2/13.3.4
 *   (awaiting-user > streaming > status do DB) e ignora flags em estado terminal;
 * - getUIStatus reflete os Sets transientes alimentados pelo stream;
 * - _handleStreamChunk marca/limpa streaming e awaiting-user a partir dos chunks;
 * - init() registra o listener e devolve a cleanup (convencao IPC do renderer).
 *
 * Sem better-sqlite3 e sem db.ts (armadilha ABI): so window.lionclaw mockado.
 * O store nao usa persist, entao nao ha mock de zustand/middleware.
 */

// Captura do callback passado para onEvent para podermos disparar chunks no teste.
let streamCb: ((chunk: unknown) => void) | null = null;
let onEventCleanup: ReturnType<typeof vi.fn>;
let listRunsResult: unknown[] = [];
let nextStartResult: unknown = { ok: true };
let nextCloserResult: unknown = { ok: true };
// SM-12: resultado do generate-and-start em background (sucesso ou erro).
let nextGenerateResult: unknown = { runId: 'run-built' };
let resolveGenerate: ((v: unknown) => void) | null = null;

beforeAll(() => {
  onEventCleanup = vi.fn();
  (global as unknown as Record<string, unknown>).window = {
    lionclaw: {
      dynamicWorkflow: {
        listRuns: vi.fn(async () => listRunsResult),
        getRun: vi.fn(async () => null),
        getNodes: vi.fn(async () => []),
        getEvents: vi.fn(async () => []),
        createFromSpec: vi.fn(async () => ({ runId: 'run-new' })),
        createFromWorkflow: vi.fn(async () => ({ runId: 'run-new' })),
        // SM-12: controlavel - resolve manualmente (via resolveGenerate) ou ja
        // resolvido com nextGenerateResult, para testar o card em voo vs concluido.
        generateAndStart: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveGenerate = resolve;
              if (nextGenerateResult !== undefined) resolve(nextGenerateResult);
            }),
        ),
        start: vi.fn(async () => nextStartResult),
        pause: vi.fn(async () => ({ ok: true })),
        resume: vi.fn(async () => ({ ok: true })),
        abort: vi.fn(async () => ({ ok: true })),
        intervene: vi.fn(async () => ({ ok: true })),
        sendCloserMessage: vi.fn(async () => nextCloserResult),
        resolveWithCloser: vi.fn(async () => nextCloserResult),
        getArtifacts: vi.fn(async () => []),
        getMessages: vi.fn(async () => []),
        deleteRun: vi.fn(async () => ({ ok: true })),
        approveGate: vi.fn(async () => ({ ok: true })),
        getSnapshot: vi.fn(async () => ({ error: 'no-snapshot' })),
        onEvent: vi.fn((cb: (chunk: unknown) => void) => {
          streamCb = cb;
          return onEventCleanup;
        }),
      },
    },
  };
});

import {
  useDynamicWorkflowStore,
  deriveWorkflowUIStatus,
  deriveNodeRunsFromEvents,
  appendNarrationLine,
  extractStallMessage,
  _cancelRunnerReloadTimers,
  NARRATION_FEED_LIMIT,
} from '@/stores/dynamic-workflow-store';
import type {
  DynamicWorkflowRun,
  DynamicWorkflowRunStatus,
  DynamicWorkflowEvent,
} from '@/types';

function makeRun(
  id: string,
  status: DynamicWorkflowRunStatus,
  overrides: Partial<DynamicWorkflowRun> = {},
): DynamicWorkflowRun {
  // Cast via unknown: os reducers do shell so leem id/status/chatSessionId/...
  return {
    id,
    status,
    definitionId: `def-${id}`,
    chatSessionId: null,
    totalCostUsd: 0,
    ...overrides,
  } as unknown as DynamicWorkflowRun;
}

beforeEach(() => {
  streamCb = null;
  listRunsResult = [];
  nextStartResult = { ok: true };
  nextCloserResult = { ok: true };
  nextGenerateResult = { runId: 'run-built' };
  resolveGenerate = null;
  onEventCleanup.mockClear();
  _cancelRunnerReloadTimers();
  useDynamicWorkflowStore.setState({
    runs: [],
    isLoading: false,
    error: null,
    selectedRunId: null,
    selectedRun: null,
    nodes: [],
    events: [],
    closerThread: [],
    maestroThread: [],
    pendingQuestion: null,
    pendingBuilds: [],
    scheduledResumeAt: {},
    stalledByRun: {},
    narrationByRun: {},
    closerBusyRunIds: new Set<string>(),
    streamingRunIds: new Set<string>(),
    awaitingUserRunIds: new Set<string>(),
  });
});

describe('deriveWorkflowUIStatus (funcao pura, 10.2/13.3.4)', () => {
  it('sem flags, retorna o status do DB', () => {
    expect(deriveWorkflowUIStatus('created')).toBe('created');
    expect(deriveWorkflowUIStatus('running')).toBe('running');
    expect(deriveWorkflowUIStatus('paused')).toBe('paused');
  });

  it('awaiting-user vence streaming e status', () => {
    expect(
      deriveWorkflowUIStatus('running', { isStreaming: true, awaitingUser: true }),
    ).toBe('awaiting-user');
    expect(deriveWorkflowUIStatus('blocked', { awaitingUser: true })).toBe('awaiting-user');
  });

  it('streaming vence o status quando nao ha awaiting', () => {
    expect(deriveWorkflowUIStatus('running', { isStreaming: true })).toBe('streaming');
    expect(deriveWorkflowUIStatus('created', { isStreaming: true })).toBe('streaming');
  });

  it('estado terminal ignora flags transientes (nao streama nem espera)', () => {
    expect(
      deriveWorkflowUIStatus('completed', { isStreaming: true, awaitingUser: true }),
    ).toBe('completed');
    expect(deriveWorkflowUIStatus('aborted', { isStreaming: true })).toBe('aborted');
    expect(deriveWorkflowUIStatus('failed', { awaitingUser: true })).toBe('failed');
  });
});

describe('loadRuns', () => {
  it('popula a lista a partir do IPC', async () => {
    listRunsResult = [makeRun('run-a', 'running'), makeRun('run-b', 'paused')];
    await useDynamicWorkflowStore.getState().loadRuns();
    const { runs, isLoading } = useDynamicWorkflowStore.getState();
    expect(runs).toHaveLength(2);
    expect(runs[0]?.id).toBe('run-a');
    expect(isLoading).toBe(false);
  });
});

describe('getUIStatus (seletor com Sets transientes)', () => {
  it('reflete streaming e awaiting do run sem mutar o status persistido', () => {
    useDynamicWorkflowStore.setState({
      runs: [makeRun('run-a', 'running'), makeRun('run-b', 'running')],
      streamingRunIds: new Set(['run-a']),
      awaitingUserRunIds: new Set(['run-b']),
    });
    const store = useDynamicWorkflowStore.getState();
    expect(store.getUIStatus('run-a')).toBe('streaming');
    expect(store.getUIStatus('run-b')).toBe('awaiting-user');
    // O status cru no DB segue 'running' nos dois (derivacao nao persiste).
    expect(useDynamicWorkflowStore.getState().runs.every((r) => r.status === 'running')).toBe(true);
  });

  it('run desconhecido cai no default created', () => {
    expect(useDynamicWorkflowStore.getState().getUIStatus('nope')).toBe('created');
  });
});

describe('_handleStreamChunk', () => {
  it('chunk de node text marca streaming; done limpa', () => {
    const store = useDynamicWorkflowStore.getState();
    store._handleStreamChunk({ kind: 'node', runId: 'run-a', type: 'text', content: 'oi' });
    expect(useDynamicWorkflowStore.getState().streamingRunIds.has('run-a')).toBe(true);
    store._handleStreamChunk({ kind: 'node', runId: 'run-a', type: 'done' });
    expect(useDynamicWorkflowStore.getState().streamingRunIds.has('run-a')).toBe(false);
  });

  it('evento do runner com sufixo pending marca awaiting-user; resolved limpa', () => {
    const store = useDynamicWorkflowStore.getState();
    store._handleStreamChunk({
      kind: 'runner',
      runId: 'run-a',
      type: 'event',
      eventType: 'gate-pending',
    });
    expect(useDynamicWorkflowStore.getState().awaitingUserRunIds.has('run-a')).toBe(true);
    store._handleStreamChunk({
      kind: 'runner',
      runId: 'run-a',
      type: 'event',
      eventType: 'gate-resolved',
    });
    expect(useDynamicWorkflowStore.getState().awaitingUserRunIds.has('run-a')).toBe(false);
  });

  it('chunk sem runId e ignorado', () => {
    const store = useDynamicWorkflowStore.getState();
    store._handleStreamChunk({ kind: 'node', runId: '', type: 'text' });
    expect(useDynamicWorkflowStore.getState().streamingRunIds.size).toBe(0);
  });
});

describe('init (listener + cleanup)', () => {
  it('registra onEvent e devolve a cleanup que remove o listener', () => {
    const cleanup = useDynamicWorkflowStore.getState().init();
    expect(typeof cleanup).toBe('function');
    expect(streamCb).toBeTypeOf('function');
    // O chunk disparado pelo listener registrado deve afetar o store.
    streamCb?.({ kind: 'node', runId: 'run-z', type: 'tool_call', toolName: 'Read' });
    expect(useDynamicWorkflowStore.getState().streamingRunIds.has('run-z')).toBe(true);
    // Cleanup delega para a funcao devolvida pelo preload.
    cleanup();
    expect(onEventCleanup).toHaveBeenCalledTimes(1);
  });

  it('idempotente: 2 callers (App + ChatPage) = 1 listener; so o ultimo cleanup remove', () => {
    onEventCleanup.mockClear();
    // App monta no root (ciclo de vida inteiro) e ChatPage monta o cockpit.
    const cApp = useDynamicWorkflowStore.getState().init();
    const cChat = useDynamicWorkflowStore.getState().init();
    // Desmontar o ChatPage (navegar pra pagina de Workflows) NAO pode matar o
    // listener: o App ainda esta montado. Era o bug do run view congelado.
    cChat();
    expect(onEventCleanup).not.toHaveBeenCalled();
    // So quando o ultimo caller solta e que o listener unico e removido.
    cApp();
    expect(onEventCleanup).toHaveBeenCalledTimes(1);
  });
});

describe('deriveNodeRunsFromEvents (status do tipo do evento)', () => {
  function ev(
    seq: number,
    type: string,
    nodeId: string | null,
    payload: object,
  ): DynamicWorkflowEvent {
    return {
      id: seq,
      runId: 'r',
      nodeId,
      phaseId: null,
      seq,
      type,
      payloadJson: JSON.stringify(payload),
      createdAt: 'now',
    } as DynamicWorkflowEvent;
  }

  it('deriva running/completed do TIPO do evento mesmo sem status no payload', () => {
    // Era o bug DEFECT-12: os emits nao poem status no payload -> todo node
    // ficava "pendente". Agora o status vem do tipo do evento + ev.nodeId.
    const runs = deriveNodeRunsFromEvents('r', [
      ev(1, 'run-started', null, {}), // sem node -> ignorado
      ev(2, 'phase-changed', null, { phase: 'Implementar' }), // ignorado
      ev(3, 'node-started', 'scout', { attempt: 1 }), // running
      ev(4, 'node-completed', 'scout', { attempt: 1 }), // -> completed (sobrescreve)
      ev(5, 'node-started', 'coder', { attempt: 1 }), // running
      ev(6, 'checkpoint-saved', 'checkpoint-scout', {}), // completed
    ]);
    const byId = Object.fromEntries(runs.map((r) => [r.nodeId, r.status]));
    expect(byId['scout']).toBe('completed');
    expect(byId['coder']).toBe('running');
    expect(byId['checkpoint-scout']).toBe('completed');
    // run-started/phase-changed (sem node) nao viram nodeRun.
    expect(runs.length).toBe(3);
  });

  it('node-failed vira failed', () => {
    const runs = deriveNodeRunsFromEvents('r', [
      ev(1, 'node-started', 'coder', { attempt: 1 }),
      ev(2, 'node-failed', 'coder', { attempt: 1, error: 'x' }),
    ]);
    expect(runs.find((r) => r.nodeId === 'coder')?.status).toBe('failed');
  });
});

describe('start (acao de lifecycle)', () => {
  it('propaga erro do IPC para o store', async () => {
    nextStartResult = { error: 'not-implemented' };
    await useDynamicWorkflowStore.getState().start('run-a');
    expect(useDynamicWorkflowStore.getState().error).toBe('not-implemented');
  });
});

// ---------------------------------------------------------------------------
// Inc7: narrador (kind 'narrator') -> feed por run.
// ---------------------------------------------------------------------------

describe('appendNarrationLine (Inc7, funcao pura)', () => {
  it('acumula linhas, ignora vazias e respeita o limite (cauda = mais recente)', () => {
    let feed: string[] = [];
    feed = appendNarrationLine(feed, 'primeira');
    feed = appendNarrationLine(feed, '   '); // whitespace -> ignorada
    feed = appendNarrationLine(feed, 'segunda');
    expect(feed).toEqual(['primeira', 'segunda']);
    // Estoura o limite: mantem so as ultimas N.
    for (let i = 0; i < NARRATION_FEED_LIMIT + 3; i += 1) {
      feed = appendNarrationLine(feed, `linha ${i}`);
    }
    expect(feed).toHaveLength(NARRATION_FEED_LIMIT);
    // A cauda e a mais recente.
    expect(feed[feed.length - 1]).toBe(`linha ${NARRATION_FEED_LIMIT + 2}`);
  });

  it('feed undefined inicia vazio', () => {
    expect(appendNarrationLine(undefined, 'x')).toEqual(['x']);
  });
});

describe('_handleStreamChunk: narrador (kind narrator)', () => {
  it('acumula narracao SO para o run aberto', () => {
    useDynamicWorkflowStore.setState({ selectedRunId: 'run-a' });
    const store = useDynamicWorkflowStore.getState();
    store._handleStreamChunk({ kind: 'narrator', runId: 'run-a', type: 'text', content: 'planejando o scout' });
    store._handleStreamChunk({ kind: 'narrator', runId: 'run-a', type: 'text', content: 'rodando o coder' });
    // Run em background: nao acumula.
    store._handleStreamChunk({ kind: 'narrator', runId: 'run-b', type: 'text', content: 'invisivel' });
    const { narrationByRun } = useDynamicWorkflowStore.getState();
    expect(narrationByRun['run-a']).toEqual(['planejando o scout', 'rodando o coder']);
    expect(narrationByRun['run-b']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Inc5: stall na UI (evento node-stalled do watchdog).
// ---------------------------------------------------------------------------

describe('extractStallMessage (Inc5, funcao pura)', () => {
  it('le message/reason do payload, ou cai no texto neutro', () => {
    expect(extractStallMessage({ message: 'sem progresso ha 3min' })).toBe('sem progresso ha 3min');
    expect(extractStallMessage({ reason: 'travou' })).toBe('travou');
    expect(extractStallMessage(null)).toContain('watchdog');
    expect(extractStallMessage({})).toContain('watchdog');
  });
});

// ---------------------------------------------------------------------------
// P0-RECOVERY: SM-18 (uma bolha que cresce no stream) + delete + approveGate.
// ---------------------------------------------------------------------------

describe('SM-18: _handleStreamChunk narrator acumula numa UNICA bolha', () => {
  it('deltas do mesmo turno crescem a mesma bolha do maestroThread', () => {
    useDynamicWorkflowStore.setState({ selectedRunId: 'run-a', maestroThread: [] });
    const store = useDynamicWorkflowStore.getState();
    store._handleStreamChunk({ kind: 'narrator', runId: 'run-a', type: 'text', content: 'O cod' });
    store._handleStreamChunk({ kind: 'narrator', runId: 'run-a', type: 'text', content: 'er ter' });
    store._handleStreamChunk({ kind: 'narrator', runId: 'run-a', type: 'text', content: 'minou.' });
    const { maestroThread } = useDynamicWorkflowStore.getState();
    expect(maestroThread).toHaveLength(1);
    expect(maestroThread[0].role).toBe('maestro');
    expect(maestroThread[0].content).toBe('O coder terminou.');
    expect(maestroThread[0].streaming).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// SM-23: narracao de MARCO (final: true) vira UMA bolha por marco, sem virar muro.
// ---------------------------------------------------------------------------

describe('SM-23: narracao de marco (final: true) vira UMA entrada por marco', () => {
  it('marcos consecutivos NAO concatenam: cada um vira bolha sealed propria', () => {
    useDynamicWorkflowStore.setState({ selectedRunId: 'run-a', maestroThread: [] });
    const store = useDynamicWorkflowStore.getState();
    store._handleStreamChunk({
      kind: 'narrator',
      runId: 'run-a',
      type: 'text',
      content: 'O scout mapeou o repositorio.',
      final: true,
    });
    store._handleStreamChunk({
      kind: 'narrator',
      runId: 'run-a',
      type: 'text',
      content: 'O coder comecou a implementar a sprint.',
      final: true,
    });
    const { maestroThread } = useDynamicWorkflowStore.getState();
    expect(maestroThread).toHaveLength(2);
    expect(maestroThread[0].content).toBe('O scout mapeou o repositorio.');
    expect(maestroThread[1].content).toBe('O coder comecou a implementar a sprint.');
    // Marcos sao entradas sealed (nao crescem com o proximo delta de streaming).
    expect(maestroThread[0].streaming).toBe(false);
    expect(maestroThread[1].streaming).toBe(false);
  });

  it('marco (final) apos delta de streaming SELA a bolha viva e abre a sua propria', () => {
    useDynamicWorkflowStore.setState({ selectedRunId: 'run-a', maestroThread: [] });
    const store = useDynamicWorkflowStore.getState();
    // Streaming do chat do Maestro: deltas crescem uma bolha viva.
    store._handleStreamChunk({ kind: 'narrator', runId: 'run-a', type: 'text', content: 'Respon' });
    store._handleStreamChunk({ kind: 'narrator', runId: 'run-a', type: 'text', content: 'dendo...' });
    // Chega um marco: sela a bolha do chat e cria a propria entrada.
    store._handleStreamChunk({
      kind: 'narrator',
      runId: 'run-a',
      type: 'text',
      content: 'A fase de implementacao terminou.',
      final: true,
    });
    const { maestroThread } = useDynamicWorkflowStore.getState();
    expect(maestroThread).toHaveLength(2);
    expect(maestroThread[0].content).toBe('Respondendo...');
    expect(maestroThread[0].streaming).toBe(false); // selada pelo marco
    expect(maestroThread[1].content).toBe('A fase de implementacao terminou.');
    expect(maestroThread[1].streaming).toBe(false);
  });

  it('delta de streaming apos um marco abre bolha NOVA (nao cresce a do marco)', () => {
    useDynamicWorkflowStore.setState({ selectedRunId: 'run-a', maestroThread: [] });
    const store = useDynamicWorkflowStore.getState();
    store._handleStreamChunk({
      kind: 'narrator',
      runId: 'run-a',
      type: 'text',
      content: 'Gate de plano aberto.',
      final: true,
    });
    // Agora o humano fala e o Maestro responde por streaming: nova bolha viva.
    store._handleStreamChunk({ kind: 'narrator', runId: 'run-a', type: 'text', content: 'Voce ' });
    store._handleStreamChunk({ kind: 'narrator', runId: 'run-a', type: 'text', content: 'aprova?' });
    const { maestroThread } = useDynamicWorkflowStore.getState();
    expect(maestroThread).toHaveLength(2);
    expect(maestroThread[0].content).toBe('Gate de plano aberto.');
    expect(maestroThread[1].content).toBe('Voce aprova?');
    expect(maestroThread[1].streaming).toBe(true);
  });
});

describe('deleteWorkflow (REGRA MAXIMA: unica acao destrutiva)', () => {
  it('em sucesso fecha o detalhe (se aberto) e recarrega a lista', async () => {
    (window.lionclaw.dynamicWorkflow.deleteRun as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });
    useDynamicWorkflowStore.setState({ selectedRunId: 'run-a', selectedRun: makeRun('run-a', 'paused') });
    const result = await useDynamicWorkflowStore.getState().deleteWorkflow('run-a');
    expect(result).toEqual({ ok: true });
    // Detalhe do run apagado fechou (nao aponta para run inexistente).
    expect(useDynamicWorkflowStore.getState().selectedRunId).toBeNull();
  });

  it('propaga erro do IPC e mantem o detalhe aberto', async () => {
    (window.lionclaw.dynamicWorkflow.deleteRun as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ error: 'falhou' });
    useDynamicWorkflowStore.setState({ selectedRunId: 'run-a', selectedRun: makeRun('run-a', 'paused') });
    const result = await useDynamicWorkflowStore.getState().deleteWorkflow('run-a');
    expect(result).toEqual({ error: 'falhou' });
    expect(useDynamicWorkflowStore.getState().error).toBe('falhou');
    expect(useDynamicWorkflowStore.getState().selectedRunId).toBe('run-a');
  });
});

describe('approveGate (SM-20: banner reflete a decisao real)', () => {
  it('limpa o awaiting OTIMISTICAMENTE ao decidir', async () => {
    (window.lionclaw.dynamicWorkflow.approveGate as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });
    useDynamicWorkflowStore.setState({
      selectedRunId: null,
      awaitingUserRunIds: new Set(['run-a']),
    });
    const err = await useDynamicWorkflowStore.getState().approveGate('run-a', 'gate-1', { decision: 'approve' });
    expect(err).toBeNull();
    expect(useDynamicWorkflowStore.getState().awaitingUserRunIds.has('run-a')).toBe(false);
  });

  it('retorna a string de erro do IPC sem limpar', async () => {
    (window.lionclaw.dynamicWorkflow.approveGate as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ error: 'gate-fechado' });
    useDynamicWorkflowStore.setState({ awaitingUserRunIds: new Set(['run-a']) });
    const err = await useDynamicWorkflowStore.getState().approveGate('run-a', 'gate-1', { decision: 'reject' });
    expect(err).toBe('gate-fechado');
    expect(useDynamicWorkflowStore.getState().awaitingUserRunIds.has('run-a')).toBe(true);
  });
});

describe('_handleStreamChunk: stall (node-stalled / limpeza)', () => {
  it('node-stalled grava stalledByRun; node-started limpa', () => {
    const store = useDynamicWorkflowStore.getState();
    store._handleStreamChunk({
      kind: 'runner',
      runId: 'run-a',
      type: 'event',
      eventType: 'node-stalled',
      payload: { message: 'sem progresso ha 3min', at: '2026-06-13T00:00:00.000Z' },
    });
    expect(useDynamicWorkflowStore.getState().stalledByRun['run-a']).toEqual({
      message: 'sem progresso ha 3min',
      at: '2026-06-13T00:00:00.000Z',
    });
    // Run voltou a progredir -> stall limpa.
    store._handleStreamChunk({
      kind: 'runner',
      runId: 'run-a',
      type: 'event',
      eventType: 'node-started',
    });
    expect(useDynamicWorkflowStore.getState().stalledByRun['run-a']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Inc4: closer "digitando" (closerBusyRunIds).
// ---------------------------------------------------------------------------

describe('closer busy (Inc4)', () => {
  it('sendCloserMessage marca busy; o chunk do closer limpa', async () => {
    useDynamicWorkflowStore.setState({ selectedRunId: 'run-a' });
    const promise = useDynamicWorkflowStore.getState().sendCloserMessage('run-a', 'oi closer');
    // Marca o flag SINCRONO (antes do await do IPC resolver).
    expect(useDynamicWorkflowStore.getState().closerBusyRunIds.has('run-a')).toBe(true);
    await promise;
    expect(useDynamicWorkflowStore.getState().closerBusyRunIds.has('run-a')).toBe(true);
    // Chegou a resposta do closer -> limpa o busy.
    useDynamicWorkflowStore.getState()._handleStreamChunk({
      kind: 'closer',
      runId: 'run-a',
      type: 'text',
      content: 'aqui esta a entrega',
    });
    expect(useDynamicWorkflowStore.getState().closerBusyRunIds.has('run-a')).toBe(false);
  });

  it('sendCloserMessage com erro limpa o busy', async () => {
    nextCloserResult = { error: 'closer-down' };
    await useDynamicWorkflowStore.getState().sendCloserMessage('run-a', 'oi');
    expect(useDynamicWorkflowStore.getState().closerBusyRunIds.has('run-a')).toBe(false);
    expect(useDynamicWorkflowStore.getState().error).toBe('closer-down');
  });

  it('done do run tambem encerra o busy do closer', () => {
    useDynamicWorkflowStore.setState({ closerBusyRunIds: new Set(['run-a']) });
    useDynamicWorkflowStore.getState()._handleStreamChunk({
      kind: 'closer',
      runId: 'run-a',
      type: 'done',
    });
    expect(useDynamicWorkflowStore.getState().closerBusyRunIds.has('run-a')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Inc2: debounce trailing dos reloads do branch runner.
// ---------------------------------------------------------------------------

describe('debounce dos reloads (Inc2)', () => {
  it('coalesce uma rajada de eventos runner num unico loadRuns (trailing)', async () => {
    vi.useFakeTimers();
    try {
      const listRunsSpy = window.lionclaw.dynamicWorkflow.listRuns as ReturnType<typeof vi.fn>;
      listRunsSpy.mockClear();
      const store = useDynamicWorkflowStore.getState();
      // Rajada de 5 eventos do motor (nenhum abre decisao): antes -> 5 loadRuns.
      for (let i = 0; i < 5; i += 1) {
        store._handleStreamChunk({
          kind: 'runner',
          runId: 'run-a',
          type: 'event',
          eventType: 'node-progress',
        });
      }
      // Antes da janela vencer: ZERO loadRuns (coalescido).
      expect(listRunsSpy).not.toHaveBeenCalled();
      // Vence a janela de debounce -> UM unico loadRuns (trailing).
      await vi.advanceTimersByTimeAsync(200);
      expect(listRunsSpy).toHaveBeenCalledTimes(1);
    } finally {
      _cancelRunnerReloadTimers();
      vi.useRealTimers();
    }
  });
});

describe('SM-12: generate-and-start NAO-bloqueante (cards de build)', () => {
  it('cria o card "criando workflow..." NA HORA e retorna o id sem esperar', () => {
    const store = useDynamicWorkflowStore.getState();
    // Mantem o IPC PENDENTE (nao resolve) para observar o card em voo.
    nextGenerateResult = undefined;
    const buildId = store.generateAndStartBackground({
      projectPath: '/Users/eu/meu-projeto',
      specText: 'spec',
      name: 'Meu fluxo',
    });
    expect(typeof buildId).toBe('string');
    const builds = useDynamicWorkflowStore.getState().pendingBuilds;
    expect(builds).toHaveLength(1);
    expect(builds[0]).toMatchObject({
      id: buildId,
      name: 'Meu fluxo',
      projectPath: '/Users/eu/meu-projeto',
      status: 'building',
    });
    expect(typeof builds[0].startedAt).toBe('number');
  });

  it('deriva o nome do card do projeto quando nao informado', () => {
    nextGenerateResult = undefined;
    useDynamicWorkflowStore.getState().generateAndStartBackground({
      projectPath: '/Users/eu/projeto-x/',
      specText: 'spec',
    });
    expect(useDynamicWorkflowStore.getState().pendingBuilds[0].name).toBe('projeto-x');
  });

  it('ao concluir: remove o card e relê a lista (o run real aparece)', async () => {
    nextGenerateResult = { runId: 'run-built' };
    listRunsResult = [makeRun('run-built', 'running')];
    const store = useDynamicWorkflowStore.getState();
    store.generateAndStartBackground({ projectPath: '/p', specText: 's' });
    // Deixa as microtasks da promise resolverem (.then -> remove card + loadRuns).
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(useDynamicWorkflowStore.getState().pendingBuilds).toHaveLength(0);
    expect(useDynamicWorkflowStore.getState().runs.map((r) => r.id)).toContain('run-built');
  });

  it('em erro: o card vira "failed" com o motivo (nada de run perdido)', async () => {
    nextGenerateResult = { error: 'builder explodiu' };
    const store = useDynamicWorkflowStore.getState();
    const buildId = store.generateAndStartBackground({ projectPath: '/p', specText: 's' });
    await Promise.resolve();
    await Promise.resolve();
    const build = useDynamicWorkflowStore
      .getState()
      .pendingBuilds.find((b) => b.id === buildId);
    expect(build?.status).toBe('failed');
    expect(build?.error).toBe('builder explodiu');
  });

  it('dismissPendingBuild remove o card (so faz sentido pra falho)', () => {
    nextGenerateResult = undefined;
    const store = useDynamicWorkflowStore.getState();
    const buildId = store.generateAndStartBackground({ projectPath: '/p', specText: 's' });
    expect(useDynamicWorkflowStore.getState().pendingBuilds).toHaveLength(1);
    useDynamicWorkflowStore.getState().dismissPendingBuild(buildId);
    expect(useDynamicWorkflowStore.getState().pendingBuilds).toHaveLength(0);
    // resolveGenerate referenciado p/ o linter (a promise pendente fica orfa, ok no teste).
    expect(typeof resolveGenerate === 'function' || resolveGenerate === null).toBe(true);
  });
});
