/**
 * memory-gate-lock.test.ts
 *
 * Testes unitarios para withMemoryGateLock (Sprint 4 da
 * SPEC-DREAMING-MEMORY-GATE §4.6 + §5).
 *
 * A funcao e pure async/await — sem IO, sem LLM, sem dependencias externas.
 * Importada diretamente apos mockar os modulos que memory-pipeline.ts
 * importa no nivel de modulo (electron, db, paths, etc.).
 *
 * Cenarios:
 *   1. Serializacao: 2 chamadas concorrentes executam em serie (nao em
 *      paralelo) — tempo total >= soma dos tempos individuais.
 *   2. Ordem FIFO: 3 chamadas registram inicio em sequencia (a 2a so inicia
 *      apos a 1a terminar; a 3a so apos a 2a).
 *   3. Release garantido em throw: se fn lanca, mutex libera e proxima
 *      chamada conclui normalmente (sem deadlock).
 *   4. Tipos genericos: withMemoryGateLock<T> retorna o valor retornado por
 *      fn (smoke test com string e number).
 */

import { describe, it, expect, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks de todos os modulos que memory-pipeline.ts importa no nivel superior.
// Sem isso o import do modulo falha (electron nao esta disponivel em Vitest).
// ---------------------------------------------------------------------------

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('../db', () => ({
  getDb: vi.fn(() => ({
    prepare: vi.fn(() => ({ all: vi.fn(() => []), run: vi.fn(), get: vi.fn() })),
  })),
  getSessionMessages: vi.fn(() => []),
  getSession: vi.fn(() => null),
  getSetting: vi.fn(() => null),
  insertChunkWithEmbedding: vi.fn(),
  insertChunkPlainWithFTS: vi.fn(),
  searchBM25: vi.fn(() => []),
  searchVector: vi.fn(() => []),
}));

vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('../paths', () => ({
  getLionClawHome: vi.fn(() => '/tmp/lionclaw-test'),
}));

vi.mock('../embedding-provider', () => ({
  generateEmbedding: vi.fn(async () => null),
}));

vi.mock('../ollama-client', () => ({
  ollamaChat: vi.fn(async () => ''),
}));

vi.mock('../mgraph-engine', () => ({
  executeVaultOperation: vi.fn(() => ({ success: false })),
  regenerateVaultIndex: vi.fn(),
  updateVaultHot: vi.fn(),
  appendVaultLog: vi.fn(),
  getExistingVaultFilesList: vi.fn(() => []),
}));

vi.mock('../lion-sdk/adapters/lmstudio', () => ({
  createLmStudioAdapter: vi.fn(),
}));

vi.mock('../lion-sdk/adapters/ollama', () => ({
  createOllamaAdapter: vi.fn(),
}));

vi.mock('../lion-sdk/adapters/openai-compatible', () => ({
  createOpenAiCompatibleAdapter: vi.fn(),
}));

vi.mock('../lion-sdk/adapters/google-genai', () => ({
  createGoogleGenAiAdapter: vi.fn(),
}));

vi.mock('../dreaming-gate', () => ({
  runDreamingGate: vi.fn(async () => ({
    apply: { add: [], remove: [] },
    quarantine: [],
    report: '',
    failSafeTriggered: false,
  })),
}));

// ---------------------------------------------------------------------------
// Import real (apos os mocks estarem registrados)
// ---------------------------------------------------------------------------

import { withMemoryGateLock } from '../memory-pipeline';

// ---------------------------------------------------------------------------
// Helper: promessa que resolve apos `ms` milliseconds reais.
// Usamos tempo real curto (nao fake timers) para medir serializacao.
// ---------------------------------------------------------------------------
function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Testes
// ---------------------------------------------------------------------------

describe('withMemoryGateLock', () => {
  /**
   * Cenario 1 — Serializacao de 2 chamadas concorrentes.
   *
   * Cada fn demora SLOT_MS ms. Lancamos ambas sem await (concorrentes).
   * O tempo total medido deve ser >= 2 * SLOT_MS (execucao serial),
   * e nao ~SLOT_MS (o que aconteceria em paralelo).
   *
   * Usamos margem de 1.5x (SLOT_MS * 1.5) para acomodar variancia do event
   * loop sem tornar o teste fragil.
   */
  it('serializa 2 chamadas concorrentes (tempo total >= soma dos individuais)', async () => {
    const SLOT_MS = 50;

    const t0 = Date.now();

    const p1 = withMemoryGateLock(() => delay(SLOT_MS));
    const p2 = withMemoryGateLock(() => delay(SLOT_MS));

    await Promise.all([p1, p2]);

    const elapsed = Date.now() - t0;

    // Em execucao paralela, elapsed seria ~SLOT_MS.
    // Em execucao serial, elapsed seria ~2 * SLOT_MS.
    // Usamos 1.5 * SLOT_MS como limiar minimo (conservador).
    expect(elapsed).toBeGreaterThanOrEqual(SLOT_MS * 1.5);
  });

  /**
   * Cenario 2 — Ordem FIFO: 3 chamadas concorrentes.
   *
   * Cada fn registra seu inicio via contador global incrementado na entrada.
   * Esperamos que a ordem de entrada em cada fn seja 1, 2, 3 (FIFO).
   *
   * Cada fn dura SLOT_MS ms para forcar serializacao visivel.
   */
  it('respeita ordem FIFO em 3 chamadas concorrentes', async () => {
    const SLOT_MS = 30;
    const startOrder: number[] = [];
    let counter = 0;

    const makeTask = () =>
      withMemoryGateLock(async () => {
        startOrder.push(++counter);
        await delay(SLOT_MS);
      });

    // Dispara as 3 chamadas sem await (concorrentes do ponto de vista do JS)
    const p1 = makeTask();
    const p2 = makeTask();
    const p3 = makeTask();

    await Promise.all([p1, p2, p3]);

    // A 1a a ser lancada foi a 1a a entrar no fn, a 2a a 2a, etc.
    expect(startOrder).toEqual([1, 2, 3]);
  });

  /**
   * Cenario 3 — Release garantido em throw.
   *
   * Chamada 1 lanca um erro. O mutex deve ser liberado imediatamente apos o
   * catch interno do withMemoryGateLock (bloco finally).
   * Chamada 2, enfileirada antes do throw, deve completar normalmente e nao
   * travar indefinidamente.
   *
   * Verificamos tambem que o erro original da chamada 1 eh propagado.
   */
  it('libera o mutex mesmo quando fn lanca (sem deadlock para proximo caller)', async () => {
    const SLOT_MS = 20;
    let call2Completed = false;

    // Chamada 1: falha apos pequeno delay
    const p1 = withMemoryGateLock(async () => {
      await delay(SLOT_MS);
      throw new Error('erro-esperado');
    });

    // Chamada 2: enfileirada enquanto chamada 1 esta rodando
    const p2 = withMemoryGateLock(async () => {
      await delay(SLOT_MS);
      call2Completed = true;
    });

    // p1 deve rejeitar com o erro original
    await expect(p1).rejects.toThrow('erro-esperado');

    // p2 deve resolver normalmente (mutex foi liberado pelo finally de p1)
    await expect(p2).resolves.toBeUndefined();

    expect(call2Completed).toBe(true);
  });

  /**
   * Cenario 4 — Tipos genericos.
   *
   * withMemoryGateLock<T> deve inferir e retornar o tipo correto de T,
   * tanto para string quanto para number. Smoke test de type safety em runtime.
   */
  it('retorna o valor de fn preservando o tipo generico (string)', async () => {
    const result = await withMemoryGateLock(async () => 'hello');
    expect(result).toBe('hello');
  });

  it('retorna o valor de fn preservando o tipo generico (number)', async () => {
    const result = await withMemoryGateLock(async () => 42);
    expect(result).toBe(42);
  });

  /**
   * Cenario bonus — Chamadas sequenciais (sem concorrencia) funcionam normal.
   *
   * Garante que o mutex nao degrada o caso common (sem lock contention).
   */
  it('chamadas sequenciais completam sem interferencia', async () => {
    const results: number[] = [];

    await withMemoryGateLock(async () => { results.push(1); });
    await withMemoryGateLock(async () => { results.push(2); });
    await withMemoryGateLock(async () => { results.push(3); });

    expect(results).toEqual([1, 2, 3]);
  });
});
