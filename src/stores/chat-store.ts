import { create } from 'zustand';
import type { ChatMessage, ChatSession, StreamChunk, AskQuestionRequest, ArtifactData, ChatAttachment } from '@/types';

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

  loadSessions: () => Promise<void>;
  selectSession: (id: string) => Promise<void>;
  sendMessage: (message: string, agentId?: string, attachments?: ChatAttachment[]) => Promise<void>;
  stopStreaming: () => Promise<void>;
  handleStreamChunk: (chunk: StreamChunk) => void;
  startNewSession: () => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  compactSession: () => Promise<{ success: boolean; newSessionId?: string; reason?: string; error?: string }>;
  clearSession: () => Promise<{ success: boolean; newSessionId?: string; reason?: string }>;
  setPendingAskQuestion: (request: AskQuestionRequest | null) => void;
  setVoiceModeActive: (active: boolean) => void;
  setDraft: (sessionId: string, text: string) => void;
  getDraft: (sessionId: string) => string;
  clearDraft: (sessionId: string) => void;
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

export const useChatStore = create<ChatState>((set, get) => ({
  sessions: [],
  telegramSessions: [],
  currentSessionId: null,
  messages: [],
  streamingContent: '',
  isStreaming: false,
  isCompacting: false,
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
      set({ sessions: visibleSessions, telegramSessions, currentSessionId: activeDesktopSession.id, messages });
      return;
    }

    set({ sessions: visibleSessions, telegramSessions });
  },

  selectSession: async (id: string) => {
    const { currentSessionId } = get();
    if (id === currentSessionId) return;

    const messages = await window.lionclaw.chat.getMessages(id);
    set({
      currentSessionId: id,
      messages,
      streamingContent: '',
      toolCalls: [],
      artifacts: [],
      currentUsage: null,
      currentContext: null,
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
      // Normal mode: reset streaming state and start fresh
      set((state) => ({
        messages: [...state.messages, userMsg],
        streamingContent: '',
        isStreaming: true,
        toolCalls: [],
        currentUsage: null,
        currentContext: null,
        submittedUserTurnCount: state.submittedUserTurnCount + 1,
      }));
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
        return { isStreaming: false };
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
        assistantTurnCount: state.submittedUserTurnCount,
        lastAssistantTurnEvent: lastEvent,
        assistantTurnEvents: [...state.assistantTurnEvents, ...stoppedEvents].slice(-20),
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
        }));
        break;

      case 'tool_call':
        set((state) => ({
          toolCalls: [...state.toolCalls, { tool: chunk.tool!, input: chunk.input }],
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

      case 'session':
        set({ currentSessionId: chunk.content || null, streamingSessionId: chunk.content || null });
        get().loadSessions();
        break;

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
                streamingSessionId: keepStreaming ? state.streamingSessionId : null,
                assistantTurnCount: sequence,
                assistantTurnEvents: [...state.assistantTurnEvents, event].slice(-20),
                lastAssistantTurnEvent: event,
              };
            });
          }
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
            assistantTurnCount: sequence,
            assistantTurnEvents: [...state.assistantTurnEvents, event].slice(-20),
            lastAssistantTurnEvent: event,
          };
        });
        break;

      case 'compacting':
        set({ isCompacting: chunk.isCompacting ?? false });
        break;

      case 'dreaming_status':
        set({ isDreaming: chunk.isDreaming ?? false });
        break;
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
      });
    }

    await get().loadSessions();
  },

  deleteSession: async (id: string) => {
    const result = await window.lionclaw.chat.deleteSession(id);
    if (result.success) {
      const { currentSessionId } = get();
      if (currentSessionId === id) {
        set({ currentSessionId: null, messages: [] });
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
      set({ isCompacting: false });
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
}));
