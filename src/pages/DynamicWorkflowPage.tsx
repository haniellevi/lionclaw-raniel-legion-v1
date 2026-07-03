/**
 * src/pages/DynamicWorkflowPage.tsx
 *
 * Pagina "Workflows Dinamicos" (SPEC 2.8 / 13.1). S07 e o SHELL navegavel:
 * lista de runs (vazia funciona via IPC read-only da S01) + slot do detalhe
 * (DynamicWorkflowRunView chega na S10) + modal de criacao (preview obrigatorio,
 * SPEC 13.2 / AC-12, parte UI). O motor (start/intervene reais) chega nas ondas
 * 2-4; aqui as acoes delegam para o store, que delega para o preload.
 *
 * Listener do broadcast `dynamic-workflow:stream` registrado no mount via
 * `store.init()` e limpo no unmount (convencao IPC: listener do renderer sempre
 * retorna cleanup). A pagina e o ponto de montagem do shell; quando o cockpit
 * do chat entrar (S16), o mesmo store alimenta os dois.
 */
import { useEffect, useState } from 'react';
import { Plus, Loader2, AlertCircle, AlertTriangle, Workflow, Trash2 } from 'lucide-react';
import { useDynamicWorkflowStore } from '@/stores/dynamic-workflow-store';
import { DynamicWorkflowRunCard } from '@/components/dynamic-workflow/DynamicWorkflowRunCard';
import { DynamicWorkflowBuildCard } from '@/components/dynamic-workflow/DynamicWorkflowBuildCard';
import { NewDynamicWorkflowModal } from '@/components/dynamic-workflow/NewDynamicWorkflowModal';
import { DynamicWorkflowRunView } from '@/components/dynamic-workflow/DynamicWorkflowRunView';

