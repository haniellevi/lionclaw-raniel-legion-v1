import { useEffect, useMemo } from 'react';
import { Loader2, Pause } from 'lucide-react';
import { useAppStore } from '@/stores/app-store';
import { useChatStore } from '@/stores/chat-store';
import { useDynamicWorkflowStore } from '@/stores/dynamic-workflow-store';
import { useStreamTimer } from '@/components/chat/useStreamTimer';
import type { DynamicWorkflowRun, DynamicWorkflowRunStatus } from '@/types';

/**
 * BackgroundWorkflowIndicator (SPEC-010, S16).
 *
 * Irmao do `BackgroundPipeIndicator` (13.3.3/13.6), porem para o Dynamic Workflow
 * Pipe: chip compacto na linha do input do ChatPage, visivel quando a conversa
 * ATIVA tem um run de workflow chat-bound em andamento (4.3: o run vive dentro do
 * contexto da conversa). Segue EXATAMENTE o padrao visual do indicador de pipe:
 * `Loader2` girando enquanto roda, `Pause` + "aguardando voce" quando bloqueado
 * (gate/pergunta/budget), label `<nome> - <fase>/<node>`, elapsed `font-mono
 * tabular-nums` derivado de `startedAt` (useStreamTimer; sobrevive a navegacao),
 * badge `+N` quando ha mais de um run ativo, clique navega para a pagina do run.
 *
 * Escopo chat-bound: o indicador SO considera runs cuja `chatSessionId` e a sessao
 * de chat atual (AC-13). Runs criados pelo menu (chatSessionId null) nao aparecem
 * aqui - eles vivem so na pagina Workflows Dinamicos. Sem run ativo: retorna null
 * (chat identico ao atual, zero render extra), igual ao indicador de pipe.
 *
 * Dados: `dynamic-workflow-store` (lista de runs, hidratada por `loadRuns` e
 * mantida viva pelos eventos do runner) + `chat-store` (sessao atual). O renderer
 * e READ-ONLY sobre `startedAt`.
 */

/** Status nos quais um run ainda "esta vivo" para a conversa (nao-terminal). */
const ACTIVE_RUN_STATUSES: ReadonlySet<DynamicWorkflowRunStatus> = new Set<DynamicWorkflowRunStatus>([
  'running',
  'paused',
  'blocked',
  'interrupted',
  'delivered',
]);

/** Status que bloqueiam aguardando o humano (chip vira Pause + "aguardando voce"). */
const AWAITING_RUN_STATUSES: ReadonlySet<DynamicWorkflowRunStatus> = new Set<DynamicWorkflowRunStatus>([
  'blocked',
  'delivered',
]);

/** Epoch ms de um startedAt ISO, ou null se ausente/invalido (graceful). */
export function parseRunStartedAt(startedAt: string | null | undefined): number | null {
  if (!startedAt) return null;
  const ms = Date.parse(startedAt);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Filtra os runs chat-bound ATIVOS de uma sessao e ordena do mais recente pro
 * mais antigo (startedAt desc; runs sem startedAt vao pro fim). Funcao PURA,
 * exportada para teste direto e reuso pelo WorkflowChatStrip.
 */
export function selectChatBoundActiveRuns(
  runs: DynamicWorkflowRun[],
  sessionId: string | null,
): DynamicWorkflowRun[] {
  if (!sessionId) return [];
  const active = runs.filter(
    (r) => r.chatSessionId === sessionId && ACTIVE_RUN_STATUSES.has(r.status),
  );
  active.sort(
    (a, b) => (parseRunStartedAt(b.startedAt) ?? 0) - (parseRunStartedAt(a.startedAt) ?? 0),
  );
  return active;
}

/** Label do chip: "<nome> - <fase>/<node>" (node so quando util). */
export function workflowIndicatorLabel(run: DynamicWorkflowRun): string {
  // O nome do run nao e coluna propria; usamos a fase como rotulo principal
  // quando ha, caindo para o id curto do run. (O nome rico do workflow viria do
  // manifest, sem canal dedicado na barra; a fase/node ja identificam o run.)
  const base = run.currentPhaseId ?? run.id;
  if (run.currentPhaseId && run.currentNodeId) {
    return `${base}/${run.currentNodeId}`;
  }
  return base;
}

export function BackgroundWorkflowIndicator() {
  const runs = useDynamicWorkflowStore((s) => s.runs);
  const loadRuns = useDynamicWorkflowStore((s) => s.loadRuns);
  const openRun = useDynamicWorkflowStore((s) => s.openRun);
  const currentSessionId = useChatStore((s) => s.currentSessionId);
  const setPage = useAppStore((s) => s.setPage);

  // Hidratacao best-effort: a lista de runs pode comecar vazia apos reload. Uma
  // leitura unica (read-only) preenche o store para runs chat-bound persistidos
  // aparecerem sem depender de a pagina Workflows ter sido aberta.
  useEffect(() => {
    if (runs.length === 0) void loadRuns();
    // Intencional: roda so no mount. Eventos do runner mantem a lista viva depois.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeRuns = useMemo(
    () => selectChatBoundActiveRuns(runs, currentSessionId),
    [runs, currentSessionId],
  );
  const top: DynamicWorkflowRun | null = activeRuns[0] ?? null;

  // Elapsed derivado do startedAt persistido (nao captura o agora no mount), entao
  // navegar e voltar nao zera. Sem startedAt: timer inativo -> chip sem relogio.
  const startedAtMs = top ? parseRunStartedAt(top.startedAt) : null;
  const elapsed = useStreamTimer(top !== null && startedAtMs !== null, startedAtMs);

  // Sem run chat-bound ativo: chip some; chat identico ao atual.
  if (!top) return null;

  const awaiting = AWAITING_RUN_STATUSES.has(top.status);
  const label = workflowIndicatorLabel(top);
  const extraCount = activeRuns.length - 1;

  return (
    <button
      type="button"
      data-testid="background-workflow-indicator"
      onClick={() => {
        void openRun(top.id);
        setPage('dynamic-workflow');
      }}
      title={
        awaiting
          ? `O workflow aguarda voce. Clique para abrir o run.`
          : `Workflow em andamento nesta conversa. Clique para abrir o run.`
      }
      className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-400 hover:bg-amber-500/20 transition-colors min-w-0"
    >
      {awaiting ? (
        <Pause size={10} className="shrink-0" aria-hidden="true" />
      ) : (
        <Loader2 size={10} className="animate-spin shrink-0" aria-hidden="true" />
      )}
      <span className="truncate max-w-[200px]">
        {label}
        {awaiting ? ' - aguardando voce' : ''}
      </span>
      {elapsed ? <span className="font-mono tabular-nums shrink-0">{elapsed}</span> : null}
      {extraCount > 0 ? (
        <span
          className="shrink-0 rounded-full bg-amber-500/20 px-1 leading-none"
          title={`Mais ${extraCount} workflow(s) ativo(s) nesta conversa`}
        >
          +{extraCount}
        </span>
      ) : null}
    </button>
  );
}
