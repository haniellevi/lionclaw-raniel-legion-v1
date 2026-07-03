/**
 * src/components/dynamic-workflow/DynamicWorkflowRunView.tsx
 *
 * Visao de execucao de um run (SPEC 13.3). Layout dirigido por manifest/nodes
 * (NUNCA PhaseDefinition - SPEC 13.5), fiel ao design system dos pipelines
 * (13.6), com o loop visivel (13.7).
 *
 * LAYOUT F6 (SPEC sec 5 - igual o Claude, limpa):
 *
 *   header (Voltar + nome/status + Pausar/Retomar/Abortar/Resolver-com-agente)
 *   WorkflowProgressBar  (so fases principais + chip "Sprint atual"; sec 5.2 -
 *                         o GRID de sprints saiu do topo, vira o chip)
 *   [banners de decisao pendente / recovery]
 *   -------------------------------------------------------------------------
 *   ESQUERDA (flex-1)            |  DIREITA (rail limpo + abas secundarias lazy)
 *     WorkflowMaestroChat        |    WorkflowCockpitRail (fase/custo/tempo/
 *       (chat do Maestro: tua    |      tokens; agentes AGRUPADOS POR FASE,
 *        msg ECOA, ele responde/ |      colapsavel; estado por sprint)
 *        age; sec 5.1, SB-5/6)   |    abas LAZY: Stream | Nodes | Artefatos |
 *                                |      Custo | Manifest | Linha do tempo
 *   -------------------------------------------------------------------------
 *   DynamicWorkflowGateModal (gate pendente)
 *
 * O stream MUDO + o composer-fila do layout antigo viraram o chat do Maestro a
 * esquerda (SB-5/SB-6). O stream cru + Nodes/Artefatos/Custo/Manifest + a timeline
 * viraram abas SECUNDARIAS lazy a direita (sec 5.1): o chat persiste, o raw e
 * sob demanda (SB-3). O Maestro explica o gate (SB-1), mostra o plano (SB-2) e
 * traduz o banner cru e age (SB-7) via a sua narracao/resposta.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Pause,
  PlayCircle,
  Square,
  LifeBuoy,
  FolderOpen,
  Loader2,
  Camera,
  RotateCcw,
  HelpCircle,
  PanelRightClose,
  PanelRightOpen,
  LayoutDashboard,
} from 'lucide-react';
import { useDynamicWorkflowStore } from '@/stores/dynamic-workflow-store';
import { AbortRunConfirm } from './AbortRunConfirm';
import { deriveRoundsFromNodeRuns } from './WorkflowProgressBar';
import { WorkflowCockpitRail, deriveTouchedFiles } from './WorkflowCockpitRail';
import { WorkflowStreamView } from './WorkflowStreamView';
import { WorkflowEventTimeline } from './WorkflowEventTimeline';
import { DynamicWorkflowNodeTimeline } from './DynamicWorkflowNodeTimeline';
import { WorkflowMaestroChat } from './WorkflowMaestroChat';
import type { ComposerFeedItem } from './InterventionComposer';
import { WorkflowHandoffView } from './WorkflowHandoffView';
import {
  DynamicWorkflowGateModal,
  type GateCheckView,
  type GateFindingView,
} from './DynamicWorkflowGateModal';
import { RecoveryBanner } from './RecoveryBanner';
import type { DynamicWorkflowUIStatus } from '@/stores/dynamic-workflow-store';
// HANDOFF (fim do run): a entrega do contexto ao orquestrador (ensure-session +
// repo-bind + navegacao + setPendingChat) vive no seam central (HandoffButton +
// handoff-to-orchestrator), consumido pelo WorkflowHandoffView. Esta view so monta
// o request (run.projectPath / run.baseBranch) e o beforeHandoff (finalizeWorkflow).

// Abas SECUNDARIAS lazy (sec 5.1): o stream cru e os painates de inspecao + a
// linha do tempo vivem aqui, a direita do chat do Maestro, sob demanda.
type RunTab = 'stream' | 'nodes' | 'artifacts' | 'cost' | 'manifest' | 'timeline';

function formatCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.01) return `$${(usd * 100).toFixed(2)}c`;
  return `$${usd.toFixed(3)}`;
}

// ---------------------------------------------------------------------------
// Inc3: gate checks/findings REAIS a partir da trilha de eventos.
//
// O motor emite um evento `gate-checks` (payload { gateId, mode, ok, failed })
// cada vez que (re)avalia um gate. O modal mostrava [] / [] hardcoded; aqui
// pegamos o ULTIMO evento `gate-checks` (do gate aberto, quando o id confere) e
// mapeamos o payload para as views do modal. PURA, exportada para teste.
//
// O payload e tolerante: `ok`/`failed` sao arrays de strings (ids/labels dos
// checks) OU de objetos { id/label/detail }. `failed` tambem pode trazer findings
// estruturados ({ severity, where, problem, fix }). So derivamos o que reconhece.
// ---------------------------------------------------------------------------

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
}

function checkFromEntry(entry: unknown, ok: boolean): GateCheckView | null {
  if (typeof entry === 'string') {
    return entry.length > 0 ? { id: entry, label: entry, ok } : null;
  }
  const r = asRecord(entry);
  if (!r) return null;
  const id =
    typeof r.id === 'string' ? r.id : typeof r.label === 'string' ? r.label : null;
  if (!id) return null;
  return {
    id,
    label: typeof r.label === 'string' ? r.label : id,
    ok,
    detail: typeof r.detail === 'string' ? r.detail : undefined,
  };
}

function findingFromEntry(entry: unknown): GateFindingView | null {
  const r = asRecord(entry);
  if (!r) return null;
  const problem =
    typeof r.problem === 'string'
      ? r.problem
      : typeof r.detail === 'string'
        ? r.detail
        : null;
  if (!problem) return null;
  return {
    severity: typeof r.severity === 'string' ? r.severity : 'P2',
    where: typeof r.where === 'string' ? r.where : undefined,
    problem,
    fix: typeof r.fix === 'string' ? r.fix : undefined,
  };
}

export function deriveGateViews(
  events: import('@/types').DynamicWorkflowEvent[],
  gateId: string | null,
): { gateChecks: GateCheckView[]; gateFindings: GateFindingView[] } {
  const empty = { gateChecks: [] as GateCheckView[], gateFindings: [] as GateFindingView[] };
  // Os checks DETALHADOS ({ id, label, ok, detail }) vem no payload.checks do
  // evento `gate-blocked` (o instante em que o gate humano/orchestrator trava e o
  // modal abre). O evento `gate-checks` so traz ok(boolean)/failed(number) - um
  // RESUMO, sem o array - entao NAO serve pro modal. Pega o array do ULTIMO
  // `gate-blocked` na trilha (do gate aberto, se o id casar).
  let checksArr: unknown[] | null = null;
  for (const ev of events) {
    if (ev.type !== 'gate-blocked') continue;
    let payload: Record<string, unknown> | null = null;
    try {
      payload = asRecord(ev.payloadJson ? JSON.parse(ev.payloadJson) : null);
    } catch {
      payload = null;
    }
    if (!payload) continue;
    if (gateId && typeof payload.gateId === 'string' && payload.gateId !== gateId) {
      continue;
    }
    if (Array.isArray(payload.checks)) checksArr = payload.checks;
  }
  if (!checksArr) return empty;

  const checks: GateCheckView[] = [];
  const findings: GateFindingView[] = [];
  for (const e of checksArr) {
    const rec = asRecord(e);
    const ok = rec ? rec.ok === true : false;
    const c = checkFromEntry(e, ok);
    if (c) checks.push(c);
    if (!ok) {
      const f = findingFromEntry(e);
      if (f) findings.push(f);
    }
  }
  return { gateChecks: checks, gateFindings: findings };
}

/**
 * Inc6: timestamp (ms) em que a decisao pendente (gate/question) abriu, lido do
 * ULTIMO evento que abre/mantem essa decisao. Alimenta o "aguardando ha Xmin" dos
 * banners. Retorna null quando nao acha (ai o banner mostra so o pulse, sem tempo).
 * PURA, exportada para teste.
 */
