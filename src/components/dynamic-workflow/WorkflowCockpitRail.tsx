/**
 * WorkflowCockpitRail - rail FIXO a direita do run view (estilo painel de tarefas
 * do Claude; SPEC-010 F6 sec 5.3). Concentra o "o que esta acontecendo" longe do
 * chat: topo com fase + custo + tempo + tokens; AGENTES AGRUPADOS POR FASE
 * (colapsavel: Planejamento, Coder S1, Validadores S1, Fix S1...), cada linha com
 * nome + status + tokens + n de ferramentas + tempo + custo. O estado por sprint
 * (branch/merge de F5a/b) aparece DENTRO do grupo da sprint.
 *
 * Tudo derivado do que o run view ja tem (run + nodeRuns + nodes + manifest +
 * nodeStreams). Renderer puro. O painel de NARRACAO (kind 'narrator') e plugado
 * via prop `narration`.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  Loader2,
  Check,
  X,
  Minus,
  Clock,
  FileText,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Wrench,
} from 'lucide-react';
import type {
  DynamicWorkflowRun,
  DynamicWorkflowNodeRun,
  DynamicWorkflowNode,
  DynamicWorkflowNodeStatus,
  DynamicWorkflowManifest,
  DynamicWorkflowRunStatus,
} from '@/types';

/**
 * SM-44: estados TERMINAIS de ENTREGA. Espelha `isRunDeliveredTerminal` da
 * progress bar (mesma regra), mantida local para nao acoplar os dois modulos
 * de cockpit. Gate-nodes nao geram node_run; a fase de Entrega so e "verdade"
 * pelo `run.status` terminal (delivered/completed).
 */
function isRunDeliveredTerminal(
  runStatus: DynamicWorkflowRunStatus | null | undefined,
): boolean {
  return runStatus === 'delivered' || runStatus === 'completed';
}
import { useStreamTimer } from '@/components/chat/useStreamTimer';
import { parseRunStartedAt } from './BackgroundWorkflowIndicator';
import type { WorkflowNodeStreamState } from './WorkflowStreamView';

/** Tools de ESCRITA: o `detail` do tool_call (extraido por nodeToolDetail) e o path. */
const WRITE_TOOL_NAMES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/**
 * Arquivos alterados pelo run, derivados dos tool_call de escrita acumulados nos
 * nodeStreams (Write/Edit/MultiEdit; o `detail` e o path). Unicos, ordenados.
 * PURA, exportada para teste. Best-effort: so reflete o que passou pelo stream ao
 * vivo (nodes ja concluidos sem stream retido nao aparecem - aceitavel para o rail).
 */
export function deriveTouchedFiles(
  nodeStreams: Record<string, WorkflowNodeStreamState>,
): string[] {
  const set = new Set<string>();
  for (const ns of Object.values(nodeStreams)) {
    for (const tc of ns.toolCalls) {
      const path = tc.detail?.trim();
      if (path && WRITE_TOOL_NAMES.has(tc.toolName)) set.add(path);
    }
  }
  return Array.from(set).sort();
}

// ---------------------------------------------------------------------------
// Agregado por node (F6 sec 5.3): cada linha do rail = status + tokens + n de
// ferramentas + tempo + custo. Soma TODAS as attempts; status = ultima attempt.
// PURA, exportada para teste.
// ---------------------------------------------------------------------------

export interface RailNodeMetrics {
  status: DynamicWorkflowNodeStatus | 'pending';
  /** Soma de input+output tokens de todas as attempts. */
  tokens: number;
  /** Soma de tool uses de todas as attempts. */
  toolUses: number;
  /** Soma de durationMs de todas as attempts. */
  durationMs: number;
  /** Soma de custo de todas as attempts. */
  costUsd: number;
  /**
   * SM-14: epoch ms do inicio da attempt ATUAL quando o node esta `running`, ou
   * null. Vem do `startedAt` da ultima attempt (o host-api passa startedAt no
   * payload do node-started -> o store deriva no node_run). Alimenta o reloginho
   * ANDANDO da linha (Date.now() - startedAt), em vez de so o durationMs final.
   */
  liveStartedAtMs: number | null;
}

