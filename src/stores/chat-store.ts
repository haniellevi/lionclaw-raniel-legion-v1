import { create } from 'zustand';
import type { ChatMessage, ChatSession, StreamChunk, AskQuestionRequest, ArtifactData, ChatAttachment, LiveActivity, LiveActivityEvent, LiveActivityStatus, ActivityTurnBlock } from '@/types';
// (A2) badge "usado no turno" do repo-graph: o case `repo_graph` do
// handleStreamChunk alimenta o store isolado (SPEC repo-codegraph, secao 8).
import { useRepoGraphStore } from './repo-graph-store';

type AssistantTurnEvent = {
  sequence: number;
  sessionId: string | null;
  status: 'completed' | 'empty' | 'error' | 'stopped';
  content: string;
  error?: string;
};

interface ChatState {
  sessions: ChatSession[];
  /** Sessoes do Telegram (type='telegram'), separadas — NUNCA misturam com o chat do desktop. Read-only na UI. */
  telegramSessions: ChatSession[];
  currentSessionId: string | null;
  messages: ChatMessage[];
  streamingContent: string;
  isStreaming: boolean;
  isCompacting: boolean;
  /** Discrimina a ORIGEM da compactacao: 'lionclaw' (compactSession proprio, com badge)
   *  vs 'sdk' (compactacao nativa do SDK mid-query, sem badge). Ver SPEC-008 §8 / N1. */
  compactionSource: 'lionclaw' | 'sdk' | null;
  /** Label do modelo que esta de fato compactando (so populado na origem 'lionclaw'). */
  compactionModelLabel: string;
  isDreaming: boolean;
  voiceModeActive: boolean;
  submittedUserTurnCount: number;
  assistantTurnCount: number;
  assistantTurnEvents: AssistantTurnEvent[];
  lastAssistantTurnEvent: AssistantTurnEvent | null;
  assistantCompletionCount: number;
  lastCompletedAssistantMessage: { id: number; sessionId: string; content: string; sequence: number } | null;
  completedAssistantMessages: Array<{ id: number; sessionId: string; content: string; sequence: number }>;
  toolCalls: Array<{ tool: string; input: unknown }>;
  artifacts: ArtifactData[];
  currentUsage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheCreationTokens?: number; costUsd?: number | null } | null;
  currentContext: NonNullable<StreamChunk['contextUsage']> | null;
  streamingSessionId: string | null;
  drafts: Record<string, string>;
  pendingAskQuestion: AskQuestionRequest | null;
  /** SPEC K2: arvore de atividade ao vivo (orchestrator -> subagents -> tools) do turn atual. */
  activities: LiveActivity[];
  activitiesPanelOpen: boolean;
  /** I4 (drive-ux): epoch ms do inicio do turno de stream corrente. Set no
   *  handleStreamChunk no primeiro chunk do turno (apenas se null); limpo no
   *  done (decisao W4: sem congelar, sem lastTurnDurationMs). Viver no store
   *  (e nao em ref local de mount) e o que faz o relogio "Trabalhando" do
   *  rodape sobreviver a navegacao entre paginas. */
  streamTurnStartedAt: number | null;

  loadSessions: () => Promise<void>;
  selectSession: (id: string) => Promise<void>;
  sendMessage: (message: string, agentId?: string, attachments?: ChatAttachment[]) => Promise<void>;
  stopStreaming: () => Promise<void>;
  handleStreamChunk: (chunk: StreamChunk) => void;
  startNewSession: () => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  compactSession: () => Promise<{ success: boolean; newSessionId?: string; reason?: string; error?: string }>;
  /** Recebe o payload do canal IPC `compaction:active` (compactacao propria do LionClaw). */
  setCompactionActive: (payload: { isActive: boolean; modelLabel?: string; source?: 'lionclaw' }) => void;
  clearSession: () => Promise<{ success: boolean; newSessionId?: string; reason?: string }>;
  setPendingAskQuestion: (request: AskQuestionRequest | null) => void;
  setVoiceModeActive: (active: boolean) => void;
  setDraft: (sessionId: string, text: string) => void;
  getDraft: (sessionId: string) => string;
  clearDraft: (sessionId: string) => void;
  /** Fecha atividades penduradas (running) com status terminal. Safety-net de abort/erro. */
  reconcileDanglingActivities: (status: LiveActivityStatus) => void;
  toggleActivitiesPanel: (open?: boolean) => void;
}

function isDesktopSession(session: ChatSession): boolean {
  return (session.type === 'chat' || session.type === 'manual')
    && !session.taskId
    && !session.title?.startsWith('[Scheduler]');
}

function isActiveDesktopSession(session: ChatSession): boolean {
  return session.status === 'active' && isDesktopSession(session);
}

let clientMessageSequence = 0;