export function DynamicWorkflowPage() {
  const runs = useDynamicWorkflowStore((s) => s.runs);
  const isLoading = useDynamicWorkflowStore((s) => s.isLoading);
  const error = useDynamicWorkflowStore((s) => s.error);
  const selectedRunId = useDynamicWorkflowStore((s) => s.selectedRunId);
  const loadRuns = useDynamicWorkflowStore((s) => s.loadRuns);
  const openRun = useDynamicWorkflowStore((s) => s.openRun);
  const pause = useDynamicWorkflowStore((s) => s.pause);
  const resume = useDynamicWorkflowStore((s) => s.resume);
  const abort = useDynamicWorkflowStore((s) => s.abort);
  // SM-37: reabrir run abortado (REGRA MAXIMA - recuperabilidade).
  const reopenRun = useDynamicWorkflowStore((s) => s.reopenRun);
  const deleteWorkflow = useDynamicWorkflowStore((s) => s.deleteWorkflow);
  // SM-12: builds em curso (cards "criando workflow..." nao-bloqueantes).
  const pendingBuilds = useDynamicWorkflowStore((s) => s.pendingBuilds);
  const dismissPendingBuild = useDynamicWorkflowStore((s) => s.dismissPendingBuild);
  const init = useDynamicWorkflowStore((s) => s.init);
  // getUIStatus le os Sets transientes; subscrever os Sets faz a lista
  // re-renderizar quando o stream muda streaming/awaiting de um run.
  const streamingRunIds = useDynamicWorkflowStore((s) => s.streamingRunIds);
  const awaitingUserRunIds = useDynamicWorkflowStore((s) => s.awaitingUserRunIds);

  const [showModal, setShowModal] = useState(false);
  // P0-RECOVERY (REGRA MAXIMA): a UNICA acao destrutiva exige confirmacao explicita.
  // `deleteTarget` = runId aguardando confirmacao; `deleting` evita duplo clique.
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Carrega a lista no mount (IPC read-only da S01: lista vazia num DB novo).
  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  // Registra o listener do stream uma vez; limpa no unmount.
  useEffect(() => {
    const cleanup = init();
    return cleanup;
  }, [init]);

  const getUIStatus = useDynamicWorkflowStore((s) => s.getUIStatus);
  // streamingRunIds/awaitingUserRunIds entram como deps implicitas via subscribe
  // acima; referenciados aqui para deixar o vinculo explicito ao linter.
  void streamingRunIds;
  void awaitingUserRunIds;

  // Detalhe do run aberto (SPEC 13.3): a visao de execucao completa (pipezinho,
  // rounds, stream por agente, abas, gate modal, metricas) montada por
  // DynamicWorkflowRunView, dirigida por manifest/nodes (nunca PhaseDefinition).
  if (selectedRunId) {
    return <DynamicWorkflowRunView runId={selectedRunId} />;
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex-1 overflow-y-auto p-6">
        {/* Header */}
        <div className="mb-6 flex items-center justify-between">
          <div>
            <h1 className="text-xl font-bold text-zinc-100">Workflows Dinamicos</h1>
            <p className="mt-0.5 text-xs text-zinc-500">
              Workflows sandboxados que coordenam subagents por manifest.
            </p>
          </div>
          <button
            onClick={() => setShowModal(true)}
            className="flex items-center gap-2 rounded-lg bg-amber-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-amber-500"
          >
            <Plus size={16} />
            Novo Workflow
          </button>
        </div>

        {/* Aviso: funcionalidade experimental */}
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5">
          <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-400" />
          <p className="text-xs text-amber-200/90">
            Funcionalidade em <span className="font-semibold">Beta experimental</span>. Use com
            cuidado: cada workflow coordena varios subagents e pode consumir muitos tokens.
          </p>
        </div>

        {/* Erro */}
        {error && (
          <div className="mb-4 flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5">
            <AlertCircle size={14} className="mt-0.5 shrink-0 text-red-400" />
            <p className="text-xs text-red-300">{error}</p>
          </div>
        )}

        {/* Lista */}
        {isLoading ? (
          <div className="flex items-center justify-center py-24">
            <Loader2 size={24} className="animate-spin text-zinc-500" />
          </div>
        ) : runs.length === 0 && pendingBuilds.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-24 text-center text-zinc-500">
            <Workflow size={28} className="mb-2 text-zinc-600" />
            <p className="text-sm text-zinc-400">
              Nenhum workflow ainda. Crie um novo workflow para comecar.
            </p>
          </div>
        ) : (
          <div className="grid max-w-3xl grid-cols-1 gap-3">
            {/* SM-12: cards de build em curso (gerar-e-iniciar nao-bloqueante)
                aparecem NO TOPO, com cronometro; somem quando o run real entra. */}
            {pendingBuilds.map((build) => (
              <DynamicWorkflowBuildCard
                key={build.id}
                build={build}
                onDismiss={dismissPendingBuild}
                onRetry={(b) => {
                  dismissPendingBuild(b.id);
                  setShowModal(true);
                }}
              />
            ))}
            {runs.map((run) => (
              <DynamicWorkflowRunCard
                key={run.id}
                run={run}
                uiStatus={getUIStatus(run.id)}
                onOpen={(id) => void openRun(id)}
                onPause={(id) => void pause(id)}
                onResume={(id) => void resume(id)}
                onAbort={(id) => void abort(id)}
                onReopen={(id) => void reopenRun(id)}
                onArtifacts={(id) => void openRun(id)}
                onDelete={(id) => setDeleteTarget(id)}
              />
            ))}
          </div>
        )}
      </div>

      {showModal && (
        <NewDynamicWorkflowModal
          onClose={() => setShowModal(false)}
          onCreated={async (runId) => {
            setShowModal(false);
            await openRun(runId);
          }}
        />
      )}

      {/* P0-RECOVERY (REGRA MAXIMA): confirmacao da UNICA acao destrutiva. Deletar
          apaga o run e TUDO dele (plano/sprints/codigo/chat) de forma irreversivel -
          diferente de Abortar, que so PARA e PRESERVA. Por isso pede confirmacao
          explicita aqui, e nao ha nenhum outro caminho que apague dados. */}
      {deleteTarget && (
        <DeleteWorkflowConfirm
          runId={deleteTarget}
          deleting={deleting}
          onCancel={() => {
            if (deleting) return;
            setDeleteTarget(null);
          }}
          onConfirm={async () => {
            if (deleting) return;
            setDeleting(true);
            const result = await deleteWorkflow(deleteTarget);
            setDeleting(false);
            // Em erro o store ja setou `error` (banner no topo); mantemos o modal
            // aberto para o usuario ver/repetir. Em sucesso, fecha.
            if (!('error' in result)) setDeleteTarget(null);
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// P0-RECOVERY: dialogo de confirmacao de "Deletar workflow". Inline na pagina
// (containment: dominio dynamic-workflow). Design system: overlay zinc-950,
// acento vermelho na acao destrutiva, sem em-dash.
// ---------------------------------------------------------------------------

function DeleteWorkflowConfirm({
  runId,
  deleting,
  onCancel,
  onConfirm,
}: {
  runId: string;
  deleting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onCancel}
      data-testid="dwf-delete-confirm"
    >
      <div
        className="w-full max-w-md rounded-xl border border-zinc-700 bg-zinc-900 p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div className="mt-0.5 rounded-lg bg-red-500/10 p-2">
            <Trash2 size={18} className="text-red-400" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-zinc-100">Deletar workflow</h2>
            <p className="mt-1 text-xs text-zinc-400">
              Isto apaga o run{' '}
              <span className="font-mono text-zinc-300">{runId.slice(0, 8)}</span> e
              TODO o conteudo dele (plano, sprints, codigo gerado, chat e historico).
              A acao e irreversivel e nao pode ser desfeita.
            </p>
            <p className="mt-2 text-xs text-zinc-500">
              Para apenas parar a execucao sem perder nada, use Abortar.
            </p>
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={deleting}
            className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 transition-colors hover:bg-zinc-800 disabled:opacity-40"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={deleting}
            data-testid="dwf-delete-confirm-button"
            className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-300 transition-colors hover:bg-red-500/20 disabled:opacity-40"
          >
            {deleting && <Loader2 size={12} className="animate-spin" />}
            {deleting ? 'Deletando...' : 'Deletar workflow'}
          </button>
        </div>
      </div>
    </div>
  );
}
