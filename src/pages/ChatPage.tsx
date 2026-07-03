import { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { Send, Square, User, Wrench, Loader2, AlertTriangle, CheckCircle2, Copy, Check, CheckCircle, Paperclip, AudioLines, Cpu, Clock, ShieldAlert, ShieldOff, FolderGit2, Megaphone, MegaphoneOff } from 'lucide-react';
import { formatModelLabel } from '@/utils/model-display';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useChatStore } from '@/stores/chat-store';
import { useAuthStore } from '@/stores/auth-store';
import { useAppStore } from '@/stores/app-store';
import { TokenCounter } from '@/components/chat/TokenCounter';
import { AskQuestionDialog } from '@/components/chat/AskQuestionDialog';
import { AskQuestionInline } from '@/components/chat/AskQuestionInline';
import { AgentThinking } from '@/components/chat/AgentThinking';
import { ActivityPanel } from '@/components/chat/ActivityPanel';
import { BackgroundPipeIndicator } from '@/components/chat/BackgroundPipeIndicator';
// SPEC-010 (S16): cockpit do Dynamic Workflow Pipe no chat - chip de background
// (irmao do BackgroundPipeIndicator) + strip no topo da conversa chat-bound (4.3).
import { BackgroundWorkflowIndicator } from '@/components/dynamic-workflow/BackgroundWorkflowIndicator';
import { WorkflowChatStrip } from '@/components/dynamic-workflow/WorkflowChatStrip';
import { useDynamicWorkflowStore } from '@/stores/dynamic-workflow-store';
// (A2) repo mode com CodeGraph: montagem do seletor/badge/consent (SPEC
// spec-chat-repo-codegraph.md, secao 12; componentes criados na A1).
import { RepoGraphBadge } from '@/components/chat/RepoGraphBadge';
import { RepoSelectorControl } from '@/components/chat/RepoSelectorControl';
import { RepoGraphConsentDialog } from '@/components/chat/RepoGraphConsentDialog';
import { useRepoGraphStore } from '@/stores/repo-graph-store';
import { useStreamTimer } from '@/components/chat/useStreamTimer';
import ArtifactRenderer from '@/components/chat/ArtifactRenderer';
import { VoiceRecorder, type VoiceRecorderHandle } from '@/components/chat/VoiceRecorder';
import { VoiceConversationPanel } from '@/components/chat/VoiceConversationPanel';
import { AudioPlayer } from '@/components/chat/AudioPlayer';
import { SlashCommandPicker, type SlashCommand } from '@/components/chat/SlashCommandPicker';
import type { AskQuestionRequest, AskQuestionResponse, ChatAttachment } from '@/types';

const SLASH_COMMANDS: SlashCommand[] = [];
const ONBOARDING_AUTOSTART_MESSAGE = 'Ola! Vamos comecar.';
const ONBOARDING_AUTOSTART_CLAIM_MS = 30_000;
let onboardingAutostartClaimed = false;
let onboardingAutostartClaimedAt = 0;

