/**
 * src/components/dynamic-workflow/WorkflowMaestroChat.tsx
 *
 * Chat do orquestrador na RunView (SPEC-010 F6 / sec 5.1 / 4.2). E a coluna
 * ESQUERDA da tela do run, no estilo do chat do orquestrador: a mensagem do
 * usuario ECOA e o agente responde/age. Substitui o stream mudo + o composer-fila
 * do layout antigo (SB-5/SB-6: o composer sem feedback / "composer vs chat" -> e chat).
 *
 * Paridade de UI com o chat do orquestrador (reqs 5/6/7):
 *  - PENSAMENTO: o MESMO componente do orquestrador (AgentThinking de
 *    src/components/chat/AgentThinking.tsx), importado read-only. Sem bolha
 *    "o Maestro esta respondendo" caseira.
 *  - LABEL: o nome "Maestro" foi removido (fora do padrao do LionClaw chat, que
 *    nao mostra nome de agente no topo).
 *  - RODAPE: indicador de MODELO (formatModelLabel(settings.orchestratorModel),
 *    ex "Opus 4.8") IGUAL ao do orquestrador, no MESMO lugar (abaixo do composer),
 *    + chip de PASTA com o path do projeto que esta rodando (run.worktreePath ou
 *    inputJson.projectPath).
 *
 * A thread vem do store (`maestroThread`): mensagens role 'user' (eco otimista do
 * envio) + role 'maestro' (narracao/resposta, chunks `kind: 'narrator'`). A bolha
 * do agente renderiza markdown (mesma marcacao do orquestrador), a do usuario fica
 * em texto cru.
 *
 * Envio: reusa o caminho EXISTENTE (store.sendMaestroMessage -> sendMessage ->
 * IPC send-message -> runner.intervene). Sem canal IPC novo (containment F6).
 *
 * Semantica honesta (SPEC 13.3.4): com um node em voo, a mensagem vira um ajuste
 * para o proximo node (nao interrompe a tentativa em voo - para isso, Parar). O
 * aviso fica discreto, abaixo do input, so quando ha node em voo.
 *
 * Design system (13.6): superficies zinc-950/zinc-900, brand amber, mono nos
 * metadados, icones lucide (`Send`, `Pause`, `Square`, `Cpu`, `FolderGit2`).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Send, Pause, Square, Clock, Cpu, FolderGit2 } from 'lucide-react';
import { AgentThinking } from '@/components/chat/AgentThinking';
import { useStreamTimer } from '@/components/chat/useStreamTimer';
import { formatModelLabel } from '@/utils/model-display';
import type { MaestroThreadMessage } from '@/stores/dynamic-workflow-store';

export interface WorkflowMaestroChatProps {
  runId: string;
  /** Thread do orquestrador (mensagens em ordem). Do store. */
  thread: MaestroThreadMessage[];
  /** True enquanto o orquestrador esta produzindo um turno (UI: thinking). */
  isBusy?: boolean;
  /** True quando ha node em voo (running/blocked): a msg vira ajuste enfileirado. */
  nodeInFlight: boolean;
  /** Node atual (alvo do ajuste / contexto do aviso). */
  currentNodeId?: string | null;
  /** True quando a attempt em voo pode ser pausada (running/blocked/awaiting). */
  canPause: boolean;
  /** Somente leitura: run terminal (completed/aborted/failed) desabilita o input. */
  readOnly?: boolean;
  /**
   * Pasta do projeto que esta rodando (chip do rodape, igual ao orquestrador).
   * Origem no caller: run.worktreePath ?? inputJson.projectPath.
   */
  projectPath?: string | null;
  /**
   * Relogio decorrido do turno em voo (mesmo formato do orquestrador). OPCIONAL:
   * quando ausente, o componente deriva um relogio LOCAL a partir de quando isBusy
   * vira true (o Maestro nao tem startedAt por turno no store). Passar este prop
   * (fonte autoritativa) tem precedencia sobre o derivado.
   */
  elapsed?: string;
  /** Envia a mensagem ao orquestrador (store.sendMaestroMessage). Retorna erro ou null. */
  onSend: (text: string) => Promise<{ ok: true } | { error: string }>;
  /** Parar a attempt em voo (store.pause). */
  onPause: () => void;
  /** Abortar o run (store.abort). */
  onAbort: () => void;
}

/** Nome curto da pasta para o chip (basename do path), mantendo o path no title. */
function folderBasename(path: string): string {
  const cleaned = path.replace(/[/\\]+$/, '');
  const parts = cleaned.split(/[/\\]/);
  return parts[parts.length - 1] || cleaned;
}

