/**
 * src/components/dynamic-workflow/WorkflowMetricsFooter.tsx
 *
 * Footer de metricas do run (SPEC 13.5). COPIA do padrao visual de
 * `PipelineMetricsFooter` (`border-t border-zinc-800 bg-zinc-950/60 px-4 py-1.5`,
 * pulse amber quando streaming, `MetricPill` mono separado por `Dot`, total em
 * branco bold a direita, botao `BarChart2`), sem editar o original.
 *
 * Diferenca de agregacao (SPEC 13.5): o pipeline agrega por `projectId + phase`;
 * aqui as metricas vem de `dynamic_workflow_node_runs` e sao agregadas por
 * node/attempt (`runId -> nodeId -> attempt`). O footer mostra os numeros do run
 * inteiro (soma de todas as attempts de todos os nodes) + custo total.
 *
 * `costStatus` (SPEC 9): quando alguma attempt ficou com custo nao confiavel
 * (`unknown`/`unknown-pricing`), o footer sinaliza "(N com custo nao estimado)"
 * ao lado do total, sem inventar valor (a normalizacao real e do main, S06/S08).
 */
import { BarChart2 } from 'lucide-react';
import type { DynamicWorkflowNodeRun } from '@/types';
import { useStreamTimer } from '@/components/chat/useStreamTimer';

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function formatCost(usd: number): string {
  if (usd < 0.001) return '<$0.001';
  return `$${usd.toFixed(2)}`;
}

function formatTimer(totalMs: number): string {
  const totalSeconds = Math.floor(totalMs / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

interface MetricPillProps {
  label: string;
  value: string;
  dimmed?: boolean;
  highlight?: boolean;
}

function MetricPill({ label, value, dimmed = false, highlight = false }: MetricPillProps) {
  const valueClass = highlight
    ? 'text-[10px] font-mono font-bold text-white'
    : `text-[10px] font-mono font-medium ${dimmed ? 'text-zinc-600' : 'text-zinc-400'}`;
  return (
    <div className="flex items-center gap-1">
      <span className="text-zinc-600 text-[10px] font-mono">{label}:</span>
      <span className={valueClass}>{value}</span>
    </div>
  );
}

function Dot() {
  return <span className="text-zinc-700 text-[10px] select-none">·</span>;
}

/** Agregado do run inteiro a partir dos node_runs (SPEC 13.5). Funcao pura. */
export interface WorkflowRunMetricsTotals {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
  toolUses: number;
  unknownCostCount: number;
  /** Modelo predominante (ultimo node com modelo); apenas display. */
  model: string | null;
}

export function aggregateRunMetrics(
  nodeRuns: DynamicWorkflowNodeRun[],
): WorkflowRunMetricsTotals {
  const totals: WorkflowRunMetricsTotals = {
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    durationMs: 0,
    toolUses: 0,
    unknownCostCount: 0,
    model: null,
  };
  for (const nr of nodeRuns) {
    totals.inputTokens += nr.inputTokens;
    totals.outputTokens += nr.outputTokens;
    totals.costUsd += nr.costUsd;
    totals.durationMs += nr.durationMs;
    totals.toolUses += nr.toolUses;
    if (nr.costStatus !== null && nr.costStatus !== 'known') {
      totals.unknownCostCount += 1;
    }
    if (nr.model) totals.model = nr.model;
  }
  return totals;
}

export interface WorkflowMetricsFooterProps {
  nodeRuns: DynamicWorkflowNodeRun[];
  /** Custo total do run (DB; pode divergir levemente da soma por arredondamento). */
  totalCostUsd: number;
  /** True quando algum node esta emitindo chunks: pulse amber + tempo ao vivo. */
  isStreaming?: boolean;
  /**
   * startedAt do run (ms) p/ o relogio WALL-CLOCK ao vivo enquanto roda. Sem
   * isto, 'tempo' somava durationMs dos node_runs (so atualiza no FIM de cada
   * node) e ficava congelado 0:00:00 durante o node ativo (parecia morto).
   */
  runStartedAtMs?: number | null;
  onExpandMetrics?: () => void;
}

export function WorkflowMetricsFooter({
  nodeRuns,
  totalCostUsd,
  isStreaming = false,
  runStartedAtMs = null,
  onExpandMetrics,
}: WorkflowMetricsFooterProps) {
  const totals = aggregateRunMetrics(nodeRuns);
  // Relogio ao vivo (wall-clock do run) enquanto roda; hook chamado SEMPRE (antes
  // do early-return) p/ respeitar as regras de hooks.
  const liveElapsed = useStreamTimer(isStreaming && runStartedAtMs != null, runStartedAtMs);

  if (nodeRuns.length === 0 && !isStreaming) {
    return (
      <div className="flex items-center justify-center border-t border-zinc-800 px-4 py-1.5 bg-zinc-950/60 shrink-0">
        <span className="text-[10px] text-zinc-700 font-mono">aguardando inicio...</span>
      </div>
    );
  }

  const dimmed =
    totals.inputTokens === 0 && totals.outputTokens === 0 && totals.costUsd === 0;
  const inputStr = formatTokens(totals.inputTokens);
  const outputStr = formatTokens(totals.outputTokens);
  const costStr = formatCost(totals.costUsd);
  const toolStr = String(totals.toolUses);
  // Rodando: relogio wall-clock vivo (tica de 1s). Terminal/parado: soma das
  // duracoes dos node_runs (estatica).
  const timerStr =
    isStreaming && runStartedAtMs != null ? liveElapsed : formatTimer(totals.durationMs);
  const modelStr = totals.model ?? '-';
  const totalStr = formatCost(totalCostUsd);

  return (
    <div className="flex items-center gap-2 border-t border-zinc-800 px-4 py-1.5 bg-zinc-950/60 shrink-0">
      {isStreaming && (
        <span className="relative flex h-1.5 w-1.5 shrink-0">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
          <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-amber-500" />
        </span>
      )}

      <MetricPill label="tempo" value={timerStr} dimmed={dimmed} />
      <Dot />
      <MetricPill label="in" value={inputStr} dimmed={dimmed} />
      <Dot />
      <MetricPill label="out" value={outputStr} dimmed={dimmed} />
      <Dot />
      <MetricPill label="custo" value={costStr} dimmed={dimmed} highlight={!dimmed} />
      <Dot />
      <MetricPill label="tools" value={toolStr} dimmed={dimmed} />

      {modelStr !== '-' && (
        <>
          <Dot />
          <MetricPill label="modelo" value={modelStr} />
        </>
      )}

      <div className="flex-1" />

      <span className="text-zinc-700 text-[10px] font-mono">total:</span>
      <span className="text-white font-bold text-[10px] font-mono">
        {totalStr}
      </span>
      {totals.unknownCostCount > 0 && (
        <span className="text-zinc-500 text-[10px] font-mono">
          ({totals.unknownCostCount} com custo nao estimado)
        </span>
      )}

      {onExpandMetrics !== undefined && (
        <button
          type="button"
          onClick={onExpandMetrics}
          className="ml-2 flex items-center justify-center w-5 h-5 rounded hover:bg-zinc-800 text-zinc-500 hover:text-zinc-300 transition-colors shrink-0"
          title="Ver relatorio completo de metricas"
        >
          <BarChart2 size={12} />
        </button>
      )}
    </div>
  );
}
