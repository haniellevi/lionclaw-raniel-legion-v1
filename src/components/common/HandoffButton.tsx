/**
 * src/components/common/HandoffButton.tsx
 *
 * CTA AMBAR compartilhado "Continuar no orquestrador". UM componente para os 5
 * pipes classicos + dynamic-workflow (e futuros). Montado no CARD da listagem de
 * pipelines (PipelineProjectCard, so em `done`) e no card/fim-de-run do workflow.
 *
 * Ao clicar:
 *  - e.stopPropagation() para nao disparar o onSelect do card (PipelineProjectCard.tsx:305).
 *  - SETA disabled/loading de forma SINCRONA (antes do 1o await) -> fecha a janela
 *    de double-click sem store/maquina (edge 11). Clique enquanto loading e no-op.
 *  - chama handoffToOrchestrator(request, beforeHandoff). A navegacao tira o CTA de
 *    cena logo em seguida; em erro, reabilita e mostra a mensagem inline (PT-BR).
 *
 * Estilo AMBAR reusado do handoff do workflow (WorkflowHandoffView.tsx:172-187);
 * NUNCA azul/cor nova. Sem default export.
 *
 * Ver SPEC spec-handoff-orchestrator.md (rev8) secao 6 (CTA no CARD) e edge 11.
 */

import { useState } from 'react';
import { Loader2, Send } from 'lucide-react';
import {
  handoffToOrchestrator,
  type HandoffRequest,
  type HandoffDeps,
} from '../../lib/handoff-to-orchestrator';
import { useChatStore } from '../../stores/chat-store';
import { useRepoGraphStore } from '../../stores/repo-graph-store';
import { useAppStore } from '../../stores/app-store';

interface HandoffButtonProps {
  request: HandoffRequest;
  /** workflow: finalizeWorkflow; roda PRIMEIRO (beforeHandoff). */
  beforeHandoff?: () => Promise<{ ok: true } | { error: string }>;
  /** default "Continuar no orquestrador". */
  labelIdle?: string;
  'data-testid'?: string;
}

const DEFAULT_LABEL = 'Continuar no orquestrador';
const TOOLTIP = 'Garante a conversa, vincula o projeto e abre o chat com o Lion';

export function HandoffButton({
  request,
  beforeHandoff,
  labelIdle,
  'data-testid': dataTestId,
}: HandoffButtonProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const label = labelIdle ?? DEFAULT_LABEL;

  const onClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    // NAO disparar o onClick do card (onSelect).
    e.stopPropagation();
    // Clique enquanto loading e no-op (botao ja disabled, mas guarda por seguranca).
    if (loading) return;
    // SETA loading SINCRONO antes do 1o await -> fecha a janela de double-click.
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        // Deps reais com os stores ESTATICOS (mesma instancia do app) - NUNCA via
        // import dinamico, que duplicava instancias e quebrava setPage/setPendingChat.
        const deps: HandoffDeps = {
          ensureSession: (preferredSessionId) =>
            window.lionclaw.chat.ensureSession(preferredSessionId),
          selectSession: (sessionId) => useChatStore.getState().selectSession(sessionId),
          addRepository: (path) => useRepoGraphStore.getState().addRepository(path),
          attachSession: (sessionId, repoId) =>
            useRepoGraphStore.getState().attachSession(sessionId, repoId),
          build: (repoId, sessionId) => useRepoGraphStore.getState().build(repoId, sessionId),
          update: (repoId, sessionId) => useRepoGraphStore.getState().update(repoId, sessionId),
          setPendingChat: (message, agentId, handoff) =>
            useAppStore.getState().setPendingChat(message, agentId, handoff),
          setPage: (page) => useAppStore.getState().setPage(page),
          currentSessionId: () => useChatStore.getState().currentSessionId,
        };
        const result = await handoffToOrchestrator(request, beforeHandoff, deps);
        if ('error' in result) {
          setError(result.error);
          setLoading(false);
          return;
        }
        // Sucesso: a navegacao tira o CTA de cena; nao mexer no estado.
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    })();
  };

  return (
    <div className="flex flex-col gap-1">
      <button
        type="button"
        onClick={onClick}
        disabled={loading}
        title={TOOLTIP}
        className="flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1 text-[11px] font-medium text-amber-300 transition-colors hover:bg-amber-500/15 disabled:opacity-40"
        data-testid={dataTestId}
      >
        {loading ? (
          <Loader2 size={12} className="animate-spin" />
        ) : (
          <Send size={12} />
        )}
        {label}
      </button>
      {error && (
        <span className="text-[10px] text-red-300" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