export function WorkflowMaestroChat({
  runId: _runId,
  thread,
  isBusy = false,
  nodeInFlight,
  currentNodeId,
  canPause,
  readOnly = false,
  projectPath,
  elapsed,
  onSend,
  onPause,
  onAbort,
}: WorkflowMaestroChatProps) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  // req 5 (paridade do relogio): o orquestrador nao expoe um `startedAt` por turno
  // do Maestro (o "pensando" e um flag por run no store, sem timestamp). Quando o
  // caller NAO passa `elapsed`, derivamos um LOCAL: marca o instante em que isBusy
  // vira true e zera quando o turno encerra. useStreamTimer deriva de startedAt a
  // cada 1s, entao o relogio sobe junto com o thinking, igual ao ChatPage. Se o
  // caller passar `elapsed` (fonte autoritativa), ele vence o derivado.
  const [maestroTurnStartedAt, setMaestroTurnStartedAt] = useState<number | null>(null);
  useEffect(() => {
    setMaestroTurnStartedAt((prev) => {
      if (isBusy) return prev ?? Date.now();
      return null;
    });
  }, [isBusy]);
  const derivedElapsed = useStreamTimer(isBusy, maestroTurnStartedAt);
  const effectiveElapsed = elapsed ?? derivedElapsed;

  // Modelo do orquestrador (badge no rodape, igual ao ChatPage). Refetch ao
  // focar a janela para refletir mudancas em Settings sem evento dedicado.
  const [orchestratorModel, setOrchestratorModel] = useState<string>('');
  useEffect(() => {
    let alive = true;
    const refresh = async (): Promise<void> => {
      try {
        const settings = await window.lionclaw.settings.get();
        if (alive) setOrchestratorModel((settings?.orchestratorModel as string) || '');
      } catch {
        /* settings indisponivel durante boot/HMR; ignora */
      }
    };
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      alive = false;
      window.removeEventListener('focus', refresh);
    };
  }, []);
  const orchestratorModelLabel = useMemo(
    () => formatModelLabel(orchestratorModel),
    [orchestratorModel],
  );

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [thread.length, isBusy]);

  // Auto-resize do textarea (mesmo comportamento do composer do orquestrador).
  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>): void => {
    setText(e.target.value);
    const el = e.target;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  };

  const handleSend = async (): Promise<void> => {
    const trimmed = text.trim();
    if (trimmed.length === 0 || sending || readOnly) return;
    setSending(true);
    setLocalError(null);
    const result = await onSend(trimmed);
    setSending(false);
    if ('error' in result) {
      setLocalError(result.error);
      return;
    }
    setText('');
    if (inputRef.current) inputRef.current.style.height = 'auto';
  };

  return (
    <div className="flex h-full flex-col overflow-hidden" data-testid="maestro-chat">
      {/* Thread (eco do usuario + narracao/resposta do orquestrador). req 6: sem
          header com label "Maestro" - igual ao chat do LionClaw, que nao mostra
          nome de agente. */}
      <div className="flex flex-1 flex-col gap-2 overflow-y-auto px-4 py-3 min-h-0">
        {thread.length === 0 && !isBusy ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-1 text-center text-[11px] text-zinc-600">
            <p>Acompanhe o run e converse aqui.</p>
            <p className="text-zinc-700">
              Pergunte "como esta?", "o que aprovo?" ou peca um ajuste.
            </p>
          </div>
        ) : (
          thread.map((m) => (
            <div
              key={m.id}
              className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}
              data-testid={`maestro-message-${m.role}`}
            >
              <div
                className={`max-w-[82%] rounded-lg px-3 py-2 text-[12px] break-words ${
                  m.role === 'user'
                    ? 'whitespace-pre-wrap border border-amber-500/30 bg-amber-500/10 text-amber-100'
                    : 'chat-markdown border border-zinc-700 bg-zinc-900 text-zinc-200'
                }`}
              >
                {/* SM-18: a bolha do orquestrador renderiza MARKDOWN (a do usuario
                    fica em texto cru, e a propria fala dele). Os deltas ja foram
                    acumulados numa unica bolha no store (appendMaestroNarratorDelta),
                    entao o markdown recebe o texto inteiro do turno, sem cortes. */}
                {m.role === 'maestro' ? (
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.content}</ReactMarkdown>
                ) : (
                  m.content
                )}
              </div>
            </div>
          ))
        )}
        {/* req 5: pensamento via o MESMO componente do orquestrador (AgentThinking),
            no mesmo padrao do ChatPage (so quando o turno ainda nao emitiu texto). */}
        {isBusy && (
          <div className="py-1 pl-1" data-testid="maestro-thinking">
            <AgentThinking elapsed={effectiveElapsed} />
          </div>
        )}
        <div ref={endRef} />
      </div>

      {localError && (
        <div className="border-t border-red-500/20 bg-red-500/10 px-4 py-1 text-[10px] text-red-300 shrink-0">
          {localError}
        </div>
      )}

      {/* Aviso de semantica: com node em voo, a msg vira ajuste pro proximo node
          (SB-7: o orquestrador traduz e age; aqui o aviso e discreto e honesto). */}
      {!readOnly && nodeInFlight && text.trim().length > 0 && (
        <div
          className="flex items-center gap-1.5 border-t border-zinc-800/60 px-4 py-1 text-[10px] text-zinc-500"
          data-testid="maestro-inflight-hint"
        >
          <Clock size={10} className="text-amber-400/70" />
          <span>
            Node em execucao: aplicado no{' '}
            <span className="text-amber-300">proximo node ({currentNodeId ?? 'pendente'})</span>.
            Para afetar a tentativa em voo, use Parar.
          </span>
        </div>
      )}

      {/* Input + acoes (composer ancorado embaixo, mesma estrutura do orquestrador:
          textarea + Stop quando em voo + Send). */}
      <div className="border-t border-zinc-800 bg-zinc-950/80 px-4 py-2 shrink-0">
        <div className="flex items-end gap-2 rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 focus-within:border-amber-500/50 transition-colors">
          <textarea
            ref={inputRef}
            value={text}
            onChange={handleInputChange}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
            disabled={readOnly || sending}
            rows={1}
            placeholder={
              readOnly ? 'Run encerrado (somente leitura).' : 'Mensagem...'
            }
            className="flex-1 resize-none bg-transparent text-[12px] text-zinc-100 placeholder:text-zinc-600 outline-none max-h-32 disabled:opacity-50"
            style={{ minHeight: '24px' }}
            data-testid="maestro-input"
          />
          {canPause && !readOnly && (
            <button
              type="button"
              onClick={onPause}
              title="Parar a tentativa em voo (vira interrupted + WIP commit)"
              className="flex h-8 items-center gap-1 rounded-lg border border-zinc-700 px-2 text-[11px] text-zinc-300 transition-colors hover:bg-zinc-800 shrink-0"
              data-testid="maestro-pause"
            >
              <Pause size={12} />
            </button>
          )}
          {!readOnly && (
            <button
              type="button"
              onClick={onAbort}
              title="Abortar o run (a branch fica viva por default)"
              className="flex h-8 items-center gap-1 rounded-lg border border-zinc-700 px-2 text-[11px] text-zinc-400 transition-colors hover:bg-red-500/10 hover:text-red-400 shrink-0"
              data-testid="maestro-abort"
            >
              <Square size={12} />
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleSend()}
            disabled={readOnly || sending || text.trim().length === 0}
            title="Enviar (Enter)"
            className="flex h-8 items-center gap-1 rounded-lg bg-amber-600 px-2.5 text-[11px] font-medium text-white transition-colors hover:bg-amber-500 disabled:opacity-30 disabled:cursor-not-allowed shrink-0"
            data-testid="maestro-send"
          >
            <Send size={14} />
          </button>
        </div>

        {/* req 7: rodape (abaixo do composer) igual ao do orquestrador: chip de
            PASTA do projeto a esquerda + indicador de MODELO a direita. */}
        <div className="flex items-center justify-between gap-3 mt-1.5 px-0.5">
          <div className="flex items-center gap-2 min-w-0">
            {projectPath ? (
              <span
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-blue-500/40 bg-blue-500/10 px-2 py-0.5 text-[10px] font-medium text-blue-300"
                title={projectPath}
                data-testid="maestro-folder-chip"
              >
                <FolderGit2 size={10} className="shrink-0" />
                <span className="truncate">{folderBasename(projectPath)}</span>
              </span>
            ) : (
              <span />
            )}
          </div>

          {orchestratorModelLabel ? (
            <span
              className="inline-flex items-center gap-1 text-[10px] font-medium text-zinc-400"
              title={`Orquestrador: ${orchestratorModel}`}
              data-testid="maestro-model-badge"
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
  );
}
