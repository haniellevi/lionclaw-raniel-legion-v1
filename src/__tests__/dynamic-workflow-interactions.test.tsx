// @vitest-environment jsdom
/**
 * Testes da interacao na tela do run (SPEC-010, F6 - chat do Maestro + abas
 * secundarias; reescritos a partir da S14 13.3.4 / 13.3 / 14.1).
 *
 * Cobre o Done da parte de UI no NOVO layout F6:
 *  1. Chat do Maestro ECOA (SB-5/SB-6): a mensagem do usuario aparece otimista na
 *     thread (role 'user') e roteia pelo MESMO caminho do composer antigo
 *     (sendMaestroMessage -> sendMessage -> IPC send-message -> intervene). A
 *     resposta do Maestro chega como narracao (`kind: 'narrator'`) e vira role
 *     'maestro'. Pausar/Abortar continuam disparando onPause/onAbort.
 *  2. Finalizar Workflow so aparece em `delivered` (AC-28): CloserChatView mostra
 *     o botao em delivered, esconde em running, e pos-completed vira somente
 *     leitura com a CTA "Novo workflow" (13.8).
 *  3. Pergunta de agente deriva awaiting-user SEM mudar o status persistido
 *     (AC-23): o evento `question-pending` no stream marca awaiting-user e
 *     preenche pendingQuestion, mas o run.status no DB continua o mesmo.
 *
 * REESCRITA F6: as assercoes do composer-fila (`composer-queued-hint`/
 * `composer-input`/`composer-send`/`composer-pause`/`composer-abort`/
 * `composer-feed`) sairam: o composer-fila virou o chat do Maestro
 * (`maestro-input`/`maestro-send`/`maestro-pause`/`maestro-abort`). A
 * WorkflowEventTimeline e o CloserChatView continuam validos (mantidos).
 *
 * Render: react-dom/client + jsdom (sem testing-library, que nao existe no
 * projeto - mesmo padrao do dynamic-workflow-runview.test.tsx).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { WorkflowMaestroChat } from '@/components/dynamic-workflow/WorkflowMaestroChat';
import { WorkflowEventTimeline } from '@/components/dynamic-workflow/WorkflowEventTimeline';
import { CloserChatView } from '@/components/dynamic-workflow/CloserChatView';
import { summarizeCloserWalkthrough } from '@/components/dynamic-workflow/WorkflowHandoffView';
import { DynamicWorkflowGateModal } from '@/components/dynamic-workflow/DynamicWorkflowGateModal';
import {
  useDynamicWorkflowStore,
  deriveWorkflowUIStatus,
  extractQuestionPrompt,
} from '@/stores/dynamic-workflow-store';
import type {
  DynamicWorkflowRun,
  DynamicWorkflowStreamChunk,
} from '@/types';
// O tipo da mensagem da thread do Maestro vive no store (containment:
// src/types/dynamic-workflow.ts intacto, sem novo tipo de dominio exportado).
import type { MaestroThreadMessage as StoreMaestroThreadMessage } from '@/stores/dynamic-workflow-store';

// React 19: habilita o modo act() fora do react-test-renderer.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeRun(patch: Partial<DynamicWorkflowRun> = {}): DynamicWorkflowRun {
  return {
    id: 'run-1',
    definitionId: 'def-1',
    chatSessionId: null,
    status: 'running',
    currentPhaseId: 'implement',
    currentNodeId: 'coder',
    workspaceMode: 'run-worktree',
    baseBranch: 'main',
    baseCommitSha: 'abc1234567',
    baseWorktreeHash: null,
    worktreePath: '/tmp/run-1',
    worktreeBranch: 'dynworkflow/run-1',
    deliveredAt: null,
    finalizedAt: null,
    closerSessionId: null,
    closerStatus: null,
    inputJson: '{}',
    outputJson: null,
    checkpointJson: '{}',
    error: null,
    totalCostUsd: 0.1,
    totalDurationMs: 1000,
    createdBy: 'menu',
    startedAt: '2026-06-12T10:00:00.000Z',
    updatedAt: '2026-06-12T10:00:00.000Z',
    completedAt: null,
    ...patch,
  };
}

function resetStore(): void {
  act(() => {
    useDynamicWorkflowStore.setState({
      runs: [],
      selectedRunId: null,
      selectedRun: null,
      nodes: [],
      events: [],
      artifacts: [],
      snapshot: null,
      nodeRuns: [],
      manifest: null,
      nodeStreams: {},
      selectedRoundIndex: null,
      closerThread: [],
      maestroThread: [],
      pendingQuestion: null,
      narrationByRun: {},
      streamingRunIds: new Set<string>(),
      awaitingUserRunIds: new Set<string>(),
      maestroBusyRunIds: new Set<string>(),
      closerBusyRunIds: new Set<string>(),
      error: null,
    });
  });
}

// ---------------------------------------------------------------------------
// 1. Store: pergunta de agente + narracao do Maestro + eco
// ---------------------------------------------------------------------------

describe('store: awaiting-user, narracao do Maestro e eco (AC-23 + F6)', () => {
  beforeEach(() => {
    resetStore();
    (window as unknown as Record<string, unknown>).lionclaw = {
      dynamicWorkflow: {
        listRuns: vi.fn(async () => []),
        sendMessage: vi.fn(async () => ({ ok: true })),
      },
    };
  });

  it('question-pending marca awaiting-user e preenche pendingQuestion, sem tocar run.status', () => {
    const run = makeRun({ status: 'running' });
    act(() => {
      useDynamicWorkflowStore.setState({
        selectedRunId: 'run-1',
        selectedRun: run,
      });
    });

    const chunk: DynamicWorkflowStreamChunk = {
      kind: 'runner',
      runId: 'run-1',
      type: 'event',
      eventType: 'question-pending',
      nodeId: 'coder',
      payload: { prompt: 'Posso sobrescrever config.ts?' },
    };
    act(() => {
      useDynamicWorkflowStore.getState()._handleStreamChunk(chunk);
    });

    const st = useDynamicWorkflowStore.getState();
    expect(st.getUIStatus('run-1')).toBe('awaiting-user');
    expect(st.selectedRun?.status).toBe('running');
    expect(st.pendingQuestion).not.toBeNull();
    expect(st.pendingQuestion?.nodeId).toBe('coder');
    expect(st.pendingQuestion?.prompt).toBe('Posso sobrescrever config.ts?');
  });

  it('deriveWorkflowUIStatus: awaiting-user vence streaming; status terminal ignora flags', () => {
    expect(deriveWorkflowUIStatus('running', { awaitingUser: true, isStreaming: true })).toBe(
      'awaiting-user',
    );
    expect(deriveWorkflowUIStatus('running', { isStreaming: true })).toBe('streaming');
    expect(deriveWorkflowUIStatus('completed', { awaitingUser: true })).toBe('completed');
  });

  it('extractQuestionPrompt tolera payload sem prompt', () => {
    expect(extractQuestionPrompt({ prompt: 'oi' })).toBe('oi');
    expect(extractQuestionPrompt({ question: 'q?' })).toBe('q?');
    expect(extractQuestionPrompt(null)).toContain('pergunta');
    expect(extractQuestionPrompt({})).toContain('pergunta');
  });

  it('F6: chunk kind narrator acumula na thread do Maestro (role maestro) do run aberto', () => {
    act(() => {
      useDynamicWorkflowStore.setState({ selectedRunId: 'run-1' });
    });
    const chunk: DynamicWorkflowStreamChunk = {
      kind: 'narrator',
      runId: 'run-1',
      type: 'text',
      content: 'Sprint 1 fechou, abrindo a sprint 2.',
    };
    act(() => {
      useDynamicWorkflowStore.getState()._handleStreamChunk(chunk);
    });
    const thread = useDynamicWorkflowStore.getState().maestroThread;
    expect(thread).toHaveLength(1);
    expect(thread[0].role).toBe('maestro');
    expect(thread[0].content).toContain('Sprint 1 fechou');
    // A narracao tambem alimenta o feed do rail (sem regressao).
    expect(useDynamicWorkflowStore.getState().narrationByRun['run-1']).toContain(
      'Sprint 1 fechou, abrindo a sprint 2.',
    );
  });

  it('F6: sendMaestroMessage ECOA a msg (role user) e marca o Maestro pensando', async () => {
    act(() => {
      useDynamicWorkflowStore.setState({ selectedRunId: 'run-1' });
    });
    await act(async () => {
      await useDynamicWorkflowStore.getState().sendMaestroMessage('run-1', 'pode trocar pro opus?');
    });
    const st = useDynamicWorkflowStore.getState();
    // Eco otimista na thread (role user).
    expect(st.maestroThread.some((m) => m.role === 'user' && m.content === 'pode trocar pro opus?')).toBe(true);
    // Marcou "Maestro pensando".
    expect(st.maestroBusyRunIds.has('run-1')).toBe(true);
    // Roteou pelo IPC send-message com o marcador do chat do Maestro (SM-1): o
    // handler RODA o Maestro de verdade (canal dedicado), nao enfileira ajuste.
    const ipc = (window as unknown as Record<string, { dynamicWorkflow: { sendMessage: ReturnType<typeof vi.fn> } }>).lionclaw;
    expect(ipc.dynamicWorkflow.sendMessage).toHaveBeenCalledWith('run-1', 'pode trocar pro opus?', [
      '__lionclaw_maestro_chat__',
    ]);

    // A narracao seguinte limpa o "pensando".
    act(() => {
      useDynamicWorkflowStore.getState()._handleStreamChunk({
        kind: 'narrator', runId: 'run-1', type: 'text', content: 'Troquei pro opus.',
      });
    });
    expect(useDynamicWorkflowStore.getState().maestroBusyRunIds.has('run-1')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. WorkflowMaestroChat: eco + acoes (F6 sec 5.1)
// ---------------------------------------------------------------------------

describe('WorkflowMaestroChat (F6 sec 5.1)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  function thread(...msgs: StoreMaestroThreadMessage[]): StoreMaestroThreadMessage[] {
    return msgs;
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    // req 7: o WorkflowMaestroChat le settings.orchestratorModel no mount p/ o
    // badge de modelo (igual ao orquestrador). Mock minimo do preload.
    (window as unknown as Record<string, unknown>).lionclaw = {
      settings: { get: vi.fn(async () => ({ orchestratorModel: 'claude-opus-4-8' })) },
    };
    if (typeof Element.prototype.scrollIntoView !== 'function') {
      Element.prototype.scrollIntoView = function stub(): void {
        /* no-op jsdom */
      };
    }
  });

  afterEach(() => {
    if (root) {
      const r = root;
      act(() => r.unmount());
      root = null;
    }
    container.remove();
  });

  it('mostra a thread (user + maestro) e envia via onSend', async () => {
    const onSend = vi.fn(async () => ({ ok: true }) as { ok: true });
    root = createRoot(container);
    act(() => {
      root?.render(
        <WorkflowMaestroChat
          runId="run-1"
          thread={thread(
            { id: 'm1', role: 'maestro', content: 'Comecando o run.' },
            { id: 'u1', role: 'user', content: 'manda ver' },
          )}
          nodeInFlight
          currentNodeId="coder"
          canPause
          onSend={onSend}
          onPause={() => {}}
          onAbort={() => {}}
        />,
      );
    });
    // A thread aparece (eco do usuario + fala do Maestro).
    expect(container.querySelector('[data-testid="maestro-message-maestro"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="maestro-message-user"]')).not.toBeNull();
    expect(container.textContent).toContain('Comecando o run');
    expect(container.textContent).toContain('manda ver');

    // Digita: com node em voo aparece o aviso de "proximo node".
    const input = container.querySelector(
      '[data-testid="maestro-input"]',
    ) as HTMLTextAreaElement;
    expect(input).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    act(() => {
      setter?.call(input, 'valida tambem o DB-first');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const hint = container.querySelector('[data-testid="maestro-inflight-hint"]');
    expect(hint).not.toBeNull();
    expect(hint?.textContent).toContain('coder');

    // Envia: onSend e chamado com o texto.
    const sendBtn = container.querySelector(
      '[data-testid="maestro-send"]',
    ) as HTMLButtonElement;
    await act(async () => {
      sendBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onSend).toHaveBeenCalledWith('valida tambem o DB-first');
  });

  it('botoes Pausar/Abortar disparam onPause/onAbort', () => {
    const onPause = vi.fn();
    const onAbort = vi.fn();
    root = createRoot(container);
    act(() => {
      root?.render(
        <WorkflowMaestroChat
          runId="run-1"
          thread={[]}
          nodeInFlight
          currentNodeId="coder"
          canPause
          onSend={async () => ({ ok: true })}
          onPause={onPause}
          onAbort={onAbort}
        />,
      );
    });
    const pauseBtn = container.querySelector(
      '[data-testid="maestro-pause"]',
    ) as HTMLButtonElement;
    const abortBtn = container.querySelector(
      '[data-testid="maestro-abort"]',
    ) as HTMLButtonElement;
    act(() => pauseBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    act(() => abortBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(onAbort).toHaveBeenCalledTimes(1);
    // O composer-fila antigo NAO existe mais (virou o chat do Maestro).
    expect(container.querySelector('[data-testid="composer-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-feed"]')).toBeNull();
  });

  it('isBusy mostra o thinking (mesmo do orquestrador); readOnly desabilita o input', () => {
    root = createRoot(container);
    act(() => {
      root?.render(
        <WorkflowMaestroChat
          runId="run-1"
          thread={[]}
          isBusy
          nodeInFlight={false}
          canPause={false}
          readOnly
          onSend={async () => ({ ok: true })}
          onPause={() => {}}
          onAbort={() => {}}
        />,
      );
    });
    // req 5: pensamento via o MESMO componente do orquestrador (AgentThinking),
    // renderizado dentro do bloco maestro-thinking (sem header/label proprio).
    const thinking = container.querySelector('[data-testid="maestro-thinking"]');
    expect(thinking).not.toBeNull();
    // req 5 (finding 5): paridade do RELOGIO. Sem o caller passar `elapsed`, o
    // componente deriva um relogio LOCAL (isBusy -> startedAt -> useStreamTimer),
    // entao o AgentThinking ja mostra um clock (formato M:SS) no primeiro frame.
    expect(thinking?.textContent).toMatch(/\d+:\d{2}/);
    const input = container.querySelector(
      '[data-testid="maestro-input"]',
    ) as HTMLTextAreaElement;
    expect(input.disabled).toBe(true);
    // readOnly some o aviso de enfileiramento.
    expect(container.querySelector('[data-testid="maestro-inflight-hint"]')).toBeNull();
  });

  it('req 6: nao mostra mais o label "Maestro"; req 7: tem badge de modelo + chip de pasta', () => {
    root = createRoot(container);
    act(() => {
      root?.render(
        <WorkflowMaestroChat
          runId="run-1"
          thread={[]}
          nodeInFlight={false}
          canPause={false}
          projectPath="/Users/dev/projeto-x"
          onSend={async () => ({ ok: true })}
          onPause={() => {}}
          onAbort={() => {}}
        />,
      );
    });
    // req 6: o label "Maestro" sumiu do componente.
    expect(container.textContent).not.toContain('Maestro');
    // req 7: chip de pasta (basename) com o path no title.
    const folder = container.querySelector('[data-testid="maestro-folder-chip"]');
    expect(folder).not.toBeNull();
    expect(folder?.textContent).toContain('projeto-x');
    expect(folder?.getAttribute('title')).toBe('/Users/dev/projeto-x');
  });
});

// ---------------------------------------------------------------------------
// 2b. WorkflowEventTimeline: aba secundaria lazy (sec 5.1)
// ---------------------------------------------------------------------------

describe('WorkflowEventTimeline (F6 sec 5.1, aba secundaria)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    if (typeof Element.prototype.scrollIntoView !== 'function') {
      Element.prototype.scrollIntoView = function stub(): void {
        /* no-op em jsdom */
      };
    }
  });

  afterEach(() => {
    if (root) {
      const r = root;
      act(() => r.unmount());
      root = null;
    }
    container.remove();
  });

  it('renderiza os itens do feed (evento + nodeId) e o placeholder quando vazio', () => {
    root = createRoot(container);
    act(() => {
      root?.render(
        <WorkflowEventTimeline
          feed={[
            { id: 'e1', kind: 'event', text: 'run-started' },
            { id: 'e2', kind: 'human', text: 'valida o DB-first', nodeId: 'coder' },
          ]}
        />,
      );
    });
    const timeline = container.querySelector('[data-testid="event-timeline"]');
    expect(timeline).not.toBeNull();
    expect(container.textContent).toContain('run-started');
    expect(container.textContent).toContain('valida o DB-first');
    expect(container.textContent).toContain('coder');

    act(() => {
      root?.render(<WorkflowEventTimeline feed={[]} />);
    });
    expect(container.textContent).toContain('Eventos e intervencoes do run');
  });
});