/** Epoch ms de um startedAt ISO de node_run, ou null (graceful). */
function parseNodeStartedAt(startedAt: string | null): number | null {
  if (!startedAt) return null;
  const ms = Date.parse(startedAt);
  return Number.isNaN(ms) ? null : ms;
}

export function aggregateNodeMetrics(
  nodeId: string,
  nodeRuns: DynamicWorkflowNodeRun[],
): RailNodeMetrics {
  const runs = nodeRuns.filter((nr) => nr.nodeId === nodeId);
  if (runs.length === 0) {
    return {
      status: 'pending',
      tokens: 0,
      toolUses: 0,
      durationMs: 0,
      costUsd: 0,
      liveStartedAtMs: null,
    };
  }
  let latest = runs[0];
  const acc: RailNodeMetrics = {
    status: 'pending',
    tokens: 0,
    toolUses: 0,
    durationMs: 0,
    costUsd: 0,
    liveStartedAtMs: null,
  };
  for (const nr of runs) {
    if (nr.attempt >= latest.attempt) latest = nr;
    acc.tokens += nr.inputTokens + nr.outputTokens;
    acc.toolUses += nr.toolUses;
    acc.durationMs += nr.durationMs;
    acc.costUsd += nr.costUsd;
  }
  acc.status = latest.status;
  // SM-14: so a attempt EM CURSO (running) expoe o startedAt vivo para o reloginho.
  acc.liveStartedAtMs =
    latest.status === 'running' ? parseNodeStartedAt(latest.startedAt) : null;
  return acc;
}

/**
 * SM-14: estimativa AO VIVO de tokens de saida de um node enquanto ele roda, a
 * partir do texto acumulado no stream (`nodeStreams[nodeId].text`). O node_run so
 * carrega tokens REAIS ao concluir; antes disso a linha mostrava 0. Heuristica
 * grosseira (chars/4 ~ 1 token, padrao da industria) so para dar SINAL DE VIDA;
 * ao concluir, o valor REAL do node_run substitui a estimativa. Retorna 0 quando
 * nao ha stream. PURA, exportada para teste.
 */
export function estimateLiveTokensFromStream(
  stream: WorkflowNodeStreamState | undefined,
): number {
  if (!stream) return 0;
  return Math.floor(stream.text.length / 4);
}

// ---------------------------------------------------------------------------
// Agrupamento POR FASE (F6 sec 5.3). Os agentes do rail vao agrupados pela fase
// (ordem do manifest); dentro da fase de DESENVOLVIMENTO, sub-agrupados por
// SPRINT (sprintId EXPLICITO dos nodes). Status do grupo = precedencia dos
// node_runs do grupo. PURA, exportada para teste. NUNCA usa regex de rodada.
// ---------------------------------------------------------------------------

export interface RailGroupNode {
  nodeId: string;
  /** Rotulo amigavel (agentId ou nodeId). */
  label: string;
  metrics: RailNodeMetrics;
  /**
   * SM-14: estimativa AO VIVO de tokens enquanto o node roda (chars do stream/4).
   * 0 quando nao ha stream ou o node nao esta rodando. Quando o node conclui, a
   * linha usa o token REAL de `metrics.tokens`; este campo so cobre o intervalo
   * "rodando, sem tokens reais ainda".
   */
  liveTokens: number;
}

export interface RailGroup {
  /** Id estavel do grupo (`phase:<phaseId>` ou `phase:<phaseId>:sprint:<sprintId>`). */
  id: string;
  /** Rotulo legivel do grupo (nome da fase, ou "fase / sprint"). */
  label: string;
  /** Status agregado do grupo (precedencia dos node_runs do grupo). */
  status: DynamicWorkflowNodeStatus | 'pending';
  /** Quando o grupo e de uma sprint, o sprintId (para o estado por sprint). */
  sprintId: string | null;
  nodes: RailGroupNode[];
}