export function findPendingOpenedAtMs(
  events: import('@/types').DynamicWorkflowEvent[],
  match: (eventType: string) => boolean,
): number | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!match(ev.type)) continue;
    const ms = Date.parse(ev.createdAt);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

// ---------------------------------------------------------------------------

export interface DynamicWorkflowRunViewProps {
  runId: string;
}

export function DynamicWorkflowRunView({ runId }: DynamicWorkflowRunViewProps) {
  const run = useDynamicWorkflowStore((s) => s.selectedRun);
  const nodes = useDynamicWorkflowStore((s) => s.nodes);
  const nodeRuns = useDynamicWorkflowStore((s) => s.nodeRuns);
  const manifest = useDynamicWorkflowStore((s) => s.manifest);
  const artifacts = useDynamicWorkflowStore((s) => s.artifacts);
  const snapshot = useDynamicWorkflowStore((s) => s.snapshot);
  const nodeStreams = useDynamicWorkflowStore((s) => s.nodeStreams);
  const selectedRoundIndex = useDynamicWorkflowStore((s) => s.selectedRoundIndex);
  const error = useDynamicWorkflowStore((s) => s.error);
  const streamingRunIds = useDynamicWorkflowStore((s) => s.streamingRunIds);

  const events = useDynamicWorkflowStore((s) => s.events);
  const maestroThread = useDynamicWorkflowStore((s) => s.maestroThread);
  const maestroBusyRunIds = useDynamicWorkflowStore((s) => s.maestroBusyRunIds);
  const pendingQuestion = useDynamicWorkflowStore((s) => s.pendingQuestion);
  // HANDOFF: thread do closer (walkthrough da entrega) = conteudo do resumo "como
  // rodar" que o WorkflowHandoffView mostra read-only na fase de fechamento.
  const closerThread = useDynamicWorkflowStore((s) => s.closerThread);
  const closerBusyRunIds = useDynamicWorkflowStore((s) => s.closerBusyRunIds);

  const closeRun = useDynamicWorkflowStore((s) => s.closeRun);
  const pause = useDynamicWorkflowStore((s) => s.pause);
  const resume = useDynamicWorkflowStore((s) => s.resume);
  const scheduleResume = useDynamicWorkflowStore((s) => s.scheduleResume);
  const abort = useDynamicWorkflowStore((s) => s.abort);
  // SM-37: reabrir run abortado (REGRA MAXIMA - recuperabilidade).
  const reopenRun = useDynamicWorkflowStore((s) => s.reopenRun);
  // SM-20: decidir gate pelo store (limpa awaiting + relê estado real do gate).
  const approveGate = useDynamicWorkflowStore((s) => s.approveGate);
  const selectRound = useDynamicWorkflowStore((s) => s.selectRound);
  const getUIStatus = useDynamicWorkflowStore((s) => s.getUIStatus);
  const start = useDynamicWorkflowStore((s) => s.start);
  // F6: chat do Maestro (eco + reuse do caminho de send-message/intervene).
  // O `sendMessage` cru nao e mais usado direto pela RunView (o chat do Maestro
  // ja roteia por ele via sendMaestroMessage); fica no store para outros callers.
  const sendMaestroMessage = useDynamicWorkflowStore((s) => s.sendMaestroMessage);
  const resolveWithCloser = useDynamicWorkflowStore((s) => s.resolveWithCloser);
  const finalizeWorkflow = useDynamicWorkflowStore((s) => s.finalizeWorkflow);
  // S17: jornada de recuperacao (13.8).
  const switchAgent = useDynamicWorkflowStore((s) => s.switchAgent);
  const resetNodeRound = useDynamicWorkflowStore((s) => s.resetNodeRound);
  const scheduledResumeAtMap = useDynamicWorkflowStore((s) => s.scheduledResumeAt);
  // Inc3/Inc5/Inc7: liveness por run (stall do watchdog, feed do narrador). Mapas
  // por runId no store; selecionamos a fatia deste run.
  const stalledByRun = useDynamicWorkflowStore((s) => s.stalledByRun);
  const narrationByRun = useDynamicWorkflowStore((s) => s.narrationByRun);

  const [tab, setTab] = useState<RunTab>('stream');
  const [gateOpen, setGateOpen] = useState(false);
  // req 3: cockpit rail colapsavel (default ABERTO), espelhando o ActivityPanel do
  // chat do orquestrador. Aberto = coluna direita visivel; colapsado = trilho fino
  // com o toggle. Estado local de UI (nao persiste); convive com o collapse por
  // grupo interno do rail.
  const [railOpen, setRailOpen] = useState(true);
  // SM-36: popup de confirmacao antes de abortar (acao semi-destrutiva).
  const [abortConfirmOpen, setAbortConfirmOpen] = useState(false);
  // S17: dialogo inline de troca de agente (provider-limit). { nodeId } aberto.
  const [switchTarget, setSwitchTarget] = useState<{ nodeId: string | null } | null>(null);
  const [switchAgentId, setSwitchAgentId] = useState('');
  // Fase de fechamento: por padrao mostra a tela final (handoff + metricas). O
  // usuario pode abrir a tela ANTERIOR (detalhe do run) e voltar quando quiser.
  const [showRunDetail, setShowRunDetail] = useState(false);

  const scheduledResumeAt = scheduledResumeAtMap[runId] ?? null;
  const stalled = stalledByRun[runId] ?? null;
  const narrationLines = narrationByRun[runId] ?? null;
  // F6: "Maestro pensando" e flag PROPRIO (set no envio, limpo na proxima
  // narracao/done); o WorkflowMaestroChat consome via isBusy.
  const isMaestroBusy = maestroBusyRunIds.has(runId);

  const uiStatus: DynamicWorkflowUIStatus = getUIStatus(runId);
  const isStreaming = streamingRunIds.has(runId);

  const isRunning = uiStatus === 'running' || uiStatus === 'streaming';
  const isPausing = uiStatus === 'pausing';
  // pausing: pause ja foi pedido, aguardando o no encerrar - nao re-pause.
  const isPausable = (isRunning || uiStatus === 'awaiting-user' || uiStatus === 'blocked') && !isPausing;
  const isResumable = uiStatus === 'paused' || uiStatus === 'interrupted';
  // SM-37/SM-51: aborted E failed sao recuperaveis (REGRA MAXIMA - nenhuma morte
  // sem saida); ambos mostram "Reabrir" no header. reopen -> resume re-executa do
  // checkpoint (com SM-50 o re-materialize saneia o plano e segue, sem re-crashar
  // pela mesma causa); branch + WIP + journal preservados pelo failRun/abort.
  const isReopenable = uiStatus === 'aborted' || uiStatus === 'failed';
  // Run criado no modo "Gerar"/"Validar" (pacote pronto, execucao nunca comecou):
  // o start so existia no modo "Executar" do modal; aqui destrava pela tela.
  const isStartable = uiStatus === 'created';
  // SM-37: so completed e verdadeiramente terminal (aborted e recuperavel).
  const isTerminal =
    uiStatus === 'completed' || uiStatus === 'failed';

  // S14: fase de FECHAMENTO (13.3): em `delivered`/`completed` a tela do run vira
  // o chat do closer. `delivered` = walkthrough ativo (Finalizar visivel - AC-28);
  // `completed` = somente leitura com CTA "Novo workflow" (13.8).
  const isClosingPhase = uiStatus === 'delivered' || uiStatus === 'completed';
  // Node em voo (running/blocked): envio do composer vira ajuste enfileirado
  // (13.3.4.1); base no status persistido (nao no UIStatus derivado).
  const nodeInFlight = run?.status === 'running' || run?.status === 'blocked';

  // req 7: pasta do projeto que esta rodando (chip do rodape do chat do Maestro,
  // igual ao orquestrador). worktreePath quando ha worktree; senao o projectPath do
  // input. DECISAO (rev8): este valor (worktree EFEMERO) e INTENCIONAL para o chip
  // do projeto rodando no chat do Maestro (L754) e NAO muda. O HANDOFF usa
  // run.projectPath (persistente, definition.projectPath via get-run) - sao
  // consumidores distintos do mesmo conceito.
  const projectPath = useMemo<string | null>(() => {
    if (run?.worktreePath) return run.worktreePath;
    if (!run?.inputJson) return null;
    try {
      const parsed = JSON.parse(run.inputJson) as { projectPath?: unknown };
      return typeof parsed.projectPath === 'string' ? parsed.projectPath : null;
    } catch {
      return null;
    }
  }, [run?.worktreePath, run?.inputJson]);

  // Nome do run para o request do handoff (label legivel). inputJson carrega `name`
  // (workflow-create.ts); fallback para "Workflow <shortId>" quando ausente.
  const workflowName = useMemo<string>(() => {
    const fallback = `Workflow ${runId.slice(0, 8)}`;
    if (!run?.inputJson) return fallback;
    try {
      const parsed = JSON.parse(run.inputJson) as { name?: unknown };
      return typeof parsed.name === 'string' && parsed.name.trim()
        ? parsed.name
        : fallback;
    } catch {
      return fallback;
    }
  }, [run?.inputJson, runId]);

  // S14: feed do composer = eventos do run + intervencoes (mensagens humanas).
  // Derivado dos eventos carregados (get-events) em ordem de seq. Mostra o tipo
  // do evento (curto) e o node alvo quando houver.
  const composerFeed: ComposerFeedItem[] = useMemo(() => {
    return events
      .slice(-40)
      .map((ev) => ({
        id: `ev-${ev.id}`,
        kind: 'event' as const,
        text: ev.type,
        nodeId: ev.nodeId,
        at: ev.createdAt,
      }));
  }, [events]);

  // Stream por node ordenado: o store guarda um Record; a view quer um array na
  // ordem dos nodes da definition (estavel), com fallback p/ ordem de chegada.
  const streamNodes = useMemo(() => {
    const order = new Map(nodes.map((n, i) => [n.nodeId, i]));
    return Object.values(nodeStreams).sort(
      (a, b) =>
        (order.get(a.nodeId) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(b.nodeId) ?? Number.MAX_SAFE_INTEGER),
    );
  }, [nodeStreams, nodes]);

  // Inc1c: arquivos alterados pelo run, derivados dos tool_call de escrita
  // (Write/Edit/MultiEdit) acumulados nos nodeStreams. Alimenta o painel do rail.
  const touchedFiles = useMemo(() => deriveTouchedFiles(nodeStreams), [nodeStreams]);

  // Inc1: nodes RUNNING (node_runs) que ainda NAO tem stream acumulado (nenhuma
  // entrada em nodeStreams). A WorkflowStreamView usa isto para mostrar um
  // placeholder ATIVO ("aguardando o agente <id>...") em vez do texto morto "sem
  // stream ativo" enquanto o agente esta de pe mas ainda nao emitiu chunk.
  const runningNodeIdsWithoutStream = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const nr of nodeRuns) {
      if (nr.status !== 'running') continue;
      if (seen.has(nr.nodeId)) continue;
      seen.add(nr.nodeId);
      if (!nodeStreams[nr.nodeId]) out.push(nr.nodeId);
    }
    return out;
  }, [nodeRuns, nodeStreams]);

  // Grupo paralelo ativo: nodes da MESMA fase com status running (ex:
  // validadores lado a lado). Derivado dos node_runs (13.7.6), nao de nome.
  const parallelGroupNodeIds = useMemo(() => {
    const runningByPhase = new Map<string, string[]>();
    for (const nr of nodeRuns) {
      if (nr.status !== 'running') continue;
      const list = runningByPhase.get(nr.phaseId) ?? [];
      list.push(nr.nodeId);
      runningByPhase.set(nr.phaseId, list);
    }
    for (const ids of runningByPhase.values()) {
      if (ids.length >= 2) return ids;
    }
    return [];
  }, [nodeRuns]);

  // Historico da rodada selecionada (SPEC 13.7.3): clicar numa rodada abre os
  // nodes daquela rodada (validator-*-rN + fix-rN) na aba Nodes, fonte = os
  // node_runs daquela rodada (13.7.6), nunca heuristica de nome.
  const selectedRoundNodeIds = useMemo(() => {
    if (selectedRoundIndex === null) return null;
    const round = deriveRoundsFromNodeRuns(nodeRuns).find(
      (r) => r.index === selectedRoundIndex,
    );
    return round ? round.nodeIds : null;
  }, [nodeRuns, selectedRoundIndex]);

  // Gate pendente vem do snapshot (13.3.2). Os checks/findings detalhados sao do
  // payload do gate (S11); aqui o snapshot da o prompt e o id. Renderizamos o
  // que houver (defensivo).
  const pendingGate = snapshot?.pendingDecision ?? null;
  // Inc3: checks/findings REAIS do gate. O motor emite um evento `gate-checks`
  // (payload { gateId, mode, ok, failed }) cada vez que reavalia o gate; pegamos
  // o ULTIMO desses na trilha e mapeamos para as views do modal. Antes era [] /
  // [] hardcoded e o modal mostrava "sem checks" mesmo com checks falhando.
  const { gateChecks, gateFindings } = useMemo(
    () => deriveGateViews(events, pendingGate?.id ?? null),
    [events, pendingGate?.id],
  );

  // SM-2 (gate humano leve): so o gate de PLANO (kind 'plan-review' no manifest, a
  // fonte de verdade do contrato) oferece "voltar pro planner". O coordenador (.js)
  // le `decisionPayload.action === 'replan'` SO nesse gate; nos gates de entrega o
  // payload e ignorado, entao nem expomos o botao. Fallback conservador: sem manifest
  // ou gate ausente = sem re-plan (so aprovar/rejeitar).
  const gateAllowsReplan = useMemo(() => {
    if (!pendingGate || pendingGate.type !== 'gate') return false;
    const gate = manifest?.gates.find((g) => g.id === pendingGate.id);
    return gate?.kind === 'plan-review';
  }, [manifest, pendingGate]);

  // SM-4: rotulo do gate KIND-AWARE (fonte de verdade = manifestGate.kind). O
  // `plan-review` pede revisao do PLANO de sprints; os demais gates humanos
  // (delivery/legado) sao merge/aceite da ENTREGA. A UI deriva direto do manifest
  // em vez de confiar no prompt persistido: runs ja bloqueados com o prompt antigo
  // ("merge/aceite da entrega" hardcoded) tambem passam a mostrar o rotulo correto.
  const gateKindLabel = useMemo<string | null>(() => {
    if (!pendingGate || pendingGate.type !== 'gate') return null;
    const gate = manifest?.gates.find((g) => g.id === pendingGate.id);
    if (!gate) return null;
    if (gate.kind === 'plan-review') return 'revise o plano de sprints';
    if (gate.kind === 'delivery') return 'merge/aceite da entrega';
    return null;
  }, [manifest, pendingGate]);

  // Prompt apresentado no banner/modal do gate: usa o rotulo kind-aware da UI
  // quando o manifest o resolve; senao cai para o prompt persistido no snapshot.
  const gatePrompt =
    gateKindLabel ?? pendingGate?.prompt ?? undefined;

  // Inc6: instante (ms) em que a decisao/pergunta pendente abriu, para o
  // "aguardando ha Xmin" dos banners (pulse vivo, nao estado travado). Derivado
  // do ultimo evento que abre cada decisao na trilha.
  const gateOpenedAtMs = useMemo(
    () =>
      findPendingOpenedAtMs(
        events,
        // O evento real que trava o gate e `gate-blocked` (nao contem 'pending'/
        // 'awaiting'); mantemos a heuristica antiga junto por compat.
        (t) =>
          t === 'gate-blocked' ||
          (t.includes('gate') && (t.includes('pending') || t.includes('awaiting'))),
      ),
    [events],
  );
  const questionOpenedAtMs = useMemo(
    () => findPendingOpenedAtMs(events, (t) => t.includes('question')),
    [events],
  );


  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header (padrao DriveControls; sem seletor de autonomia - 13.6) */}
      <div className="flex items-center gap-3 border-b border-zinc-800 bg-zinc-950/80 px-4 py-2.5 shrink-0">
        <button
          type="button"
          onClick={closeRun}
          className="flex items-center gap-1.5 rounded-lg border border-zinc-700 px-2 py-1 text-[11px] text-zinc-300 transition-colors hover:bg-zinc-800"
        >
          <ArrowLeft size={14} />
          Voltar
        </button>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-semibold text-zinc-100">
              {run?.currentPhaseId
                ? `Workflow - ${run.currentPhaseId}`
                : `Workflow ${runId.slice(0, 8)}`}
            </span>
            {(isRunning || isStreaming || isPausing) && (
              <Loader2 size={12} className="animate-spin text-amber-400 shrink-0" />
            )}
          </div>
          {run?.worktreePath && (
            <p className="truncate font-mono text-[10px] text-zinc-600">
              {run.worktreePath}
            </p>
          )}
        </div>

        <div className="ml-auto flex items-center gap-1.5 shrink-0">
          {/* SM-34: enquanto pausando, mostra estado intermediario (no encerrando). */}
          {isPausing && (
            <HeaderButton
              onClick={() => {}}
              disabled
              className="text-amber-300 border-amber-500/30 opacity-70"
              icon={<Loader2 size={12} className="animate-spin" />}
              label="pausando..."
            />
          )}
          {isPausable && (
            <HeaderButton
              onClick={() => void pause(runId)}
              className="text-zinc-300 border-zinc-700 hover:bg-zinc-800"
              icon={<Pause size={12} />}
              label="Parar"
            />
          )}
          {isStartable && (
            <HeaderButton
              onClick={() => void start(runId)}
              className="text-green-400 border-green-500/30 hover:bg-green-500/10"
              icon={<PlayCircle size={12} />}
              label="Iniciar"
            />
          )}
          {isResumable && (
            <HeaderButton
              onClick={() => void resume(runId)}
              className="text-green-400 border-green-500/30 hover:bg-green-500/10"
              icon={<PlayCircle size={12} />}
              label="Retomar"
            />
          )}
          {/* SM-37/SM-51: Reabrir para runs abortados E failed (REGRA MAXIMA -
              recuperabilidade). reopen transiciona terminal -> interrupted e
              re-executa do checkpoint (SM-50 saneia o plano no re-materialize). */}
          {isReopenable && (
            <HeaderButton
              onClick={() => void reopenRun(runId)}
              className="text-amber-400 border-amber-500/30 hover:bg-amber-500/10"
              icon={<RotateCcw size={12} />}
              label="Reabrir"
              title="Retomar do checkpoint (branch e historico preservados)"
            />
          )}
          {/* Resolver com agente (closer): SPEC 13.8 - botao em TODA linha de
              friccao (blocked/interrupted/failed). Abre/retoma a sessao do closer
              com o contexto do problema injetado (resolve-with-closer). Em
              delivered/completed o closer ja e a tela principal (CloserChatView),
              entao o botao do header so aparece fora da fase de fechamento. */}
          {(uiStatus === 'blocked' ||
            uiStatus === 'interrupted' ||
            uiStatus === 'failed') && (
            <HeaderButton
              onClick={() => {
                void resolveWithCloser(
                  runId,
                  'Estado de friccao: usuario pediu ajuda do agente de fechamento.',
                ).then(() => setTab('stream'));
              }}
              className="text-amber-400 border-amber-500/30 hover:bg-amber-500/10"
              icon={<LifeBuoy size={12} />}
              label="Resolver com agente"
              title="Abre o chat do closer com o contexto do problema (8.8)"
            />
          )}
          {/* SM-36: popup de confirmacao antes de abortar (semi-destrutivo). */}
          {!isTerminal && !isReopenable && (
            <HeaderButton
              onClick={() => setAbortConfirmOpen(true)}
              className="text-zinc-400 border-zinc-700 hover:bg-red-500/10 hover:text-red-400"
              icon={<Square size={12} />}
              label="Abortar"
              title="Para a execucao mas preserva tudo (da pra Reabrir)"
            />
          )}
        </div>
      </div>

      {/* Erro */}
      {error && (
        <div className="border-b border-red-500/20 bg-red-500/10 px-4 py-1.5 text-[11px] text-red-300 shrink-0">
          {error}
        </div>
      )}

      {/* Topo declutter (pedido do dono): a barra de fase (nos PLA/DES + chip de
          sprint) foi REMOVIDA - era so ruido ocupando o topo. O chat (esquerda) e o
          cockpit (direita) sobem ate o topo. A fase e a sprint atual ja aparecem no
          Cockpit (campo FASE + chip de sprint no rail). */}

      {/* Gate pendente: banner com CTA para o modal (AC-9). Inc6: pulse dot +
          "aguardando ha Xmin" para parecer estado vivo, nao travado. */}
      {pendingGate && (uiStatus === 'blocked' || uiStatus === 'awaiting-user') && (
        <button
          type="button"
          onClick={() => setGateOpen(true)}
          className="flex items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-left text-[11px] text-amber-200 transition-colors hover:bg-amber-500/15 shrink-0"
          data-testid="gate-pending-banner"
        >
          <PulseDot />
          <span className="font-semibold">Decisao pendente ({pendingGate.type}):</span>
          <span className="truncate">{gatePrompt}</span>
          <PendingWaitedFor openedAtMs={gateOpenedAtMs} />
          <span className="ml-auto rounded-md border border-amber-500/40 px-2 py-0.5 text-amber-300">
            Revisar
          </span>
        </button>
      )}

      {/* Pergunta de agente pendente (13.3.4.2): a attempt segue `running` no DB
          (status NUNCA persistido como awaiting - AC-23); a UI deriva awaiting-user
          do evento `question-pending` + pendingQuestion. A resposta volta para a
          MESMA attempt pelo composer (reply). Banner so quando ha pergunta viva. */}
      {pendingQuestion && (
        <div
          className="flex items-start gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-[11px] text-amber-200 shrink-0"
          data-testid="question-pending-banner"
        >
          <HelpCircle size={13} className="mt-0.5 shrink-0 text-amber-400" />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <PulseDot />
              <span className="font-semibold">O agente perguntou</span>
              {pendingQuestion.nodeId && (
                <span className="font-mono text-amber-300/70">[{pendingQuestion.nodeId}]</span>
              )}
              <PendingWaitedFor openedAtMs={questionOpenedAtMs} />
            </div>
            <p className="break-words text-amber-100/90">{pendingQuestion.prompt}</p>
            <p className="mt-0.5 text-[10px] text-amber-300/60">
              Responda no campo abaixo (a resposta volta para a mesma tentativa).
            </p>
          </div>
        </div>
      )}

      {/* S17: banner da jornada de recuperacao (13.8). Estado NOMEADO + motivo +
          acao de 1 clique por cenario (provider-limit/auth, interrompido,
          policy-changed, falha) + countdown do backoff + "Resolver com agente" em
          toda linha. So aparece em friccao (blocked/interrupted/failed). */}
      <RecoveryBanner
        run={run}
        snapshot={snapshot}
        scheduledResumeAt={scheduledResumeAt}
        stalled={stalled}
        onResume={() => void resume(runId)}
        // SM-51 (REGRA MAXIMA): num run failed o banner oferece Retomar como acao
        // primaria; reopen -> resume re-executa do checkpoint (preserva tudo).
        onReopen={() => void reopenRun(runId)}
        onScheduleResume={() => void scheduleResume(runId)}
        onAbort={() => setAbortConfirmOpen(true)}
        onResolveWithCloser={() => {
          void resolveWithCloser(
            runId,
            'Estado de friccao: usuario pediu ajuda do agente de fechamento.',
          ).then(() => setTab('stream'));
        }}
        onSwitchAgent={(nodeId) => {
          setSwitchAgentId('');
          setSwitchTarget({ nodeId });
        }}
        onResetNode={(nodeId) => {
          if (!nodeId) return;
          void resetNodeRound(runId, nodeId, 'Resetar node/rodada (13.8): refazer do commit anterior.');
        }}
      />

      {/* S17: dialogo inline de troca de agente (provider-limit -> switch-agent).
          Pede o id do agente novo; delega ao store.switchAgent (valida catalogo +
          preflight 8.7 + ampliacao de permissao no main - 14.1.1). */}
      {switchTarget && (
        <div className="flex items-center gap-2 border-b border-amber-500/30 bg-zinc-950/90 px-4 py-2 shrink-0">
          <span className="text-[11px] text-zinc-300">
            Trocar agente do node{' '}
            <span className="font-mono text-amber-300">{switchTarget.nodeId ?? '(atual)'}</span>:
          </span>
          <input
            type="text"
            value={switchAgentId}
            onChange={(e) => setSwitchAgentId(e.target.value)}
            placeholder="id do agente novo"
            className="flex-1 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono text-[11px] text-zinc-200 outline-none focus:border-amber-500/50"
          />
          <button
            type="button"
            disabled={!switchAgentId.trim() || !switchTarget.nodeId}
            onClick={() => {
              const nodeId = switchTarget.nodeId;
              if (!nodeId) return;
              void switchAgent(
                runId,
                nodeId,
                switchAgentId.trim(),
                'Limite do provedor: trocar para outro agente (13.8/14.1.1).',
              ).then(() => setSwitchTarget(null));
            }}
            className="rounded-md border border-green-500/30 px-2 py-1 text-[11px] font-medium text-green-400 transition-colors hover:bg-green-500/10 disabled:opacity-40"
          >
            Trocar
          </button>
          <button
            type="button"
            onClick={() => setSwitchTarget(null)}
            className="rounded-md border border-zinc-700 px-2 py-1 text-[11px] text-zinc-400 transition-colors hover:bg-zinc-800"
          >
            Cancelar
          </button>
        </div>
      )}

      {/* Fase de FECHAMENTO (delivered/completed): a tela vira o HANDOFF pro
          ORQUESTRADOR. Mostra o resumo de "como rodar" (walkthrough do closer,
          read-only) + o botao "Encerrar e abrir no orquestrador". Encerrar (REGRA
          MAXIMA) NAO deleta: finaliza (delivered -> completed, preservado) e passa
          o contexto da entrega ao orquestrador, navegando pro Chat (draft no
          composer pra revisar e enviar). O orquestrador so RECEBE a mensagem: sem
          embed/mistura, sem tocar orchestrator.ts. Substitui as abas/stream/
          composer enquanto durar. */}
      {isClosingPhase && !showRunDetail ? (
        <WorkflowHandoffView
          runId={runId}
          projectName={workflowName}
          status={run?.status ?? uiStatus}
          projectPath={run?.projectPath ?? null}
          branch={run?.baseBranch ?? null}
          closerThread={closerThread}
          closerBusy={closerBusyRunIds.has(runId)}
          nodeRuns={nodeRuns}
          nodes={nodes}
          totalCostUsd={run?.totalCostUsd ?? null}
          onViewDetails={() => setShowRunDetail(true)}
          onFinalize={() => finalizeWorkflow(runId)}
        />
      ) : (
        <>
      {/* Quando o run ja fechou mas o usuario abriu o DETALHE (tela anterior),
          um banner permite voltar pra tela de entrega/metricas. */}
      {isClosingPhase && showRunDetail && (
        <div className="flex items-center gap-2 border-b border-amber-500/20 bg-amber-500/5 px-4 py-1.5 shrink-0">
          <span className="text-[11px] text-amber-300/90">Detalhes do run (encerrado)</span>
          <button
            type="button"
            onClick={() => setShowRunDetail(false)}
            className="ml-auto flex items-center gap-1.5 rounded-lg border border-zinc-700 px-2 py-1 text-[11px] text-zinc-300 transition-colors hover:bg-zinc-800"
            data-testid="back-to-delivery"
          >
            <ArrowLeft size={12} />
            Voltar à entrega
          </button>
        </div>
      )}
      {/* Corpo F6 (sec 5.1): ESQUERDA = chat do Maestro (tua msg ECOA, ele
          responde/age); DIREITA = rail limpo + abas SECUNDARIAS lazy (stream cru,
          inspecao, linha do tempo). O chat persiste; o raw e sob demanda (SB-3). */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
      {/* ESQUERDA: chat do Maestro (substitui o stream mudo + composer-fila;
          SB-5/SB-6). Envio reusa o caminho de send-message/intervene. */}
      <div className="flex flex-1 flex-col overflow-hidden min-h-0">
        <WorkflowMaestroChat
          runId={runId}
          thread={maestroThread}
          isBusy={isMaestroBusy}
          nodeInFlight={Boolean(nodeInFlight)}
          currentNodeId={run?.currentNodeId ?? null}
          canPause={isPausable}
          readOnly={isTerminal}
          projectPath={projectPath}
          onSend={(t) => sendMaestroMessage(runId, t)}
          onPause={() => void pause(runId)}
          onAbort={() => setAbortConfirmOpen(true)}
        />
      </div>

      {/* req 3: rail COLAPSADO = trilho fino com o toggle (espelha o ActivityPanel
          do chat do orquestrador). Nao consome a largura da coluna direita. */}
      {!railOpen && (
        <button
          type="button"
          onClick={() => setRailOpen(true)}
          title="Mostrar cockpit"
          className="group flex w-9 shrink-0 flex-col items-center border-l border-zinc-800 bg-zinc-950/60 py-3 transition-colors hover:bg-zinc-900"
          data-testid="rail-reopen"
        >
          <PanelRightOpen
            size={16}
            className={`transition-colors ${
              isStreaming
                ? 'text-amber-400'
                : 'text-zinc-500 group-hover:text-zinc-300'
            }`}
          />
          {isStreaming && (
            <span className="mt-2 h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
          )}
        </button>
      )}

      {/* DIREITA: rail limpo (topo) + abas SECUNDARIAS lazy (rodape). Mais larga
          que o layout antigo porque agora carrega o raw/inspecao sob demanda.
          req 3: colapsavel; o rail sobe ate o topo da coluna (cabecalho proprio com
          o toggle) e ganha mais altura (flex-[1.6]) para caber mais info. */}
      {railOpen && (
      <div className="flex w-[26rem] shrink-0 flex-col border-l border-zinc-800 min-h-0">
        {/* Cabecalho do cockpit (req 3): titulo + toggle de colapso, no topo da
            coluna direita (mesmo padrao do header do ActivityPanel). */}
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-800 bg-zinc-950/80 px-3 py-2">
          <div className="flex items-center gap-1.5">
            <LayoutDashboard size={13} className="text-zinc-500" />
            <span className="text-[11px] font-medium text-zinc-300">Cockpit</span>
            {isStreaming && (
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
            )}
          </div>
          <button
            type="button"
            onClick={() => setRailOpen(false)}
            title="Ocultar cockpit"
            className="text-zinc-500 transition-colors hover:text-zinc-300"
            data-testid="rail-collapse"
          >
            <PanelRightClose size={15} />
          </button>
        </div>
        {/* Rail do cockpit: fase/custo/tempo/tokens + agentes agrupados por fase.
            req 3: ganha mais altura (flex-[1.6]) para subir ate o topo e caber
            mais info; as abas secundarias lazy ficam no rodape (flex-1). */}
        <div className="flex min-h-0 flex-[1.6] overflow-hidden border-b border-zinc-800">
          <WorkflowCockpitRail
            run={run}
            nodeRuns={nodeRuns}
            nodes={nodes}
            manifest={manifest}
            isStreaming={isStreaming}
            touchedFiles={touchedFiles}
            // SM-14: stream por node -> estimativa de tokens AO VIVO nas linhas.
            nodeStreams={nodeStreams}
            narration={
              narrationLines && narrationLines.length > 0 ? (
                <NarrationFeed lines={narrationLines} />
              ) : isRunning && run?.currentNodeId ? (
                // SM-32 (c): liveness entre marcos. Quando ha narracoes persistidas
                // elas aparecem acima (NarrationFeed); quando a janela entre marcos
                // ainda nao gerou narracao (ex: validadores 4-7min), mostra o node
                // em execucao como indicador de progresso. Derivado do currentNodeId
                // do run (atualizado pelo motor a cada node-started); sem chamada ao
                // modelo - puro estado de UI.
                <span className="font-mono text-[10px] text-zinc-500">
                  trabalhando... (no {run.currentNodeId} rodando)
                </span>
              ) : undefined
            }
          />
        </div>

        {/* Abas SECUNDARIAS lazy (sec 5.1): stream cru + Nodes/Artefatos/Custo/
            Manifest + Linha do tempo. So a aba ativa monta (lazy). */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex items-center gap-1 overflow-x-auto border-b border-zinc-800 px-2 shrink-0">
            {(
              [
                ['stream', 'Stream'],
                ['nodes', 'Nodes'],
                ['artifacts', 'Artefatos'],
                ['cost', 'Custo'],
                ['manifest', 'Manifest'],
                ['timeline', 'Linha do tempo'],
              ] as [RunTab, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`whitespace-nowrap px-2.5 py-1.5 text-[10px] font-medium transition-colors border-b-2 -mb-px ${
                  tab === key
                    ? 'border-amber-500 text-amber-300'
                    : 'border-transparent text-zinc-500 hover:text-zinc-300'
                }`}
              >
                {label}
                {key === 'artifacts' && artifacts.length > 0 && (
                  <span className="ml-1 text-zinc-600">({artifacts.length})</span>
                )}
              </button>
            ))}
          </div>

          <div className="flex flex-1 flex-col overflow-hidden min-h-0">
            {tab === 'stream' && (
              <WorkflowStreamView
                nodes={streamNodes}
                parallelGroupNodeIds={parallelGroupNodeIds}
                pendingNodeIds={runningNodeIdsWithoutStream}
              />
            )}
            {tab === 'nodes' && (
              <div className="flex flex-1 flex-col overflow-hidden min-h-0">
                {selectedRoundNodeIds && (
                  <div
                    className="flex items-center gap-2 border-b border-amber-500/20 bg-amber-500/5 px-4 py-1.5 text-[11px] text-amber-200 shrink-0"
                    data-testid="round-filter-banner"
                  >
                    <RotateCcw size={11} className="shrink-0" />
                    <span className="font-semibold">
                      Rodada {selectedRoundIndex !== null ? selectedRoundIndex + 1 : ''}
                    </span>
                    <span className="text-amber-300/70">
                      {selectedRoundNodeIds.length} nodes
                    </span>
                    <button
                      type="button"
                      onClick={() => selectRound(null)}
                      className="ml-auto rounded-md border border-amber-500/30 px-2 py-0.5 text-amber-300 transition-colors hover:bg-amber-500/10"
                    >
                      Ver todas
                    </button>
                  </div>
                )}
                <DynamicWorkflowNodeTimeline
                  manifest={manifest}
                  nodes={nodes}
                  nodeRuns={nodeRuns}
                  filterNodeIds={selectedRoundNodeIds}
                />
              </div>
            )}
            {tab === 'artifacts' && <ArtifactsTab artifacts={artifacts} />}
            {tab === 'cost' && (
              <CostTab nodeRuns={nodeRuns} totalCostUsd={run?.totalCostUsd ?? 0} />
            )}
            {tab === 'manifest' && (
              <ManifestTab
                run={run}
                lastCheckpointAt={snapshot?.lastCheckpointAt ?? null}
                nodeCount={nodes.length}
              />
            )}
            {/* Linha do tempo condensada (timeline de eventos + intervencoes),
                agora aba lazy em vez de fixa no rodape do rail (sec 5.1/5.3). */}
            {tab === 'timeline' && <WorkflowEventTimeline feed={composerFeed} />}
          </div>
        </div>
      </div>
      )}
      </div>
        </>
      )}

      {/* SM-36: popup de confirmacao de abortar (semi-destrutivo: para mas preserva). */}
      {abortConfirmOpen && (
        <AbortRunConfirm
          runId={runId}
          onCancel={() => setAbortConfirmOpen(false)}
          onConfirm={() => {
            setAbortConfirmOpen(false);
            void abort(runId);
          }}
        />
      )}

      {/* Modal de gate (AC-9) */}
      {pendingGate && (
        <DynamicWorkflowGateModal
          open={gateOpen}
          gateId={pendingGate.id}
          mode="human"
          prompt={gatePrompt}
          checks={gateChecks}
          findings={gateFindings}
          allowReplan={gateAllowsReplan}
          onClose={() => setGateOpen(false)}
          onDecide={async (decision, reason) => {
            // SM-2: "replan" e um approve carregando payload { action: 'replan' };
            // o coordenador (.js) le esse payload no gate de plano e roda mais uma
            // rodada de planner com os findings (em vez de materializar as-is).
            const input =
              decision === 'replan'
                ? {
                    decision: 'approve' as const,
                    payload: { action: 'replan' },
                    ...(reason ? { reason } : {}),
                  }
                : { decision, ...(reason ? { reason } : {}) };
            // SM-20: via store.approveGate - limpa otimisticamente o awaiting e relê
            // run+snapshot na hora, para o banner "pendente" NAO grudar apos decidir.
            return await approveGate(runId, pendingGate.id, input);
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Subcomponentes
// ---------------------------------------------------------------------------

function HeaderButton({
  onClick,
  className,
  icon,
  label,
  title,
  disabled,
}: {
  onClick: () => void;
  className: string;
  icon: React.ReactNode;
  label: string;
  title?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors disabled:opacity-40 ${className}`}
    >
      {icon}
      {label}
    </button>
  );
}

/**
 * Inc6: pulse dot ambar (estado vivo). Animacao via Tailwind `animate-pulse`; sem
 * texto, so o sinal de "isto esta vivo, aguardando voce" nos banners pendentes.
 */
function PulseDot() {
  return (
    <span className="relative flex h-2 w-2 shrink-0" aria-hidden data-testid="pulse-dot">
      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-60" />
      <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-400" />
    </span>
  );
}

/** Formata ms decorridos como "Xmin" / "Xs" (granularidade de banner, nao relogio). */
function formatWaited(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  return `${min}min`;
}

/**
 * Inc6: "aguardando ha Xs/Xmin" ao vivo. SM-3: enquanto o gate esta aberto ha
 * menos de 1min, o tick e de 1s para os segundos CONTAREM de verdade (antes era
 * 30s fixo e o banner ficava travado em "0s" os primeiros 30 segundos). Passado
 * 1min a granularidade vira de minuto, entao tick de 30s ja basta. Null
 * openedAtMs = nao mostra (so o pulse). Limpa o timer no unmount (convencao de
 * listeners do renderer).
 */
function PendingWaitedFor({ openedAtMs }: { openedAtMs: number | null }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (openedAtMs === null) return;
    // O intervalo se ajusta ao tempo decorrido: 1s no primeiro minuto (segundos
    // visiveis), 30s depois. Reagenda a cada tick para nao prender no passo fino.
    let id: ReturnType<typeof setInterval>;
    const schedule = () => {
      const elapsedMs = Date.now() - openedAtMs;
      const stepMs = elapsedMs < 60_000 ? 1_000 : 30_000;
      id = setInterval(() => {
        setNowMs(Date.now());
        // Cruzou 1min: troca o passo fino pelo grosso (sem 1s desnecessario).
        if (Date.now() - openedAtMs >= 60_000 && stepMs === 1_000) {
          clearInterval(id);
          schedule();
        }
      }, stepMs);
    };
    schedule();
    return () => clearInterval(id);
  }, [openedAtMs]);
  if (openedAtMs === null) return null;
  return (
    <span
      className="rounded-md border border-amber-500/40 px-1.5 py-0.5 font-mono text-[10px] text-amber-300/80"
      data-testid="pending-waited-for"
    >
      aguardando ha {formatWaited(Math.max(0, nowMs - openedAtMs))}
    </span>
  );
}

/**
 * Inc7 (narrador): feed curto do "o que esta acontecendo" no rail. Mostra as
 * ultimas linhas (a mais recente, ultima do array, destacada). Renderer puro.
 */
function NarrationFeed({ lines }: { lines: string[] }) {
  const lastIndex = lines.length - 1;
  return (
    <div className="flex flex-col gap-0.5" data-testid="narration-feed">
      {lines.map((line, i) => (
        <p
          key={`${i}-${line.slice(0, 12)}`}
          className={
            i === lastIndex
              ? 'text-[11px] leading-relaxed text-zinc-200'
              : 'text-[10px] leading-relaxed text-zinc-500'
          }
        >
          {line}
        </p>
      ))}
    </div>
  );
}

function ArtifactsTab({
  artifacts,
}: {
  artifacts: import('@/types').DynamicWorkflowArtifact[];
}) {
  if (artifacts.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center text-[11px] text-zinc-600">
        Nenhum artefato gerado ainda.
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5 p-4 overflow-y-auto">
      {artifacts.map((a) => (
        <div
          key={a.id}
          className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2"
        >
          <FolderOpen size={13} className="text-zinc-500 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-mono text-[11px] text-zinc-300">{a.path}</p>
            <p className="font-mono text-[9px] text-zinc-600">
              {a.kind} · {a.sha256.slice(0, 12)}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void window.lionclaw.shell.showInFolder(a.path)}
            className="rounded p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-300"
            title="Mostrar na pasta"
          >
            <FolderOpen size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

function CostTab({
  nodeRuns,
  totalCostUsd,
}: {
  nodeRuns: import('@/types').DynamicWorkflowNodeRun[];
  totalCostUsd: number;
}) {
  if (nodeRuns.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center text-[11px] text-zinc-600">
        Sem metricas de custo por node ainda.
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1 p-4 overflow-y-auto">
      <div className="mb-2 flex items-center justify-between text-[11px]">
        <span className="text-zinc-500">Custo total do run</span>
        <span className="font-mono font-bold text-white">{formatCost(totalCostUsd)}</span>
      </div>
      <div className="grid grid-cols-[1fr_auto_auto_auto] gap-x-4 gap-y-1 text-[10px]">
        <span className="text-zinc-600 uppercase tracking-wider">node / attempt</span>
        <span className="text-zinc-600 uppercase tracking-wider text-right">in/out</span>
        <span className="text-zinc-600 uppercase tracking-wider text-right">custo</span>
        <span className="text-zinc-600 uppercase tracking-wider text-right">runtime</span>
        {nodeRuns.map((nr) => (
          <Row key={nr.id} nr={nr} />
        ))}
      </div>
    </div>
  );
}

function Row({ nr }: { nr: import('@/types').DynamicWorkflowNodeRun }) {
  const costUnknown = nr.costStatus !== null && nr.costStatus !== 'known';
  return (
    <>
      <span className="font-mono text-zinc-300 truncate">
        {nr.nodeId} <span className="text-zinc-600">#{nr.attempt}</span>
      </span>
      <span className="font-mono text-zinc-500 text-right">
        {nr.inputTokens}/{nr.outputTokens}
      </span>
      <span
        className={`font-mono text-right ${costUnknown ? 'text-zinc-600' : 'text-zinc-300'}`}
        title={costUnknown ? `custo nao confiavel: ${nr.costStatus}` : undefined}
      >
        {costUnknown ? '?' : formatCost(nr.costUsd)}
      </span>
      <span className="font-mono text-zinc-500 text-right">{nr.runtime ?? '-'}</span>
    </>
  );
}

function ManifestTab({
  run,
  lastCheckpointAt,
  nodeCount,
}: {
  run: import('@/types').DynamicWorkflowRun | null;
  lastCheckpointAt: string | null;
  nodeCount: number;
}) {
  return (
    <div className="flex flex-col gap-2 p-4 overflow-y-auto text-[11px]">
      <Field label="Definition" value={run?.definitionId ?? '-'} mono />
      <Field label="Modo de workspace" value={run?.workspaceMode ?? '(nao decidido)'} />
      <Field label="Branch base" value={run?.baseBranch ?? '-'} mono />
      <Field label="Commit base" value={run?.baseCommitSha?.slice(0, 12) ?? '-'} mono />
      <Field label="Worktree" value={run?.worktreePath ?? '-'} mono />
      <Field
        label="Ultimo checkpoint"
        value={lastCheckpointAt ?? '(nenhum)'}
        icon={<Camera size={11} className="text-zinc-500" />}
      />
      <Field label="Nodes" value={String(nodeCount)} />
    </div>
  );
}

function Field({
  label,
  value,
  mono,
  icon,
}: {
  label: string;
  value: string;
  mono?: boolean;
  icon?: React.ReactNode;
}) {
  return (
    <div className="flex items-start gap-3">
      <span className="w-36 shrink-0 text-zinc-600">{label}</span>
      <span className={`min-w-0 break-all text-zinc-300 ${mono ? 'font-mono' : ''}`}>
        {icon && <span className="mr-1 inline-flex align-middle">{icon}</span>}
        {value}
      </span>
    </div>
  );
}
