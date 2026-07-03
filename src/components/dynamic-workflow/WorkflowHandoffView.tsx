/**
 * src/components/dynamic-workflow/WorkflowHandoffView.tsx
 *
 * Tela de FECHAMENTO do run (fase delivered/completed) - HANDOFF para o
 * ORQUESTRADOR (substitui o embed inline rejeitado).
 *
 * Por que HANDOFF (e nao embed inline): a tentativa anterior EMBUTIA o chat do
 * orquestrador AQUI reusando o store GLOBAL de chat (useChatStore). Isso POLUIA
 * a conversa principal do usuario: startNewSession
 * reusa a sessao desktop ativa e a mensagem-semente caia nela. O dono REJEITOU
 * misturar/embutir o orquestrador. A abordagem correta e um HANDOFF: o run mostra
 * o resumo de "como rodar" (read-only) e um botao que FINALIZA o run (preservado,
 * nao deleta) e PASSA o contexto para o ORQUESTRADOR, navegando o usuario pra
 * pagina de Chat. O orquestrador so RECEBE a mensagem; as regras dele continuam
 * dele (sem tocar orchestrator.ts / electron/main).
 *
 * SEAM CENTRAL (rev8): o botao agora e o <HandoffButton> compartilhado (label
 * unificado "Continuar no orquestrador"). Ele delega ao seam central
 * (handoff-to-orchestrator): ensure-session, vincula o projeto, indexa o grafo,
 * navega pro Chat e enfileira o prompt de handoff. O finalizeWorkflow do run roda
 * PRIMEIRO via beforeHandoff (REGRA MAXIMA: erro no finalize aborta sem navegar).
 * Esta view so monta o request (projectPath = run.projectPath persistente, branch =
 * run.baseBranch, workflowSummary do walkthrough do closer).
 *
 * REGRA MAXIMA: "Encerrar" finaliza o run (delivered -> completed, PRESERVADO) -
 * NAO deleta. O run continua na lista e recuperavel. So o "Deletar workflow"
 * separado (DynamicWorkflowPage) apaga.
 *
 * Design system (13.6): superficies zinc, brand amber, mono nos metadados, icones
 * lucide.
 */
import { LayoutPanelLeft, LifeBuoy, Loader2, Lock } from 'lucide-react';
import { CloserChatView } from './CloserChatView';
import { WorkflowDeliveryMetrics } from './WorkflowDeliveryMetrics';
import { HandoffButton } from '@/components/common/HandoffButton';
import type { CloserThreadMessage } from '@/stores/dynamic-workflow-store';
import type { DynamicWorkflowNode, DynamicWorkflowNodeRun } from '@/types';

export interface WorkflowHandoffViewProps {
  runId: string;
  /** Nome do run/projeto (citado no request do handoff). */
  projectName: string;
  /** Status do run (delivered = fechamento ativo; completed = encerrado/preservado). */
  status: string;
  /**
   * Pasta REAL e PERSISTENTE do projeto (= definition.projectPath via run.projectPath).
   * Path que o orquestrador deve trabalhar. null = sem escopo resolvido. NUNCA
   * worktreePath/inputJson (efemero).
   */
  projectPath: string | null;
  /** Branch da entrega (run.baseBranch, persistente/ja mergeada). NUNCA worktreeBranch. */
  branch: string | null;
  /** Thread do closer (walkthrough da entrega): conteudo do resumo "como rodar". */
  closerThread: CloserThreadMessage[];
  /** True enquanto o closer ainda produz o walkthrough (spinner do resumo). */
  closerBusy?: boolean;
  /** node_runs do run: alimentam o painel de metricas (tempo/tokens/custo por sprint). */
  nodeRuns: DynamicWorkflowNodeRun[];
  /** nodes do run: mapeiam nodeId -> sprintId para a agregacao por sprint. */
  nodes: DynamicWorkflowNode[];
  /** Custo total do run (DB). */
  totalCostUsd?: number | null;
  /** Abre a tela ANTERIOR (detalhe do run: nodes/stream/custo/timeline). Opcional. */
  onViewDetails?: () => void;
  /** Encerra o workflow (delivered -> completed, PRESERVADO). Human-only, NAO deleta. */
  onFinalize: () => Promise<{ ok: true } | { error: string }>;
}