/** Precedencia simples de status para o cabecalho do grupo. */
function combineGroupStatus(
  statuses: (DynamicWorkflowNodeStatus | 'pending')[],
): DynamicWorkflowNodeStatus | 'pending' {
  if (statuses.length === 0) return 'pending';
  if (statuses.includes('running')) return 'running';
  if (statuses.includes('failed') || statuses.includes('blocked')) return 'failed';
  if (statuses.includes('interrupted')) return 'running';
  if (statuses.some((s) => s === 'pending')) {
    const anyDone = statuses.some(
      (s) => s === 'completed' || s === 'skipped' || s === 'cancelled',
    );
    return anyDone ? 'running' : 'pending';
  }
  if (statuses.every((s) => s === 'skipped' || s === 'cancelled')) return 'skipped';
  return 'completed';
}

/**
 * SM-44: status do grupo da fase de ENTREGA num run que ja entregou. A entrega
 * ACONTECEU (gate resolvido + merge); o grupo deve aparecer CONCLUIDO mesmo que
 * todos os gate-nodes sejam orfaos pulados (combineGroupStatus retornaria
 * 'skipped' para um grupo 100% skipped, o que esconderia que a entrega ocorreu).
 * Preserva 'failed'/'running' reais (nao mascara erro nem trabalho em curso).
 */
function deliveredGroupStatus(
  base: DynamicWorkflowNodeStatus | 'pending',
): DynamicWorkflowNodeStatus | 'pending' {
  if (base === 'failed' || base === 'blocked' || base === 'running') return base;
  return 'completed';
}

/**
 * SM-33: retorna os status efetivos dos nodes de um grupo para o cabecalho,
 * substituindo `'pending'` por `'skipped'` nos nodes que NUNCA iniciaram
 * (status 'pending' de aggregateNodeMetrics = sem node_run) quando o grupo ja
 * tem algum node concluido. Esses sao orfaos pre-expandidos que o loop pulou;
 * sem esta correcao, o "anyDone + pending = running" de combineGroupStatus
 * mostraria o grupo como "rodando" mesmo apos convergir no r0.
 *
 * PURA: recebe a lista de RailNodeMetrics.status ja calculados pelos gnodes.
 * So transforma `'pending'` -> `'skipped'`; os demais status ficam intactos.
 *
 * SM-44: `forceSkip` colapsa os `'pending'` mesmo sem nenhum node concluido no
 * grupo. Usado na fase de ENTREGA quando o run ja entregou: os gate-nodes
 * (gate-delivery-human / gate-delivery-orchestrator) NUNCA geram node_run, entao
 * o grupo seria 100% 'pending' e apareceria como nao-executado; com o run em
 * delivered/completed, sabemos que a entrega ocorreu e os gates pendentes sao
 * orfaos pulados (so um dispara) -> 'skipped'.
 */
function effectiveGroupStatuses(
  statuses: (DynamicWorkflowNodeStatus | 'pending')[],
  forceSkip = false,
): (DynamicWorkflowNodeStatus | 'pending')[] {
  const anyFinished =
    forceSkip ||
    statuses.some((s) => s === 'completed' || s === 'skipped' || s === 'cancelled');
  if (!anyFinished) return statuses;
  return statuses.map((s) => (s === 'pending' ? 'skipped' : s));
}

/**
 * Agrupa os nodes do grafo POR FASE (ordem do manifest), e dentro de cada fase os
 * nodes COM sprintId viram sub-grupos por sprint. A ordem das fases vem do
 * manifest (`phases` por `order`); fases sem manifest caem na ordem de aparicao
 * dos nodes. Nodes sem fase caem num grupo "sem-fase". Funcao PURA.
 */
