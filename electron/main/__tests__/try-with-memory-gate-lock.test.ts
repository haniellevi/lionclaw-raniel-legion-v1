/**
 * try-with-memory-gate-lock.test.ts
 *
 * Testes unitarios para tryWithMemoryGateLock (Sprint 2 da
 * SPEC-DREAMING-TURN-BASED §4.3.1).
 *
 * Cenarios:
 *   (a) Sem holder: tryWithMemoryGateLock(fn) executa fn e retorna seu resultado.
 *   (b) Com withMemoryGateLock ativo: tryWithMemoryGateLock retorna null imediatamente
 *       sem chamar fn.
 *   (c) Apos tryWithMemoryGateLock terminar, proximo tryWithMemoryGateLock adquire de novo.
 *   (d) Throw em fn propaga + libera o lock.
 *   (e) withMemoryGateLock enfileira normalmente mesmo se tryWithMemoryGateLock esta rodando.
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
  setLastGateRunAt: vi.fn(),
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
  saveDreamingReport: vi.fn(async () => '/tmp/report.md'),
}));

// ---------------------------------------------------------------------------
// Import real (apos os mocks estarem registrados)
// ---------------------------------------------------------------------------

import { withMemoryGateLock, tryWithMemoryGateLock } from '../memory-pipeline';

// ---------------------------------------------------------------------------
// Helper: promessa que resolve apos `ms` milliseconds reais.
// ---------------------------------------------------------------------------
function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Testes
// ---------------------------------------------------------------------------

describe('tryWithMemoryGateLock', () => {
  /**
   * (a) Sem holder ativo: executa fn e retorna o resultado.
   */
  it('(a) executa fn e retorna resultado quando lock esta livre', async () => {
    const result = await tryWithMemoryGateLock(async () => 'valor-retornado');
    expect(result).toBe('valor-retornado');
  });

  it('(a) fn e chamada exatamente uma vez quando lock esta livre', async () => {
    const fn = vi.fn(async () => 42);
    await tryWithMemoryGateLock(fn);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('(a) funciona com retorno number', async () => {
    const result = await tryWithMemoryGateLock(async () => 99);
    expect(result).toBe(99);
  });

  /**
   * (b) Com withMemoryGateLock ativo: retorna null imediatamente sem chamar fn.
   *
   * Lancamos withMemoryGateLock com delay longo (holder ativo durante o teste),
   * depois tentamos tryWithMemoryGateLock — deve retornar null sem bloquear.
   */
  it('(b) retorna null imediatamente quando withMemoryGateLock esta ativo', async () => {
    const HOLD_MS = 100;

    // Segura o lock por HOLD_MS ms (nao awaita ainda)
    const holder = withMemoryGateLock(() => delay(HOLD_MS));

    // Aguarda o event loop para garantir que o holder entrou em execucao
    await delay(10);

    const fn = vi.fn(async () => 'nunca-deve-rodar');
    const result = await tryWithMemoryGateLock(fn);

    expect(result).toBeNull();
    expect(fn).not.toHaveBeenCalled();

    // Limpa o holder pendente
    await holder;
  });

  it('(b same-tick) duas chamadas no MESMO tick: 1a roda, 2a retorna null sem enfileirar', async () => {
    // Reproduz o bug que motivou o flag `memoryGateReserved`: sem reserva sincrona,
    // duas tryWithMemoryGateLock no mesmo tick passariam o check (memoryGateActive
    // ainda nao virou true porque o await prev nao resolveu) e a 2a enfileiraria
    // em vez de retornar null. NAO usa delay() entre as chamadas.
    const fn1 = vi.fn(async () => { await delay(50); return 'um'; });
    const fn2 = vi.fn(async () => 'dois');

    // Dispara as duas no MESMO tick (sem await entre elas).
    const p1 = tryWithMemoryGateLock(fn1);
    const p2 = tryWithMemoryGateLock(fn2);

    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toBe('um');           // 1a adquire e executa
    expect(r2).toBeNull();           // 2a aborta sem rodar
    expect(fn1).toHaveBeenCalledTimes(1);
    expect(fn2).not.toHaveBeenCalled();
  });

  it('(b) retorna null imediatamente quando tryWithMemoryGateLock esta ativo em outro caller', async () => {
    const HOLD_MS = 100;

    // Primeiro tryWithMemoryGateLock segura o lock por HOLD_MS ms
    const holder = tryWithMemoryGateLock(() => delay(HOLD_MS));

    // Aguarda o event loop para garantir que o holder entrou em execucao
    await delay(10);

    const fn = vi.fn(async () => 'nunca-deve-rodar');
    const result = await tryWithMemoryGateLock(fn);

    expect(result).toBeNull();
    expect(fn).not.toHaveBeenCalled();

    await holder;
  });

  /**
   * (c) Apos tryWithMemoryGateLock terminar, proximo adquire normalmente.
   */
  it('(c) proximo tryWithMemoryGateLock adquire apos o anterior terminar', async () => {
    // Primeira chamada: completa normalmente
    const result1 = await tryWithMemoryGateLock(async () => 'primeira');
    expect(result1).toBe('primeira');

    // Segunda chamada: deve adquirir (lock ja foi liberado)
    const result2 = await tryWithMemoryGateLock(async () => 'segunda');
    expect(result2).toBe('segunda');
  });

  it('(c) adquire novamente apos withMemoryGateLock terminar', async () => {
    // Roda withMemoryGateLock e espera terminar
    await withMemoryGateLock(async () => delay(20));

    // Agora tryWithMemoryGateLock deve adquirir normalmente
    const fn = vi.fn(async () => 'ok');
    const result = await tryWithMemoryGateLock(fn);
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  /**
   * (d) Throw em fn propaga + libera o lock.
   */
  it('(d) propaga o erro lancado por fn', async () => {
    await expect(
      tryWithMemoryGateLock(async () => {
        throw new Error('erro-de-fn');
      }),
    ).rejects.toThrow('erro-de-fn');
  });

  it('(d) libera o lock apos throw (sem deadlock para proximo caller)', async () => {
    // Chamada 1: lanca erro
    await expect(
      tryWithMemoryGateLock(async () => {
        await delay(10);
        throw new Error('erro-esperado');
      }),
    ).rejects.toThrow('erro-esperado');

    // Chamada 2: deve adquirir normalmente (lock foi liberado pelo finally)
    const fn = vi.fn(async () => 'ok-apos-erro');
    const result = await tryWithMemoryGateLock(fn);
    expect(result).toBe('ok-apos-erro');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  /**
   * (e) withMemoryGateLock enfileira normalmente mesmo se tryWithMemoryGateLock esta rodando.
   *
   * Enquanto tryWithMemoryGateLock esta holding o lock, withMemoryGateLock deve
   * enfileirar e executar APOS tryWithMemoryGateLock terminar (nao retorna null).
   */
  it('(e) withMemoryGateLock enfileira e executa apos tryWithMemoryGateLock terminar', async () => {
    const HOLD_MS = 60;
    const callOrder: string[] = [];

    // tryWithMemoryGateLock segura o lock por HOLD_MS
    const tryHolder = tryWithMemoryGateLock(async () => {
      callOrder.push('try-start');
      await delay(HOLD_MS);
      callOrder.push('try-end');
    });

    // Aguarda o event loop para garantir que tryHolder entrou em execucao
    await delay(10);

    // withMemoryGateLock deve enfileirar (nao retorna null, espera)
    const withHolder = withMemoryGateLock(async () => {
      callOrder.push('with-start');
      await delay(10);
      callOrder.push('with-end');
    });

    // Aguarda os dois completarem
    await Promise.all([tryHolder, withHolder]);

    // withMemoryGateLock deve ter executado APOS tryWithMemoryGateLock
    expect(callOrder).toEqual(['try-start', 'try-end', 'with-start', 'with-end']);
  });

  it('(e) withMemoryGateLock completa normalmente (nao retorna null) enquanto try esta ativo', async () => {
    const HOLD_MS = 60;

    // tryWithMemoryGateLock segura o lock
    const tryHolder = tryWithMemoryGateLock(() => delay(HOLD_MS));

    await delay(10);

    // withMemoryGateLock deve completar (promise resolve com undefined, nao null)
    const withResult = await withMemoryGateLock(async () => 'resultado-do-with');
    expect(withResult).toBe('resultado-do-with');

    await tryHolder;
  });
});