// ---------------------------------------------------------------------------
// 3. CloserChatView: Finalizar so em delivered; pos-completed read-only (AC-28/13.8)
// ---------------------------------------------------------------------------

describe('CloserChatView (AC-28 / 13.8)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    if (typeof Element.prototype.scrollIntoView !== 'function') {
      Element.prototype.scrollIntoView = function stub(): void {
        /* no-op jsdom */
      };
    }
  });

  afterEach(() => {
    if (root) {
      const r = root;
      act(() => r.unmount());
      root = null;
    }
    container.remove();
  });

  function renderCloser(
    status: string,
    onFinalize = vi.fn(async () => ({ ok: true as const })),
    isBusy = false,
  ): void {
    root = createRoot(container);
    act(() => {
      root?.render(
        <CloserChatView
          runId="run-1"
          thread={[{ id: 'm1', role: 'closer', content: 'Entrega pronta.' }]}
          status={status}
          isBusy={isBusy}
          onSend={async () => ({ ok: true })}
          onFinalize={onFinalize}
          onNewWorkflow={() => {}}
        />,
      );
    });
  }

  it('em delivered mostra o botao Finalizar Workflow e o input de conversa', () => {
    renderCloser('delivered');
    expect(container.querySelector('[data-testid="finalize-workflow"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="closer-input"]')).not.toBeNull();
    expect(container.textContent).toContain('Entrega pronta');
  });

  it('em running (nao-delivered) NAO mostra Finalizar', () => {
    renderCloser('running');
    expect(container.querySelector('[data-testid="finalize-workflow"]')).toBeNull();
  });

  it('finalize chama onFinalize', async () => {
    const onFinalize = vi.fn(async () => ({ ok: true }) as { ok: true });
    renderCloser('delivered', onFinalize);
    const btn = container.querySelector(
      '[data-testid="finalize-workflow"]',
    ) as HTMLButtonElement;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onFinalize).toHaveBeenCalledTimes(1);
  });

  it('pos-completed: somente leitura (sem input) + CTA Novo workflow (13.8)', () => {
    renderCloser('completed');
    expect(container.querySelector('[data-testid="closer-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="finalize-workflow"]')).toBeNull();
    expect(container.querySelector('[data-testid="new-workflow-cta"]')).not.toBeNull();
  });

  it('Inc4: isBusy mostra o spinner "digitando" no header; sem isBusy nao', () => {
    renderCloser('delivered', undefined, false);
    expect(container.querySelector('.animate-spin')).toBeNull();
    act(() => root?.unmount());
    root = null;
    renderCloser('delivered', undefined, true);
    expect(container.querySelector('.animate-spin')).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4. DynamicWorkflowGateModal: SM-2 re-plan affordance. O gate de plano oferece
//    "Voltar pro planner" (alem de aprovar/rejeitar); o botao chama onDecide
//    com a decisao 'replan', que o RunView traduz em approveGate carregando
//    payload { action: 'replan' }. Gates SEM allowReplan (entrega) nao mostram
//    o botao - so aprovar/rejeitar (comportamento legado).
// ---------------------------------------------------------------------------

describe('DynamicWorkflowGateModal: re-plan affordance (SM-2)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      const r = root;
      act(() => r.unmount());
      root = null;
    }
    container.remove();
  });

  function renderModal(
    allowReplan: boolean,
    // Assinatura explicita (R0 fix S15): sem o param tipado, o mock infere tupla
    // vazia de args e `mock.calls[0]?.[0]` quebra com TS2493.
    onDecide = vi.fn(
      async (_decision: 'approve' | 'reject' | 'replan', _reason?: string) =>
        null as string | null,
    ),
  ): typeof onDecide {
    root = createRoot(container);
    act(() => {
      root?.render(
        <DynamicWorkflowGateModal
          open
          gateId="gate-plan-review"
          mode="human"
          prompt="Plano nao convergiu; revise."
          allowReplan={allowReplan}
          onClose={() => {}}
          onDecide={onDecide}
        />,
      );
    });
    return onDecide;
  }

  it('gate de plano (allowReplan): mostra o botao "Voltar pro planner" alem de Aprovar/Rejeitar', () => {
    renderModal(true);
    expect(container.querySelector('[data-testid="gate-replan-button"]')).not.toBeNull();
    expect(container.textContent).toContain('Voltar pro planner');
    expect(container.textContent).toContain('Aprovar');
    expect(container.textContent).toContain('Rejeitar');
  });

  it('gate de entrega (sem allowReplan): NAO mostra o botao de re-plan, so Aprovar/Rejeitar', () => {
    renderModal(false);
    expect(container.querySelector('[data-testid="gate-replan-button"]')).toBeNull();
    expect(container.textContent).toContain('Aprovar');
    expect(container.textContent).toContain('Rejeitar');
  });

  it('clicar "Voltar pro planner" chama onDecide com a decisao "replan" (RunView monta o payload action:replan)', async () => {
    const onDecide = renderModal(true);
    const btn = container.querySelector(
      '[data-testid="gate-replan-button"]',
    ) as HTMLButtonElement;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide.mock.calls[0]?.[0]).toBe('replan');
  });

  it('clicar Aprovar chama onDecide com "approve" (decisao as-is, sem replan)', async () => {
    const onDecide = renderModal(true);
    const approveBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Aprovar',
    ) as HTMLButtonElement;
    await act(async () => {
      approveBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide.mock.calls[0]?.[0]).toBe('approve');
  });
});