export function deriveRailGroups(
  nodes: DynamicWorkflowNode[],
  nodeRuns: DynamicWorkflowNodeRun[],
  manifest: DynamicWorkflowManifest | null,
  /**
   * SM-14: stream por node (texto acumulado ao vivo) para a estimativa de tokens
   * em curso. Opcional: ausente = sem estimativa (liveTokens 0), comportamento
   * antigo preservado (retrocompat dos testes existentes).
   */
  nodeStreams: Record<string, WorkflowNodeStreamState> = {},
  /**
   * SM-44: status do run. Quando terminal-delivered (delivered/completed) a fase
   * de ENTREGA (ultima do manifest) colapsa: gate-nodes nunca-iniciados viram
   * 'skipped' e o grupo aparece concluido, nao "nao-executado". Ausente = sem
   * colapso (comportamento SM-33 por node_runs).
   */
  runStatus: DynamicWorkflowRunStatus | null = null,
): RailGroup[] {
  // SM-44: run entregue + a ULTIMA fase do manifest = fase de Entrega. So nela o
  // colapso por run.status terminal se aplica (as fases de dev sao cobertas por
  // node_runs + SM-33). Sem manifest nao da pra saber a fase final -> sem colapso.
  const deliveredTerminal = isRunDeliveredTerminal(runStatus);
  // Ordem e nome das fases: manifest quando ha; senao ordem de aparicao.
  const phaseOrder: string[] = [];
  const phaseName = new Map<string, string>();
  if (manifest) {
    for (const p of [...manifest.phases].sort((a, b) => a.order - b.order)) {
      phaseOrder.push(p.id);
      phaseName.set(p.id, p.name || p.id);
    }
  }
  for (const n of nodes) {
    const pid = n.phaseId || 'sem-fase';
    if (!phaseName.has(pid)) {
      phaseName.set(pid, pid.replace(/[-_]/g, ' '));
    }
    if (!phaseOrder.includes(pid)) phaseOrder.push(pid);
  }

  const metricsFor = (nodeId: string): RailNodeMetrics =>
    aggregateNodeMetrics(nodeId, nodeRuns);
  /**
   * SM-44: `collapsePending` (fase de Entrega de run entregue) faz a LINHA do
   * gate-node nunca-iniciado mostrar 'skipped' em vez de 'pending', alinhando o
   * detalhe do agente com o status do grupo (cockpit reflete a verdade).
   */
  const toGroupNode = (
    n: DynamicWorkflowNode,
    collapsePending = false,
  ): RailGroupNode => {
    const rawMetrics = metricsFor(n.nodeId);
    const metrics: RailNodeMetrics =
      collapsePending && rawMetrics.status === 'pending'
        ? { ...rawMetrics, status: 'skipped' }
        : rawMetrics;
    // SM-14: estimativa viva so quando o node esta rodando (e ainda sem tokens
    // reais). Concluido = liveTokens 0 e a linha usa metrics.tokens (real).
    const liveTokens =
      metrics.status === 'running'
        ? estimateLiveTokensFromStream(nodeStreams[n.nodeId])
        : 0;
    return {
      nodeId: n.nodeId,
      label: n.agentId ?? n.label ?? n.nodeId,
      metrics,
      liveTokens,
    };
  };

  // SM-44: a ultima fase do manifest e a fase de Entrega. So ela colapsa por
  // run.status terminal (gates nao geram node_run). Quando nao ha manifest a
  // ordem vem da aparicao dos nodes; ainda assim a ultima da lista e a final.
  const finalPhaseId = phaseOrder.length > 0 ? phaseOrder[phaseOrder.length - 1] : null;

  // SM-53 (cockpit reflete a VERDADE): o manifest PRE-EXPANDE a arvore inteira de
  // execucao (toda sprint x toda rodada possivel x coder+validadores+fix x redev1..N
  // x rodadas internas), mas a grande maioria NUNCA roda (a sprint converge cedo; os
  // redevs so disparam num reject de entrega). Renderizar os nunca-iniciados como
  // 'pending' enchia o rail de centenas de linhas "girando" que jamais executaram
  // (ex: 452 nodes pre-expandidos, 15 rodaram). Aqui o rail mostra SO o que de fato
  // rodou ou esta rodando (tem node_run) MAIS os GATES (nao geram node_run, mas
  // significam o gate aberto e o colapso da Entrega no SM-44). O esqueleto
  // pre-expandido nao-iniciado some -> o cockpit espelha o progresso real, como o
  // pipeline, em vez do grafo inteiro. PURA: deriva so de node_runs + node.type.
  const shownNodes = nodes.filter(
    (n) => n.type === 'gate' || metricsFor(n.nodeId).status !== 'pending',
  );

  const groups: RailGroup[] = [];
  for (const pid of phaseOrder) {
    const inPhase = shownNodes.filter((n) => (n.phaseId || 'sem-fase') === pid);
    if (inPhase.length === 0) continue;
    const pname = phaseName.get(pid) ?? pid;
    // SM-44: forca o colapso dos orfaos so na fase final de um run entregue.
    const collapseDelivered = deliveredTerminal && pid === finalPhaseId;

    // Nodes COM sprintId viram sub-grupos por sprint; o resto fica num grupo da
    // fase. A ordem dos sprints e a de aparicao dentro da fase.
    const sprintIds: string[] = [];
    const bySprint = new Map<string, DynamicWorkflowNode[]>();
    const noSprint: DynamicWorkflowNode[] = [];
    for (const n of inPhase) {
      if (n.sprintId) {
        if (!bySprint.has(n.sprintId)) {
          bySprint.set(n.sprintId, []);
          sprintIds.push(n.sprintId);
        }
        bySprint.get(n.sprintId)!.push(n);
      } else {
        noSprint.push(n);
      }
    }

    if (noSprint.length > 0) {
      const gnodes = noSprint.map((n) => toGroupNode(n, collapseDelivered));
      // SM-33: para grupos sem sprint (ex: fase de Planejamento), orfaos pre-
      // expandidos nunca-iniciados ao lado de nodes concluidos viram 'skipped'.
      // SM-44: na fase de ENTREGA de um run entregue, os gate-nodes (sem node_run)
      // colapsam mesmo sem outro node concluido -> grupo aparece concluido.
      const rawStatuses = gnodes.map((g) => g.metrics.status);
      const baseStatus = combineGroupStatus(
        effectiveGroupStatuses(rawStatuses, collapseDelivered),
      );
      groups.push({
        id: `phase:${pid}`,
        label: pname,
        // SM-44: na Entrega de run entregue, grupo 100% orfao aparece concluido.
        status: collapseDelivered ? deliveredGroupStatus(baseStatus) : baseStatus,
        sprintId: null,
        nodes: gnodes,
      });
    }
    for (const sid of sprintIds) {
      const gnodes = (bySprint.get(sid) ?? []).map((n) =>
        toGroupNode(n, collapseDelivered),
      );
      // SM-33: dentro de cada sprint, orfaos de rodadas puladas (r1/r2 que nunca
      // iniciaram quando o loop convergiu no r0) viram 'skipped' para o status do
      // grupo, evitando o falso "rodando" no cockpit.
      const rawStatuses = gnodes.map((g) => g.metrics.status);
      const baseStatus = combineGroupStatus(
        effectiveGroupStatuses(rawStatuses, collapseDelivered),
      );
      groups.push({
        id: `phase:${pid}:sprint:${sid}`,
        label: `${pname} / ${sid}`,
        // SM-44: sprint na fase final de run entregue tambem reflete concluido.
        status: collapseDelivered ? deliveredGroupStatus(baseStatus) : baseStatus,
        sprintId: sid,
        nodes: gnodes,
      });
    }
  }
  return groups;
}

