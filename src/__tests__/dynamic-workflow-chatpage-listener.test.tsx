// @vitest-environment jsdom
/**
 * src/__tests__/dynamic-workflow-chatpage-listener.test.tsx (SPEC-010 / DEFECT-6 ITEM 3)
 *
 * Regressao do cockpit do chat: o `BackgroundWorkflowIndicator` + a
 * `WorkflowChatStrip` LEEM o `dynamic-workflow-store`, mas o listener do broadcast
 * `dynamic-workflow:stream` (store.init -> dynamicWorkflow.onEvent) precisa ser
 * montado num ANCESTRAL sempre-montado. O ponto certo e o `ChatPage` (raiz do
 * chat), com o MESMO idioma que ele ja usa para o `useRepoGraphStore.getState().init()`:
 * um `useEffect([])` que chama `init()` e devolve o cleanup.
 *
 * Este teste prova as DUAS metades do fix, sem montar a arvore DOM inteira do
 * ChatPage (que arrasta ~28 modulos pesados + APIs de midia - brittle no gate):
 *
 *  1. FIACAO (estrutural, sobre o source do ChatPage): o ChatPage contem um
 *     `useEffect` que chama `useDynamicWorkflowStore.getState().init()` E devolve
 *     o cleanup, espelhando EXATAMENTE o padrao do `useRepoGraphStore.getState().init()`.
 *     Esta e a linha que faltava (o bug: nenhum ancestral montava o listener); um
 *     regress que a removesse ou esquecesse o cleanup quebra aqui. O projeto ja usa
 *     guardas estruturais para fiacao (golden snapshots de IPC).
 *
 *  2. MECANISMO (comportamental, sobre o store REAL): `store.init()` registra o
 *     listener via `window.lionclaw.dynamicWorkflow.onEvent`, um chunk do broadcast
 *     chega ao reducer do store (marca streaming), e o cleanup devolvido por
 *     `init()` desata o listener (sem vazamento). E o que o ancestral de (1) liga.
 *
 * ABI-safe: so `window.lionclaw` mockado; sem better-sqlite3 / db.ts.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// --- (2) Harness do store: captura o callback de onEvent + cleanup spy -----------
let streamCb: ((chunk: unknown) => void) | null = null;
let onEventCleanup: ReturnType<typeof vi.fn>;

beforeAll(() => {
  onEventCleanup = vi.fn();
  (global as unknown as Record<string, unknown>).window = {
    lionclaw: {
      dynamicWorkflow: {
        listRuns: vi.fn(async () => []),
        getRun: vi.fn(async () => null),
        getNodes: vi.fn(async () => []),
        getEvents: vi.fn(async () => []),
        getArtifacts: vi.fn(async () => []),
        getSnapshot: vi.fn(async () => null),
        onEvent: vi.fn((cb: (chunk: unknown) => void) => {
          streamCb = cb;
          return onEventCleanup;
        }),
      },
    },
  };
});

import { useDynamicWorkflowStore } from '@/stores/dynamic-workflow-store';

// ---------------------------------------------------------------------------
// (1) FIACAO: o ChatPage monta o listener num useEffect com cleanup.
// ---------------------------------------------------------------------------

describe('ChatPage: fiacao do listener do dynamic-workflow-store (DEFECT-6 ITEM 3)', () => {
  // Source do ChatPage lido do disco (mesmo worktree). Asserts estruturais sobre
  // a presenca do idioma de mount/cleanup - a linha que o bug nao tinha.
  const chatPageSource = readFileSync(
    join(__dirname, '..', 'pages', 'ChatPage.tsx'),
    'utf8',
  );

  it('importa o store de dynamic-workflow', () => {
    expect(chatPageSource).toMatch(
      /import\s*\{\s*useDynamicWorkflowStore\s*\}\s*from\s*'@\/stores\/dynamic-workflow-store'/,
    );
  });

  it('chama useDynamicWorkflowStore.getState().init() (monta o listener no ancestral)', () => {
    expect(chatPageSource).toContain('useDynamicWorkflowStore.getState().init()');
  });

  it('monta o init dentro de um useEffect que DEVOLVE o cleanup (sem vazamento)', () => {
    // Isola o trecho do useEffect que liga o init do workflow e exige um `return
    // cleanup` no corpo (espelha o padrao do repo-graph init logo acima).
    const idx = chatPageSource.indexOf('useDynamicWorkflowStore.getState().init()');
    expect(idx).toBeGreaterThan(0);
    // Janela ao redor da chamada: deve conter a captura do cleanup e o return dele.
    const window = chatPageSource.slice(Math.max(0, idx - 200), idx + 200);
    expect(window).toMatch(/const\s+cleanup\s*=\s*useDynamicWorkflowStore\.getState\(\)\.init\(\)/);
    expect(window).toMatch(/return\s+cleanup\s*;/);
  });

  it('espelha o padrao ja existente do useRepoGraphStore.getState().init() (consistencia)', () => {
    expect(chatPageSource).toContain('useRepoGraphStore.getState().init()');
  });
});

// ---------------------------------------------------------------------------
// (2) MECANISMO: store.init() registra o onEvent, o chunk chega, o cleanup desata.
// E exatamente o que o ancestral de (1) liga/desliga.
// ---------------------------------------------------------------------------

describe('dynamic-workflow-store.init(): listener + cleanup (mecanismo do cockpit)', () => {
  beforeEach(() => {
    streamCb = null;
    onEventCleanup.mockClear();
    // Reset dos Sets transientes do store entre casos.
    useDynamicWorkflowStore.setState({
      streamingRunIds: new Set<string>(),
      awaitingUserRunIds: new Set<string>(),
    });
  });

  it('init() registra o listener via dynamicWorkflow.onEvent e devolve o cleanup', () => {
    const cleanup = useDynamicWorkflowStore.getState().init();
    // O listener foi atado (o ancestral estavel e quem chama isto).
    expect(typeof streamCb).toBe('function');
    expect(typeof cleanup).toBe('function');
    cleanup();
    // O cleanup devolvido desata o onEvent (sem listener vazado no unmount).
    expect(onEventCleanup).toHaveBeenCalledTimes(1);
  });

  it('um chunk de node ao vivo chega ao reducer e marca o run como streaming', () => {
    const cleanup = useDynamicWorkflowStore.getState().init();
    expect(streamCb).toBeTruthy();
    // Simula o broadcast `dynamic-workflow:stream` (chunk de node em execucao).
    streamCb!({ runId: 'run-xyz', kind: 'node', type: 'text', nodeId: 'scout', content: 'oi' });
    expect(useDynamicWorkflowStore.getState().streamingRunIds.has('run-xyz')).toBe(true);
    // `done` limpa o flag de streaming (fim do turno).
    streamCb!({ runId: 'run-xyz', type: 'done' });
    expect(useDynamicWorkflowStore.getState().streamingRunIds.has('run-xyz')).toBe(false);
    cleanup();
  });
});
