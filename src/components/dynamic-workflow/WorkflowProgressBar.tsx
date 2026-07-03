/**
 * src/components/dynamic-workflow/WorkflowProgressBar.tsx
 *
 * Pipezinho do workflow (SPEC 13.7). COPIA do padrao visual de
 * `PipelineProgressBar` (badge de duas linhas: numero/abreviacao bold + icone de
 * status h-3; stage labels 9px uppercase; conectores h-0.5 green-600/zinc-800;
 * tooltip zinc-900/700 com Custo/Duracao/Tokens), sem editar o original.
 *
 * Diferenca central em relacao ao pipeline (SPEC 13.7.1/2): a barra de fases
 * mostra a TOPOLOGIA ESTATICA do manifest (fases na ordem), nunca a execucao;
 * mas as fases de LOOP podem REGREDIR para running quando o loop volta de Fix
 * para Validar. O conector entre fases so fica verde quando a fase terminou
 * (todos os node_runs daquela fase completados/skipped) - para fases de loop,
 * isso significa que o loop CONVERGIU ou esgotou MAX_ROUNDS.
 *
 * Fonte de dados (SPEC 13.7.6): TUDO derivado de `dynamic_workflow_node_runs`
 * (`nodeId` + `attempt` + `status`) e dos group ids pre-expandidos no manifest
 * (`validators-r0..r2`, `fix-r0..r2`). A UI NUNCA infere rodada/fase por
 * heuristica de nome. As funcoes puras abaixo (`derivePhaseDisplayStatus`,
 * `aggregatePhaseMetrics`, `deriveRoundsFromNodeRuns`, `isLoopPhase`) sao
 * exportadas e reusadas por `WorkflowRoundsBar`/`DynamicWorkflowNodeTimeline`
 * (mantem a derivacao num lugar so, sem arquivo extra fora da lista da sprint).
 */
import { useMemo, useState } from 'react';
import { Check, X, Minus, RotateCcw, Layers, ChevronRight } from 'lucide-react';
import type {
  DynamicWorkflowManifest,
  DynamicWorkflowManifestPhase,
  DynamicWorkflowNode,
  DynamicWorkflowNodeRun,
  DynamicWorkflowNodeStatus,
  DynamicWorkflowRunStatus,
} from '@/types';

// ---------------------------------------------------------------------------
// SM-44: estados TERMINAIS de ENTREGA do run. Gate nodes (incl. os de entrega)
// NUNCA criam node_run (workflow-host-api runGate so escreve status + decisao);
// entao a derivacao por node_runs nunca via a fase de Entrega como concluida -
// ela ficava 'pending' para sempre, mesmo apos `delivered`/`completed`. Quando o
// run alcancou um destes estados, a fase FINAL (e os gate-nodes nunca-iniciados
// dela) colapsa para concluida/pulada em vez de pendente. Status-driven (sem
// regex): so olha `run.status` + metadata do node (`type`/`phaseId`).
// ---------------------------------------------------------------------------

/** True quando o run ja entregou (entrega concluida; closer ou terminal). */
export function isRunDeliveredTerminal(
  runStatus: DynamicWorkflowRunStatus | null | undefined,
): boolean {
  return runStatus === 'delivered' || runStatus === 'completed';
}

// ---------------------------------------------------------------------------
// UX-layout (reqs 4 + 8): a fase de ENTREGA e um GATE, nao uma coluna de fase.
// O header do topo deve mostrar so Planejamento -> Desenvolvimento. A fase de
// Entrega so contem nodes de gate/artifact (gate-delivery-* + delivery-report),
// nenhum trabalho de sprint - gates nao geram node_run, entao ela aparecia cinza
// (pending) para sempre, mesmo num run delivered/completed (o bug ENT cinza).
// Removendo-a da barra de fases:
//   - o header vira PLAN -> DEV (req 4);
//   - o badge ENT cinza some na fonte (req 8);
//   - a entrega passa a ser sinalizada como um GATE (chip de entrega resolvida +
//     banner de gate pendente existente), nao como uma coluna de fase.
// Deteccao SEM regex de nome: a fase de Entrega e a ULTIMA do manifest cujos
// nodes (todos) sao type 'gate' ou 'artifact'. PURA, exportada para teste.
// ---------------------------------------------------------------------------

/**
 * True quando TODOS os nodes da fase (por phaseId) sao do tipo 'gate' ou
 * 'artifact' - i.e. a fase nao carrega trabalho de agente (coder/validador/fix),
 * so o gate de entrega + o relatorio. Sem nodes da fase = false (nao se pode
 * afirmar que e uma fase de gate). NUNCA usa o nome da fase.
 */
export function isDeliveryGatePhase(
  phaseId: string,
  nodes: DynamicWorkflowNode[],
): boolean {
  const inPhase = nodes.filter((n) => n.phaseId === phaseId);
  if (inPhase.length === 0) return false;
  return inPhase.every((n) => n.type === 'gate' || n.type === 'artifact');
}

/**
 * Fases RENDERIZADAS no header do topo (req 4): as fases do manifest MENOS a
 * fase final de ENTREGA (so gate/artifact). So a ULTIMA fase e elegivel ao corte
 * (a entrega vem sempre por ultimo); fases do meio com gates ficam intactas. Se a
 * ultima fase carrega trabalho de agente (nao e so gate/artifact), nada e cortado
 * (fallback defensivo: definicoes sem fase de entrega dedicada renderizam tudo).
 * PURA, exportada para teste.
 */
export function selectRenderedPhases(
  phases: DynamicWorkflowManifestPhase[],
  nodes: DynamicWorkflowNode[],
): DynamicWorkflowManifestPhase[] {
  if (phases.length === 0) return phases;
  const last = phases[phases.length - 1];
  if (isDeliveryGatePhase(last.id, nodes)) {
    return phases.slice(0, -1);
  }
  return phases;
}