/**
 * F6 sec 5.3: estado por sprint (branch + merge) DENTRO do grupo da sprint.
 * Best-effort com o dado JA presente no store (containment: sem canal IPC novo,
 * sem novo tipo): a branch deterministica da sprint (`<runBranch>/<sprintId>`,
 * F5b) e uma leitura HONESTA do estado de merge derivada do status agregado da
 * sprint (passed = pronta p/ merge; running = em curso; failed = travada). PURA.
 */
export interface RailSprintState {
  branch: string | null;
  mergeLabel: string;
}

export function deriveSprintState(
  run: DynamicWorkflowRun | null,
  sprintId: string,
  groupStatus: DynamicWorkflowNodeStatus | 'pending',
): RailSprintState {
  const runBranch = run?.worktreeBranch ?? null;
  const branch = runBranch ? `${runBranch}/${sprintId}` : null;
  const mergeLabel =
    groupStatus === 'completed'
      ? 'pronta para merge'
      : groupStatus === 'running'
        ? 'em desenvolvimento'
        : groupStatus === 'failed'
          ? 'travada (precisa de ajuste)'
          : groupStatus === 'skipped'
            ? 'sem branch (so leitura)'
            : 'na fila';
  return { branch, mergeLabel };
}

function formatCost(usd: number): string {
  return usd < 0.01 && usd > 0 ? '<$0.01' : `$${usd.toFixed(2)}`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatDuration(ms: number): string {
  if (ms <= 0) return '--';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(0)}s`;
  return `${Math.floor(ms / 60000)}m`;
}

function RailStatusIcon({
  status,
}: {
  status: DynamicWorkflowNodeStatus | 'pending';
}) {
  switch (status) {
    case 'completed':
      return <Check size={11} strokeWidth={3} className="text-green-400 shrink-0" />;
    case 'running':
      return <Loader2 size={11} className="text-amber-400 animate-spin shrink-0" />;
    case 'failed':
    case 'blocked':
      return <X size={11} strokeWidth={3} className="text-red-400 shrink-0" />;
    case 'interrupted':
      return <Clock size={11} className="text-amber-300 shrink-0" />;
    case 'skipped':
    case 'cancelled':
      return <Minus size={11} className="text-zinc-500 shrink-0" />;
    default:
      return (
        <span
          className="inline-block h-2 w-2 shrink-0 rounded-full"
          style={{ border: '1.5px dashed #52525b' }}
        />
      );
  }
}

export interface WorkflowCockpitRailProps {
  run: DynamicWorkflowRun | null;
  nodeRuns: DynamicWorkflowNodeRun[];
  /** Nodes do grafo (DB; tem nodeId/agentId/phaseId/sprintId) - fonte do agrupamento. */
  nodes: DynamicWorkflowNode[];
  /** Manifest (ordem/nome das fases para o agrupamento). */
  manifest: DynamicWorkflowManifest | null;
  isStreaming: boolean;
  /** Slot do narrador IA: conteudo ao vivo do "o que esta acontecendo". */
  narration?: React.ReactNode;
  /** Arquivos alterados pelo run (derivados dos tool_call de escrita). */
  touchedFiles?: string[];
  /**
   * SM-14: stream por node (texto acumulado ao vivo) para a estimativa de tokens
   * em curso nas linhas dos agentes. Opcional; ausente = sem estimativa viva.
   */
  nodeStreams?: Record<string, WorkflowNodeStreamState>;
}

export function WorkflowCockpitRail({
  run,
  nodeRuns,
  nodes,
  manifest,
  isStreaming,
  narration,
  touchedFiles = [],
  nodeStreams = {},
}: WorkflowCockpitRailProps) {
  const startedAtMs = parseRunStartedAt(run?.startedAt);
  const liveElapsed = useStreamTimer(isStreaming && startedAtMs != null, startedAtMs);

  const totalCost = run?.totalCostUsd ?? 0;
  const inTokens = nodeRuns.reduce((a, nr) => a + nr.inputTokens, 0);
  const outTokens = nodeRuns.reduce((a, nr) => a + nr.outputTokens, 0);

  const phase = run?.currentPhaseId ?? null;

  const groups = useMemo(
    // SM-44: passa run.status para a fase de Entrega refletir delivered/completed.
    () => deriveRailGroups(nodes, nodeRuns, manifest, nodeStreams, run?.status ?? null),
    [nodes, nodeRuns, manifest, nodeStreams, run?.status],
  );

  // Grupos colapsados por id. Default: TODOS abertos (o usuario colapsa o que nao
  // interessa). Manter o estado por id e estavel entre re-renders.
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const toggle = (id: string): void =>
    setCollapsed((c) => ({ ...c, [id]: !c[id] }));

  return (
    // Largura/borda-esquerda vem da COLUNA DIREITA da RunView (rail + timeline
    // empilhados). O rail preenche o espaco disponivel e rola.
    <aside className="flex h-full w-full min-h-0 flex-col overflow-y-auto bg-zinc-950/40">
      {/* Topo do rail: fase + custo + tempo + tokens (sec 5.3). */}
      <div className="border-b border-zinc-800 px-3 py-2.5">
        <div className="text-[10px] uppercase tracking-wide text-zinc-600">Fase</div>
        <div className="mt-0.5 flex items-center gap-1.5">
          {isStreaming && <Loader2 size={12} className="animate-spin text-amber-400" />}
          {/* SM-15: a fase e um rotulo (nome de etapa), nao ID/hash -> fonte sans. */}
          <span className="text-xs text-zinc-200">{phase ?? '-'}</span>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-px border-b border-zinc-800 bg-zinc-800/40">
        <div className="bg-zinc-950/60 px-3 py-2">
          <div className="text-[10px] uppercase tracking-wide text-zinc-600">Custo</div>
          <div className="mt-0.5 font-mono text-xs text-amber-300">
            {formatCost(totalCost)}
          </div>
        </div>
        <div className="bg-zinc-950/60 px-3 py-2">
          <div className="text-[10px] uppercase tracking-wide text-zinc-600">Tempo</div>
          <div className="mt-0.5 font-mono text-xs text-zinc-300 tabular-nums">
            {isStreaming && startedAtMs != null ? liveElapsed : '--'}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-3 border-b border-zinc-800 px-3 py-2 text-[10px] text-zinc-500">
        <span>
          in <span className="font-mono text-zinc-300">{formatTokens(inTokens)}</span>
        </span>
        <span>
          out <span className="font-mono text-zinc-300">{formatTokens(outTokens)}</span>
        </span>
      </div>

      {/* Narrador IA: "o que esta acontecendo" */}
      {narration !== undefined && (
        <div className="border-b border-zinc-800 px-3 py-2.5">
          <div className="mb-1 text-[10px] uppercase tracking-wide text-zinc-600">
            O que esta acontecendo
          </div>
          <div className="text-[11px] leading-relaxed text-zinc-300">{narration}</div>
        </div>
      )}

      {/* Agentes AGRUPADOS POR FASE (sec 5.3), colapsavel. */}
      <div className="px-2 py-2">
        <div className="mb-1 px-1 text-[10px] uppercase tracking-wide text-zinc-600">
          Agentes ({nodes.length})
        </div>
        {groups.length === 0 ? (
          <p className="px-1 text-[11px] text-zinc-600">Sem agentes ainda.</p>
        ) : (
          <div className="flex flex-col gap-1">
            {groups.map((group) => {
              const isCollapsed = collapsed[group.id] === true;
              return (
                <div
                  key={group.id}
                  className="rounded-md border border-zinc-800/80 bg-zinc-950/40"
                  data-testid={`rail-group-${group.id}`}
                >
                  <button
                    type="button"
                    onClick={() => toggle(group.id)}
                    className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left"
                  >
                    {isCollapsed ? (
                      <ChevronRight size={12} className="shrink-0 text-zinc-500" />
                    ) : (
                      <ChevronDown size={12} className="shrink-0 text-zinc-500" />
                    )}
                    <RailStatusIcon status={group.status} />
                    <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-zinc-300">
                      {group.label}
                    </span>
                    <span className="shrink-0 text-[10px] text-zinc-600">
                      {group.nodes.length}
                    </span>
                  </button>

                  {!isCollapsed && (
                    <div className="border-t border-zinc-800/60 px-1.5 py-1">
                      {/* Estado por sprint (branch + merge) dentro do grupo. */}
                      {group.sprintId && (
                        <SprintStateLine
                          state={deriveSprintState(run, group.sprintId, group.status)}
                        />
                      )}
                      <div className="flex flex-col gap-0.5">
                        {group.nodes.map((node) => (
                          <RailAgentLine key={node.nodeId} node={node} />
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Arquivos alterados (derivados dos tool_call de escrita). */}
      {touchedFiles.length > 0 && (
        <div className="border-t border-zinc-800 px-3 py-2">
          <div className="mb-1 text-[10px] uppercase tracking-wide text-zinc-600">
            Arquivos alterados ({touchedFiles.length})
          </div>
          <div className="flex flex-col gap-0.5">
            {touchedFiles.map((file) => (
              <div
                key={file}
                className="flex items-center gap-1.5 rounded px-1 py-0.5 text-[10px] hover:bg-zinc-900"
                title={file}
              >
                <FileText size={10} className="shrink-0 text-amber-400/70" />
                <span dir="rtl" className="min-w-0 flex-1 truncate text-left font-mono text-zinc-400">
                  {file}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </aside>
  );
}

// ---------------------------------------------------------------------------
// Subcomponentes
// ---------------------------------------------------------------------------

/**
 * SM-14: reloginho ao vivo. Quando `startedAtMs` esta setado (node rodando),
 * re-renderiza a cada 1s para o tempo decorrido ANDAR; null = inativo (retorna
 * 0). Limpa o timer no unmount/troca (convencao de listeners do renderer).
 */
function useLiveElapsedMs(startedAtMs: number | null): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (startedAtMs === null) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [startedAtMs]);
  if (startedAtMs === null) return 0;
  return Math.max(0, nowMs - startedAtMs);
}

/** Linha de UM agente no grupo: nome + status + tokens + ferramentas + tempo + custo. */
function RailAgentLine({ node }: { node: RailGroupNode }) {
  const m = node.metrics;
  const isRunning = m.status === 'running';
  // SM-14: reloginho ANDANDO enquanto roda (Date.now() - startedAt); ao concluir
  // cai para o durationMs final do node_run. Tokens idem: estimativa viva do
  // stream enquanto roda, valor REAL quando conclui.
  const liveElapsedMs = useLiveElapsedMs(isRunning ? m.liveStartedAtMs : null);
  const showLiveClock = isRunning && m.liveStartedAtMs !== null;
  const liveTokens = isRunning && m.tokens === 0 ? node.liveTokens : 0;
  return (
    <div
      className="flex items-center gap-1.5 rounded px-1 py-1 text-[11px] hover:bg-zinc-900"
      data-testid={`rail-agent-${node.nodeId}`}
    >
      <RailStatusIcon status={m.status} />
      {/* SM-15: o NOME do agente vai na fonte de escrita do app (sans); mono fica
          so para numero/ID/path/hash (os contadores a direita). */}
      <span className="min-w-0 flex-1 truncate text-zinc-300">
        {node.label}
      </span>
      <div className="flex shrink-0 items-center gap-1.5 font-mono text-[9px] text-zinc-600">
        {/* SM-14: tokens AO VIVO. Real (concluido) > estimativa viva (rodando). */}
        {m.tokens > 0 ? (
          <span title="tokens">{formatTokens(m.tokens)}</span>
        ) : (
          liveTokens > 0 && (
            <span className="text-amber-400/70" title="tokens (estimativa ao vivo)">
              ~{formatTokens(liveTokens)}
            </span>
          )
        )}
        {m.toolUses > 0 && (
          <span className="inline-flex items-center gap-0.5" title="ferramentas">
            <Wrench size={8} />
            {m.toolUses}
          </span>
        )}
        {/* SM-14: reloginho ANDANDO (rodando) vs duracao final (concluido). */}
        {showLiveClock ? (
          <span
            className="text-amber-400/70 tabular-nums"
            title="tempo decorrido (ao vivo)"
            data-testid={`rail-agent-clock-${node.nodeId}`}
          >
            {formatDuration(liveElapsedMs)}
          </span>
        ) : (
          m.durationMs > 0 && <span title="tempo">{formatDuration(m.durationMs)}</span>
        )}
        {m.costUsd > 0 && (
          <span className="text-zinc-500" title="custo">
            {formatCost(m.costUsd)}
          </span>
        )}
      </div>
    </div>
  );
}

/** Estado por sprint (branch + merge) dentro do grupo da sprint (sec 5.3). */
function SprintStateLine({ state }: { state: RailSprintState }) {
  return (
    <div
      className="mb-1 flex flex-col gap-0.5 rounded bg-zinc-900/40 px-1.5 py-1 text-[9px] text-zinc-500"
      data-testid="rail-sprint-state"
    >
      {state.branch && (
        <div className="flex items-center gap-1" title={state.branch}>
          <GitBranch size={9} className="shrink-0 text-zinc-600" />
          <span className="min-w-0 truncate font-mono text-zinc-400">{state.branch}</span>
        </div>
      )}
      <div className="flex items-center gap-1">
        <span className="text-zinc-600">merge:</span>
        <span className="text-zinc-400">{state.mergeLabel}</span>
      </div>
    </div>
  );
}