// ---------------------------------------------------------------------------
// 5. HANDOFF (fim do run): summarizeCloserWalkthrough (pura)
//
// O fim do run NAO embute o orquestrador: o WorkflowHandoffView delega ao seam
// central (HandoffButton + handoff-to-orchestrator) que monta o prompt e entrega
// ao orquestrador. A construcao do prompt (buildHandoffPrompt) vive agora no seam
// central (testada na suite do handoff-to-orchestrator). Aqui resta a funcao PURA
// que resume o walkthrough do closer (workflowSummary do request).
// ---------------------------------------------------------------------------

describe('summarizeCloserWalkthrough (resumo do walkthrough do closer)', () => {
  it('pega a ULTIMA fala do closer (a apresentacao mais recente da entrega)', () => {
    const summary = summarizeCloserWalkthrough([
      { id: '1', role: 'human', content: 'como rodo?' },
      { id: '2', role: 'closer', content: 'primeira versao do walkthrough' },
      { id: '3', role: 'human', content: 'e os testes?' },
      { id: '4', role: 'closer', content: 'walkthrough final: rode npm test' },
    ]);
    expect(summary).toBe('walkthrough final: rode npm test');
  });

  it('sem fala do closer retorna string vazia', () => {
    expect(
      summarizeCloserWalkthrough([{ id: '1', role: 'human', content: 'oi' }]),
    ).toBe('');
    expect(summarizeCloserWalkthrough([])).toBe('');
  });

  it('trunca textos longos com reticencias', () => {
    const long = 'x'.repeat(2000);
    const summary = summarizeCloserWalkthrough(
      [{ id: '1', role: 'closer', content: long }],
      100,
    );
    expect(summary.length).toBeLessThanOrEqual(103);
    expect(summary.endsWith('...')).toBe(true);
  });
});