function nextClientMessageId(): number {
  clientMessageSequence = (clientMessageSequence + 1) % 1000;
  return Date.now() * 1000 + clientMessageSequence;
}

// SPEC K2: reducers puros da arvore de atividade ao vivo.
// Fecha qualquer atividade ainda 'running' com o status terminal dado (abort/error/safety-net).
function reconcileRunning(activities: LiveActivity[], status: LiveActivityStatus): LiveActivity[] {
  let changed = false;
  const next = activities.map((a) => {
    if (a.status !== 'running') return a;
    changed = true;
    return { ...a, status, endedAt: a.endedAt ?? new Date().toISOString() };
  });
  return changed ? next : activities;
}

// Insert-or-merge por id. Eventos 'start'/'update'/'end' do mesmo id colapsam numa linha.
// v2 (SPEC K2 secao 6.1): merge usa `??` (nullish) em TODOS os campos de valor —
// `changed:false`, `exitCode:0`, `durationMs:0`, `tokens:0` precisam SOBREVIVER (o
// `||` os apagaria). O UNICO `||` e em `label` (caso intencional da v1: o `''` do
// tool-end nao pode apagar o nome real do start).
export function upsertActivity(activities: LiveActivity[], ev: LiveActivityEvent): LiveActivity[] {
  const status: LiveActivityStatus = ev.status ?? (ev.phase === 'end' ? 'done' : 'running');
  const idx = activities.findIndex((a) => a.id === ev.id);
  if (idx === -1) {
    return [
      ...activities,
      {
        id: ev.id,
        parentId: ev.parentId,
        kind: ev.kind,
        label: ev.label,
        status,
        agentId: ev.agentId,
        toolName: ev.toolName,
        tokens: ev.tokens,
        costUsd: ev.costUsd,
        durationMs: ev.durationMs,
        summary: ev.summary,
        startedAt: ev.startedAt,
        endedAt: ev.endedAt,
        // ---- v2 (aditivo) ----
        turnIndex: ev.turnIndex,
        description: ev.description,
        file: ev.file,
        command: ev.command,
        filesChanged: ev.filesChanged,
        changed: ev.changed,
        exitCode: ev.exitCode,
        toolUses: ev.toolUses,
        // ---- I2 (drive-ux): clique do bloco de fase navega ----
        projectId: ev.projectId,
      },
    ];
  }
  const existing = activities[idx];
  const merged: LiveActivity = {
    ...existing,
    parentId: ev.parentId ?? existing.parentId,
    label: ev.label || existing.label,
    status,
    agentId: ev.agentId ?? existing.agentId,
    toolName: ev.toolName ?? existing.toolName,
    tokens: ev.tokens ?? existing.tokens,
    costUsd: ev.costUsd ?? existing.costUsd,
    durationMs: ev.durationMs ?? existing.durationMs,
    summary: ev.summary ?? existing.summary,
    startedAt: existing.startedAt ?? ev.startedAt,
    endedAt: ev.endedAt ?? existing.endedAt,
    // ---- v2 (aditivo): `??` em TODOS — preserva false/0 ----
    turnIndex: ev.turnIndex ?? existing.turnIndex,
    description: ev.description ?? existing.description,
    file: ev.file ?? existing.file,
    command: ev.command ?? existing.command,
    filesChanged: ev.filesChanged ?? existing.filesChanged,
    changed: ev.changed ?? existing.changed,
    exitCode: ev.exitCode ?? existing.exitCode,
    toolUses: ev.toolUses ?? existing.toolUses,
    // ---- I2 (drive-ux): preserva o projectId do bloco de pipeline ----
    projectId: ev.projectId ?? existing.projectId,
  };
  const next = activities.slice();
  next[idx] = merged;
  return next;
}

// v2 (SPEC K2 secao 6.1): hidratacao. Achata os blocos vindos do DB
// (activity:get-blocks) na lista plana de `activities` que o store mantem. O
// painel re-agrupa por `turnIndex`; o backend e a fonte da verdade do turno.
// STORE-4: item hidratado do DB NUNCA esta vivo — o vivo so vem do stream. Por
// isso qualquer `running` persistido vira `stopped` (evita "Executando" eterno
// apos crash mid-turno).
export function flattenBlocksToActivities(blocks: ActivityTurnBlock[]): LiveActivity[] {
  const out: LiveActivity[] = [];
  for (const block of blocks) {
    for (const item of block.items) {
      const status: LiveActivityStatus = item.status === 'running' ? 'stopped' : item.status;
      const withTurn = item.turnIndex === undefined ? { ...item, turnIndex: block.turnIndex } : { ...item };
      out.push({ ...withTurn, status });
    }
  }
  return out;
}