// ---------------------------------------------------------------------------
// Derivacao PURA a partir dos node_runs (SPEC 13.7.6). Reusada pela RoundsBar e
// pela timeline. Sem acesso ao store; testavel direto.
// ---------------------------------------------------------------------------

/** Status de exibicao de uma fase na barra (espelha o do pipeline). */
export type WorkflowPhaseDisplayStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'skipped';

/**
 * Group ids canonicos do primeiro template (SPEC 7.5/13.7.6): nodes de loop sao
 * pre-expandidos como `validator-*-r<N>` / `validators-r<N>` e `fix-r<N>`. A
 * deteccao de "fase de loop" e por group id / sufixo de rodada nos node_runs
 * daquela fase, NUNCA por nome livre. Regex unica e o contrato.
 */
const ROUND_SUFFIX_RE = /-r(\d+)$/;

/** Extrai o indice de rodada (`...-r2` -> 2) de um nodeId, ou null se nao houver. */
export function parseRoundIndex(nodeId: string): number | null {
  const m = ROUND_SUFFIX_RE.exec(nodeId);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Uma fase e de LOOP quando ALGUM node_run dela carrega sufixo de rodada
 * (`-rN`). Fonte = node_runs reais (13.7.6), nao o nome da fase.
 */
export function isLoopPhase(
  phaseId: string,
  nodeRuns: DynamicWorkflowNodeRun[],
): boolean {
  return nodeRuns.some(
    (nr) => nr.phaseId === phaseId && parseRoundIndex(nr.nodeId) !== null,
  );
}

/** Precedencia de status quando uma fase tem varios node_runs/attempts. */
function combineNodeStatuses(
  statuses: DynamicWorkflowNodeStatus[],
): WorkflowPhaseDisplayStatus {
  if (statuses.length === 0) return 'pending';
  // running vence tudo: a fase esta ativa (inclui regressao de loop).
  if (statuses.includes('running')) return 'running';
  // failed/blocked sem nada running = falha visivel da fase.
  if (statuses.includes('failed') || statuses.includes('blocked')) return 'failed';
  // interrupted tambem aparece como running-pendente de retomada na barra.
  if (statuses.includes('interrupted')) return 'running';
  if (statuses.includes('pending')) {
    // Ha node ja terminado E node pendente -> a fase ainda esta em curso.
    const anyDone = statuses.some(
      (s) => s === 'completed' || s === 'skipped' || s === 'cancelled',
    );
    return anyDone ? 'running' : 'pending';
  }
  // Todos terminais e nenhum pendente.
  if (statuses.every((s) => s === 'skipped' || s === 'cancelled')) return 'skipped';
  return 'completed';
}

/**
 * Status de exibicao de UMA fase, derivado SOMENTE dos node_runs daquela fase
 * (SPEC 13.7.2/13.7.6). Considera SO a ULTIMA attempt de cada nodeId (a barra
 * reflete o estado atual; o detalhe por attempt fica na timeline/rounds).
 *
 * SM-33: recebe `phaseNodes` (nodes estaticos da fase) como parametro OPCIONAL.
 * Quando presente e a fase tem nodes que NUNCA iniciaram (sem node_run) ao lado
 * de nodes que JA concluiram, os nunca-iniciados sao tratados como `'skipped'`
 * (orfaos pre-expandidos que o loop pulou). Sem `phaseNodes`, comportamento
 * identico ao anterior (compatibilidade com callers que nao tem a lista de nodes).
 *
 * SM-44: recebe `opts` OPCIONAL com `runStatus` + `isFinalPhase`. A fase FINAL
 * (gate de entrega) NUNCA gera node_run, entao `inPhase` fica vazio e a fase
 * aparecia 'pending' para sempre. Quando o run ja entregou (delivered/completed)
 * E esta e a fase final, ela colapsa: gate-nodes nunca-iniciados viram 'skipped'
 * (so um dos gates de entrega - human OU orchestrator - dispara; o outro e orfao
 * permanente), e a fase como um todo resolve para 'completed'. Sem `opts`,
 * comportamento identico ao anterior.
 */
export function derivePhaseDisplayStatus(
  phaseId: string,
  nodeRuns: DynamicWorkflowNodeRun[],
  phaseNodes?: DynamicWorkflowNode[],
  opts?: {
    runStatus?: DynamicWorkflowRunStatus | null;
    /** True quando esta e a fase de Entrega (ultima fase do manifest). */
    isFinalPhase?: boolean;
  },
): WorkflowPhaseDisplayStatus {
  const inPhase = nodeRuns.filter((nr) => nr.phaseId === phaseId);

  // SM-44: fase FINAL de um run que ja entregou. Gate-nodes nao geram node_run,
  // entao a unica fonte de verdade aqui e o run.status terminal. A fase de
  // Entrega resolve para 'completed' (gate resolvido + entrega feita); os gate-
  // nodes nunca-iniciados (o gate de entrega que NAO disparou) ficam 'skipped'.
  const deliveredFinal = !!(opts?.isFinalPhase && isRunDeliveredTerminal(opts?.runStatus));
  if (inPhase.length === 0) {
    return deliveredFinal ? 'completed' : 'pending';
  }

  // Ultima attempt por nodeId (maior `attempt`).
  const latestByNode = new Map<string, DynamicWorkflowNodeRun>();
  for (const nr of inPhase) {
    const prev = latestByNode.get(nr.nodeId);
    if (!prev || nr.attempt > prev.attempt) latestByNode.set(nr.nodeId, nr);
  }

  const ran = Array.from(latestByNode.values()).map((nr) => nr.status);

  // SM-33: nodes estaticos da fase que nunca tiveram run = orfaos pre-expandidos.
  // Se algum node DA FASE ja concluiu (completed/skipped/cancelled), os nunca-
  // iniciados sao pulados (skipped), nao pendentes - para nao contaminar o
  // status da fase com "pendente orfao".
  // SM-44: numa fase FINAL de run entregue, os orfaos (ex: o gate de entrega que
  // nao disparou) tambem viram 'skipped' mesmo que nenhum node tenha gerado run
  // (gate nodes nao geram node_run) - o run.status terminal e a evidencia.
  if (phaseNodes && phaseNodes.length > 0) {
    const anyFinished =
      deliveredFinal ||
      ran.some((s) => s === 'completed' || s === 'skipped' || s === 'cancelled');
    if (anyFinished) {
      for (const node of phaseNodes) {
        if (node.phaseId !== phaseId) continue;
        if (!latestByNode.has(node.nodeId)) {
          // Nunca iniciou e a fase ja tem conclusoes (ou run entregue): orfao pulado.
          ran.push('skipped');
        }
      }
    }
  }

  const combined = combineNodeStatuses(ran);
  // SM-44: num run ja entregue, a fase final nunca fica 'pending'/'running' por
  // causa de gate-nodes orfaos - ela esta concluida (entrega feita). Se houver
  // falha real registrada na fase, preserva 'failed' (nao mascara erro).
  if (deliveredFinal && combined !== 'failed') return 'completed';
  return combined;
}

/** Metricas agregadas de uma fase (SPEC 13.7.4: tooltip soma TODAS as rodadas). */
export interface AggregatedPhaseMetrics {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
  attempts: number;
  /** True quando alguma attempt da fase ficou com custo nao confiavel (9). */
  hasUnknownCost: boolean;
}

/**
 * Soma tokens/custo/duracao de TODAS as attempts de TODOS os nodes da fase
 * (SPEC 13.7.4). Diferente da barra (que olha so a ultima attempt), o tooltip
 * mostra o custo acumulado do loop inteiro.
 */
export function aggregatePhaseMetrics(
  phaseId: string,
  nodeRuns: DynamicWorkflowNodeRun[],
): AggregatedPhaseMetrics {
  const acc: AggregatedPhaseMetrics = {
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    durationMs: 0,
    attempts: 0,
    hasUnknownCost: false,
  };
  for (const nr of nodeRuns) {
    if (nr.phaseId !== phaseId) continue;
    acc.inputTokens += nr.inputTokens;
    acc.outputTokens += nr.outputTokens;
    acc.costUsd += nr.costUsd;
    acc.durationMs += nr.durationMs;
    acc.attempts += 1;
    if (nr.costStatus !== null && nr.costStatus !== 'known') {
      acc.hasUnknownCost = true;
    }
  }
  return acc;
}

/** Estado de uma rodada do loop (RoundsBar; SPEC 13.7.3). */
export type WorkflowRoundDisplayStatus =
  | 'pending'
  | 'running'
  | 'passed'
  | 'failed';

export interface WorkflowRoundInfo {
  /** Indice 0-based da rodada (`-r0` -> 0). O label visual e R{index+1}. */
  index: number;
  status: WorkflowRoundDisplayStatus;
  /** nodeIds que compoem a rodada (`validator-*-rN` + `fix-rN`). */
  nodeIds: string[];
}

/**
 * Deriva as rodadas R0..Rmax do loop a partir dos node_runs (SPEC 13.7.3/6):
 * agrupa por sufixo `-rN` e resolve o status da rodada pela precedencia dos
 * node_runs daquela rodada. NUNCA usa heuristica de nome alem do sufixo de
 * rodada pre-expandido pelo manifest (contrato 7.5). A rodada e:
 * - failed: algum node da rodada failed/blocked;
 * - running: algum node running/interrupted, ou ha node pendente com outro ja
 *   iniciado (a rodada esta em curso);
 * - passed: todos os nodes da rodada completados/skipped;
 * - pending: nenhum node da rodada iniciou ainda.
 */
export function deriveRoundsFromNodeRuns(
  nodeRuns: DynamicWorkflowNodeRun[],
): WorkflowRoundInfo[] {
  const byRound = new Map<number, DynamicWorkflowNodeRun[]>();
  for (const nr of nodeRuns) {
    const idx = parseRoundIndex(nr.nodeId);
    if (idx === null) continue;
    const list = byRound.get(idx) ?? [];
    list.push(nr);
    byRound.set(idx, list);
  }

  const rounds: WorkflowRoundInfo[] = [];
  for (const [index, runs] of Array.from(byRound.entries()).sort(
    (a, b) => a[0] - b[0],
  )) {
    // Ultima attempt por nodeId dentro da rodada.
    const latestByNode = new Map<string, DynamicWorkflowNodeRun>();
    for (const nr of runs) {
      const prev = latestByNode.get(nr.nodeId);
      if (!prev || nr.attempt > prev.attempt) latestByNode.set(nr.nodeId, nr);
    }
    const statuses = Array.from(latestByNode.values()).map((nr) => nr.status);
    const combined = combineNodeStatuses(statuses);
    const status: WorkflowRoundDisplayStatus =
      combined === 'failed'
        ? 'failed'
        : combined === 'running'
          ? 'running'
          : combined === 'pending'
            ? 'pending'
            : 'passed';
    rounds.push({
      index,
      status,
      nodeIds: Array.from(latestByNode.keys()).sort(),
    });
  }
  return rounds;
}

// ---------------------------------------------------------------------------
// Agrupamento por SPRINT (SPEC redesign sec 9 item 5: sprints -> rodadas, SEM
// regex). Os nodes de DESENVOLVIMENTO carregam `sprintId` (`s0`,`s1`...) e
// `roundIndex` EXPLICITOS (materializeSprintPlan / sprint-node-factory.ts).
// A UI agrupa por esses campos em vez de derivar a rodada por sufixo `-rN` (que
// colapsa com `s0-r0`/`s1-r0`). Funcoes PURAS, exportadas para teste e reuso.
// ---------------------------------------------------------------------------

/** Status de exibicao de UMA sprint (precedencia agregada das rodadas). */
export type WorkflowSprintDisplayStatus =
  | 'pending'
  | 'running'
  | 'passed'
  | 'failed';

/** Uma rodada DENTRO de uma sprint (sprint -> rodadas, sec 9.5). */
export interface WorkflowSprintRoundInfo {
  /** roundIndex EXPLICITO do node (0-based); label visual R{index+1}. */
  index: number;
  status: WorkflowRoundDisplayStatus;
  /** nodeIds desta rodada da sprint (coder/validadores/fix). */
  nodeIds: string[];
}

/** Uma sprint agrupada com suas rodadas (sec 9 item 5). */
export interface WorkflowSprintGroup {
  /** `PlannedSprint.id` (`s0`,`s1`...). */
  sprintId: string;
  /** Status agregado da sprint (precedencia das rodadas). */
  status: WorkflowSprintDisplayStatus;
  /** Rodadas da sprint, em ordem de roundIndex. */
  rounds: WorkflowSprintRoundInfo[];
  /** Todos os nodeIds da sprint (todas as rodadas). */
  nodeIds: string[];
}

/**
 * Resolve o status agregado de uma sprint a partir do status das suas rodadas:
 * failed vence (alguma rodada falhou e nao ha rodada posterior em curso); running
 * quando ha rodada em curso; passed quando a ultima rodada passou; pending quando
 * nenhuma rodada iniciou. Reusa a precedencia de combineNodeStatuses via os
 * statuses dos node_runs daquela sprint.
 */
function combineSprintStatus(
  statuses: DynamicWorkflowNodeStatus[],
): WorkflowSprintDisplayStatus {
  const combined = combineNodeStatuses(statuses);
  if (combined === 'failed') return 'failed';
  if (combined === 'running') return 'running';
  if (combined === 'pending') return 'pending';
  return 'passed';
}

/**
 * Agrupa nodes por sprint (EXPLICITO via `node.sprintId`/`node.roundIndex`) e
 * dentro de cada sprint por rodada (sec 9 item 5/9.5). Status derivado dos
 * node_runs (13.7.6), nunca de heuristica de nome. Nodes SEM `sprintId` (de
 * planejamento, ou definicoes legadas) ficam de fora deste agrupamento (a barra
 * de fases ja cobre a topologia). Retorna [] quando nenhum node tem sprint.
 *
 * As rodadas dentro da sprint usam o `roundIndex` EXPLICITO do node; quando o
 * node nao traz roundIndex (legado), a rodada cai em 0 (uma unica rodada). NUNCA
 * usa o regex `-rN`: o agrupamento e 100% por metadata.
 *
 * SM-33: nodes pre-expandidos no manifest que NUNCA iniciaram (sem node_run) ao
 * lado de nodes que JA concluiram na mesma sprint sao orfaos pulados pelo loop.
 * Esses orfaos recebem status efetivo `'skipped'` para nao contaminar a sprint
 * com falso "rodando" (o braco "anyDone + pending = running" do combineNodeStatuses
 * nao se aplica a orfaos nunca-iniciados). A regra so ativa quando a sprint tem
 * algum node que concluiu (completed/skipped/cancelled); sprint totalmente pendente
 * continua como `'pending'`.
 *
 * SM-44: `runStatus` OPCIONAL. Quando o run ja entregou (delivered/completed) a
 * fase de desenvolvimento terminou - nenhuma sprint pode estar genuinamente
 * "rodando" ou com rodada pendente em curso. Nesse estado terminal, orfaos
 * nunca-iniciados de QUALQUER sprint viram 'skipped' (mesmo sprint cujo unico
 * sinal era um node ainda 'pending'), refletindo a verdade do cockpit. Sem
 * `runStatus`, comportamento identico ao SM-33.
 */
export function deriveSprintGroups(
  nodes: DynamicWorkflowNode[],
  nodeRuns: DynamicWorkflowNodeRun[],
  runStatus?: DynamicWorkflowRunStatus | null,
): WorkflowSprintGroup[] {
  // SM-44: run entregue = fase de dev encerrada. Forca o colapso dos orfaos.
  const deliveredTerminal = isRunDeliveredTerminal(runStatus);
  // Mapa nodeId -> { sprintId, roundIndex } pela metadata EXPLICITA dos nodes.
  const sprintOrder: string[] = [];
  const bySprint = new Map<
    string,
    Map<number, { nodeIds: Set<string> }>
  >();
  for (const node of nodes) {
    if (!node.sprintId) continue;
    const round = typeof node.roundIndex === 'number' ? node.roundIndex : 0;
    if (!bySprint.has(node.sprintId)) {
      bySprint.set(node.sprintId, new Map());
      sprintOrder.push(node.sprintId);
    }
    const rounds = bySprint.get(node.sprintId)!;
    if (!rounds.has(round)) rounds.set(round, { nodeIds: new Set() });
    rounds.get(round)!.nodeIds.add(node.nodeId);
  }
  if (sprintOrder.length === 0) return [];

  // Ultima attempt por nodeId (estado atual; o detalhe por attempt fica na
  // timeline). Indexado por nodeId para cruzar com a metadata dos nodes.
  const latestByNode = new Map<string, DynamicWorkflowNodeRun>();
  for (const nr of nodeRuns) {
    const prev = latestByNode.get(nr.nodeId);
    if (!prev || nr.attempt > prev.attempt) latestByNode.set(nr.nodeId, nr);
  }

  /**
   * SM-33: retorna o status EFETIVO de cada node do conjunto, substituindo
   * ausencia de node_run por `'skipped'` quando `sprintHasFinished` e true.
   * Sem conclusao na sprint (sprint totalmente pendente), omite os nunca-
   * iniciados como antes (retorna `[]` para eles) para preservar o `'pending'`
   * correto da sprint.
   */
  const statusesFor = (
    nodeIds: Set<string>,
    sprintHasFinished: boolean,
  ): DynamicWorkflowNodeStatus[] => {
    const out: DynamicWorkflowNodeStatus[] = [];
    for (const id of nodeIds) {
      const nr = latestByNode.get(id);
      if (nr) {
        out.push(nr.status);
      } else if (sprintHasFinished) {
        // Orfao pre-expandido nunca iniciado numa sprint que ja convergiu: pulado.
        out.push('skipped');
      }
      // Sem run e sprint ainda pendente: omite (comportamento anterior).
    }
    return out;
  };

  const groups: WorkflowSprintGroup[] = [];
  for (const sprintId of sprintOrder) {
    const roundsMap = bySprint.get(sprintId)!;

    // SM-33: detecta se a sprint tem ALGUM node que ja concluiu. Usa SO os
    // node_runs (sem a regra de skipped orfao, para evitar auto-referencia).
    const allNodeIdsForCheck = new Set<string>();
    for (const { nodeIds } of roundsMap.values()) {
      for (const id of nodeIds) allNodeIdsForCheck.add(id);
    }
    const sprintHasFinished =
      deliveredTerminal ||
      Array.from(allNodeIdsForCheck).some((id) => {
        const nr = latestByNode.get(id);
        return nr && (nr.status === 'completed' || nr.status === 'skipped' || nr.status === 'cancelled');
      });

    const rounds: WorkflowSprintRoundInfo[] = [];
    const allNodeIds = new Set<string>();
    for (const [index, { nodeIds }] of Array.from(roundsMap.entries()).sort(
      (a, b) => a[0] - b[0],
    )) {
      for (const id of nodeIds) allNodeIds.add(id);
      const combined = combineNodeStatuses(statusesFor(nodeIds, sprintHasFinished));
      const status: WorkflowRoundDisplayStatus =
        combined === 'failed'
          ? 'failed'
          : combined === 'running'
            ? 'running'
            : combined === 'pending'
              ? 'pending'
              : 'passed';
      rounds.push({ index, status, nodeIds: Array.from(nodeIds).sort() });
    }
    groups.push({
      sprintId,
      status: combineSprintStatus(statusesFor(allNodeIds, sprintHasFinished)),
      rounds,
      nodeIds: Array.from(allNodeIds).sort(),
    });
  }
  return groups;
}

// ---------------------------------------------------------------------------
// F6 (sec 5.2 - topo declutter): chip "Sprint atual" (`Sprint 1/6 - R1`). Em vez
// do grid de sprints (`S1[R1 R2 R3]...S6` = poluicao), o topo mostra so um chip
// com a sprint EM CURSO (ou a ultima ativa) e a rodada atual dela. Derivado de
// `deriveSprintGroups` (metadata EXPLICITA sprintId/roundIndex, SEM regex).
// ---------------------------------------------------------------------------

export interface WorkflowSprintChip {
  /** Indice 1-based da sprint atual (para o label `Sprint {index}/{total}`). */
  index: number;
  /** Total de sprints do plano. */
  total: number;
  /** Label da rodada atual da sprint (`R1`), ou null quando a sprint nao iniciou. */
  roundLabel: string | null;
  /** sprintId da sprint atual (para drill-down opcional). */
  sprintId: string;
  /** Status agregado da sprint atual (cor do chip). */
  status: WorkflowSprintDisplayStatus;
}

/**
 * Resolve o chip "Sprint atual" a partir dos grupos de sprint. A sprint "atual"
 * e: a primeira em curso (status running); senao a ultima com alguma rodada
 * iniciada (passed/failed); senao a primeira pendente. A rodada atual e a
 * primeira running da sprint; senao a ultima iniciada; senao a primeira pendente.
 * Retorna null quando nao ha sprints (run sem fase de loop = sem chip). PURA,
 * exportada para teste.
 */
export function deriveCurrentSprintChip(
  nodes: DynamicWorkflowNode[],
  nodeRuns: DynamicWorkflowNodeRun[],
): WorkflowSprintChip | null {
  const groups = deriveSprintGroups(nodes, nodeRuns);
  if (groups.length === 0) return null;

  const total = groups.length;
  // Sprint atual: a running; senao a ultima com rodada iniciada; senao a 1a.
  let currentIdx = groups.findIndex((g) => g.status === 'running');
  if (currentIdx === -1) {
    for (let i = groups.length - 1; i >= 0; i -= 1) {
      if (groups[i].status === 'passed' || groups[i].status === 'failed') {
        currentIdx = i;
        break;
      }
    }
  }
  if (currentIdx === -1) currentIdx = 0;
  const group = groups[currentIdx];

  // Rodada atual: a running; senao a ultima iniciada; senao a 1a pendente.
  let round = group.rounds.find((r) => r.status === 'running') ?? null;
  if (!round) {
    for (let i = group.rounds.length - 1; i >= 0; i -= 1) {
      if (group.rounds[i].status !== 'pending') {
        round = group.rounds[i];
        break;
      }
    }
  }
  if (!round && group.rounds.length > 0) round = group.rounds[0];

  return {
    index: currentIdx + 1,
    total,
    roundLabel: round ? `R${round.index + 1}` : null,
    sprintId: group.sprintId,
    status: group.status,
  };
}

// ---------------------------------------------------------------------------
// Apresentacao
// ---------------------------------------------------------------------------

const STATUS_NUM_COLOR: Record<WorkflowPhaseDisplayStatus, string> = {
  pending: 'text-zinc-600',
  running: 'text-orange-300',
  completed: 'text-green-400',
  failed: 'text-red-400',
  skipped: 'text-zinc-500',
};

function PhaseStatusIcon({ status }: { status: WorkflowPhaseDisplayStatus }) {
  if (status === 'completed') {
    return <Check size={10} strokeWidth={3} className="text-green-400" />;
  }
  if (status === 'running') {
    return (
      <span className="inline-block w-2.5 h-2.5 rounded-full border-2 border-orange-400 border-t-transparent animate-spin" />
    );
  }
  if (status === 'failed') {
    return <X size={10} strokeWidth={3} className="text-red-400" />;
  }
  if (status === 'skipped') {
    return <Minus size={10} strokeWidth={2} className="text-zinc-500" />;
  }
  return (
    <span
      className="inline-block w-2.5 h-2.5 rounded-full"
      style={{ border: '1.5px dashed #52525b' }}
    />
  );
}

function PhaseConnector({ completed }: { completed: boolean }) {
  return (
    <div
      className={`h-0.5 flex-1 mx-0.5 rounded transition-colors ${
        completed ? 'bg-green-600' : 'bg-zinc-800'
      }`}
    />
  );
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}

function formatCost(usd: number): string {
  if (usd < 0.01) return `$${(usd * 100).toFixed(2)}c`;
  return `$${usd.toFixed(3)}`;
}

/** Abreviacao curta da fase (3 letras uppercase) derivada do nome/id. */
function phaseAbbrev(phase: DynamicWorkflowManifestPhase): string {
  const src = (phase.name || phase.id).replace(/[^a-zA-Z0-9]/g, '');
  return src.slice(0, 3).toUpperCase() || phase.id.slice(0, 3).toUpperCase();
}

interface PhaseTooltipProps {
  phase: DynamicWorkflowManifestPhase;
  metrics: AggregatedPhaseMetrics;
  status: WorkflowPhaseDisplayStatus;
  loop: boolean;
  /** Indice da rodada ativa (0-based) quando a fase de loop esta em curso. */
  activeRound: number | null;
  totalRounds: number;
  /**
   * SM-13: alinhamento horizontal do balao para nao CORTAR o conteudo nas bordas.
   * 'left' = primeiras fases (ancora na borda esquerda do badge); 'right' = ultimas
   * (ancora na direita); 'center' = miolo (centralizado, como antes). Derivado do
   * indice da fase vs total no chamador (`tooltipAlign`).
   */
  align: 'left' | 'center' | 'right';
}

/**
 * SM-13: resolve o alinhamento do tooltip pelo indice da fase. As primeiras
 * (ate ~25% do total, ou idx 0) ancoram a esquerda; as ultimas (a partir de ~75%,
 * ou a ultima) a direita; o resto centraliza. Em barras curtas (<=2 fases) so a
 * borda importa. PURA, exportada para teste.
 */
export function tooltipAlign(index: number, total: number): 'left' | 'center' | 'right' {
  if (total <= 1) return 'center';
  if (index === 0) return 'left';
  if (index === total - 1) return 'right';
  if (index <= Math.floor(total * 0.25)) return 'left';
  if (index >= Math.ceil(total * 0.75)) return 'right';
  return 'center';
}

// Posicionamento por alinhamento (SM-13): center mantem o -translate-x-1/2; left
// ancora a borda esquerda do balao no centro do badge; right ancora a direita.
const TOOLTIP_POSITION: Record<'left' | 'center' | 'right', string> = {
  center: 'left-1/2 -translate-x-1/2',
  left: 'left-0',
  right: 'right-0',
};

function PhaseTooltip({
  phase,
  metrics,
  status,
  loop,
  activeRound,
  totalRounds,
  align,
}: PhaseTooltipProps) {
  return (
    <div
      className={`absolute bottom-full mb-2 z-50 pointer-events-none ${TOOLTIP_POSITION[align]}`}
      data-testid={`phase-tooltip-${align}`}
    >
      {/* SM-13: max-w + wrap (sem whitespace-nowrap) para o balao caber e nao
          vazar fora da barra; min-w garante legibilidade das linhas curtas. */}
      <div className="bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-300 break-words shadow-xl min-w-[10rem] max-w-[16rem]">
        <p className="font-semibold text-zinc-100 mb-1">{phase.name}</p>
        {loop && (
          <p className="text-amber-300/80 mb-1 text-[11px]">
            {activeRound !== null
              ? `loop rodada ${activeRound + 1}/${totalRounds}`
              : `loop (${totalRounds} rodadas)`}
          </p>
        )}
        {metrics.attempts > 0 ? (
          <div className="space-y-0.5 text-[11px]">
            <div className="flex gap-3">
              <span className="text-zinc-500">Custo:</span>
              <span className="text-zinc-300">
                {formatCost(metrics.costUsd)}
                {metrics.hasUnknownCost ? ' (parcial)' : ''}
              </span>
            </div>
            <div className="flex gap-3">
              <span className="text-zinc-500">Duracao:</span>
              <span className="text-zinc-300">{formatMs(metrics.durationMs)}</span>
            </div>
            <div className="flex gap-3">
              <span className="text-zinc-500">Tokens in:</span>
              <span className="text-zinc-300">
                {metrics.inputTokens.toLocaleString()}
              </span>
            </div>
            <div className="flex gap-3">
              <span className="text-zinc-500">Tokens out:</span>
              <span className="text-zinc-300">
                {metrics.outputTokens.toLocaleString()}
              </span>
            </div>
            <div className="flex gap-3">
              <span className="text-zinc-500">Tentativas:</span>
              <span className="text-zinc-300">{metrics.attempts}</span>
            </div>
          </div>
        ) : (
          <p className="text-zinc-600 text-[11px]">
            {status === 'pending' ? 'Ainda nao executado' : 'Sem metricas'}
          </p>
        )}
      </div>
      {/* SM-13: a seta aponta para o badge. Center fica no meio; left/right ficam
          junto a borda ancorada (onde o badge esta), nao mais sempre no centro. */}
      <div
        className={
          align === 'left'
            ? 'flex justify-start pl-3'
            : align === 'right'
              ? 'flex justify-end pr-3'
              : 'flex justify-center'
        }
      >
        <div className="w-2 h-2 bg-zinc-900 border-r border-b border-zinc-700 rotate-45 -mt-1" />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

export interface WorkflowProgressBarProps {
  manifest: DynamicWorkflowManifest | null;
  nodeRuns: DynamicWorkflowNodeRun[];
  /**
   * F6 (sec 5.2): nodes do grafo (carregam sprintId/roundIndex EXPLICITOS) para o
   * chip "Sprint atual". Ausente / sem metadata de sprint = sem chip (run sem
   * loop). NUNCA usa regex `-rN` (o chip vem de `deriveCurrentSprintChip`).
   */
  nodes?: DynamicWorkflowNode[];
  /** Fase atual do run (para destaque); opcional, a barra ja deriva por node_runs. */
  currentPhaseId?: string | null;
  /**
   * SM-44: status do run para a derivacao da fase de ENTREGA. Gate nodes nao
   * geram node_run, entao a fase final so resolve via `run.status` terminal
   * (delivered/completed). Ausente = comportamento anterior (por node_runs).
   */
  runStatus?: DynamicWorkflowRunStatus | null;
  onPhaseClick?: (phaseId: string) => void;
  /**
   * F6 (sec 5.2): drill-down OPCIONAL do chip "Sprint atual". Quando presente, o
   * chip vira clicavel e dispara isto com o sprintId (a RunView abre o detalhe da
   * sprint, ex: aba de timeline). Ausente = chip apenas informativo.
   */
  onSprintDrillDown?: (sprintId: string) => void;
}

/**
 * Sequencia de fases (`manifest.phases` por `order`). Cada badge mostra status
 * derivado dos node_runs; fases de loop ganham marcador `RotateCcw` + sufixo de
 * rodada. O conector fica verde so quando AMBAS as fases vizinhas terminaram
 * (loop convergido ou esgotado).
 */
export function WorkflowProgressBar({
  manifest,
  nodeRuns,
  nodes = [],
  currentPhaseId = null,
  runStatus = null,
  onPhaseClick,
  onSprintDrillDown,
}: WorkflowProgressBarProps) {
  const [hovered, setHovered] = useState<string | null>(null);

  const allPhases = useMemo(
    () => (manifest ? [...manifest.phases].sort((a, b) => a.order - b.order) : []),
    [manifest],
  );

  // reqs 4 + 8: o header mostra Planejamento -> Desenvolvimento; a fase de Entrega
  // (so gate/artifact) sai da barra e vira um GATE (chip de entrega resolvida +
  // banner de gate pendente). `allPhases` ainda guarda a topologia completa para o
  // chip de entrega e para a deteccao da fase final (a Entrega cortada).
  const phases = useMemo(
    () => selectRenderedPhases(allPhases, nodes),
    [allPhases, nodes],
  );
  const rounds = useMemo(() => deriveRoundsFromNodeRuns(nodeRuns), [nodeRuns]);
  const totalRounds = rounds.length;
  const activeRoundIndex = useMemo(() => {
    const running = rounds.find((r) => r.status === 'running');
    return running ? running.index : null;
  }, [rounds]);

  // F6 (sec 5.2): chip "Sprint atual" (`Sprint 1/6 - R1`). Substitui o grid de
  // sprints no topo (que vivia na WorkflowRoundsBar). Derivado da metadata
  // EXPLICITA dos nodes (sem regex); null = run sem fase de loop (sem chip).
  const sprintChip = useMemo(
    () => deriveCurrentSprintChip(nodes, nodeRuns),
    [nodes, nodeRuns],
  );

  if (phases.length === 0) {
    return (
      <div className="border-b border-zinc-800 bg-zinc-950/80 px-4 py-3 shrink-0">
        <p className="text-[10px] font-mono text-zinc-600">
          topologia indisponivel (manifest ausente)
        </p>
      </div>
    );
  }

  return (
    <div className="border-b border-zinc-800 bg-zinc-950/80 px-4 py-3 shrink-0">
      {/* F6 (sec 5.2): chip "Sprint atual" no topo, substituindo o grid de sprints.
          So aparece quando ha sprints (run com fase de loop); drill-down opcional. */}
      {sprintChip && (
        <div className="mb-2 flex items-center">
          <SprintChip chip={sprintChip} onDrillDown={onSprintDrillDown} />
        </div>
      )}

      {/* Sem labels de fase em uppercase (pedido do dono): a barra mostra so os nos
          PLA -> DES (numero + abreviacao), compacta. A Entrega NAO aparece na barra
          (e um gate, refletido no fim do run). A cadeia fica compacta (max-w-md,
          alinhada a esquerda) em vez de esticar a tela toda. */}
      <div className="flex items-center max-w-md">
        {phases.map((phase, idx) => {
          const isLast = idx === phases.length - 1;
          // SM-33: passa os nodes estaticos da fase para que orfaos pre-expandidos
          // (nunca iniciados numa fase/sprint que ja convergiu) sejam tratados como
          // 'skipped' em vez de 'pending', evitando o falso "rodando" no cockpit.
          const phaseNodes = nodes.filter((n) => n.phaseId === phase.id);
          // reqs 4 + 8: a fase de ENTREGA saiu da barra (vira chip de gate), entao
          // NENHUMA fase renderizada aqui e a fase final de entrega. O colapso
          // SM-44 (isFinalPhase) NAO se aplica as fases renderizadas - elas derivam
          // status puro dos node_runs. A entrega e refletida pelo chip de entrega.
          const status = derivePhaseDisplayStatus(phase.id, nodeRuns, phaseNodes, {
            runStatus,
            isFinalPhase: false,
          });
          const metrics = aggregatePhaseMetrics(phase.id, nodeRuns);
          const loop = isLoopPhase(phase.id, nodeRuns);
          const isHovered = hovered === phase.id;
          const isCurrent = currentPhaseId === phase.id;
          const clickable = metrics.attempts > 0;

          const thisDone = status === 'completed' || status === 'skipped';
          const nextPhase = phases[idx + 1];
          const nextDone = nextPhase
            ? (() => {
                const nextNodes = nodes.filter((n) => n.phaseId === nextPhase.id);
                const ns = derivePhaseDisplayStatus(nextPhase.id, nodeRuns, nextNodes, {
                  runStatus,
                  isFinalPhase: false,
                });
                return ns === 'completed' || ns === 'skipped';
              })()
            : false;

          return (
            <div key={phase.id} className="flex items-center flex-1 min-w-0">
              <div
                className="relative flex flex-col items-center shrink-0"
                onMouseEnter={() => setHovered(phase.id)}
                onMouseLeave={() => setHovered(null)}
              >
                <div
                  className={`
                    flex flex-col items-center gap-0 transition-all duration-200
                    ${clickable ? 'cursor-pointer hover:opacity-75' : 'cursor-default'}
                    ${isCurrent ? 'ring-1 ring-amber-400/60 rounded px-0.5' : ''}
                  `}
                  onClick={() => {
                    if (clickable && onPhaseClick) onPhaseClick(phase.id);
                  }}
                  role={clickable ? 'button' : undefined}
                  style={{ minWidth: 30 }}
                >
                  <span
                    className={`text-[11px] font-bold leading-none ${STATUS_NUM_COLOR[status]}`}
                  >
                    {idx + 1}
                  </span>
                  <span
                    className={`text-[10px] font-medium leading-none mt-0.5 ${STATUS_NUM_COLOR[status]}`}
                  >
                    {phaseAbbrev(phase)}
                  </span>
                  <div className="mt-1 flex items-center justify-center h-3 gap-0.5">
                    {/* Marcador de loop (SPEC 13.7.1): RotateCcw + sufixo rN. */}
                    {loop && (
                      <span
                        className="inline-flex items-center"
                        data-testid={`loop-marker-${phase.id}`}
                      >
                        <RotateCcw
                          size={9}
                          className={
                            status === 'running'
                              ? 'text-amber-400'
                              : STATUS_NUM_COLOR[status]
                          }
                        />
                        {activeRoundIndex !== null && status === 'running' && (
                          <span className="text-[8px] font-mono text-amber-300 ml-0.5">
                            r{activeRoundIndex + 1}
                          </span>
                        )}
                      </span>
                    )}
                    {!loop && <PhaseStatusIcon status={status} />}
                  </div>
                </div>

                {isHovered && (
                  <PhaseTooltip
                    phase={phase}
                    metrics={metrics}
                    status={status}
                    loop={loop}
                    activeRound={activeRoundIndex}
                    totalRounds={totalRounds}
                    // SM-13: alinha pelo indice para o balao nao cortar nas bordas.
                    align={tooltipAlign(idx, phases.length)}
                  />
                )}
              </div>

              {!isLast && <PhaseConnector completed={thisDone && nextDone} />}
            </div>
          );
        })}

      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// F6 (sec 5.2): chip "Sprint atual" (`Sprint 1/6 - R1`). Substitui o grid de
// sprints no topo. Cor pelo status agregado da sprint; drill-down opcional.
// ---------------------------------------------------------------------------

const SPRINT_CHIP_COLOR: Record<WorkflowSprintDisplayStatus, string> = {
  pending: 'border-zinc-700 bg-zinc-900 text-zinc-400',
  running: 'border-amber-500/50 bg-amber-500/10 text-amber-300',
  passed: 'border-green-700/50 bg-green-600/10 text-green-300',
  failed: 'border-red-500/50 bg-red-500/10 text-red-300',
};

function SprintChip({
  chip,
  onDrillDown,
}: {
  chip: WorkflowSprintChip;
  onDrillDown?: (sprintId: string) => void;
}) {
  const label = `Sprint ${chip.index}/${chip.total}${chip.roundLabel ? ` - ${chip.roundLabel}` : ''}`;
  const className = `flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium ${SPRINT_CHIP_COLOR[chip.status]}`;
  if (onDrillDown) {
    return (
      <button
        type="button"
        onClick={() => onDrillDown(chip.sprintId)}
        className={`${className} cursor-pointer transition-colors hover:brightness-125`}
        title={`Sprint atual: ${chip.sprintId} (${chip.status}). Abrir detalhe da sprint.`}
        data-testid="sprint-chip"
      >
        <Layers size={11} className="shrink-0" />
        <span>{label}</span>
        <ChevronRight size={11} className="shrink-0 opacity-70" />
      </button>
    );
  }
  return (
    <span
      className={className}
      title={`Sprint atual: ${chip.sprintId} (${chip.status})`}
      data-testid="sprint-chip"
    >
      <Layers size={11} className="shrink-0" />
      <span>{label}</span>
    </span>
  );
}
