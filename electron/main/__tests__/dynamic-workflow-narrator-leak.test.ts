/**
 * SM-30 (regressao: narracao parou de aparecer) - prova do FIX do leak de listener.
 *
 * O `realNarrateFn` (workflow-runner-deps.ts) e a "voz do Maestro" chamada A CADA
 * marco do run. Ela encadeia o abort do executor ao `abortSignal` LONGEVO do run via
 * `addEventListener('abort', ...)`. Antes do fix usava `{ once: true }`, mas `once` so
 * REMOVE o listener quando o abort DISPARA: em conclusao normal (o caso comum) o
 * listener vazava 1 por marco e, apos ~10, o Node cuspia
 * "MaxListenersExceededWarning: 11 abort listeners" e a narracao (best-effort)
 * degradava em silencio. O fix remove a ponte num finally apos cada narracao.
 *
 * Este teste roda `realNarrateFn` MUITAS vezes (acima do limite de 10) sobre o MESMO
 * signal longevo e prova que o numero de listeners de 'abort' NAO cresce (sem leak) e
 * que nenhum MaxListenersExceededWarning e emitido. ABI-safe: mocka `../db` (evita
 * better-sqlite3) e `./workflow-maestro-executor` (evita o SDK); o `executeMaestro`
 * fake nunca toca a rede/modelo.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// db.ts e importado estaticamente por workflow-runner-deps; mock evita o ABI nativo.
vi.mock('../db', () => ({
  getDynamicWorkflowRun: vi.fn(() => null),
  getDynamicWorkflowDefinition: vi.fn(() => null),
  listDynamicWorkflowRunsByStatus: vi.fn(() => []),
  setDynamicWorkflowRunStatus: vi.fn(),
  updateDynamicWorkflowRun: vi.fn(),
  upsertDynamicWorkflowNodeRun: vi.fn(),
  updateDynamicWorkflowNodeRun: vi.fn(),
  listDynamicWorkflowNodeRuns: vi.fn(() => []),
  insertDynamicWorkflowEvent: vi.fn(() => ({})),
  listDynamicWorkflowRecentEvents: vi.fn(() => []),
  insertDynamicWorkflowGateDecision: vi.fn(() => ({})),
  insertDynamicWorkflowArtifact: vi.fn(() => ({})),
  insertDynamicWorkflowMessage: vi.fn(() => ({})),
  listDynamicWorkflowMessages: vi.fn(() => []),
  getDynamicWorkflowRunCostAggregate: vi.fn(() => ({})),
  materializeDynamicWorkflowSprintPlan: vi.fn(),
  getDynamicWorkflowPriorMaterialization: vi.fn(),
  appendDynamicWorkflowJournalEntry: vi.fn(),
  listDynamicWorkflowJournalEntries: vi.fn(() => []),
  truncateDynamicWorkflowJournalFrom: vi.fn(),
  createDynamicWorkflowNode: vi.fn(),
  getDynamicWorkflowNodeByKey: vi.fn(() => null),
  updateDynamicWorkflowNodeSprintMeta: vi.fn(),
  updateDynamicWorkflowDefinition: vi.fn(),
  upsertDynamicWorkflowSprint: vi.fn(),
  updateDynamicWorkflowSprint: vi.fn(),
  listDynamicWorkflowSprints: vi.fn(() => []),
  createDynamicWorkflowDefinition: vi.fn(),
  repointDynamicWorkflowRunDefinition: vi.fn(),
  getAllAgents: vi.fn(() => []),
}));

vi.mock('../pipeline-shared/ipc-emitter', () => ({ emitIPC: vi.fn() }));

// executeMaestro fake: resolve sem tocar SDK. Importado DINAMICAMENTE por realNarrateFn.
const executeMaestroMock = vi.fn(async () => ({ output: 'O coder comecou a implementar.' }));
vi.mock('../dynamic-workflows/workflow-maestro-executor', () => ({
  executeMaestro: executeMaestroMock,
}));

import { realNarrateFn } from '../dynamic-workflows/workflow-runner-deps';

/**
 * Sonda de listeners de 'abort' em um AbortSignal. Como EventTarget nao expoe a
 * contagem publicamente (e os simbolos internos do Node variam por versao), contamos
 * por EFEITO: espionamos add/removeEventListener do PROPRIO signal e mantemos um
 * contador liquido das ponte de 'abort'. Isso prova diretamente o invariante do fix
 * (cada narracao remove a ponte que adicionou: saldo liquido volta a zero), sem
 * depender de internals do Node.
 */
