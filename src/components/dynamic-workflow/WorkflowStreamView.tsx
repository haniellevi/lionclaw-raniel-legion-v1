/**
 * src/components/dynamic-workflow/WorkflowStreamView.tsx
 *
 * Stream do run por agente + painel de grupo paralelo (SPEC 13.5 / AC-8 visual).
 * COPIA do padrao de `PipelineStreamView` (texto do agente em mono, blocos de
 * tool call com header) e do layout multi-agente da fase 2 do security
 * (`AuditMultiPanelView`: cards por agente lado a lado, status individual), sem
 * editar nenhum dos originais.
 *
 * Modelo de dados: o estado de stream por NODE (`WorkflowNodeStreamState`) e
 * alimentado pelo broadcast `dynamic-workflow:stream` com `kind: 'node'`
 * (acumulado no store da S10 e passado por prop). Quando ha um grupo paralelo
 * ativo (varios nodes `running` na mesma fase, ex: validadores), o componente
 * mostra os cards lado a lado com status individual por node (AC-8). Caso
 * contrario, mostra o stream do node ativo unico.
 *
 * Honestidade semantica (SPEC 13.3.4): isto NAO e conversa viva com um node; e
 * a visualizacao do output que o node esta emitindo. A interacao humana e via
 * composer de intervencoes (S14) e gates.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, CheckCircle2, XCircle, Wrench, Clock } from 'lucide-react';
import type { DynamicWorkflowNodeStatus } from '@/types';

// ---------------------------------------------------------------------------
// Estado de stream por node (acumulado no store a partir dos chunks).
// ---------------------------------------------------------------------------

export interface WorkflowNodeStreamToolCall {
  toolName: string;
  /** Resumo curto do argumento, quando o chunk trouxe content. */
  detail?: string;
}

export interface WorkflowNodeStreamState {
  nodeId: string;
  /** Rotulo amigavel (agentId ou nodeId). */
  label: string;
  status: DynamicWorkflowNodeStatus;
  /** Texto acumulado dos chunks `type: 'text'`. */
  text: string;
  /** Tool calls acumuladas dos chunks `type: 'tool_call'`. */
  toolCalls: WorkflowNodeStreamToolCall[];
  /** True enquanto o node esta emitindo (status running e sem done). */
  isStreaming: boolean;
}

// ---------------------------------------------------------------------------
// Status individual (espelha cores do AuditMultiPanelView/SPEC 13.6).
// ---------------------------------------------------------------------------

function NodeStatusBadge({
  status,
  isStreaming,
}: {
  status: DynamicWorkflowNodeStatus;
  isStreaming: boolean;
}) {
  if (isStreaming || status === 'running') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-amber-400">
        <Loader2 size={11} className="animate-spin" />
        rodando
      </span>
    );
  }
  if (status === 'completed') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-green-400">
        <CheckCircle2 size={11} />
        ok
      </span>
    );
  }
  if (status === 'failed' || status === 'blocked' || status === 'cancelled') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-red-400">
        <XCircle size={11} />
        {status === 'blocked' ? 'bloqueado' : 'falhou'}
      </span>
    );
  }
  if (status === 'interrupted') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-amber-300">
        <Clock size={11} />
        interrompido
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-[10px] text-zinc-500">pendente</span>
  );
}

// ---------------------------------------------------------------------------
// Conteudo de um stream (texto + tools), reusado pelos cards e pelo painel unico.
// ---------------------------------------------------------------------------