// I4 (drive-ux): deriva o inicio do turno a partir das atividades vivas — menor
// `startedAt` (ISO) entre as com status 'running'. Usado na rehidratacao de
// sessao com turno ainda em streaming (itens hidratados do DB nunca estao
// running por STORE-4; so atividade viva do stream conta). Retorna null quando
// nao ha atividade viva ou timestamp valido.
export function deriveTurnStartedAt(activities: LiveActivity[]): number | null {
  let min: number | null = null;
  for (const a of activities) {
    if (a.status !== 'running' || !a.startedAt) continue;
    const t = Date.parse(a.startedAt);
    if (Number.isNaN(t)) continue;
    if (min === null || t < min) min = t;
  }
  return min;
}

export const useChatStore = create<ChatState>((set, get) => ({
  sessions: [],
  telegramSessions: [],
  currentSessionId: null,
  messages: [],
  streamingContent: '',
  isStreaming: false,
  isCompacting: false,
  compactionSource: null,
  compactionModelLabel: '',
  isDreaming: false,
  voiceModeActive: false,
  submittedUserTurnCount: 0,
  assistantTurnCount: 0,
  assistantTurnEvents: [],
  lastAssistantTurnEvent: null,
  assistantCompletionCount: 0,
  lastCompletedAssistantMessage: null,
  completedAssistantMessages: [],
  toolCalls: [],
  artifacts: [],
  currentUsage: null,
  currentContext: null,
  streamingSessionId: null,
  drafts: {},
  pendingAskQuestion: null,
  activities: [],
  activitiesPanelOpen: false,
  streamTurnStartedAt: null,

  loadSessions: async () => {
    const allSessions = await window.lionclaw.chat.getSessions();
    const desktopSessions = allSessions.filter(isDesktopSession);
    // Telegram: SO a conversa ativa atual (a "ultima que estava ativa"). As
    // sessoes antigas/compactadas (da rotacao) ficam de fora pra nao floodar a
    // sidebar. allSessions ja vem ordenado por updated_at desc.
    const telegramSessions = allSessions
      .filter((s) => s.type === 'telegram' && s.status === 'active')
      .slice(0, 1);
    const base = desktopSessions.slice(0, 4);
    const { currentSessionId } = get();
    const activeDesktopSession = desktopSessions.find(isActiveDesktopSession);

    // Keep the currently selected session visible even if it falls outside the top 4.
    const current =
      currentSessionId && !base.find((s) => s.id === currentSessionId)
        ? desktopSessions.find((s) => s.id === currentSessionId)
        : undefined;
    const preferred =
      !currentSessionId && activeDesktopSession && !base.find((s) => s.id === activeDesktopSession.id)
        ? activeDesktopSession
        : undefined;
    const visibleSessions = current
      ? [current, ...base.filter((s) => s.id !== current.id).slice(0, 3)]
      : preferred
        ? [preferred, ...base.filter((s) => s.id !== preferred.id).slice(0, 3)]
        : base;

    if (!currentSessionId && activeDesktopSession) {
      const messages = await window.lionclaw.chat.getMessages(activeDesktopSession.id);
      // AC5-COLD-BOOT: reabrir o app na mesma sessao precisa rehidratar o painel.
      // Espelha o selectSession — busca os blocos persistidos da sessao ativa. Se
      // o IPC falhar, degrada para painel vazio (nunca quebra o boot).
      let activities: LiveActivity[] = [];
      try {
        activities = flattenBlocksToActivities(await window.lionclaw.activity.getBlocks(activeDesktopSession.id));
      } catch {
        activities = [];
      }
      set((state) => ({
        sessions: visibleSessions,
        telegramSessions,
        currentSessionId: activeDesktopSession.id,
        messages,
        activities,
        // I4: rehidratacao com turno ainda streaming — deriva o inicio real do
        // turno das atividades vivas (menor startedAt running), apenas se null.
        streamTurnStartedAt: state.streamTurnStartedAt ?? deriveTurnStartedAt(activities),
      }));
      return;
    }

    set({ sessions: visibleSessions, telegramSessions });
  },

  selectSession: async (id: string) => {
    const { currentSessionId } = get();
    if (id === currentSessionId) return;

    // Troca deliberada de sessao: limpa de imediato a atividade da sessao ANTERIOR
    // (clean slate) e ja marca a nova como corrente, antes do await da hidratacao.
    set({
      currentSessionId: id,
      messages: [],
      streamingContent: '',
      toolCalls: [],
      artifacts: [],
      currentUsage: null,
      currentContext: null,
      activities: [],
      streamTurnStartedAt: null,
    });

    const messages = await window.lionclaw.chat.getMessages(id);
    // v2 (SPEC K2 secao 6.1): hidrata os blocos persistidos da sessao alvo. Se o
    // IPC falhar, degrada para painel vazio — nunca quebra a troca de sessao.
    let hydrated: LiveActivity[] = [];
    try {
      hydrated = flattenBlocksToActivities(await window.lionclaw.activity.getBlocks(id));
    } catch {
      hydrated = [];
    }
    // STORE-3 (race): durante os awaits acima o usuario pode ter trocado de sessao
    // de novo, OU um evento de stream pode ter populado `activities` da sessao alvo
    // (sessao recem-criada). So aplica o resultado de getBlocks se ainda for a
    // sessao corrente E (trouxe blocos OU nada vivo chegou). Caso contrario,
    // preserva o que ja esta la pra nao zerar atividade do turno atual.
    set((state) => {
      if (state.currentSessionId !== id) return { messages: state.messages };
      const activities =
        hydrated.length > 0 || state.activities.length === 0 ? hydrated : state.activities;
      return {
        messages,
        activities,
        // I4: sessao alvo pode ter turno ainda streaming (eventos vivos chegaram
        // durante os awaits) — deriva o inicio real das atividades running.
        streamTurnStartedAt: state.streamTurnStartedAt ?? deriveTurnStartedAt(activities),
      };
    });
  },

  sendMessage: async (message: string, agentId?: string, attachments?: ChatAttachment[]) => {
    const { currentSessionId, isStreaming, sessions } = get();

    // Guard: bloqueia envio para sessoes nao-ativas OU read-only do Telegram.
    // Telegram e so acompanhamento — bloqueia ate caminhos programaticos
    // (ex: pendingChatMessage), nao so o input manual da UI.
    if (currentSessionId) {
      const session = sessions.find((s) => s.id === currentSessionId)
        ?? get().telegramSessions.find((s) => s.id === currentSessionId);
      if (session && (session.status !== 'active' || session.type === 'telegram')) return;
    }

    const userMsg: ChatMessage = {
      id: nextClientMessageId(),
      sessionId: currentSessionId || 'pending',
      role: 'user',
      content: message,
      attachments: attachments && attachments.length > 0 ? attachments : undefined,
      createdAt: new Date().toISOString(),
    };

    if (isStreaming) {
      // Queue mode: add user message but don't reset streaming state.
      // The backend will enqueue this message and process it after the current query finishes.
      set((state) => ({
        messages: [...state.messages, userMsg],
        submittedUserTurnCount: state.submittedUserTurnCount + 1,
      }));
    } else {
      // Normal mode: reset streaming state and start fresh.
      // v2 (SPEC K2 secao 6.1): NAO limpar `activities` por turno — o painel agora
      // ACUMULA por bloco/turno durante a sessao. Limpeza so em troca/limpeza/
      // compactacao de sessao (selectSession/startNewSession/clearSession/
      // compactSession/deleteSession).
      set((state) => ({
        messages: [...state.messages, userMsg],
        streamingContent: '',
        isStreaming: true,
        toolCalls: [],
        currentUsage: null,
        currentContext: null,
        submittedUserTurnCount: state.submittedUserTurnCount + 1,
        // I4 (hotfix): o inicio real do turno e o SUBMIT (isStreaming vira true
        // aqui). Esperar o primeiro chunk text/tool_call deixava o relogio preso
        // em 0:00 durante a fase inicial (thinking/activities nao setavam o
        // marcador). Os sets nos chunks viram fallback (?? Date.now()).
        streamTurnStartedAt: Date.now(),
      }));
      // (A2) virada de turno: badge do repo-graph volta de "usado no turno"
      // para o estado base; o chunk `repo_graph` deste turno re-acende.
      useRepoGraphStore.getState().resetTurnFlags();
    }

    await window.lionclaw.chat.send(message, {
      sessionId: currentSessionId ?? undefined,
      agentId,
      attachments,
    });
  },

  stopStreaming: async () => {
    await window.lionclaw.chat.stop();
    set((state) => {
      if (state.assistantTurnCount >= state.submittedUserTurnCount) {
        // I4: stop encerra o turno — marcador limpo (mesma regra do done/erro).
        return { isStreaming: false, streamTurnStartedAt: null, activities: reconcileRunning(state.activities, 'stopped') };
      }

      const stoppedEvents: AssistantTurnEvent[] = [];
      for (let sequence = state.assistantTurnCount + 1; sequence <= state.submittedUserTurnCount; sequence += 1) {
        stoppedEvents.push({
          sequence,
          sessionId: state.currentSessionId,
          status: 'stopped',
          content: '',
        });
      }
      const lastEvent = stoppedEvents[stoppedEvents.length - 1] || state.lastAssistantTurnEvent;

      return {
        isStreaming: false,
        // I4: stop encerra o turno — marcador limpo.
        streamTurnStartedAt: null,
        assistantTurnCount: state.submittedUserTurnCount,
        lastAssistantTurnEvent: lastEvent,
        assistantTurnEvents: [...state.assistantTurnEvents, ...stoppedEvents].slice(-20),
        activities: reconcileRunning(state.activities, 'stopped'),
      };
    });
  },

  handleStreamChunk: (chunk: StreamChunk) => {
    const { currentSessionId } = get();

    // FILTRO DE SESSAO: ignora chunks de outras sessoes
    const passthrough = ['session', 'error', 'onboarding_completed', 'compacting'];
    if (!passthrough.includes(chunk.type) && chunk.sessionId && currentSessionId && chunk.sessionId !== currentSessionId) {
      return;
    }

    switch (chunk.type) {
      case 'text':
        set((state) => ({
          streamingContent: state.streamingContent + (chunk.content || ''),
          // I4: primeiro chunk do turno (campo ainda null) marca o inicio real.
          // Guard de isStreaming evita que chunk atrasado pos-done contamine o
          // marcador do proximo turno.
          streamTurnStartedAt: state.isStreaming
            ? (state.streamTurnStartedAt ?? Date.now())
            : state.streamTurnStartedAt,
        }));
        break;

      case 'tool_call':
        set((state) => ({
          toolCalls: [...state.toolCalls, { tool: chunk.tool!, input: chunk.input }],
          // I4: turno pode abrir com tool call antes de texto — mesmo marcador.
          streamTurnStartedAt: state.isStreaming
            ? (state.streamTurnStartedAt ?? Date.now())
            : state.streamTurnStartedAt,
        }));
        break;

      case 'artifact':
        if (chunk.artifact) {
          set((state) => ({
            artifacts: [...state.artifacts, chunk.artifact!],
          }));
        }
        break;

      case 'context_usage':
        if (chunk.contextUsage) {
          set({ currentContext: chunk.contextUsage });
        }
        break;

      case 'usage':
        if (chunk.usage) {
          // S6.7: armazenar usage sem costUsd primeiro; calculo async via IPC
          set({ currentUsage: chunk.usage });
          // S6.5: disparar calculo de custo via IPC.
          // Decisao de throttle: chamada direta, sem debounce.
          // Claude SDK emite um unico chunk 'usage' por turn (no final).
          // Lion-SDK emite progressivamente (Sprint 5), mas IPC e barato e
          // o replace de costUsd eh idempotente -- sem double-count.
          void window.lionclaw.settings.get().then((settings) => {
            return window.lionclaw.pricing.calculate({
              runtime: settings.orchestratorRuntime,
              provider: settings.orchestratorProvider,
              model: settings.orchestratorModel,
              presetId: settings.orchestratorOpenAiCompatPreset,
              inputTokens: chunk.usage!.inputTokens,
              outputTokens: chunk.usage!.outputTokens,
              cacheReadTokens: chunk.usage!.cacheReadTokens,
              cacheCreationTokens: chunk.usage!.cacheCreationTokens,
            });
          }).then((result) => {
            set((s) => ({
              currentUsage: s.currentUsage
                ? { ...s.currentUsage, costUsd: result.costUsd }
                : null,
            }));
          }).catch(() => {
            // silently ignore pricing errors; counter mostra tokens sem custo
          });
        }
        break;

      case 'session': {
        const nextSessionId = chunk.content || null;
        const prevSessionId = get().currentSessionId;
        set({ currentSessionId: nextSessionId, streamingSessionId: nextSessionId });
        // v2 (SPEC K2 secao 5.6): clear-on-compaction. Quando o backend troca a
        // sessao ativa (ex.: compaction cria sessao nova), zera os blocos em
        // memoria e re-hidrata os da sessao nova (vazios apos a purga do
        // activity_log da sessao velha). No-op se a sessao nao mudou.
        if (nextSessionId && nextSessionId !== prevSessionId) {
          window.lionclaw.activity
            .getBlocks(nextSessionId)
            .then((blocks) => {
              // So aplica se a sessao ainda for a corrente (evita race com troca manual).
              if (get().currentSessionId !== nextSessionId) return;
              // STORE-3 (race): NAO zerar atividade viva do turno atual. Numa sessao
              // recem-criada (ex.: compaction) o getBlocks volta vazio enquanto o
              // stream ja emitiu eventos. So aplica o resultado se trouxe blocos
              // (length>0) OU se ainda nao ha nada em memoria (activities vazio).
              const hydrated = flattenBlocksToActivities(blocks);
              set((s) => {
                const nextActivities =
                  hydrated.length > 0 || s.activities.length === 0 ? hydrated : s.activities;
                return {
                  activities: nextActivities,
                  // I4: rehidratacao com turno ainda streaming — deriva o inicio
                  // real do turno das atividades vivas, apenas se null.
                  streamTurnStartedAt: s.streamTurnStartedAt ?? deriveTurnStartedAt(nextActivities),
                };
              });
            })
            .catch(() => {
              // Erro do IPC: so zera se ainda for a sessao corrente E nada vivo em memoria.
              if (get().currentSessionId === nextSessionId && get().activities.length === 0) {
                set({ activities: [] });
              }
            });
        }
        get().loadSessions();
        break;
      }

      case 'done': {
        const doneSessionId = chunk.sessionId || chunk.content;
        const queueRemaining = chunk.queueRemaining || 0;
        Promise.resolve().then(() => {
          const { streamingContent, currentSessionId: currentSid, artifacts, toolCalls, voiceModeActive } = get();

          if (doneSessionId && currentSid && doneSessionId !== currentSid) {
            get().loadSessions();
            set({ streamingSessionId: null });
            return;
          }

          // When queue has more messages, keep isStreaming=true so the UI stays responsive
          const keepStreaming = queueRemaining > 0;

          if (streamingContent || artifacts.length > 0) {
            const assistantMsg: ChatMessage = {
              id: nextClientMessageId(),
              sessionId: doneSessionId || currentSid || '',
              role: 'assistant',
              content: streamingContent,
              metadata: {
                toolCalls: toolCalls.length > 0 ? toolCalls.map((tc) => ({ tool: tc.tool, input: JSON.stringify(tc.input), durationMs: 0 })) : undefined,
                artifacts: artifacts.length > 0 ? [...artifacts] : undefined,
              },
              createdAt: new Date().toISOString(),
            };
            set((state) => {
              const hasPendingTurn = state.assistantTurnCount < state.submittedUserTurnCount;
              const turnSequence = hasPendingTurn ? state.assistantTurnCount + 1 : state.assistantTurnCount;
              const turnEvent: AssistantTurnEvent | null = hasPendingTurn
                ? {
                    sequence: turnSequence,
                    sessionId: assistantMsg.sessionId,
                    status: streamingContent ? 'completed' : 'empty',
                    content: assistantMsg.content,
                  }
                : null;
              const nextState = {
                messages: [...state.messages, assistantMsg],
                streamingContent: '',
                isStreaming: keepStreaming,
                toolCalls: [],
                artifacts: [],
                // I4 (decisao W4): done LIMPA o marcador — sem congelar. Mesmo
                // em queue mode (keepStreaming) o proximo turno re-marca no
                // primeiro chunk, reiniciando o relogio do inicio real novo.
                streamTurnStartedAt: null,
                streamingSessionId: keepStreaming ? state.streamingSessionId : null,
                currentSessionId: currentSid || doneSessionId || null,
                assistantTurnCount: turnSequence,
                assistantTurnEvents: turnEvent ? [...state.assistantTurnEvents, turnEvent].slice(-20) : state.assistantTurnEvents,
                lastAssistantTurnEvent: turnEvent || state.lastAssistantTurnEvent,
              };

              if (!streamingContent) {
                return nextState;
              }

              const textSequence = state.assistantCompletionCount + 1;
              const completedAssistantMessage = {
                id: assistantMsg.id,
                sessionId: assistantMsg.sessionId,
                content: assistantMsg.content,
                sequence: textSequence,
              };

              return {
                ...nextState,
                assistantCompletionCount: textSequence,
                lastCompletedAssistantMessage: completedAssistantMessage,
                completedAssistantMessages: [...state.completedAssistantMessages, completedAssistantMessage].slice(-20),
              };
            });

            // Auto-TTS: convert response to audio if enabled
            if (streamingContent && streamingContent.length > 0) {
              window.lionclaw.settings.get().then(settings => {
                if (!voiceModeActive && settings.voiceResponseEnabled && streamingContent.length < 5000) {
                  const cleanText = streamingContent
                    .replace(/```[\s\S]*?```/g, '')
                    .replace(/`[^`]+`/g, '')
                    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
                    .replace(/[#*_~>]/g, '')
                    .replace(/\n{2,}/g, '. ')
                    .replace(/\n/g, ' ')
                    .trim();

                  if (cleanText.length > 10) {
                    window.lionclaw.voice.speak(cleanText, settings.voiceId)
                      .then(result => {
                        const mimeType = result.format === 'opus' ? 'audio/ogg' : 'audio/mpeg';
                        const audio = new Audio(`data:${mimeType};base64,${result.base64}`);
                        audio.play().catch(() => {});
                      })
                      .catch(err => console.error('Auto-TTS failed:', err));
                  }
                }
              });
            }
          } else {
            set((state) => {
              if (state.assistantTurnCount >= state.submittedUserTurnCount) {
                return {
                  isStreaming: keepStreaming,
                  artifacts: [],
                  toolCalls: [],
                  // I4 (W4): done limpa o marcador do turno.
                  streamTurnStartedAt: null,
                  streamingSessionId: keepStreaming ? state.streamingSessionId : null,
                };
              }

              const sequence = state.assistantTurnCount + 1;
              const event: AssistantTurnEvent = {
                sequence,
                sessionId: doneSessionId || currentSid || null,
                status: 'empty',
                content: '',
              };

              return {
                isStreaming: keepStreaming,
                artifacts: [],
                toolCalls: [],
                // I4 (W4): done limpa o marcador do turno.
                streamTurnStartedAt: null,
                streamingSessionId: keepStreaming ? state.streamingSessionId : null,
                assistantTurnCount: sequence,
                assistantTurnEvents: [...state.assistantTurnEvents, event].slice(-20),
                lastAssistantTurnEvent: event,
              };
            });
          }
          // Safety-net: turn encerrou de vez (sem fila) -> fecha qualquer atividade pendurada.
          if (!keepStreaming) get().reconcileDanglingActivities('stopped');
          get().loadSessions();
        });
        break;
      }

      case 'replace_content':
        set({ streamingContent: chunk.content || '' });
        break;

      case 'onboarding_completed': {
        import('./auth-store').then(({ useAuthStore }) => {
          useAuthStore.getState().checkOnboarding();
        });
        break;
      }

      case 'ask_question': {
        if (chunk.askRequest) {
          const questionMsg: ChatMessage = {
            id: nextClientMessageId(),
            sessionId: get().currentSessionId || '',
            role: 'assistant',
            content: '',
            messageType: 'ask_question',
            metadata: { askQuestions: chunk.askRequest.questions },
            createdAt: new Date().toISOString(),
          };
          set((state) => ({
            messages: [...state.messages, questionMsg],
          }));
        }
        break;
      }

      case 'error':
        set((state) => {
          if (state.assistantTurnCount >= state.submittedUserTurnCount) {
            return {
              isStreaming: false,
              streamingContent: '',
              streamingSessionId: null,
              toolCalls: [],
              artifacts: [],
              // I4: turno encerrou com erro — limpa o marcador pro proximo
              // turno reiniciar do inicio real novo.
              streamTurnStartedAt: null,
              activities: reconcileRunning(state.activities, 'error'),
            };
          }

          const sequence = state.assistantTurnCount + 1;
          const event: AssistantTurnEvent = {
            sequence,
            sessionId: state.currentSessionId,
            status: 'error',
            content: '',
            error: chunk.error || 'Erro desconhecido',
          };

          return {
            isStreaming: false,
            streamingContent: '',
            streamingSessionId: null,
            toolCalls: [],
            artifacts: [],
            // I4: idem — erro encerra o turno, marcador limpo.
            streamTurnStartedAt: null,
            assistantTurnCount: sequence,
            assistantTurnEvents: [...state.assistantTurnEvents, event].slice(-20),
            lastAssistantTurnEvent: event,
            activities: reconcileRunning(state.activities, 'error'),
          };
        });
        break;

      case 'compacting':
        // Compactacao NATIVA do SDK (mid-query). source:'sdk' -> nunca tem label
        // -> nunca exibe badge (SPEC-008 N1). Mantem isCompacting para o
        // indicador "compactando" cru ja existente.
        set({
          isCompacting: chunk.isCompacting ?? false,
          compactionSource: chunk.isCompacting ? 'sdk' : null,
          compactionModelLabel: '',
        });
        break;

      case 'dreaming_status':
        set({ isDreaming: chunk.isDreaming ?? false });
        break;

      case 'activity': {
        // SPEC K2: evento aditivo (subagent/tool). Filtro de sessao ja aplicado acima
        // ('activity' NAO esta no passthrough). Abre o painel no primeiro 'start'.
        const ev = chunk.activity;
        if (!ev) break;
        set((state) => ({
          activities: upsertActivity(state.activities, ev),
          activitiesPanelOpen: ev.phase === 'start' ? true : state.activitiesPanelOpen,
          // I4: turno pode abrir com evento de atividade (tool/subagent start)
          // antes de qualquer texto — mesmo marcador do inicio do turno.
          streamTurnStartedAt: state.isStreaming
            ? (state.streamTurnStartedAt ?? Date.now())
            : state.streamTurnStartedAt,
        }));
        break;
      }

      case 'assistant_pushed': {
        // K1 chat-push (drive do orquestrador): mensagem de assistant COMPLETA empurrada
        // fora de um stream em curso. NAO toca streamingContent (evita corromper um stream
        // de chat normal em andamento). Anexa direto a messages[], so na sessao atual.
        const pushed = chunk.message;
        if (!pushed) break;
        if (chunk.sessionId && currentSessionId && chunk.sessionId !== currentSessionId) break;
        set((state) => ({
          messages: [...state.messages, pushed],
        }));
        break;
      }

      case 'drive_paused': {
        // (C-08) Drive cedeu ao humano (escalate/pausa/interject do C-07). O turno
        // do drive NAO emite 'done' nesse caminho, entao o spinner/relogio do chat
        // ficaria congelado em 0:00 parecendo travamento. Zera isStreaming e o
        // marcador do relogio. Filtro de sessao ja aplicado acima (o chunk carrega o
        // sessionId do drive). NAO toca messages/streamingContent (a bolha de aviso
        // chega separada via assistant_pushed).
        set({ isStreaming: false, streamTurnStartedAt: null });
        break;
      }

      case 'repo_graph': {
        // (A2) uso do repo-graph no turno -> alimenta o repo-graph-store (badge
        // "usado no turno", tabela 12.1). Filtro de sessao ja aplicado acima.
        // Progresso de build NAO passa por aqui (canal repo-graph:on-status).
        const rg = chunk.repoGraph;
        if (!rg) break;
        const repoGraphStore = useRepoGraphStore.getState();
        if (rg.source === 'runtime-limited') {
          repoGraphStore.markRuntimeLimited();
        } else if (rg.used) {
          repoGraphStore.markUsedInTurn();
        }
        break;
      }
    }
  },

  startNewSession: async () => {
    const sessions = await window.lionclaw.chat.getSessions();
    const active = sessions.find(isActiveDesktopSession);

    if (active) {
      const messages = await window.lionclaw.chat.getMessages(active.id);
      set({
        currentSessionId: active.id,
        messages,
        streamingContent: '',
        toolCalls: [],
        artifacts: [],
        currentUsage: null,
        currentContext: null,
        activities: [],
        streamTurnStartedAt: null,
      });
    } else {
      set({
        currentSessionId: null,
        messages: [],
        streamingContent: '',
        toolCalls: [],
        artifacts: [],
        currentUsage: null,
        currentContext: null,
        activities: [],
        streamTurnStartedAt: null,
      });
    }

    await get().loadSessions();
  },

  deleteSession: async (id: string) => {
    const result = await window.lionclaw.chat.deleteSession(id);
    if (result.success) {
      const { currentSessionId } = get();
      if (currentSessionId === id) {
        set({ currentSessionId: null, messages: [], activities: [], streamTurnStartedAt: null });
      }
      get().loadSessions();
    } else {
      console.error('deleteSession failed:', result.error);
    }
  },

  compactSession: async () => {
    set({ isCompacting: true });
    try {
      const result = await window.lionclaw.chat.compactSession();

      if (result.success && result.newSessionId) {
        set({
          currentSessionId: result.newSessionId,
          messages: [],
          streamingContent: '',
          toolCalls: [],
          artifacts: [],
          currentUsage: null,
          currentContext: null,
          activities: [],
          streamTurnStartedAt: null,
        });
        await get().loadSessions();
      }

      return result;
    } catch (err) {
      console.error('compactSession failed:', err);
      // Force reload sessions so UI reflects backend state
      await get().loadSessions();
      return { success: false, reason: 'ipc_error', error: String(err) };
    } finally {
      // Safety net: nao limpa source/label (o backend dirige isso via
      // setCompactionActive({ isActive:false })). NUNCA seta um label aqui.
      set({ isCompacting: false });
    }
  },

  setCompactionActive: (payload) => {
    if (payload.isActive) {
      set({
        isCompacting: true,
        compactionSource: 'lionclaw',
        compactionModelLabel: payload.modelLabel ?? '',
      });
    } else {
      set({ isCompacting: false, compactionSource: null, compactionModelLabel: '' });
    }
  },

  clearSession: async () => {
    const result = await window.lionclaw.chat.clearSession();

    if (result.success && result.newSessionId) {
      set({
        currentSessionId: result.newSessionId,
        messages: [],
        streamingContent: '',
        toolCalls: [],
        artifacts: [],
        currentUsage: null,
        currentContext: null,
        activities: [],
        streamTurnStartedAt: null,
      });
      await get().loadSessions();
    }

    return result;
  },

  setPendingAskQuestion: (request) => set({ pendingAskQuestion: request }),
  setVoiceModeActive: (active) => set({ voiceModeActive: active }),

  setDraft: (sessionId: string, text: string) => {
    set((state) => ({
      drafts: { ...state.drafts, [sessionId]: text },
    }));
  },

  getDraft: (sessionId: string) => {
    return get().drafts[sessionId] || '';
  },

  clearDraft: (sessionId: string) => {
    set((state) => {
      const { [sessionId]: _, ...rest } = state.drafts;
      return { drafts: rest };
    });
  },

  reconcileDanglingActivities: (status) =>
    set((state) => ({ activities: reconcileRunning(state.activities, status) })),

  toggleActivitiesPanel: (open) =>
    set((state) => ({ activitiesPanelOpen: open ?? !state.activitiesPanelOpen })),
}));
