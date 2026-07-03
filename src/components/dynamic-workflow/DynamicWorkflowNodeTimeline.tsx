/**
 * src/components/dynamic-workflow/DynamicWorkflowNodeTimeline.tsx
 *
 * Timeline de nodes por fase (SPEC 13.3): cards de node agrupados por fase com
 * status, tentativas, acesso (read-only/workspace-write), writeSet (nodes que
 * escrevem) e MCPs/tools liberados por node. Fidelidade visual (SPEC 13.6):
 * cards `bg-zinc-900` borda `border-zinc-700`, status por familia de cor, mono
 * para identificadores, icones lucide.
 *
 * Fonte de dados: nodes ESTATICOS da definition (`DynamicWorkflowNode`, com os
 * grants do manifest nas colunas *_json) + execucao real (`DynamicWorkflowNodeRun`
 * por nodeId+attempt). A timeline deriva status/attempts dos node_runs (SPEC
 * 13.7.6: nunca heuristica de nome) e mostra os grants do node estatico.
 */
import { useMemo } from 'react';
import {
  Check,
  X,
  Loader2,
  Minus,
  Clock,
  Pencil,
  Eye,
  Wrench,
  Server,
  RotateCcw,
} from 'lucide-react';
import type {
  DynamicWorkflowManifest,
  DynamicWorkflowNode,
  DynamicWorkflowNodeRun,
  DynamicWorkflowNodeStatus,
} from '@/types';
import { parseRoundIndex } from './WorkflowProgressBar';

// ---------------------------------------------------------------------------
// Parsing tolerante das colunas *_json (raw JSON string -> array de string).
// ---------------------------------------------------------------------------

function parseStringArray(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const v: unknown = JSON.parse(json);
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
    return [];
  } catch {
    return [];
  }
}

/** Status agregado + numero de tentativas de um node, derivado dos node_runs. */
export interface NodeRunSummary {
  status: DynamicWorkflowNodeStatus | 'pending';
  attempts: number;
  costUsd: number;
}

export function summarizeNodeRuns(
  nodeId: string,
  nodeRuns: DynamicWorkflowNodeRun[],
): NodeRunSummary {
  const runs = nodeRuns.filter((nr) => nr.nodeId === nodeId);
  if (runs.length === 0) return { status: 'pending', attempts: 0, costUsd: 0 };
  // Ultima attempt define o status exibido; o numero de attempts e o maior+1
  // observado (cada attempt e uma linha). costUsd soma todas as attempts.
  let latest = runs[0];
  let maxAttempt = runs[0].attempt;
  let costUsd = 0;
  for (const nr of runs) {
    if (nr.attempt >= latest.attempt) latest = nr;
    if (nr.attempt > maxAttempt) maxAttempt = nr.attempt;
    costUsd += nr.costUsd;
  }
  return { status: latest.status, attempts: maxAttempt + 1, costUsd };
}

// ---------------------------------------------------------------------------
// Apresentacao
// ---------------------------------------------------------------------------

function StatusIcon({ status }: { status: NodeRunSummary['status'] }) {
  switch (status) {
    case 'completed':
      return <Check size={12} strokeWidth={3} className="text-green-400" />;
    case 'running':
      return <Loader2 size={12} className="text-amber-400 animate-spin" />;
    case 'failed':
    case 'blocked':
      return <X size={12} strokeWidth={3} className="text-red-400" />;
    case 'interrupted':
      return <Clock size={12} className="text-amber-300" />;
    case 'skipped':
    case 'cancelled':
      return <Minus size={12} className="text-zinc-500" />;
    default:
      return (
        <span
          className="inline-block w-2.5 h-2.5 rounded-full"
          style={{ border: '1.5px dashed #52525b' }}
        />
      );
  }
}

function statusLabel(status: NodeRunSummary['status']): string {
  switch (status) {
    case 'completed':
      return 'concluido';
    case 'running':
      return 'rodando';
    case 'failed':
      return 'falhou';
    case 'blocked':
      return 'bloqueado';
    case 'interrupted':
      return 'interrompido';
    case 'skipped':
      return 'pulado';
    case 'cancelled':
      return 'cancelado';
    default:
      return 'pendente';
  }
}