function StreamBody({ node }: { node: WorkflowNodeStreamState }) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const [debounced, setDebounced] = useState(node.text);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(node.text), 80);
    return () => clearTimeout(t);
  }, [node.text]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
  }, [debounced]);

  const hasContent = debounced.length > 0 || node.toolCalls.length > 0;

  return (
    <div className="flex-1 overflow-y-auto px-3 py-2 min-h-0">
      {node.toolCalls.length > 0 && (
        <div className="mb-2 flex flex-col gap-0.5">
          {node.toolCalls.map((tc, i) => (
            <div
              key={`${tc.toolName}-${i}`}
              className="flex items-center gap-1.5 text-[11px] text-zinc-400"
            >
              <Wrench size={10} className="text-zinc-500 shrink-0" />
              <span className="font-mono text-zinc-300">{tc.toolName}</span>
              {tc.detail && (
                <span className="font-mono text-zinc-600 truncate">{tc.detail}</span>
              )}
            </div>
          ))}
        </div>
      )}
      {debounced.length > 0 && (
        <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-zinc-300">
          {debounced}
        </pre>
      )}
      {!hasContent && (
        <p className="text-[11px] text-zinc-600 italic">
          {node.isStreaming ? 'aguardando output...' : 'sem output capturado'}
        </p>
      )}
      <div ref={bottomRef} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Card de um node no painel paralelo (AC-8: N validadores lado a lado).
// ---------------------------------------------------------------------------

function NodeStreamCard({ node }: { node: WorkflowNodeStreamState }) {
  return (
    <div className="flex flex-col rounded-lg border border-zinc-800 bg-zinc-900/40 min-h-0 h-full overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-800 px-3 py-1.5 shrink-0">
        {/* SM-15: nome do agente na fonte de escrita (sans), nao mono. */}
        <span className="truncate text-[11px] text-zinc-300">{node.label}</span>
        <NodeStatusBadge status={node.status} isStreaming={node.isStreaming} />
      </div>
      <StreamBody node={node} />
    </div>
  );
}

// ---------------------------------------------------------------------------

export interface WorkflowStreamViewProps {
  /** Estado de stream por node (ordem = ordem de exibicao). */
  nodes: WorkflowNodeStreamState[];
  /**
   * nodeIds que formam o grupo paralelo ATIVO (ex: validadores rodando lado a
   * lado). Quando 2+ desses nodes estao presentes em `nodes`, o painel renderiza
   * os cards lado a lado (AC-8). Vazio = painel de node unico.
   */
  parallelGroupNodeIds?: string[];
  /**
   * Inc1: nodeIds com status `running` (node_runs) que ainda NAO emitiram stream
   * (sem entrada em `nodes`). Quando nao ha nenhum stream acumulado mas ha um node
   * de pe, mostramos um placeholder ATIVO ("aguardando o agente <id>...") com
   * spinner, em vez do texto morto "Sem stream ativo".
   */
  pendingNodeIds?: string[];
}

// ---------------------------------------------------------------------------
// Inc1: placeholder ATIVO de node sem stream. O agente esta de pe (status
// running em node_runs) mas ainda nao emitiu nenhum chunk; em vez do estado
// vazio morto, mostramos um spinner + "aguardando o agente <id>...".
// ---------------------------------------------------------------------------

function PendingNodePlaceholder({ nodeId }: { nodeId: string | null }) {
  return (
    <div
      className="flex flex-1 flex-col items-center justify-center gap-2 text-[11px] text-zinc-500"
      data-testid="stream-pending-placeholder"
    >
      <Loader2 size={18} className="animate-spin text-amber-400" />
      <span>
        {nodeId ? (
          <>
            aguardando o agente{' '}
            <span className="font-mono text-zinc-300">{nodeId}</span>...
          </>
        ) : (
          'aguardando o agente...'
        )}
      </span>
      <span className="text-[10px] text-zinc-600">
        O output aparece aqui assim que o node comecar a emitir.
      </span>
    </div>
  );
}

/**
 * Decide o layout: painel paralelo (grade de cards) quando ha 2+ nodes do grupo
 * paralelo ativos; senao, o stream do node ativo unico (ultimo streaming, ou o
 * ultimo da lista). Funcao pura exportada para teste.
 */
export function selectStreamLayout(
  nodes: WorkflowNodeStreamState[],
  parallelGroupNodeIds: string[],
): { mode: 'parallel'; nodes: WorkflowNodeStreamState[] } | { mode: 'single'; node: WorkflowNodeStreamState | null } {
  const groupSet = new Set(parallelGroupNodeIds);
  const groupNodes = nodes.filter((n) => groupSet.has(n.nodeId));
  if (groupNodes.length >= 2) {
    return { mode: 'parallel', nodes: groupNodes };
  }
  const streaming = nodes.filter((n) => n.isStreaming);
  const active = streaming.length > 0 ? streaming[streaming.length - 1] : nodes[nodes.length - 1] ?? null;
  return { mode: 'single', node: active };
}

export function WorkflowStreamView({
  nodes,
  parallelGroupNodeIds = [],
  pendingNodeIds = [],
}: WorkflowStreamViewProps) {
  const layout = useMemo(
    () => selectStreamLayout(nodes, parallelGroupNodeIds),
    [nodes, parallelGroupNodeIds],
  );

  if (layout.mode === 'single' && layout.node === null) {
    // Inc1: ha um node RUNNING sem stream ainda -> placeholder ativo (spinner +
    // "aguardando o agente <id>...") em vez do texto morto. Sem node de pe e sem
    // stream = estado vazio honesto (run nao comecou / ja terminou).
    if (pendingNodeIds.length > 0) {
      return <PendingNodePlaceholder nodeId={pendingNodeIds[0] ?? null} />;
    }
    return (
      <div className="flex flex-1 items-center justify-center text-[11px] text-zinc-600">
        Sem stream ativo. O output dos nodes aparece aqui durante a execucao.
      </div>
    );
  }

  if (layout.mode === 'parallel') {
    // Grade de cards lado a lado (AC-8). Colunas ate 3; depois quebra.
    const cols = Math.min(layout.nodes.length, 3);
    return (
      <div className="flex flex-1 flex-col min-h-0 p-2">
        <div className="mb-1.5 flex items-center gap-1.5 px-1 shrink-0">
          <span className="text-[9px] uppercase tracking-wider text-zinc-600 font-medium">
            Grupo paralelo
          </span>
          <span className="text-[10px] text-zinc-500">
            {layout.nodes.length} agentes
          </span>
        </div>
        <div
          className="grid flex-1 gap-2 min-h-0"
          style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
        >
          {layout.nodes.map((node) => (
            <NodeStreamCard key={node.nodeId} node={node} />
          ))}
        </div>
      </div>
    );
  }

  // Painel de node unico. O caso node === null ja retornou cedo acima (guard de
  // estado vazio); o early-return abaixo so refina o tipo para o compilador.
  const node = layout.node;
  if (node === null) return null;
  return (
    <div className="flex flex-1 flex-col min-h-0">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-800 px-3 py-1.5 shrink-0">
        {/* SM-15: nome do agente na fonte de escrita (sans), nao mono. */}
        <span className="truncate text-[11px] text-zinc-300">{node.label}</span>
        <NodeStatusBadge status={node.status} isStreaming={node.isStreaming} />
      </div>
      <StreamBody node={node} />
    </div>
  );
}