export function ChatPage() {
  const {
    messages,
    streamingContent,
    isStreaming,
    toolCalls,
    artifacts,
    sendMessage,
    stopStreaming,
    currentUsage,
    currentContext,
    sessions,
    telegramSessions,
    currentSessionId,
    pendingAskQuestion,
    setPendingAskQuestion,
    isCompacting,
    compactionSource,
    compactionModelLabel,
    isDreaming,
    streamTurnStartedAt,
  } = useChatStore();

  const { onboardingCompleted } = useAuthStore();
  const {
    pendingChatMessage, pendingChatAgent, clearPendingChat,
    pendingChatAwaitRepoReady, pendingChatTargetSessionId,
  } = useAppStore();

  const currentSession = sessions.find((s) => s.id === currentSessionId)
    ?? telegramSessions.find((s) => s.id === currentSessionId);
  // Sessao telegram e SEMPRE read-only na UI: e so acompanhamento; digitar aqui
  // vazaria a mensagem pro lane do desktop/orchestrator.
  const isReadOnly =
    (currentSession != null && (currentSession.status !== 'active' || currentSession.type === 'telegram'))
    || isCompacting;

  const { drafts, setDraft, clearDraft } = useChatStore();
  const sessionKey = currentSessionId || '__new__';
  const input = drafts[sessionKey] || '';
  const setInput = useCallback((text: string) => {
    setDraft(sessionKey, text);
  }, [sessionKey, setDraft]);
  const [error, setError] = useState<string | null>(null);
  const wasOnboardingCompletedRef = useRef(onboardingCompleted);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [voicePanelOpen, setVoicePanelOpen] = useState(false);

  // ---- (A2) Repo mode com CodeGraph: seletor/badge/consent (secao 12) ----
  const [repoControlsOpen, setRepoControlsOpen] = useState(false);
  const repoGraphSessionState = useRepoGraphStore((s) => s.sessionState);
  const repoGraphBadge = useRepoGraphStore((s) => s.badgeState());
  // % do build (12.1: building animada com % quando disponivel, A4)
  const repoGraphBuildPercent = useRepoGraphStore((s) => s.buildPercent());
  const repoGraphConsentOpen = useRepoGraphStore((s) => s.consentOpen);
  const setRepoGraphConsentOpen = useRepoGraphStore((s) => s.setConsentOpen);
  const repoGraphRepo = repoGraphSessionState?.repository ?? null;

  // Listener repo-graph:on-status (broadcast de build/status) com cleanup +
  // hidratacao inicial da lista de repositorios.
  useEffect(() => {
    const cleanup = useRepoGraphStore.getState().init();
    void useRepoGraphStore.getState().loadRepositories();
    return cleanup;
  }, []);

  // SPEC-010 13.3.3 / DEFECT-6 ITEM 3: monta o listener do broadcast
  // `dynamic-workflow:stream` num ancestral SEMPRE-montado (o ChatPage, raiz do
  // chat), nao dentro dos chips (que podem estar desmontados). Sem isto, o cockpit
  // do chat (BackgroundWorkflowIndicator + WorkflowChatStrip) le o store mas nunca
  // recebe updates ao vivo. Mesmo padrao do repo-graph init acima: monta uma vez,
  // retorna o cleanup (idempotente; o cleanup do onEvent destaca o listener no
  // unmount/StrictMode-remount, sem duplicar). Hidrata a lista de runs uma vez.
  useEffect(() => {
    const cleanup = useDynamicWorkflowStore.getState().init();
    void useDynamicWorkflowStore.getState().loadRuns();
    return cleanup;
  }, []);

  // Troca de sessao: re-fetch do get-session-state (attach + staleness + run).
  useEffect(() => {
    if (currentSessionId) {
      void useRepoGraphStore.getState().loadSessionState(currentSessionId);
    }
  }, [currentSessionId]);

  // 12.3: ao ativar repo sem graph (e sem supressao de aviso), abre o dialog
  // de consentimento. Cada acao do dialog muda estado que impede reabertura.
  useEffect(() => {
    // Gate por sessao: so age quando o sessionState resolvido pertence a sessao
    // corrente (fecha a corrida do loadSessionState async ao trocar de conversa).
    if (
      repoGraphSessionState?.sessionId === currentSessionId &&
      repoGraphRepo &&
      repoGraphRepo.status === 'absent' &&
      !repoGraphRepo.graphPromptSuppressedGlobal &&
      !(repoGraphSessionState?.attach?.graphPromptSuppressed ?? false) &&
      !repoGraphConsentOpen
    ) {
      setRepoGraphConsentOpen(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoGraphRepo?.id, repoGraphRepo?.status]);

  // Badge clicavel: apagada (graph ausente) abre o consent; amarela (stale)
  // dispara o update (sync incremental).
  const handleRepoGraphBadgeClick = useCallback(() => {
    if (!repoGraphRepo || !currentSessionId) return;
    if (repoGraphBadge === 'graph-absent') {
      setRepoGraphConsentOpen(true);
    } else if (repoGraphBadge === 'stale') {
      void useRepoGraphStore.getState().update(repoGraphRepo.id, currentSessionId);
    }
  }, [repoGraphRepo, currentSessionId, repoGraphBadge, setRepoGraphConsentOpen]);

  const handleRepoGraphConsentCreate = useCallback(() => {
    setRepoGraphConsentOpen(false);
    if (repoGraphRepo && currentSessionId) {
      void useRepoGraphStore.getState().build(repoGraphRepo.id, currentSessionId);
    }
  }, [repoGraphRepo, currentSessionId, setRepoGraphConsentOpen]);

  const handleRepoGraphConsentNotNow = useCallback(() => {
    setRepoGraphConsentOpen(false);
    if (currentSessionId) {
      void useRepoGraphStore.getState().setPromptSuppressed(currentSessionId, true);
    }
  }, [currentSessionId, setRepoGraphConsentOpen]);

  const handleRepoGraphConsentNeverAsk = useCallback(() => {
    setRepoGraphConsentOpen(false);
    if (repoGraphRepo) {
      void useRepoGraphStore.getState().setGlobalPromptSuppressed(repoGraphRepo.id, true);
    }
  }, [repoGraphRepo, setRepoGraphConsentOpen]);

  // Estimativa de tempo do consent: contagem de arquivos do stats_json (best-effort).
  const repoGraphFileCount = useMemo(() => {
    if (!repoGraphRepo?.statsJson) return undefined;
    try {
      const stats = JSON.parse(repoGraphRepo.statsJson) as { files?: number };
      return typeof stats.files === 'number' ? stats.files : undefined;
    } catch {
      return undefined;
    }
  }, [repoGraphRepo?.statsJson]);

  // Modelo atual do orquestrador (badge no input). Refetch ao focar a janela
  // para refletir mudancas feitas em Settings sem precisar de evento dedicado.
  const [orchestratorModel, setOrchestratorModel] = useState<string>('');
  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      try {
        const settings = await window.lionclaw.settings.get();
        if (alive) setOrchestratorModel((settings?.orchestratorModel as string) || '');
      } catch {
        /* settings indisponivel durante boot/HMR; ignora */
      }
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      alive = false;
      window.removeEventListener('focus', refresh);
    };
  }, []);
  const orchestratorModelLabel = useMemo(() => formatModelLabel(orchestratorModel), [orchestratorModel]);

  // Bypass total de permissoes: mesmo setting da PermissionsPage (tools:get/set-bypass),
  // exposto como chip "Ignorar permissoes" no rodape do chat.
  const [bypass, setBypass] = useState(true);
  useEffect(() => {
    let alive = true;
    window.lionclaw.tools.getBypass().then((v) => { if (alive) setBypass(v); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const handleToggleBypass = useCallback(async (next: boolean) => {
    try {
      const updated = await window.lionclaw.tools.setBypass(next);
      setBypass(updated);
    } catch { /* noop: mantem estado atual se IPC falhar */ }
  }, []);

  // ARM do Telegram: gate anti-spam do tool telegram_notify (setting global
  // 'telegram:armed'). DESARMADO por padrao (useState(false), nao copiar o
  // useState(true) do bypass acima): so quando aceso o agente pode te enviar
  // mensagens proativas. Chip ao lado do bypass/Repo, fora do gate de sessao.
  const [telegramArmed, setTelegramArmed] = useState(false);
  useEffect(() => {
    let alive = true;
    window.lionclaw.tools.getTelegramArmed().then((v) => { if (alive) setTelegramArmed(v); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const handleToggleTelegram = useCallback(async (next: boolean) => {
    try {
      const updated = await window.lionclaw.tools.setTelegramArmed(next);
      setTelegramArmed(updated);
    } catch { /* noop: mantem estado atual se IPC falhar */ }
  }, []);

  // Relogio decorrido enquanto o agente trabalha (streaming). I4: o inicio do
  // turno vem do store (streamTurnStartedAt) — sobrevive a navegacao.
  const streamElapsed = useStreamTimer(isStreaming, streamTurnStartedAt);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const legacyVoiceRecorderRef = useRef<VoiceRecorderHandle | null>(null);

  // Slash command picker state
  const slashPickerRef = useRef<{ onKeyDown: (e: React.KeyboardEvent) => boolean }>({ onKeyDown: () => false });
  const slashFilter = useMemo(() => {
    const match = input.match(/^\/(\S*)$/);
    return match ? match[1] : null;
  }, [input]);
  const showSlashPicker = slashFilter !== null;

  const handleSlashSelect = useCallback((command: string) => {
    clearDraft(sessionKey);
    setError(null);
    sendMessage(command);
  }, [clearDraft, sessionKey, sendMessage]);

  const handleSlashNavigate = useCallback((handler: { onKeyDown: (e: React.KeyboardEvent) => boolean }) => {
    slashPickerRef.current = handler;
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streamingContent, toolCalls]);

  // Auto-send onboarding message
  useEffect(() => {
    const claimIsFresh = onboardingAutostartClaimed
      && Date.now() - onboardingAutostartClaimedAt < ONBOARDING_AUTOSTART_CLAIM_MS;
    // Precedencia handoff > greeting: com pendingChatMessage presente o autostart
    // NAO dispara (o handoff envia primeiro, respeitando seu proprio gate).
    if (!onboardingCompleted && messages.length === 0 && !claimIsFresh && !isStreaming && !pendingChatMessage) {
      onboardingAutostartClaimed = true;
      onboardingAutostartClaimedAt = Date.now();
      void sendMessage(ONBOARDING_AUTOSTART_MESSAGE).catch(() => {
        onboardingAutostartClaimed = false;
        onboardingAutostartClaimedAt = 0;
      });
    }
  }, [onboardingCompleted, messages.length, isStreaming, sendMessage, pendingChatMessage]);

  // Reset autostart guard when re-entering onboarding after a completed profile.
  useEffect(() => {
    if (wasOnboardingCompletedRef.current && !onboardingCompleted) {
      onboardingAutostartClaimed = false;
      onboardingAutostartClaimedAt = 0;
    }
    wasOnboardingCompletedRef.current = onboardingCompleted;
  }, [onboardingCompleted]);

  useEffect(() => {
    if (isReadOnly && voicePanelOpen) {
      setVoicePanelOpen(false);
    }
  }, [isReadOnly, voicePanelOpen]);

  // Consume pending chat message set by other pages (e.g. SkillsPage "Criar com
  // Assistente") e pelo handoff pro orquestrador. Estendido para honrar o hint
  // awaitRepoReady (segura ate o repo da sessao alvo ficar terminal) e a ancora
  // de sessao targetSessionId (segura ate o usuario voltar pra sessao alvo X).
  // Nunca trava: error/timeout estao no conjunto terminal (fail-open).
  // Guarda de envio UNICO: o effect pode re-disparar (StrictMode em dev, ou mudanca
  // de dep como o status do repo entre valores terminais) com o MESMO pendingChatMessage
  // ainda truthy antes do clearPendingChat propagar -> sem isso, envia 2x.
  const handoffSentRef = useRef(false);
  useEffect(() => {
    if (!pendingChatMessage) {
      handoffSentRef.current = false; // reset: pronto para o proximo pending
      return;
    }
    if (isStreaming || handoffSentRef.current) return;
    // Ancora de SESSAO: so envia na sessao alvo X (segura ate o usuario voltar pra ela).
    if (pendingChatTargetSessionId != null && currentSessionId !== pendingChatTargetSessionId) return;
    if (pendingChatAwaitRepoReady) {
      // o status lido tem que ser DA sessao alvo (nao de outra sessao com o mesmo repo).
      if (repoGraphSessionState?.sessionId !== pendingChatTargetSessionId) return;
      const repo = repoGraphRepo; // repoGraphSessionState?.repository ?? null
      // so envia quando o sessionState ja resolveu PARA AQUELE repoId E o status for terminal.
      const terminal = repo?.id === pendingChatAwaitRepoReady
        && (repo.status === 'ready' || repo.status === 'stale' || repo.status === 'error');
      if (!terminal) return; // segura (cobre null/repo-errado/absent/building)
    }
    handoffSentRef.current = true; // marca ANTES de enviar -> bloqueia re-disparo duplicado
    const msg = pendingChatMessage;
    const agent = pendingChatAgent || undefined;
    clearPendingChat();
    sendMessage(msg, agent);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    pendingChatMessage, isStreaming, pendingChatAwaitRepoReady, pendingChatTargetSessionId,
    currentSessionId, repoGraphSessionState?.sessionId, repoGraphRepo?.id, repoGraphRepo?.status,
  ]);

  // Global paste handler for images (single source: works focused or not, no duplicate with textarea onPaste)
  useEffect(() => {
    const handleGlobalPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;

      for (const item of items) {
        if (item.type.startsWith('image/')) {
          e.preventDefault();
          const file = item.getAsFile();
          if (file) {
            processImageFile(file)
              .then(att => setAttachments(prev => [...prev, att]))
              .catch(err => console.error('Failed to process pasted image:', err));
          }
        }
      }
    };

    window.addEventListener('paste', handleGlobalPaste);
    return () => window.removeEventListener('paste', handleGlobalPaste);
  }, []);

  // Subscribe to errors
  useEffect(() => {
    const unsub = window.lionclaw.chat.onStream((chunk) => {
      if (chunk.type === 'error') {
        setError(chunk.error || 'Erro desconhecido');
        setTimeout(() => setError(null), 8000);
      }
    });
    return unsub;
  }, []);

  // Confirmacao de acoes destrutivas: o listener e o ConfirmDialog vivem
  // GLOBALMENTE em App.tsx (um unico owner). ChatPage nao se inscreve em
  // onConfirmRequest para evitar dialog duplicado na pagina de chat.

  // Subscribe to ask question requests
  useEffect(() => {
    const unsub = window.lionclaw.chat.onAskQuestion((request: AskQuestionRequest) => {
      setPendingAskQuestion(request);
    });
    return unsub;
  }, [setPendingAskQuestion]);

  const handleAskResponse = async (response: AskQuestionResponse) => {
    await window.lionclaw.chat.askResponse(response);
    setPendingAskQuestion(null);
  };

  const handleSend = () => {
    const trimmed = input.trim();
    if (!trimmed && attachments.length === 0) return;
    // Allow sending while streaming - the message queue handles it
    clearDraft(sessionKey);
    setError(null);
    const atts = [...attachments];
    setAttachments([]);
    sendMessage(trimmed, undefined, atts);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Let slash picker handle navigation keys when visible
    if (showSlashPicker && slashPickerRef.current.onKeyDown(e)) {
      return;
    }
    if (e.key === 'Escape' && showSlashPicker) {
      e.preventDefault();
      setInput('');
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  // Auto-resize textarea
  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value);
    const el = e.target;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 128) + 'px';
  };

  const processImageFile = async (file: File): Promise<ChatAttachment> => {
    if (!file.type.startsWith('image/')) return Promise.reject('Not an image');
    if (file.size > 20 * 1024 * 1024) return Promise.reject('Image too large (max 20MB)');

    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        const base64Data = result.split(',')[1];
        resolve(base64Data);
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });

    const preview = await generateThumbnail(file, 200);

    return {
      id: crypto.randomUUID(),
      type: 'image',
      filename: file.name,
      mimeType: file.type as ChatAttachment['mimeType'],
      data: base64,
      size: file.size,
      preview,
    };
  };

  const generateThumbnail = (file: File, maxSize: number): Promise<string> => {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const cleanup = () => URL.revokeObjectURL(url);
      const timer = setTimeout(() => { cleanup(); reject(new Error('Thumbnail generation timed out')); }, 5000);
      const img = new window.Image();
      img.onload = () => {
        clearTimeout(timer);
        const canvas = document.createElement('canvas');
        const scale = Math.min(maxSize / img.width, maxSize / img.height, 1);
        canvas.width = img.width * scale;
        canvas.height = img.height * scale;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        cleanup();
        resolve(canvas.toDataURL('image/jpeg', 0.7));
      };
      img.onerror = () => { clearTimeout(timer); cleanup(); reject(new Error('Failed to load image for thumbnail')); };
      img.src = url;
    });
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;
    for (const file of files) {
      if (file.type.startsWith('image/') && file.size < 20 * 1024 * 1024) {
        processImageFile(file)
          .then(att => setAttachments(prev => [...prev, att]))
          .catch(err => console.error('Failed to process selected image:', err));
      }
    }
    e.target.value = '';
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const files = e.dataTransfer.files;
    for (const file of files) {
      if (file.type.startsWith('image/')) {
        processImageFile(file)
          .then(att => setAttachments(prev => [...prev, att]))
          .catch(err => console.error('Failed to process dropped image:', err));
      }
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
  };

  const isEmpty = messages.length === 0 && !streamingContent;

  return (
    <div className="flex h-full">
      <div className="flex min-w-0 flex-1 flex-col">
      {/* SPEC-010 (S16): workflow strip no TOPO da conversa quando ela tem um run
          chat-bound ativo (4.3/13.3.1). Some sozinho sem run ativo. Passa o repo
          ativo da conversa (repoGraphRepo) como rotulo. */}
      <WorkflowChatStrip repoLabel={repoGraphRepo?.name ?? null} />
      {/* Onboarding banner */}
      {!onboardingCompleted && (
        <div className="mx-4 mt-2 px-4 py-2.5 bg-amber-500/10 border border-amber-500/30 rounded-lg flex items-center gap-2">
          <img src="/resources/logo-lionclaw.png" alt="LionClaw" className="w-3.5 h-3.5 shrink-0" />
          <span className="text-xs text-amber-300 flex-1">Configuracao inicial - conhecendo voce</span>
          {messages.length >= 10 && !isStreaming && (
            <button
              onClick={async () => {
                await window.lionclaw.onboarding.markCompleted();
                useAuthStore.getState().checkOnboarding();
              }}
              className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-amber-600 hover:bg-amber-500 text-white text-[11px] font-medium transition-colors shrink-0"
            >
              <CheckCircle size={12} />
              Concluir
            </button>
          )}
        </div>
      )}

      {/* Error banner */}
      {error && (
        <div className="mx-4 mt-2 px-4 py-2.5 bg-red-500/10 border border-red-500/30 rounded-lg flex items-center gap-2">
          <AlertTriangle size={14} className="text-red-400 shrink-0" />
          <span className="text-xs text-red-300">{error}</span>
        </div>
      )}

      {/* Messages area */}
      <div className="flex-1 overflow-y-auto px-4 py-6">
        {isEmpty ? (
          <div className="flex flex-col items-center justify-center h-full text-center">
            <div className="w-16 h-16 rounded-2xl bg-amber-500/10 flex items-center justify-center mb-4">
              <img src="/resources/logo-lionclaw.png" alt="LionClaw" className="w-10 h-10" />
            </div>
            <h2 className="text-xl font-semibold text-zinc-200 mb-2">LionClaw</h2>
            <p className="text-sm text-zinc-500 max-w-md mb-6">
              Seu assistente pessoal de IA. Pergunte qualquer coisa, delegue tarefas ou
              deixe-me executar acoes no seu computador.
            </p>
            <div className="flex gap-2 flex-wrap justify-center">
              {['O que voce pode fazer?', 'Qual o status do sistema?', 'Me ajude a organizar meu dia'].map((suggestion) => (
                <button
                  key={suggestion}
                  onClick={() => {
                    setInput(suggestion);
                    inputRef.current?.focus();
                  }}
                  className="px-3 py-1.5 text-xs text-zinc-400 border border-zinc-800 rounded-lg hover:bg-zinc-800 hover:text-zinc-200 transition-colors"
                >
                  {suggestion}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="max-w-3xl mx-auto space-y-5">
            {messages.map((msg) => {
              if (msg.messageType === 'ask_question') {
                const meta = msg.metadata;
                return (
                  <div key={msg.id} className="flex gap-3 items-start">
                    <div className="w-7 h-7 rounded-lg bg-amber-500/10 flex items-center justify-center shrink-0 mt-0.5">
                      <img src="/resources/logo-lionclaw.png" alt="LionClaw" className="w-4 h-4" />
                    </div>
                    <div className="flex-1 max-w-[85%]">
                      <AskQuestionInline
                        questions={meta?.askQuestions || []}
                        answers={meta?.askAnswers}
                      />
                    </div>
                  </div>
                );
              }
              const hasArtifacts = msg.metadata?.artifacts && msg.metadata.artifacts.length > 0;
              return (
                <div key={msg.id}>
                  <MessageBubble role={msg.role} content={msg.content} subagent={msg.subagent} attachments={msg.attachments} />
                  {hasArtifacts && msg.metadata!.artifacts!.map((artifact) => (
                    <div key={artifact.id} className="mt-3">
                      <ArtifactRenderer artifact={artifact} />
                    </div>
                  ))}
                </div>
              );
            })}

            {/* Tool calls indicator */}
            {toolCalls.length > 0 && (
              <div className="flex gap-3 items-start">
                <div className="w-7 h-7 rounded-lg bg-amber-500/10 flex items-center justify-center shrink-0 mt-0.5">
                  <Wrench size={14} className="text-amber-500" />
                </div>
                <div className="text-xs text-zinc-500 space-y-1 py-1">
                  {toolCalls.map((tc, i) => (
                    <div key={i} className="flex items-center gap-1.5">
                      {isStreaming && i === toolCalls.length - 1 ? (
                        <Loader2 size={12} className="animate-spin text-amber-500" />
                      ) : (
                        <CheckCircle2 size={12} className="text-green-500" />
                      )}
                      <span className="font-mono">{tc.tool}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Thinking indicator (no text yet, no tools yet) */}
            {isStreaming && !streamingContent && toolCalls.length === 0 && (
              <div className="py-1 pl-10">
                <AgentThinking elapsed={streamElapsed} />
              </div>
            )}

            {/* Streaming artifacts */}
            {artifacts.length > 0 && artifacts.map((artifact) => (
              <div key={artifact.id}>
                <ArtifactRenderer artifact={artifact} />
              </div>
            ))}

            {/* Streaming content */}
            {streamingContent && (
              <MessageBubble role="assistant" content={streamingContent} isStreaming />
            )}


            <div ref={messagesEndRef} />
          </div>
        )}
      </div>

      {/* Confirm Dialog renderizado globalmente em App.tsx (owner unico). */}

      {/* Ask Question Dialog (inline, above input) */}
      {pendingAskQuestion && (
        <div className="px-4">
          <AskQuestionDialog
            request={pendingAskQuestion}
            onSubmit={handleAskResponse}
          />
        </div>
      )}

      {/* Read-only banner */}
      {isReadOnly && (
        <div className="text-center py-2 text-xs text-zinc-500 bg-zinc-900/50 border-t border-zinc-800">
          {isCompacting ? 'Compactando sessao... aguarde' : 'Sessao arquivada - somente leitura'}
        </div>
      )}

      {voicePanelOpen && (
        <VoiceConversationPanel
          disabled={isReadOnly}
          onClose={() => setVoicePanelOpen(false)}
          onSendMessage={sendMessage}
          streamingContent={streamingContent}
          isStreaming={isStreaming}
          toolCalls={toolCalls}
          currentUsage={currentUsage}
        />
      )}

      {/* Input area */}
      <div className="relative border-t border-zinc-800 px-4 py-3" onDrop={handleDrop} onDragOver={handleDragOver}>
        {/* Modelo movido para a linha de rodape (abaixo do input) */}
        <div className="max-w-3xl mx-auto">
          {/* Token counter */}
          {(currentUsage || currentContext || isCompacting || isDreaming) && (
            <div className="flex justify-center mb-2">
              <TokenCounter
                inputTokens={currentUsage?.inputTokens ?? 0}
                outputTokens={currentUsage?.outputTokens ?? 0}
                cacheReadTokens={currentUsage?.cacheReadTokens}
                cacheCreationTokens={currentUsage?.cacheCreationTokens}
                isStreaming={isStreaming}
                costUsd={currentUsage?.costUsd}
                contextTokens={currentContext?.contextTokens}
                contextWindowTokens={currentContext?.contextWindowTokens}
                compactionThresholdPercent={currentContext?.compactionThresholdPercent}
                contextSource={currentContext?.source}
                isCompacting={isCompacting}
                compactionSource={compactionSource}
                compactionModelLabel={compactionModelLabel}
                isDreaming={isDreaming}
              />
            </div>
          )}
          {/* Attachment previews */}
          {attachments.length > 0 && (
            <div className="flex gap-2 px-3 py-2 mb-2 overflow-x-auto">
              {attachments.map(att => (
                <div key={att.id} className="relative group shrink-0">
                  <img
                    src={att.preview || `data:${att.mimeType};base64,${att.data}`}
                    alt={att.filename}
                    className="w-16 h-16 object-cover rounded-lg border border-zinc-700"
                  />
                  <button
                    onClick={() => setAttachments(prev => prev.filter(a => a.id !== att.id))}
                    className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-red-600 text-white text-xs flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                  >
                    x
                  </button>
                </div>
              ))}
            </div>
          )}
          {/* (A2) Controles do repo mode (12.2), colapsaveis pelo chip do rodape */}
          {repoControlsOpen && currentSessionId && (
            <div className="mb-2">
              <RepoSelectorControl sessionId={currentSessionId} />
            </div>
          )}
          <div className="relative flex gap-2 items-end bg-zinc-900 rounded-xl border border-zinc-800 px-3 py-2 focus-within:border-amber-500/50 transition-colors">
            <SlashCommandPicker
              commands={SLASH_COMMANDS}
              filter={slashFilter ?? ''}
              onSelect={handleSlashSelect}
              visible={showSlashPicker}
              onNavigate={handleSlashNavigate}
            />
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={isReadOnly}
              className="p-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-400 hover:text-amber-400 transition-colors disabled:opacity-30"
              title="Anexar imagem"
            >
              <Paperclip size={16} />
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              onChange={handleFileSelect}
              className="hidden"
            />
            <button
              onClick={() => {
                if (isReadOnly) return;
                setVoicePanelOpen((open) => {
                  const nextOpen = !open;
                  if (nextOpen) {
                    legacyVoiceRecorderRef.current?.cancel();
                  }
                  return nextOpen;
                });
              }}
              disabled={isReadOnly}
              className={`p-1.5 rounded-lg transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${
                voicePanelOpen
                  ? 'bg-amber-600 text-white hover:bg-amber-500'
                  : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-400 hover:text-amber-400'
              }`}
              title={voicePanelOpen ? 'Fechar conversa por voz' : 'Conversa por voz'}
            >
              <AudioLines size={16} />
            </button>
            <textarea
              ref={inputRef}
              value={input}
              onChange={handleInputChange}
              onKeyDown={handleKeyDown}
              placeholder={isCompacting ? 'Compactando sessao...' : isReadOnly ? 'Sessao somente leitura' : isStreaming ? 'Digite enquanto o agente trabalha...' : 'Mensagem...'}
              rows={1}
              className="flex-1 bg-transparent text-sm text-zinc-100 placeholder-zinc-600 resize-none outline-none max-h-32 selectable"
              style={{ minHeight: '24px' }}
              disabled={isReadOnly}
            />
            {isStreaming && (
              <button
                onClick={stopStreaming}
                className="p-1.5 rounded-lg bg-red-600/80 hover:bg-red-500 text-white transition-colors shrink-0"
                title="Parar"
              >
                <Square size={14} />
              </button>
            )}
            <button
              onClick={handleSend}
              disabled={(!input.trim() && attachments.length === 0) || isReadOnly}
              className="p-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
              title={isStreaming ? 'Enviar para fila (Enter)' : 'Enviar (Enter)'}
            >
              <Send size={16} />
            </button>
            <div className="opacity-55 transition-opacity hover:opacity-100" title="Gravacao manual legada">
              <VoiceRecorder
                ref={legacyVoiceRecorderRef}
                onAudioReady={(audioBase64, transcription) => {
                  const audioAttachment: ChatAttachment = {
                    id: crypto.randomUUID(),
                    type: 'audio',
                    filename: 'audio.webm',
                    mimeType: 'audio/webm',
                    data: audioBase64,
                    size: Math.ceil(audioBase64.length * 3 / 4),
                    preview: transcription,
                  };
                  const text = transcription || '[Audio]';
                  sendMessage(text, undefined, [
                    ...attachments,
                    audioAttachment,
                  ]);
                  setAttachments([]);
                  clearDraft(sessionKey);
                }}
                disabled={isReadOnly || voicePanelOpen}
              />
            </div>
          </div>
          <div className="flex items-center justify-between gap-3 mt-1.5 px-0.5">
            {/* Esquerda: "Ignorar permissoes" linkado ao Bypass total (PermissionsPage)
                + chip do drive em background (B3): some sozinho sem drive ativo */}
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={() => handleToggleBypass(!bypass)}
                title={bypass
                  ? 'Bypass total LIGADO: acoes destrutivas rodam sem confirmacao. Clique para exigir confirmacao.'
                  : 'Bypass total DESLIGADO: cada acao destrutiva pede confirmacao. Clique para ignorar permissoes.'}
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors shrink-0 ${
                  bypass
                    ? 'border-amber-500/40 bg-amber-500/10 text-amber-400 hover:bg-amber-500/20'
                    : 'border-zinc-700 bg-zinc-900 text-zinc-500 hover:text-zinc-300'
                }`}
              >
                {bypass ? <ShieldOff size={10} /> : <ShieldAlert size={10} />}
                Ignorar permissões
              </button>
              <BackgroundPipeIndicator />
              {/* SPEC-010 (S16): chip de background do workflow chat-bound, ao lado
                  do indicador de pipe. Some sozinho sem run ativo na conversa. */}
              <BackgroundWorkflowIndicator />
              {/* Chip de ARM do Telegram: gate do tool telegram_notify. Setting
                  global, entao fica FORA do gate de currentSessionId (sempre
                  alcancavel). Aceso = armado (sky); apagado = desarmado (muted). */}
              <button
                type="button"
                onClick={() => handleToggleTelegram(!telegramArmed)}
                title={telegramArmed
                  ? 'Telegram ARMADO: o agente pode te enviar mensagens. Clique para desarmar.'
                  : 'Telegram DESARMADO: o agente nao envia mensagens. Clique para armar (use ao se afastar do PC).'}
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors shrink-0 ${
                  telegramArmed
                    ? 'border-sky-500/40 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20'
                    : 'border-zinc-700 bg-zinc-900 text-zinc-500 hover:text-zinc-300'
                }`}
              >
                {telegramArmed ? <Megaphone size={10} /> : <MegaphoneOff size={10} />}
                Telegram
              </button>
              {/* (A2) Badge CodeGraph (12.1) + chip que abre os controles do repo */}
              {currentSessionId && (
                <>
                  <RepoGraphBadge
                    state={repoGraphBadge}
                    buildPercent={repoGraphBuildPercent}
                    onClick={handleRepoGraphBadgeClick}
                  />
                  <button
                    type="button"
                    onClick={() => setRepoControlsOpen((open) => !open)}
                    title={
                      repoGraphRepo
                        ? `Repositorio ativo: ${repoGraphRepo.canonicalRootPath}`
                        : 'Vincular um repositorio a esta conversa'
                    }
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors shrink-0 ${
                      repoGraphRepo
                        ? 'border-blue-500/40 bg-blue-500/10 text-blue-300 hover:bg-blue-500/20'
                        : 'border-zinc-700 bg-zinc-900 text-zinc-500 hover:text-zinc-300'
                    }`}
                  >
                    <FolderGit2 size={10} />
                    {repoGraphRepo ? repoGraphRepo.name : 'Repo'}
                  </button>
                </>
              )}
            </div>

            {/* Centro: relogio decorrido enquanto trabalha, senao a dica de teclado */}
            {isStreaming ? (
              <span className="inline-flex items-center gap-1 text-[10px] font-mono tabular-nums text-amber-400/80">
                <Clock size={10} className="animate-pulse" />
                {streamElapsed || '0:00'}
              </span>
            ) : (
              <span className="text-[10px] text-zinc-600">Enter envia, Shift+Enter nova linha</span>
            )}

            {/* Direita: modelo do orquestrador */}
            {orchestratorModelLabel ? (
              <span
                className="inline-flex items-center gap-1 text-[10px] font-medium text-zinc-400"
                title={`Orquestrador: ${orchestratorModel}`}
              >
                <Cpu size={10} className="text-amber-500" />
                {orchestratorModelLabel}
              </span>
            ) : (
              <span />
            )}
          </div>
        </div>
      </div>
      </div>
      {/* (A2) Consentimento do build do graph (12.3): so a UI alcanca o writer */}
      {repoGraphConsentOpen && repoGraphRepo && (
        <RepoGraphConsentDialog
          repository={repoGraphRepo}
          fileCount={repoGraphFileCount}
          onCreate={handleRepoGraphConsentCreate}
          onNotNow={handleRepoGraphConsentNotNow}
          onNeverAsk={handleRepoGraphConsentNeverAsk}
        />
      )}
      <ActivityPanel />
    </div>
  );
}

// ---- Code Block with copy button ----

function CodeBlock({ className, children }: { className?: string; children: React.ReactNode }) {
  const [copied, setCopied] = useState(false);
  const lang = className?.replace('language-', '') || '';
  const code = String(children).replace(/\n$/, '');

  const handleCopy = useCallback(() => {
    navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [code]);

  return (
    <div className="relative group my-3">
      {lang && (
        <div className="flex items-center justify-between px-3 py-1.5 bg-zinc-800/80 border border-zinc-700/50 rounded-t-lg border-b-0">
          <span className="text-[10px] text-zinc-500 font-mono uppercase">{lang}</span>
          <button
            onClick={handleCopy}
            className="flex items-center gap-1 text-[10px] text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            {copied ? <Check size={10} /> : <Copy size={10} />}
            {copied ? 'Copiado' : 'Copiar'}
          </button>
        </div>
      )}
      <pre className={`!mt-0 ${lang ? '!rounded-t-none' : ''}`}>
        <code className={className}>{children}</code>
      </pre>
      {!lang && (
        <button
          onClick={handleCopy}
          className="absolute top-2 right-2 p-1 rounded bg-zinc-800 text-zinc-500 hover:text-zinc-300 opacity-0 group-hover:opacity-100 transition-opacity"
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
        </button>
      )}
    </div>
  );
}

// ---- Custom Markdown Components ----

function isLocalFilesystemImageSrc(src: unknown): boolean {
  if (typeof src !== 'string') return false;
  return /^(?:\/(?:Users|var|private|tmp|Volumes|home|opt|mnt)\/|[A-Za-z]:[\\/])/.test(src);
}

/**
 * Resolve o src de uma imagem de markdown para algo que a CSP do app aceita.
 * Caminho local absoluto e file:// sao servidos via protocolo lionclaw-asset:
 * (img-src permite lionclaw-asset:, mas bloqueia file:). data:/blob:/http(s)/
 * lionclaw-asset: passam direto (comportamento atual). Retorna undefined p/ vazio.
 */
function resolveChatImageSrc(src: unknown): string | undefined {
  if (typeof src !== 'string' || !src.trim()) return undefined;
  if (/^file:\/\//i.test(src)) {
    try {
      let p = decodeURIComponent(new URL(src).pathname);
      if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1); // Windows: file:///C:/...
      return `lionclaw-asset://host/local-image/${encodeURIComponent(p)}`;
    } catch {
      return undefined;
    }
  }
  if (isLocalFilesystemImageSrc(src)) {
    return `lionclaw-asset://host/local-image/${encodeURIComponent(src)}`;
  }
  if (/^https?:\/\//i.test(src)) {
    // Remote images (image-gen MCPs like Higgsfield return https URLs) are BLOCKED by the app's
    // img-src CSP ('self' data: blob: lionclaw-asset:) - they render as a broken image. Proxy
    // through lionclaw-asset: so the main process fetches the bytes (no CSP) and serves them via
    // the allowed scheme. (The earlier "http(s) passa direto" assumption was wrong - CSP blocks it.)
    return `lionclaw-asset://host/remote-image/${encodeURIComponent(src)}`;
  }
  // data:/blob:/lionclaw-asset: pass through.
  return src;
}

const markdownComponents: Components = {
  code({ className, children, ...props }) {
    const isInline = !className && typeof children === 'string' && !children.includes('\n');
    if (isInline) {
      return <code className={className} {...props}>{children}</code>;
    }
    return <CodeBlock className={className}>{children}</CodeBlock>;
  },
  pre({ children }) {
    // Children is already a CodeBlock, just pass through
    return <>{children}</>;
  },
  img({ src, alt }) {
    const resolved = resolveChatImageSrc(src);
    if (!resolved) return null;
    return (
      <img
        src={resolved}
        alt={alt ?? ''}
        className="max-w-full rounded-lg border border-zinc-800"
      />
    );
  },
};

// ---- Message Bubble ----

function MessageBubble({
  role,
  content,
  isStreaming = false,
  subagent,
  attachments,
}: {
  role: string;
  content: string;
  isStreaming?: boolean;
  subagent?: string;
  attachments?: ChatAttachment[];
}) {
  const isUser = role === 'user';

  const renderedContent = useMemo(() => {
    if (isUser) return null;
    return (
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={markdownComponents}
      >
        {content}
      </ReactMarkdown>
    );
  }, [content, isUser]);

  return (
    <div className={`flex gap-3 items-start ${isUser ? 'flex-row-reverse' : ''}`}>
      <div
        className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${
          isUser ? 'bg-zinc-700' : 'bg-amber-500/10'
        }`}
      >
        {isUser ? <User size={14} className="text-zinc-300" /> : <img src="/resources/logo-lionclaw.png" alt="LionClaw" className="w-4 h-4" />}
      </div>
      <div
        className={`rounded-xl px-4 py-3 text-sm max-w-[85%] ${
          isUser
            ? 'bg-amber-600 text-white'
            : 'bg-zinc-900 text-zinc-300 border border-zinc-800'
        }`}
      >
        {subagent && !isUser && (
          <span className="text-[10px] text-amber-500/70 font-medium uppercase block mb-1.5">
            {subagent}
          </span>
        )}
        {isUser ? (
          <p className="whitespace-pre-wrap selectable">{content}</p>
        ) : (
          <div className="chat-markdown">
            {renderedContent}
            {isStreaming && <span className="streaming-cursor" />}
          </div>
        )}
        {attachments && attachments.length > 0 && (
          <div className="flex gap-2 mt-2 flex-wrap">
            {attachments.map(att =>
              att.type === 'audio' ? (
                <div key={att.id} className="w-full">
                  <AudioPlayer
                    audioBase64={att.data}
                    mimeType={att.mimeType}
                    label="Audio enviado"
                  />
                </div>
              ) : (
                <img
                  key={att.id}
                  src={att.preview || `data:${att.mimeType};base64,${att.data}`}
                  alt={att.filename}
                  className="max-w-xs max-h-48 rounded-lg"
                />
              )
            )}
          </div>
        )}
      </div>
    </div>
  );
}