function trackAbortListeners(signal: AbortSignal): { count: () => number } {
  let live = 0;
  const realAdd = signal.addEventListener.bind(signal);
  const realRemove = signal.removeEventListener.bind(signal);
  const added = new Set<unknown>();
  vi.spyOn(signal, 'addEventListener').mockImplementation((type, listener, opts) => {
    if (type === 'abort' && listener && !added.has(listener)) {
      added.add(listener);
      live += 1;
    }
    return realAdd(type, listener, opts as never);
  });
  vi.spyOn(signal, 'removeEventListener').mockImplementation((type, listener, opts) => {
    if (type === 'abort' && listener && added.has(listener)) {
      added.delete(listener);
      live -= 1;
    }
    return realRemove(type, listener, opts as never);
  });
  return { count: () => live };
}

describe('realNarrateFn - SM-30 (sem leak de abort listener no signal longevo)', () => {
  let warnings: string[];
  const captureWarning = (w: Error | string): void => {
    warnings.push(typeof w === 'string' ? w : w.message);
  };

  beforeEach(() => {
    warnings = [];
    executeMaestroMock.mockReset();
    executeMaestroMock.mockResolvedValue({ output: 'O coder comecou a implementar.' });
    process.on('warning', captureWarning);
  });

  afterEach(() => {
    process.off('warning', captureWarning);
    vi.restoreAllMocks();
  });

  it('25 narracoes sobre o MESMO signal nao acumulam listeners de abort', async () => {
    // O signal LONGEVO do run: sobrevive a todos os marcos.
    const controller = new AbortController();
    const signal = controller.signal;
    const tracker = trackAbortListeners(signal);

    // Bem acima do limite default de 10 do EventTarget: se vazasse, o saldo subiria
    // monotonicamente (e o Node cuspiria MaxListenersExceededWarning).
    for (let i = 0; i < 25; i += 1) {
      const result = await realNarrateFn({
        runId: 'run-1',
        prompt: `marco ${i}`,
        abortSignal: signal,
      });
      expect(result.text).toBe('O coder comecou a implementar.');
      // Invariante apos CADA narracao: a ponte daquela narracao ja foi removida.
      expect(tracker.count()).toBe(0);
    }

    expect(tracker.count()).toBe(0);
    expect(executeMaestroMock).toHaveBeenCalledTimes(25);
  });

  it('nenhum MaxListenersExceededWarning e emitido apos muitas narracoes', async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    for (let i = 0; i < 15; i += 1) {
      await realNarrateFn({ runId: 'run-1', prompt: `marco ${i}`, abortSignal: signal });
    }
    // Da uma volta no event loop para qualquer warning assincrono pousar.
    await new Promise((r) => setImmediate(r));
    const leakWarn = warnings.find((w) => w.includes('MaxListenersExceeded'));
    expect(leakWarn).toBeUndefined();
  });

  it('signal ja abortado: ainda narra e nao deixa residuo', async () => {
    const controller = new AbortController();
    controller.abort();
    const tracker = trackAbortListeners(controller.signal);
    const result = await realNarrateFn({
      runId: 'run-1',
      prompt: 'marco pos-abort',
      abortSignal: controller.signal,
    });
    expect(result.text).toBe('O coder comecou a implementar.');
    // Signal ja abortado: o caminho nao adiciona ponte (aborta o controller direto).
    expect(tracker.count()).toBe(0);
  });

  it('mesmo se uma narracao FALHA, a ponte e removida (finally)', async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    const tracker = trackAbortListeners(signal);
    executeMaestroMock.mockRejectedValueOnce(new Error('modelo caiu'));
    await expect(
      realNarrateFn({ runId: 'run-1', prompt: 'marco que falha', abortSignal: signal }),
    ).rejects.toThrow('modelo caiu');
    // A ponte do marco que falhou foi removida no finally: zero residuo.
    expect(tracker.count()).toBe(0);
    // E a narracao seguinte (sucesso) tambem nao deixa residuo.
    const ok = await realNarrateFn({ runId: 'run-1', prompt: 'marco ok', abortSignal: signal });
    expect(ok.text).toBe('O coder comecou a implementar.');
    expect(tracker.count()).toBe(0);
  });
});