/**
 * Extrai um resumo curto do walkthrough do closer para o prompt de handoff. Pega
 * a ULTIMA fala do closer (a mais recente apresentacao/walkthrough da entrega) e
 * trunca para nao estourar o prompt. Sem fala do closer -> string vazia (o prompt
 * cai num texto neutro). PURA, exportada para teste.
 */
export function summarizeCloserWalkthrough(
  thread: CloserThreadMessage[],
  maxChars = 1200,
): string {
  let last = '';
  for (const m of thread) {
    if (m.role === 'closer' && m.content.trim().length > 0) last = m.content.trim();
  }
  if (last.length <= maxChars) return last;
  return `${last.slice(0, maxChars).trimEnd()}...`;
}

export function WorkflowHandoffView({
  runId,
  projectName,
  status,
  projectPath,
  branch,
  closerThread,
  closerBusy = false,
  nodeRuns,
  nodes,
  totalCostUsd,
  onViewDetails,
  onFinalize,
}: WorkflowHandoffViewProps) {
  const isCompleted = status === 'completed';

  // Resumo da entrega (walkthrough do closer) -> workflowSummary do request. O
  // prompt em si e montado pelo seam central (handoff-to-orchestrator); aqui so
  // montamos o request. branch = run.baseBranch (persistente), NUNCA worktreeBranch.
  const workflowSummary = summarizeCloserWalkthrough(closerThread);

  return (
    <div className="flex h-full flex-col overflow-hidden" data-testid="workflow-handoff-view">
      {/* Header da fase de fechamento: titulo + Encerrar e abrir no orquestrador. */}
      <div className="flex items-center gap-2 border-b border-zinc-800 bg-zinc-950/60 px-4 py-2 shrink-0">
        <LifeBuoy size={14} className="text-amber-400 shrink-0" />
        <span className="text-[12px] font-semibold text-zinc-200">
          {isCompleted ? 'Workflow encerrado' : 'Entrega pronta'}
        </span>
        {closerBusy && <Loader2 size={12} className="animate-spin text-amber-400" />}
        <div className="ml-auto flex items-center gap-2">
          {onViewDetails && (
            <button
              type="button"
              onClick={onViewDetails}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 px-3 py-1 text-[11px] font-medium text-zinc-300 transition-colors hover:bg-zinc-800"
              data-testid="handoff-view-details"
              title="Ver a tela anterior: nodes, stream, custo e timeline do run"
            >
              <LayoutPanelLeft size={12} />
              Ver detalhes do run
            </button>
          )}
          {isCompleted ? (
            <span
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 px-3 py-1 text-[11px] font-medium text-zinc-400"
              data-testid="handoff-locked"
            >
              <Lock size={12} />
              Encerrado (preservado)
            </span>
          ) : (
            <HandoffButton
              request={{
                source: 'workflow',
                projectId: runId,
                projectName,
                projectPath,
                branch,
                workflowSummary,
              }}
              beforeHandoff={onFinalize}
              data-testid="handoff-to-orchestrator"
            />
          )}
        </div>
      </div>

      <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
        {/* Painel de METRICAS da entrega: tempo/tokens/custo no total e por sprint.
            Sempre presente (deriva de node_runs), entao a tela final nunca fica
            vazia mesmo quando o closer falha. Scroll proprio quando ha muitas
            sprints; cede o resto pro walkthrough abaixo. */}
        <div className="max-h-[55%] shrink-0 overflow-y-auto border-b border-zinc-800">
          <WorkflowDeliveryMetrics nodeRuns={nodeRuns} nodes={nodes} totalCostUsd={totalCostUsd} />
        </div>

        {/* Resumo "como rodar" / walkthrough da entrega: o CloserChatView read-only
            renderiza a thread do closer (a apresentacao da entrega). status
            'completed' deixa-o somente leitura (sem input). O dono quer VER esse
            resumo aqui no fechamento (req B.1); o handoff e o passo seguinte. */}
        <div className="flex flex-1 min-h-0 overflow-hidden" data-testid="handoff-summary">
          <CloserChatView
            runId={runId}
            thread={closerThread}
            status="completed"
            isBusy={closerBusy}
            onSend={async () => ({ ok: true as const })}
            onFinalize={onFinalize}
          />
        </div>
      </div>
    </div>
  );
}
