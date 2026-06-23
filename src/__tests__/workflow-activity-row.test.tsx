// @vitest-environment jsdom
/**
 * Testes do cockpit do Dynamic Workflow Pipe no chat (SPEC-010, S16).
 *
 * Renderiza os componentes de verdade (react-dom/client + jsdom; sem
 * testing-library, que nao existe no projeto - mesmo padrao do
 * BackgroundPipeIndicator.test.tsx e do dynamic-workflow-runview.test.tsx), para
 * cobrir o Done da S16:
 *  1. WorkflowRunRow: o bloco renderiza filhos (node-agentes), grupo paralelo
 *     (sub-lista) e o CTA de gate pendente quando ha gate (13.3.3);
 *  2. blocos tool/subagent/pipeline INALTERADOS: a branch de 'workflow' no
 *     ActivityPanel nao intercepta os outros kinds (os rows existentes seguem
 *     identicos) - assercao sobre o DOM renderizado;
 *  3. seletor de autonomia semi/full presente no card chamando `intervene`
 *     `{ type: 'set-autonomy', mode }` (13.3.3/13.6); elevar para full e acao
 *     humana (so o clique dispara a intervencao auditavel);
 *  4. WorkflowChatStrip: renderiza repo/fase/node/custo/status com run fake
 *     chat-bound e SOME sem run ativo na conversa (4.3).
 *
 * Tudo via stores reais (Zustand setState direto) + window.lionclaw minimo. O
 * `intervene` e espionado no store para checar o payload de set-autonomy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { WorkflowRunRow, type WorkflowActivityNode } from '@/components/dynamic-workflow/WorkflowRunRow';
import { WorkflowChatStrip } from '@/components/dynamic-workflow/WorkflowChatStrip';
import {
  selectChatBoundActiveRuns,
  workflowIndicatorLabel,
} from '@/components/dynamic-workflow/BackgroundWorkflowIndicator';
import { ActivityPanel } from '@/components/chat/ActivityPanel';
import { useDynamicWorkflowStore } from '@/stores/dynamic-workflow-store';
import { useChatStore } from '@/stores/chat-store';
import { useAppStore } from '@/stores/app-store';
import type { DynamicWorkflowRun, LiveActivity } from '@/types';

// React 19: habilita o modo act() fora do react-test-renderer.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeRun(patch?: Partial<DynamicWorkflowRun>): DynamicWorkflowRun {
  return {
    id: 'run-1',
    definitionId: 'def-1',
    chatSessionId: 'sess-1',
    status: 'running',
    currentPhaseId: 'implement',
    currentNodeId: 'coder',
    workspaceMode: 'run-worktree',
    baseBranch: 'main',
    baseCommitSha: 'abc',
    baseWorktreeHash: null,
    worktreePath: '/tmp/wt',
    worktreeBranch: 'dynworkflow/run-1',
    deliveredAt: null,
    finalizedAt: null,
    closerSessionId: null,
    closerStatus: null,
    inputJson: '{"autonomy":"semi"}',
    outputJson: null,
    checkpointJson: '{}',
    error: null,
    totalCostUsd: 0.0123,
    totalDurationMs: 12000,
    createdBy: 'human',
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:10.000Z',
    completedAt: null,
    ...patch,
  };
}

function activity(patch: Partial<LiveActivity> & Pick<LiveActivity, 'id' | 'kind' | 'label' | 'status'>): LiveActivity {
  return { turnIndex: 1, ...patch };
}

/** No raiz do workflow com filhos: um node-agente, um grupo paralelo e um gate. */
function makeWorkflowNode(): WorkflowActivityNode {
  return {
    ...activity({
      id: 'workflow:run-1',
      kind: 'workflow',
      label: 'Workflow - implement',
      status: 'running',
      projectId: 'run-1',
      description: 'Fase implement - node coder',
      costUsd: 0.0123,
      startedAt: '2026-01-01T00:00:00.000Z',
    }),
    children: [
      {
        ...activity({
          id: 'workflow:run-1:node:coder#1',
          parentId: 'workflow:run-1',
          kind: 'subagent',
          label: 'coder',
          status: 'done',
          costUsd: 0.01,
        }),
        children: [],
      },
      {
        ...activity({
          id: 'workflow:run-1:group:validators',
          parentId: 'workflow:run-1',
          kind: 'subagent',
          label: 'grupo paralelo: validators',
          status: 'running',
          description: '3 agentes em paralelo',
        }),
        children: [
          { ...activity({ id: 'v1', kind: 'subagent', label: 'validator-spec', status: 'running' }), children: [] },
          { ...activity({ id: 'v2', kind: 'subagent', label: 'validator-tests', status: 'done' }), children: [] },
        ],
      },
      {
        ...activity({
          id: 'workflow:run-1:gate:final',
          parentId: 'workflow:run-1',
          kind: 'subagent',
          label: 'gate: final',
          status: 'running',
          description: 'gate aguardando decisao (human)',
        }),
        children: [],
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Harness de render
// ---------------------------------------------------------------------------

let container: HTMLDivElement;
let root: Root | null = null;

function mount(node: React.ReactElement): void {
  root = createRoot(container);
  act(() => {
    root?.render(node);
  });
}

function unmount(): void {
  const r = root;
  if (r) {
    act(() => {
      r.unmount();
    });
    root = null;
  }
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);

  // jsdom nao implementa Element.scrollTo; o ActivityPanel chama no efeito de
  // auto-scroll. Polyfill no-op para o render nao lancar (UI-only, sem efeito).
  if (typeof Element.prototype.scrollTo !== 'function') {
    Element.prototype.scrollTo = (() => {}) as Element['scrollTo'];
  }

  // Stub minimo do preload (o indicador/strip podem chamar listRuns/getRun).
  (window as unknown as Record<string, unknown>).lionclaw = {
    dynamicWorkflow: {
      listRuns: vi.fn().mockResolvedValue([]),
      getRun: vi.fn().mockResolvedValue(null),
      getNodes: vi.fn().mockResolvedValue([]),
      getEvents: vi.fn().mockResolvedValue([]),
      getArtifacts: vi.fn().mockResolvedValue([]),
      getSnapshot: vi.fn().mockResolvedValue(null),
      intervene: vi.fn().mockResolvedValue({ ok: true }),
      onEvent: vi.fn().mockReturnValue(() => {}),
    },
  };

  // Estado limpo dos stores entre testes.
  useDynamicWorkflowStore.setState({
    runs: [],
    selectedRun: null,
    selectedRunId: null,
  });
  useChatStore.setState({ currentSessionId: 'sess-1' });
  useAppStore.setState({ currentPage: 'chat' });
});

afterEach(() => {
  unmount();
  container.remove();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1. WorkflowRunRow: filhos, grupo paralelo, gate CTA
// ---------------------------------------------------------------------------

describe('WorkflowRunRow (S16, bloco kind workflow)', () => {
  it('renderiza o header, os filhos node-agente e o grupo paralelo como sub-lista', () => {
    useDynamicWorkflowStore.setState({ runs: [makeRun()] });
    mount(<WorkflowRunRow node={makeWorkflowNode()} now={Date.parse('2026-01-01T00:00:10.000Z')} />);

    const text = container.textContent ?? '';
    // Header com nome do workflow.
    expect(text).toContain('Workflow - implement');
    // Filho node-agente.
    expect(text).toContain('coder');
    // Grupo paralelo + validadores individuais (sub-lista).
    expect(text).toContain('grupo paralelo: validators');
    expect(text).toContain('validator-spec');
    expect(text).toContain('validator-tests');
    // O bloco raiz existe.
    expect(container.querySelector('[data-testid="workflow-run-row"]')).not.toBeNull();
  });

  it('mostra o CTA de gate pendente quando ha um filho de gate aberto', () => {
    useDynamicWorkflowStore.setState({ runs: [makeRun()] });
    mount(<WorkflowRunRow node={makeWorkflowNode()} now={Date.now()} />);
    const cta = container.querySelector('[data-testid="workflow-gate-cta"]');
    expect(cta).not.toBeNull();
    expect(cta?.textContent).toContain('Gate pendente');
  });

  it('navega para a pagina do run ao clicar no header (projectId = runId)', () => {
    const setPage = vi.spyOn(useAppStore.getState(), 'setPage');
    const openRun = vi.spyOn(useDynamicWorkflowStore.getState(), 'openRun').mockResolvedValue();
    useDynamicWorkflowStore.setState({ runs: [makeRun()] });
    mount(<WorkflowRunRow node={makeWorkflowNode()} now={Date.now()} />);

    const header = container.querySelector('[data-testid="workflow-run-row"] [role="button"]') as HTMLElement | null;
    expect(header).not.toBeNull();
    act(() => {
      header?.click();
    });
    expect(openRun).toHaveBeenCalledWith('run-1');
    expect(setPage).toHaveBeenCalledWith('dynamic-workflow');
  });
});

// ---------------------------------------------------------------------------
// 3. Seletor de autonomia semi/full -> intervene set-autonomy
// ---------------------------------------------------------------------------

describe('WorkflowRunRow seletor de autonomia (S16, 13.3.3/13.6)', () => {
  it('renderiza o seletor semi/full no card com o modo atual marcado', () => {
    useDynamicWorkflowStore.setState({ runs: [makeRun({ inputJson: '{"autonomy":"semi"}' })] });
    mount(<WorkflowRunRow node={makeWorkflowNode()} now={Date.now()} />);

    expect(container.querySelector('[data-testid="workflow-autonomy-selector"]')).not.toBeNull();
    const semi = container.querySelector('[data-testid="workflow-autonomy-semi"]');
    const full = container.querySelector('[data-testid="workflow-autonomy-full"]');
    expect(semi?.getAttribute('aria-pressed')).toBe('true');
    expect(full?.getAttribute('aria-pressed')).toBe('false');
  });

  it('clicar em "Total" dispara intervene set-autonomy mode full', () => {
    const intervene = vi
      .spyOn(useDynamicWorkflowStore.getState(), 'intervene')
      .mockResolvedValue();
    useDynamicWorkflowStore.setState({ runs: [makeRun({ inputJson: '{"autonomy":"semi"}' })] });
    mount(<WorkflowRunRow node={makeWorkflowNode()} now={Date.now()} />);

    intervene.mockClear();
    const full = container.querySelector('[data-testid="workflow-autonomy-full"]') as HTMLElement | null;
    act(() => {
      full?.click();
    });
    expect(intervene).toHaveBeenCalledTimes(1);
    const [runId, payload] = intervene.mock.calls[0]!;
    expect(runId).toBe('run-1');
    expect(payload).toMatchObject({ type: 'set-autonomy', mode: 'full' });
  });

  it('clicar no modo ja ativo NAO dispara intervene (no-op)', () => {
    const intervene = vi
      .spyOn(useDynamicWorkflowStore.getState(), 'intervene')
      .mockResolvedValue();
    useDynamicWorkflowStore.setState({ runs: [makeRun({ inputJson: '{"autonomy":"semi"}' })] });
    mount(<WorkflowRunRow node={makeWorkflowNode()} now={Date.now()} />);

    // Zera o historico do spy ANTES do clique para isolar deste teste (a mesma
    // acao stable do Zustand pode carregar chamadas de specs anteriores).
    intervene.mockClear();
    const semi = container.querySelector('[data-testid="workflow-autonomy-semi"]') as HTMLElement | null;
    act(() => {
      semi?.click();
    });
    expect(intervene).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 2. Blocos tool/subagent/pipeline INALTERADOS no ActivityPanel
// ---------------------------------------------------------------------------

describe('ActivityPanel rows existentes inalterados (S16)', () => {
  function setActivities(activities: LiveActivity[]): void {
    useChatStore.setState({
      activities,
      messages: [],
      activitiesPanelOpen: true,
    });
  }

  it('um root kind pipeline ainda renderiza como bloco de pipeline (nao intercepta workflow)', () => {
    setActivities([
      activity({ id: 'p1', kind: 'pipeline', label: 'Fase 1', status: 'running', projectId: 'proj-1' }),
    ]);
    mount(<ActivityPanel />);
    const text = container.textContent ?? '';
    // Status PT-BR proprio do pipeline ('Trabalhando'), prova de que o
    // PipelinePhaseRow (e nao o WorkflowRunRow) renderizou.
    expect(text).toContain('Fase 1');
    expect(text).toContain('Trabalhando');
    expect(container.querySelector('[data-testid="workflow-run-row"]')).toBeNull();
  });

  it('um root kind workflow renderiza o WorkflowRunRow dedicado', () => {
    useDynamicWorkflowStore.setState({ runs: [makeRun()] });
    setActivities([
      activity({
        id: 'workflow:run-1',
        kind: 'workflow',
        label: 'Workflow - implement',
        status: 'running',
        projectId: 'run-1',
      }),
    ]);
    mount(<ActivityPanel />);
    expect(container.querySelector('[data-testid="workflow-run-row"]')).not.toBeNull();
  });

  it('tool e subagente renderizam (sem virar bloco de workflow)', () => {
    setActivities([
      activity({ id: 's1', kind: 'subagent', label: 'meu-agente', status: 'running' }),
      activity({ id: 't1', kind: 'tool', label: 'Read', status: 'done', file: '/tmp/x.ts' }),
    ]);
    mount(<ActivityPanel />);
    const text = container.textContent ?? '';
    expect(text).toContain('meu-agente');
    expect(text).toContain('Read');
    expect(container.querySelector('[data-testid="workflow-run-row"]')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4. WorkflowChatStrip: visivel SO com run chat-bound ativo
// ---------------------------------------------------------------------------

describe('WorkflowChatStrip (S16, 4.3)', () => {
  it('renderiza repo/fase/node/custo/status com run fake chat-bound ativo', () => {
    useDynamicWorkflowStore.setState({ runs: [makeRun()] });
    useChatStore.setState({ currentSessionId: 'sess-1' });
    mount(<WorkflowChatStrip repoLabel="meu-repo" />);

    const strip = container.querySelector('[data-testid="workflow-chat-strip"]');
    expect(strip).not.toBeNull();
    const text = strip?.textContent ?? '';
    expect(text).toContain('meu-repo'); // repo ativo
    expect(text).toContain('implement'); // fase
    expect(text).toContain('coder'); // node
    expect(text).toMatch(/\$0\.012/); // custo
    expect(text).toContain('executando'); // status
  });

  it('some quando nao ha run chat-bound ativo na conversa', () => {
    // Run existe mas e de OUTRA sessao -> nao aparece nesta conversa.
    useDynamicWorkflowStore.setState({ runs: [makeRun({ chatSessionId: 'outra-sessao' })] });
    useChatStore.setState({ currentSessionId: 'sess-1' });
    mount(<WorkflowChatStrip repoLabel="meu-repo" />);
    expect(container.querySelector('[data-testid="workflow-chat-strip"]')).toBeNull();
  });

  it('some quando o run terminou (status terminal nao e ativo)', () => {
    useDynamicWorkflowStore.setState({ runs: [makeRun({ status: 'completed' })] });
    useChatStore.setState({ currentSessionId: 'sess-1' });
    mount(<WorkflowChatStrip repoLabel="meu-repo" />);
    expect(container.querySelector('[data-testid="workflow-chat-strip"]')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Selector puro chat-bound (reuso indicador + strip)
// ---------------------------------------------------------------------------

describe('selectChatBoundActiveRuns (S16, AC-13)', () => {
  it('filtra por sessao + status ativo e ordena por startedAt desc', () => {
    const a = makeRun({ id: 'a', chatSessionId: 'sess-1', status: 'running', startedAt: '2026-01-01T00:00:01.000Z' });
    const b = makeRun({ id: 'b', chatSessionId: 'sess-1', status: 'blocked', startedAt: '2026-01-01T00:00:05.000Z' });
    const cOther = makeRun({ id: 'c', chatSessionId: 'sess-2', status: 'running' });
    const dDone = makeRun({ id: 'd', chatSessionId: 'sess-1', status: 'completed' });
    const out = selectChatBoundActiveRuns([a, b, cOther, dDone], 'sess-1');
    expect(out.map((r) => r.id)).toEqual(['b', 'a']);
  });

  it('sessao null retorna vazio', () => {
    expect(selectChatBoundActiveRuns([makeRun()], null)).toEqual([]);
  });

  it('label inclui fase/node quando ambos existem', () => {
    expect(workflowIndicatorLabel(makeRun({ currentPhaseId: 'p', currentNodeId: 'n' }))).toBe('p/n');
    expect(workflowIndicatorLabel(makeRun({ currentPhaseId: 'p', currentNodeId: null }))).toBe('p');
  });
});