function NodeCard({
  node,
  summary,
}: {
  node: DynamicWorkflowNode;
  summary: NodeRunSummary;
}) {
  const writeSet = parseStringArray(node.writeSetJson);
  const tools = parseStringArray(node.allowedToolsJson);
  const mcp = parseStringArray(node.allowedMcpJson);
  const isWriter = node.access === 'workspace-write' || writeSet.length > 0;
  const roundIdx = parseRoundIndex(node.nodeId);

  return (
    <div className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <StatusIcon status={summary.status} />
            <span className="truncate font-mono text-[11px] text-zinc-200">
              {node.nodeId}
            </span>
            {roundIdx !== null && (
              <span className="inline-flex items-center gap-0.5 text-[9px] text-amber-300/80">
                <RotateCcw size={8} />r{roundIdx + 1}
              </span>
            )}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-zinc-500">
            <span className="font-mono">{node.type}</span>
            {/* SM-15: agentId e NOME do agente -> sans; nodeId/type ficam mono (IDs). */}
            {node.agentId && (
              <span className="text-zinc-400">{node.agentId}</span>
            )}
            <span>{statusLabel(summary.status)}</span>
            {summary.attempts > 0 && (
              <span className="font-mono">
                {summary.attempts} {summary.attempts === 1 ? 'tentativa' : 'tentativas'}
              </span>
            )}
          </div>
        </div>
        {/* Acesso: writer (Pencil amber) vs read-only (Eye zinc). */}
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[9px] font-medium shrink-0 ${
            isWriter
              ? 'text-amber-300 border-amber-500/40 bg-amber-500/10'
              : 'text-zinc-400 border-zinc-700 bg-zinc-800/60'
          }`}
          title={isWriter ? 'Escreve no workspace do run' : 'Somente leitura'}
        >
          {isWriter ? <Pencil size={9} /> : <Eye size={9} />}
          {isWriter ? 'escreve' : 'le'}
        </span>
      </div>

      {/* Grants: writeSet, tools, MCP (SPEC 13.3: nodes que escrevem + MCPs/tools). */}
      {(writeSet.length > 0 || tools.length > 0 || mcp.length > 0) && (
        <div className="mt-1.5 flex flex-col gap-1">
          {writeSet.length > 0 && (
            <div className="flex items-start gap-1.5 text-[10px]">
              <Pencil size={10} className="text-zinc-500 shrink-0 mt-0.5" />
              <span className="font-mono text-zinc-500 break-all">
                {writeSet.join('  ')}
              </span>
            </div>
          )}
          {tools.length > 0 && (
            <div className="flex items-start gap-1.5 text-[10px]">
              <Wrench size={10} className="text-zinc-500 shrink-0 mt-0.5" />
              <span className="font-mono text-zinc-500 break-words">
                {tools.join(', ')}
              </span>
            </div>
          )}
          {mcp.length > 0 && (
            <div className="flex items-start gap-1.5 text-[10px]">
              <Server size={10} className="text-zinc-500 shrink-0 mt-0.5" />
              <span className="font-mono text-zinc-500 break-words">
                {mcp.join(', ')}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

export interface DynamicWorkflowNodeTimelineProps {
  manifest: DynamicWorkflowManifest | null;
  nodes: DynamicWorkflowNode[];
  nodeRuns: DynamicWorkflowNodeRun[];
  /**
   * Filtro de historico por rodada (SPEC 13.7.3): quando setado, a timeline
   * mostra SO os nodes da rodada selecionada (`validator-*-rN` + `fix-rN`),
   * espelhando "clicar numa sprint abre o historico daquela sprint". O label e o
   * botao "limpar" sao montados pelo chamador (DynamicWorkflowRunView).
   */
  filterNodeIds?: string[] | null;
}

/**
 * Agrupa nodes por fase (ordem do manifest) e renderiza um bloco por fase com
 * os cards de node. Nodes sem fase no manifest caem num grupo "outros" no fim.
 * Com `filterNodeIds`, restringe aos nodes daquela rodada (historico do loop).
 */
export function DynamicWorkflowNodeTimeline({
  manifest,
  nodes,
  nodeRuns,
  filterNodeIds = null,
}: DynamicWorkflowNodeTimelineProps) {
  const visibleNodes = useMemo(() => {
    if (!filterNodeIds || filterNodeIds.length === 0) return nodes;
    const allow = new Set(filterNodeIds);
    return nodes.filter((n) => allow.has(n.nodeId));
  }, [nodes, filterNodeIds]);

  const grouped = useMemo(() => {
    const phaseOrder = new Map<string, { name: string; order: number }>();
    if (manifest) {
      for (const p of manifest.phases) {
        phaseOrder.set(p.id, { name: p.name, order: p.order });
      }
    }
    const byPhase = new Map<string, DynamicWorkflowNode[]>();
    for (const n of visibleNodes) {
      const key = n.phaseId || '__none__';
      const list = byPhase.get(key) ?? [];
      list.push(n);
      byPhase.set(key, list);
    }
    return Array.from(byPhase.entries())
      .map(([phaseId, phaseNodes]) => ({
        phaseId,
        name: phaseOrder.get(phaseId)?.name ?? phaseId,
        order: phaseOrder.get(phaseId)?.order ?? Number.MAX_SAFE_INTEGER,
        nodes: phaseNodes,
      }))
      .sort((a, b) => a.order - b.order);
  }, [manifest, visibleNodes]);

  if (nodes.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center text-[11px] text-zinc-600">
        Sem nodes na definition.
      </div>
    );
  }

  if (visibleNodes.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center text-[11px] text-zinc-600">
        Nenhum node nesta rodada.
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 p-4 overflow-y-auto">
      {grouped.map((group) => (
        <div key={group.phaseId}>
          <p className="mb-2 text-[9px] uppercase tracking-wider text-zinc-600 font-medium">
            {group.name}
          </p>
          <div className="flex flex-col gap-2">
            {group.nodes.map((node) => (
              <NodeCard
                key={node.nodeId}
                node={node}
                summary={summarizeNodeRuns(node.nodeId, nodeRuns)}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
