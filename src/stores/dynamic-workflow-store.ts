/**
 * src/stores/dynamic-workflow-store.ts
 *
 * Store Zustand do dominio Dynamic Workflow Pipe (SPEC-010, S07 - UI shell).
 * Mantem a lista de runs, o run selecionado, os nodes e os eventos do run
 * aberto, e expoe acoes finas que delegam para `window.lionclaw.dynamicWorkflow`
 * (preload da S01). Sem logica de motor: a tela e operacional (13.3.4); todo
 * estado real vem do main por IPC read-only + broadcast `dynamic-workflow:stream`.
 *
 * Derivacao de UIStatus (SPEC 10.2 / 13.3.4): `awaiting-user` e `streaming` sao
 * estados de UI DERIVADOS em runtime e NUNCA persistidos. A coluna `status` do
 * run no DB so guarda os valores de DynamicWorkflowRunStatus; aqui o seletor
 * `deriveWorkflowUIStatus` aplica a precedencia decision-pending > streaming >
 * status-do-DB, espelhando o `deriveUIStatus` dos pipelines (precedencia das
 * convencoes de status do app).
 *
 * Nao persiste nada em localStorage: a lista e os detalhes sao sempre relidos
 * do main (fonte da verdade). Diferente do pipeline-store, que cacheia estado
 * de fase por projeto, este shell e stateless entre sessoes.
 */
import { create } from 'zustand';
import type {
  DynamicWorkflowRun,
  DynamicWorkflowRunStatus,
  DynamicWorkflowNode,
  DynamicWorkflowNodeRun,
  DynamicWorkflowNodeStatus,
  DynamicWorkflowEvent,
  DynamicWorkflowArtifact,
  DynamicWorkflowManifest,
  DynamicWorkflowMessage,
  DynamicWorkflowSnapshot,
  DynamicWorkflowStreamChunk,
  DynamicWorkflowIntervention,
  DynamicWorkflowGateDecisionInput,
} from '@/types';
import type { WorkflowNodeStreamState } from '@/components/dynamic-workflow/WorkflowStreamView';

/**
 * SM-1: marcador (sentinela) que o chat do Maestro carrega no slot de
 * `attachments` do canal `dynamic-workflow:send-message` para sinalizar ao handler
 * do main "RODE o Maestro de verdade" (em vez de enfileirar ajuste, que e o
 * caminho do composer de intervencao S14). Renderer e main nao compartilham
 * import (fronteira de processo), entao o valor e DUPLICADO aqui: DEVE bater
 * EXATAMENTE com `MAESTRO_CHAT_MARKER` de
 * `electron/main/dynamic-workflows/run-maestro-chat.ts`.
 */
const MAESTRO_CHAT_MARKER = '__lionclaw_maestro_chat__';

// ---------------------------------------------------------------------------
// S14: thread do closer + pergunta de agente pendente.
//
// AO VIVO a thread do closer/Maestro cresce pelo broadcast `dynamic-workflow:
// stream` (`kind: 'closer'`/`'narrator'`). P0-RECOVERY adicionou o canal
// `dynamic-workflow:get-messages`: na revisita/reabertura (ou apos restart) os dois
// threads sao RE-HIDRATADOS do DB (mensagens ja persistidas) por `openRun`, e os
// deltas que ainda chegarem so ESTENDEM (reconcile preserva a cauda viva). A
// pergunta de agente (13.3.4.2) deriva `awaiting-user` de um evento
// `question-pending` do motor (a attempt segue `running` no DB - status NUNCA
// persistido como awaiting; AC-23).
// ---------------------------------------------------------------------------

/** Uma mensagem da thread do closer (origem: stream kind 'closer' ou eco humano). */
export interface CloserThreadMessage {
  id: string;
  /** 'closer' = resposta do agente; 'human' = mensagem do usuario (eco otimista). */
  role: 'closer' | 'human';
  content: string;
}

/**
 * F6: uma mensagem da thread do MAESTRO (chat do run, lado esquerdo da RunView).
 * O Maestro (SPEC 4.2) narra PROATIVO/SELETIVO, responde e AGE por conversa. A
 * thread junta:
 *  - 'user'    = a mensagem do humano (eco otimista no envio, SB-5/SB-6: o
 *                composer-fila vira chat que ECOA);
 *  - 'maestro' = a narracao/resposta do Maestro, alimentada pelo broadcast
 *                `dynamic-workflow:stream` com `kind: 'narrator'` (substitui o
 *                narrador one-way; SPEC 4.2). Os marcos crus (gate/falha/fase)
 *                chegam como linhas do Maestro - ele TRADUZ o banner (SB-7).
 *
 * Reusa o caminho de envio EXISTENTE (`sendMessage` -> IPC send-message ->
 * runner.intervene); o chat do Maestro nao adiciona canal IPC novo (containment).
 */
export interface MaestroThreadMessage {
  id: string;
  /** 'user' = humano (eco); 'maestro' = narracao/resposta do Maestro (kind narrator). */
  role: 'user' | 'maestro';
  content: string;
  /**
   * SM-18: TRUE enquanto esta bolha esta sendo CONSTRUIDA por deltas do stream
   * (`kind: 'narrator'`). Os deltas seguintes do MESMO turno CRESCEM esta bolha em
   * vez de criar uma nova por delta (o bug: cada delta virava bolha, cortando
   * palavras). A bolha e SELADA (streaming=false) no fim do turno (novo envio do
   * humano ou re-hidratacao). Apenas role 'maestro' usa este flag.
   */
  streaming?: boolean;
}

/** Pergunta de agente pendente (13.3.4.2): node bloqueado na tool, aguarda humano. */
export interface DynamicWorkflowPendingQuestion {
  /** Node que fez a pergunta (quando o evento traz). */
  nodeId: string | null;
  /** Texto da pergunta (do payload do evento, houver). */
  prompt: string;
}

/**
 * SM-12: build EM CURSO (gerar-e-iniciar nao-bloqueante). Quando o humano dispara a
 * criacao, o modal FECHA na hora e o build segue em background; a lista mostra um
 * card "criando workflow..." com cronometro ate o pacote ficar pronto e o run real
 * aparecer. E estado de UI PURO (transiente, NUNCA persistido): representa uma
 * OPERACAO em voo, nao um workflow. Por isso NAO viola a REGRA MAXIMA - nao ha
 * plano/sprints/codigo a perder (o run so existe quando o build conclui). Um build
 * que FALHA fica visivel (status 'failed' + erro) para o humano ver e refazer; ele
 * some so quando o humano o descarta (dismiss) ou refaz - nunca apaga dado de run.
 */
export interface DynamicWorkflowPendingBuild {
  /** Id transiente do build (UI only). */
  id: string;
  /** Nome informado (ou rotulo derivado do projeto) para o card. */
  name: string;
  /** Caminho do projeto (mostrado no card). */
  projectPath: string;
  /** Epoch ms do inicio (cronometro do card). */
  startedAt: number;
  /** 'building' em voo; 'failed' quando o generate-and-start falhou. */
  status: 'building' | 'failed';
  /** Mensagem de erro quando status 'failed'. */
  error?: string;
  /** runId resultante (preenchido no sucesso, antes do dismiss/loadRuns). */
  runId?: string;
}

/**
 * Inc3: quantas linhas do feed do narrador (kind 'narrator') guardamos por run.
 * O rail do cockpit mostra um feed curto (as ultimas linhas); o store retem so as
 * ultimas N para nao crescer sem limite num run longo. A linha mais recente fica
 * por ultimo no array (a UI destaca a cauda).
 */
export const NARRATION_FEED_LIMIT = 6;

// ---------------------------------------------------------------------------
// UIStatus derivado (SPEC 10.2 / 13.3.4): superset do status do DB com os
// estados que NUNCA ficam persistidos. `awaiting-user` vem de uma decisao
// pendente (gate/question/budget/provider/error); `streaming` vem de um node
// ativo emitindo chunks. Precedencia: awaiting-user > streaming > status do DB.
// ---------------------------------------------------------------------------

export type DynamicWorkflowUIStatus =
  | DynamicWorkflowRunStatus
  | 'streaming'
  | 'awaiting-user'
  | 'pausing';

/**
 * Aplica a precedencia de UIStatus para um run. Funcao PURA (sem acesso ao
 * store), exportada para teste unitario direto.
 * - awaitingUser=true vence tudo (humano precisa decidir): vira 'awaiting-user';
 * - pausing=true: pause foi pedido mas o no corrente ainda nao encerrou;
 * - senao, streaming=true vira 'streaming';
 * - senao, o status cru do DB.
 * Estados terminais (completed/aborted/failed) ignoram flags transientes: um
 * run encerrado nao "espera voce" nem "streama" mesmo se um flag stale ficou.
 */
export function deriveWorkflowUIStatus(
  status: DynamicWorkflowRunStatus,
  flags: { isStreaming?: boolean; awaitingUser?: boolean; isPausing?: boolean } = {},
): DynamicWorkflowUIStatus {
  if (status === 'completed' || status === 'aborted' || status === 'failed') {
    return status;
  }
  if (flags.awaitingUser) return 'awaiting-user';
  if (flags.isPausing) return 'pausing';
  if (flags.isStreaming) return 'streaming';
  return status;
}

// ---------------------------------------------------------------------------
// Derivacao de node_runs a partir da trilha de eventos (SPEC 13.7.6).
//
// Nao existe canal IPC dedicado para node_runs (os 21 canais sao fechados e a
// golden de canais e fixa). A janela do renderer para o ciclo de vida dos nodes
// e a trilha `dynamic_workflow_events` (get-events) + o broadcast
// `dynamic-workflow:stream` com `kind: 'runner'`. O runner (S11) emite eventos
// de node carregando, no `payloadJson`, o snapshot do node_run daquele momento.
//
// `deriveNodeRunsFromEvents` reduz esses eventos para um array de
// DynamicWorkflowNodeRun (a forma EXATA que a barra/rounds/timeline/metrics
// consomem). E DEFENSIVA: so usa eventos cujo payload tem a forma minima de um
// node_run (runId/nodeId/attempt/status); ignora o resto. Mantem por
// (nodeId, attempt) o ULTIMO payload visto (eventos sao monotonicos por seq).
//
// Esta derivacao e best-effort no S10 (o contrato fino do payload e da S11);
// os componentes e os testes recebem node_runs DIRETO como dado, sem depender
// dela. Quando o runner existir, o mapeamento fica num lugar so, aqui.
// ---------------------------------------------------------------------------

const NODE_RUN_STATUSES = new Set<DynamicWorkflowNodeStatus>([
  'pending',
  'running',
  'completed',
  'failed',
  'blocked',
  'skipped',
  'interrupted',
  'cancelled',
]);

function isNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function num(v: unknown, fallback = 0): number {
  return isNumber(v) ? v : fallback;
}

/**
 * Extrai um node_run de um payload de evento, ou null se o payload nao tem a
 * forma minima. Tolerante: campos ausentes viram defaults; so exige
 * nodeId(string) + attempt(number) + status valido.
 */
export function nodeRunFromEventPayload(
  runId: string,
  payload: unknown,
): DynamicWorkflowNodeRun | null {
  if (payload === null || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  const nodeId = p.nodeId;
  const attempt = p.attempt;
  const status = p.status;
  if (typeof nodeId !== 'string') return null;
  if (!isNumber(attempt)) return null;
  if (typeof status !== 'string' || !NODE_RUN_STATUSES.has(status as DynamicWorkflowNodeStatus)) {
    return null;
  }
  return {
    id: typeof p.id === 'string' ? p.id : `${nodeId}#${attempt}`,
    runId,
    nodeId,
    phaseId: typeof p.phaseId === 'string' ? p.phaseId : '',
    type: (typeof p.type === 'string' ? p.type : 'agent') as DynamicWorkflowNodeRun['type'],
    agentId: typeof p.agentId === 'string' ? p.agentId : null,
    status: status as DynamicWorkflowNodeStatus,
    attempt,
    inputHash: typeof p.inputHash === 'string' ? p.inputHash : null,
    policyHash: typeof p.policyHash === 'string' ? p.policyHash : null,
    policySnapshotJson: typeof p.policySnapshotJson === 'string' ? p.policySnapshotJson : '{}',
    inputJson: typeof p.inputJson === 'string' ? p.inputJson : '{}',
    outputHash: typeof p.outputHash === 'string' ? p.outputHash : null,
    outputJson: typeof p.outputJson === 'string' ? p.outputJson : null,
    error: typeof p.error === 'string' ? p.error : null,
    failureClass: (typeof p.failureClass === 'string'
      ? p.failureClass
      : null) as DynamicWorkflowNodeRun['failureClass'],
    inputTokens: num(p.inputTokens),
    outputTokens: num(p.outputTokens),
    cacheReadTokens: num(p.cacheReadTokens),
    cacheCreationTokens: num(p.cacheCreationTokens),
    costUsd: num(p.costUsd),
    costStatus: typeof p.costStatus === 'string' ? p.costStatus : null,
    tokenStatus: typeof p.tokenStatus === 'string' ? p.tokenStatus : null,
    costUnknownReason: typeof p.costUnknownReason === 'string' ? p.costUnknownReason : null,
    metricsMetadataJson: typeof p.metricsMetadataJson === 'string' ? p.metricsMetadataJson : '{}',
    model: typeof p.model === 'string' ? p.model : null,
    runtime: typeof p.runtime === 'string' ? p.runtime : null,
    provider: typeof p.provider === 'string' ? p.provider : null,
    toolUses: num(p.toolUses),
    apiRequests: num(p.apiRequests),
    durationMs: num(p.durationMs),
    startedAt: typeof p.startedAt === 'string' ? p.startedAt : null,
    completedAt: typeof p.completedAt === 'string' ? p.completedAt : null,
  };
}

/**
 * Reduz a trilha de eventos a um array de node_runs (ultimo por nodeId+attempt).
 * Eventos sem forma de node_run sao ignorados. Resultado ordenado por
 * (nodeId, attempt) para estabilidade de render.
 */
/**
 * Status de node derivado do TIPO do evento. Os emits de lifecycle do host-api
 * carregam nodeId/type no NIVEL do evento mas NAO `status` no payload; sem este
 * mapeamento o `deriveNodeRunsFromEvents` nao achava status e TODO node ficava
 * "pendente" (tela parecia morta mesmo com o run avancando). checkpoint-saved
 * marca o node de checkpoint como concluido.
 */
function statusFromEventType(type: string): DynamicWorkflowNodeStatus | null {
  switch (type) {
    case 'node-started':
      return 'running';
    case 'node-completed':
    case 'checkpoint-saved':
      return 'completed';
    case 'node-failed':
      return 'failed';
    default:
      return null;
  }
}

export function deriveNodeRunsFromEvents(
  runId: string,
  events: DynamicWorkflowEvent[],
): DynamicWorkflowNodeRun[] {
  const byKey = new Map<string, DynamicWorkflowNodeRun>();
  for (const ev of events) {
    let payload: Record<string, unknown> = {};
    try {
      const parsed = ev.payloadJson ? JSON.parse(ev.payloadJson) : null;
      if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
    } catch {
      // payload ilegivel: ainda derivamos status/nodeId do PROPRIO evento.
    }
    // Status: payload.status (legado) OU derivado do tipo do evento. nodeId:
    // payload OU nivel do evento. Eventos sem node (run-started/phase-changed)
    // caem fora (sem status/nodeId), entao sao ignorados naturalmente.
    const enriched: Record<string, unknown> = {
      ...payload,
      nodeId:
        typeof payload.nodeId === 'string' ? payload.nodeId : (ev.nodeId ?? undefined),
      status:
        typeof payload.status === 'string' ? payload.status : statusFromEventType(ev.type),
      attempt: typeof payload.attempt === 'number' ? payload.attempt : 1,
      phaseId:
        typeof payload.phaseId === 'string' ? payload.phaseId : (ev.phaseId ?? ''),
    };
    const nr = nodeRunFromEventPayload(runId, enriched);
    if (!nr) continue;
    byKey.set(`${nr.nodeId}#${nr.attempt}`, nr);
  }
  return Array.from(byKey.values()).sort((a, b) =>
    a.nodeId === b.nodeId ? a.attempt - b.attempt : a.nodeId.localeCompare(b.nodeId),
  );
}

/** Parse tolerante do manifest da definition (coluna manifest_json crua). */
export function parseManifest(json: string | null | undefined): DynamicWorkflowManifest | null {
  if (!json) return null;
  try {
    const v: unknown = JSON.parse(json);
    if (v && typeof v === 'object' && Array.isArray((v as { phases?: unknown }).phases)) {
      return v as DynamicWorkflowManifest;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Topologia de fases derivada dos nodes ESTATICOS da definition (get-nodes).
 *
 * Nao ha canal IPC para a definition completa (manifest_json), entao a barra de
 * progresso reconstroi a topologia a partir dos `phaseId` dos nodes: ordem das
 * fases = ordem da PRIMEIRA aparicao do phaseId na lista de nodes (que ja vem
 * ordenada pela CRUD na ordem do manifest). Isto e fiel a SPEC 13.5/13.7.1
 * ("fases vindas do manifest, nao de PhaseDefinition"): os phaseId sao os do
 * manifest, persistidos por node. Nome da fase = phaseId humanizado (a barra so
 * tem o id; o nome rico viria do manifest_json se houvesse canal).
 */
export function deriveManifestFromNodes(
  nodes: DynamicWorkflowNode[],
): DynamicWorkflowManifest | null {
  if (nodes.length === 0) return null;
  const seen = new Set<string>();
  const phases: DynamicWorkflowManifest['phases'] = [];
  for (const n of nodes) {
    const pid = n.phaseId || 'sem-fase';
    if (seen.has(pid)) continue;
    seen.add(pid);
    phases.push({
      id: pid,
      name: pid.replace(/[-_]/g, ' '),
      order: phases.length,
    });
  }
  return {
    version: 1,
    name: 'workflow',
    phases,
    nodes: [],
    parallelism: { maxConcurrentAgents: 1, parallelWritersAllowed: false },
    gates: [],
    estimate: { minUsd: 0, maxUsd: 0, unknownCostNodes: [] },
  };
}

// ---------------------------------------------------------------------------
// Estado do store
// ---------------------------------------------------------------------------

interface DynamicWorkflowState {
  // Lista de runs (tela "Workflows Dinamicos", 13.1).
  runs: DynamicWorkflowRun[];
  isLoading: boolean;
  error: string | null;

  // Run aberto no detalhe (RunView - S10).
  selectedRunId: string | null;
  selectedRun: DynamicWorkflowRun | null;
  nodes: DynamicWorkflowNode[];
  events: DynamicWorkflowEvent[];
  // Estado do run aberto (S10): artefatos, snapshot, node_runs derivados dos
  // eventos (13.7.6), manifest parseado, stream por node e grupo paralelo ativo.
  artifacts: DynamicWorkflowArtifact[];
  snapshot: DynamicWorkflowSnapshot | null;
  /** node_runs derivados da trilha de eventos (fonte da barra/rounds/timeline). */
  nodeRuns: DynamicWorkflowNodeRun[];
  /** Manifest parseado da definition do run aberto (topologia da barra). */
  manifest: DynamicWorkflowManifest | null;
  /** Stream acumulado por node (chunks `kind: 'node'`), p/ a WorkflowStreamView. */
  nodeStreams: Record<string, WorkflowNodeStreamState>;
  /** Rodada selecionada na RoundsBar (index 0-based); null = ativa. */
  selectedRoundIndex: number | null;
  /** S14: thread do closer (alimentada por chunks `kind: 'closer'` + ecos humanos). */
  closerThread: CloserThreadMessage[];
  /**
   * F6: thread do MAESTRO do run aberto (chat do lado esquerdo da RunView).
   * Mensagens do usuario (eco) + narracao/resposta do Maestro (chunks `kind:
   * 'narrator'`). Por-run; zera ao trocar de run (openRun). NAO persiste em
   * localStorage (mesma regra do closerThread): a narracao re-chega pelo stream.
   */
  maestroThread: MaestroThreadMessage[];
  /** S14: pergunta de agente pendente (13.3.4.2); null quando nao ha. */
  pendingQuestion: DynamicWorkflowPendingQuestion | null;

  /**
   * SM-12: builds EM CURSO (gerar-e-iniciar nao-bloqueante). Cada entrada e um
   * card "criando workflow..." na lista enquanto o pacote e gerado em background.
   * Transiente (NUNCA persistido). Removido ao concluir (o run real aparece) ou
   * descartado pelo humano se falhar.
   */
  pendingBuilds: DynamicWorkflowPendingBuild[];

  // Derivacao de UIStatus por run (10.2/13.3.4): flags transientes (NUNCA
  // persistidas) alimentadas pelo broadcast `dynamic-workflow:stream`. Chave =
  // runId. Limpas em done/terminal.
  streamingRunIds: Set<string>;
  awaitingUserRunIds: Set<string>;
  /**
   * SM-34: runs em que pause foi pedido mas o no corrente ainda nao encerrou.
   * Setado quando chega o evento `pause-requested`; limpo em `run-paused`,
   * `run-aborted`, ou qualquer evento terminal. Nunca persistido.
   */
  pausingRunIds: Set<string>;

  // ---- Selectors ----

  /** UIStatus derivado de um run (precedencia awaiting > streaming > DB). */
  getUIStatus: (runId: string) => DynamicWorkflowUIStatus;

  // ---- Actions ----

  /** Carrega a lista de runs do main (IPC read-only da S01). */
  loadRuns: () => Promise<void>;

  /** Abre um run: seta id e relê run/nodes/events do main. */
  openRun: (runId: string) => Promise<void>;

  /** Fecha o detalhe (volta para a lista). */
  closeRun: () => void;

  /** Seleciona uma rodada na RoundsBar (null = volta para a ativa). */
  selectRound: (index: number | null) => void;

  /** Cria um workflow a partir de SPEC (modal/preview da S09 e adiante). */
  createFromSpec: (
    data: Parameters<typeof window.lionclaw.dynamicWorkflow.createFromSpec>[0],
  ) => Promise<
    { runId: string; fallback?: boolean; fallbackReason?: string } | { error: string }
  >;

  /** Gera o pacote E inicia o run (modo Executar do modal; IPC generate-and-start). */
  generateAndStart: (
    data: Parameters<typeof window.lionclaw.dynamicWorkflow.generateAndStart>[0],
  ) => Promise<
    { runId: string; fallback?: boolean; fallbackReason?: string } | { error: string }
  >;

  /**
   * SM-12: gera-e-inicia NAO-BLOQUEANTE. Cria um card "criando workflow..." na
   * lista (pendingBuilds) e dispara o generate-and-start em BACKGROUND, retornando
   * NA HORA (o modal pode fechar). Quando o pacote conclui: remove o card e relê a
   * lista (o run real aparece). Em erro: o card fica como 'failed' (com o motivo)
   * para o humano ver e refazer - REGRA MAXIMA preservada (nenhum dado de run e
   * perdido; o run so existe quando o build conclui). Retorna o id do build.
   */
  generateAndStartBackground: (
    data: Parameters<typeof window.lionclaw.dynamicWorkflow.generateAndStart>[0],
  ) => string;

  /** SM-12: descarta um card de build (so faz sentido para builds 'failed'). */
  dismissPendingBuild: (buildId: string) => void;

  /** Cria a partir de um pacote workflow.js ja existente. */
  createFromWorkflow: (
    data: Parameters<typeof window.lionclaw.dynamicWorkflow.createFromWorkflow>[0],
  ) => Promise<{ runId: string } | { error: string }>;

  /** Inicia um run criado (start real chega na S11). */
  start: (runId: string) => Promise<void>;
  /** Pausa um run em execucao. */
  pause: (runId: string) => Promise<void>;
  /** Retoma um run pausado/interrompido. */
  resume: (runId: string) => Promise<void>;
  /**
   * S17/13.8/R2-F4: AGENDA a retomada de um run (botao "Agendar retomada"). Reusa
   * o canal `dynamic-workflow:resume` com o param opcional de agendamento (sem
   * canal IPC novo). `delayMs` opcional (default: janela de provedor ~5min); o
   * motor persiste o timestamp-alvo e dispara a nova attempt ao vencer (timer).
   */
  scheduleResume: (runId: string, delayMs?: number) => Promise<void>;
  /** Aborta um run (preserva branch por default). */
  abort: (runId: string) => Promise<void>;

  /**
   * SM-37 (REGRA MAXIMA): reabre um run abortado, transicionando-o para
   * `interrupted` e re-executando do checkpoint. Branch/checkpoints/journal
   * sao preservados; so o delete explicito apaga dados.
   */
  reopenRun: (runId: string) => Promise<void>;

  /**
   * P0-RECOVERY (REGRA MAXIMA): apaga um workflow run. UNICA acao destrutiva do
   * dominio; so o botao "Deletar workflow" da lista (com confirmacao) a chama. Para
   * a execucao antes de remover. Em sucesso fecha o detalhe (se era o aberto) e
   * recarrega a lista. Retorna erro ou ok.
   */
  deleteWorkflow: (runId: string) => Promise<{ ok: true } | { error: string }>;

  /**
   * SM-20 (gate banner reflete a decisao REAL): decide um gate humano via IPC,
   * limpa OTIMISTICAMENTE o `awaitingUserRunIds` e recarrega run/snapshot na hora
   * (sem esperar o evento), para o banner "Decisao pendente" NAO grudar em
   * "pendente" depois de decidido. Retorna o erro (string) ou null.
   */
  approveGate: (
    runId: string,
    gateId: string,
    decision: DynamicWorkflowGateDecisionInput,
  ) => Promise<string | null>;

  /** Intervencao auditavel (reply/adjust/replan/set-autonomy/...). */
  intervene: (
    runId: string,
    intervention: DynamicWorkflowIntervention,
  ) => Promise<void>;

  // ---- S14: composer / replan / closer / finalize ----

  /** Composer de intervencoes (13.3.4.1): texto -> adjust/reply via send-message. */
  sendMessage: (runId: string, message: string) => Promise<{ ok: true } | { error: string }>;

  /**
   * F6: chat do MAESTRO (SB-5/SB-6). Eco OTIMISTA da mensagem do humano na
   * maestroThread (role 'user') e roteia pelo MESMO caminho do composer
   * (`sendMessage` -> IPC send-message -> runner.intervene). A resposta/acao do
   * Maestro volta como narracao (`kind: 'narrator'`) e vira mensagem role
   * 'maestro' na thread. Marca `maestroBusyRunIds` ate a proxima narracao/done.
   * Sem canal IPC novo (containment).
   */
  sendMaestroMessage: (
    runId: string,
    message: string,
  ) => Promise<{ ok: true } | { error: string }>;

  /** Replan estrutural (14.1.1): nova definition version com linkagem 22.7. */
  requestReplan: (
    runId: string,
    request: Parameters<typeof window.lionclaw.dynamicWorkflow.requestReplan>[1],
  ) => Promise<{ ok: true; definitionId?: string } | { error: string }>;

  /** "Resolver com agente" (13.8): abre/retoma a sessao do closer com o motivo. */
  resolveWithCloser: (runId: string, reason: string) => Promise<{ ok: true } | { error: string }>;

  /** Conversa do closer (canal dedicado - 14.1): mensagem humana -> turno do closer. */
  sendCloserMessage: (runId: string, message: string) => Promise<{ ok: true } | { error: string }>;

  /** Finalizar Workflow (human-only, so em delivered - 14.1): delivered -> completed. */
  finalizeWorkflow: (runId: string) => Promise<{ ok: true } | { error: string }>;

  // ---- S17: jornada de recuperacao (13.8) ----

  /**
   * S17/13.8/14.1.1: Trocar agente de um node pendente/interrompido. Via
   * `intervene` ({ type: 'switch-agent' }): o handler valida catalogo + preflight
   * 8.7 + ampliacao de permissao e gera nova definition version (parent/supersedes).
   */
  switchAgent: (
    runId: string,
    nodeId: string,
    newAgentId: string,
    reason: string,
  ) => Promise<{ ok: true } | { error: string }>;

  /**
   * S17/13.8: "Resetar node/rodada" = nova definition version focada no node
   * (requestReplan scope 'node') + o usuario retoma. O git reset ao commit do node
   * anterior e do motor no proximo start/resume (8.6.1/13.8). `instruction` vira o
   * "nao faca X" opcional (adjust-next-node embutido no replan).
   */
  resetNodeRound: (
    runId: string,
    nodeId: string,
    reason: string,
  ) => Promise<{ ok: true; definitionId?: string } | { error: string }>;

  /**
   * S17/13.8: countdown do backoff por run. Alimentado pelos eventos
   * `node-retry-scheduled`/`resume-scheduled`/`resume-rearmed` do motor (S17), que
   * carregam `nextAttemptAt`/`scheduledResumeAt` no payload. null = sem retomada
   * agendada. A UI mostra "nova tentativa em 2min" e zera ao disparar/cancelar.
   */
  scheduledResumeAt: Record<string, string>;

  /**
   * Inc3: stall na UI. O watchdog do runner emite `node-stalled` (payload com
   * `message` "sem progresso ha Xmin") e pausa o run. Guardamos por run o motivo +
   * o instante para o RecoveryBanner renderizar o cenario 'stall' (motivo +
   * Retomar/Abortar). null/ausente = sem stall. Limpa quando o run retoma/avanca.
   */
  stalledByRun: Record<string, { message: string; at: string }>;

  /**
   * Inc3: feed do narrador IA por run (chunks `kind: 'narrator'`, type 'text').
   * Acumulamos as ultimas NARRATION_FEED_LIMIT linhas do run aberto; o RunView
   * passa essa lista ao WorkflowCockpitRail (painel "O que esta acontecendo"). A
   * cauda e a linha mais recente. Limpa ao trocar de run (openRun).
   */
  narrationByRun: Record<string, string[]>;

  /**
   * Inc3: flag "closer digitando" por run. Setada quando sendCloserMessage /
   * resolveWithCloser disparam um turno; limpa quando chega o proximo chunk
   * `kind: 'closer'` ou um `done` do run. O CloserChatView consome isto via
   * RunView (isBusy), em vez do flag de streaming de node (que so reflete chunks
   * `kind: 'node'`).
   */
  closerBusyRunIds: Set<string>;

  /**
   * F6: flag "Maestro pensando/agindo" por run. Setada quando sendMaestroMessage
   * dispara um turno; limpa quando chega a proxima narracao (`kind: 'narrator'`)
   * ou um `done` do run. O WorkflowMaestroChat consome isto via RunView (isBusy).
   */
  maestroBusyRunIds: Set<string>;

  /** Registra o listener do broadcast `dynamic-workflow:stream`. Retorna cleanup. */
  init: () => () => void;

  // ---- Internal stream handler ----
  _handleStreamChunk: (chunk: DynamicWorkflowStreamChunk) => void;

  /**
   * Inc3: agenda (debounce trailing) o refetch do run apos uma rajada de eventos
   * do motor. Coalescido por runId; o ultimo evento da janela dispara UM
   * loadRuns()+openRun(). Interno, exposto para teste.
   */
  _scheduleRunnerReload: (runId: string) => void;
}

// Helpers imutaveis para os Sets transientes (Zustand exige nova referencia).
function withAdded(set: Set<string>, id: string): Set<string> {
  if (set.has(id)) return set;
  const next = new Set(set);
  next.add(id);
  return next;
}

function withRemoved(set: Set<string>, id: string): Set<string> {
  if (!set.has(id)) return set;
  const next = new Set(set);
  next.delete(id);
  return next;
}

/**
 * Acumula um chunk `kind: 'node'` no estado de stream do node (imutavel).
 * Texto concatena; tool_call vira um item; o node fica marcado streaming.
 * Exportada para teste direto do reducer de stream.
 */
export function accumulateNodeStream(
  streams: Record<string, WorkflowNodeStreamState>,
  chunk: DynamicWorkflowStreamChunk,
): Record<string, WorkflowNodeStreamState> {
  const nodeId = chunk.nodeId;
  if (!nodeId) return streams;
  const prev: WorkflowNodeStreamState =
    streams[nodeId] ??
    {
      nodeId,
      label: nodeId,
      status: 'running',
      text: '',
      toolCalls: [],
      isStreaming: true,
    };
  const next: WorkflowNodeStreamState = {
    ...prev,
    status: 'running',
    isStreaming: true,
  };
  if (chunk.type === 'text' && chunk.content) {
    next.text = prev.text + chunk.content;
  } else if (chunk.type === 'tool_call' && chunk.toolName) {
    next.toolCalls = [
      ...prev.toolCalls,
      { toolName: chunk.toolName, detail: chunk.content },
    ];
  }
  return { ...streams, [nodeId]: next };
}

/**
 * Extrai o texto da pergunta do payload de um evento `question-pending`
 * (13.3.4.2). O payload do motor (S11) e tolerante: tenta `prompt`/`question`/
 * `message`; cai para um texto neutro quando nao ha. Exportada para teste.
 */
export function extractQuestionPrompt(payload: unknown): string {
  if (payload && typeof payload === 'object') {
    const p = payload as Record<string, unknown>;
    const candidate = p.prompt ?? p.question ?? p.message;
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return 'O agente fez uma pergunta e aguarda sua resposta.';
}

/**
 * S17/13.8: extrai o timestamp-alvo da retomada agendada do payload de um evento
 * do motor (`node-retry-scheduled` -> `nextAttemptAt`; `resume-scheduled`/
 * `resume-rearmed` -> `scheduledResumeAt`). Retorna null quando nao ha. Exportada
 * para teste direto.
 */
export function extractScheduledResumeAt(payload: unknown): string | null {
  if (payload && typeof payload === 'object') {
    const p = payload as Record<string, unknown>;
    const candidate = p.nextAttemptAt ?? p.scheduledResumeAt;
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}

/**
 * Inc3: extrai a mensagem do payload de um evento `node-stalled` (watchdog do
 * runner: "sem progresso ha Xmin"). Tolerante: tenta `message`/`reason`; cai para
 * um texto neutro. Exportada para teste direto.
 */
export function extractStallMessage(payload: unknown): string {
  if (payload && typeof payload === 'object') {
    const p = payload as Record<string, unknown>;
    const candidate = p.message ?? p.reason;
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return 'O node parou de progredir e o watchdog pausou o run.';
}

/**
 * Inc7 (narrador): acumula uma linha de narracao no feed do run, mantendo so as
 * ultimas `limit` linhas (a cauda e a mais recente). Linhas vazias/whitespace sao
 * ignoradas. Funcao PURA, exportada para teste do reducer.
 */
export function appendNarrationLine(
  feed: string[] | undefined,
  line: string,
  limit = NARRATION_FEED_LIMIT,
): string[] {
  const trimmed = line.trim();
  if (trimmed.length === 0) return feed ?? [];
  const next = [...(feed ?? []), trimmed];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

/**
 * SM-18: acumula um delta de narracao (`kind: 'narrator'`) na thread do Maestro.
 * Se a ULTIMA mensagem ja for uma bolha do Maestro EM CONSTRUCAO (streaming),
 * CRESCE ela (content += delta). Senao, abre uma bolha nova marcada streaming.
 * Assim o turno inteiro vira UMA bolha que cresce, em vez de uma bolha por delta
 * (o bug que cortava palavras). PURA, exportada para teste do reducer.
 */
export function appendMaestroNarratorDelta(
  thread: MaestroThreadMessage[],
  delta: string,
): MaestroThreadMessage[] {
  if (!delta) return thread;
  const last = thread[thread.length - 1];
  if (last && last.role === 'maestro' && last.streaming) {
    const grown: MaestroThreadMessage = {
      ...last,
      content: last.content + delta,
    };
    return [...thread.slice(0, -1), grown];
  }
  return [
    ...thread,
    {
      id: `maestro-${Date.now()}-${thread.length}`,
      role: 'maestro',
      content: delta,
      streaming: true,
    },
  ];
}

/**
 * SM-18: SELA a bolha do Maestro em construcao (streaming -> false) no fim do
 * turno. Chamado ao enviar um novo turno do humano e na re-hidratacao, para que o
 * proximo delta abra uma bolha nova em vez de crescer a anterior. PURA.
 */
export function sealMaestroStreamingBubble(
  thread: MaestroThreadMessage[],
): MaestroThreadMessage[] {
  const last = thread[thread.length - 1];
  if (!last || last.role !== 'maestro' || !last.streaming) return thread;
  return [...thread.slice(0, -1), { ...last, streaming: false }];
}

/**
 * SM-23: acrescenta uma narracao de MARCO como ENTRADA PROPRIA (bolha sealed) na
 * thread do Maestro. Diferente de `appendMaestroNarratorDelta` (que CRESCE a bolha
 * de streaming do CHAT do Maestro, SM-18), cada marco e uma linha autonoma: primeiro
 * SELA qualquer bolha de streaming em voo (para o delta seguinte do chat abrir bolha
 * nova) e depois adiciona uma bolha NOVA, ja sealed, so com o texto deste marco.
 *
 * Por que separado: o mesmo `kind: 'narrator'` carrega o streaming do chat (deltas)
 * E a narracao de marco (chunk completo, `final: true`). Concatenar marcos
 * consecutivos na mesma bolha gerava o "muro" repetitivo (cada marco re-descrevia o
 * projeto). Com uma bolha por marco, o chat mostra uma entrada curta por marco. PURA.
 */
export function appendMaestroMilestoneNarration(
  thread: MaestroThreadMessage[],
  text: string,
): MaestroThreadMessage[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return thread;
  const sealed = sealMaestroStreamingBubble(thread);
  return [
    ...sealed,
    {
      id: `maestro-mark-${Date.now()}-${sealed.length}`,
      role: 'maestro',
      content: trimmed,
      streaming: false,
    },
  ];
}

/**
 * P0-RECOVERY (SM-10/SM-22/SM-32): RE-HIDRATA a thread do Maestro a partir das
 * mensagens persistidas do run (dynamic_workflow_messages). O chat do Maestro grava:
 *  - eco humano: role 'user', source 'human', kind 'maestro-chat';
 *  - resposta do Maestro: role 'assistant', kind 'maestro-reply';
 *  - narracao de marco (SM-32): role 'assistant', source 'workflow-orchestrator-agent',
 *    kind 'narrator' - persistida pelo WorkflowNarrator.narrateMark apos o broadcast.
 * Mapeamos para a thread do renderer (role 'user' | 'maestro'). Mensagens do
 * closer/composer/agente sao IGNORADAS aqui (cada thread tem seu derive). PURA,
 * exportada para teste. Bolhas re-hidratadas NAO ficam streaming (turno encerrado).
 * A ordenacao cronologica (created_at ASC, id ASC) que o CRUD ja garante e preservada.
 */
export function deriveMaestroThreadFromMessages(
  messages: DynamicWorkflowMessage[],
): MaestroThreadMessage[] {
  const out: MaestroThreadMessage[] = [];
  for (const m of messages) {
    if (m.kind === 'maestro-chat' && m.role === 'user') {
      out.push({ id: `db-${m.id}`, role: 'user', content: m.content });
    } else if (m.kind === 'maestro-reply') {
      out.push({ id: `db-${m.id}`, role: 'maestro', content: m.content });
    } else if (m.kind === 'narrator' && m.source === 'workflow-orchestrator-agent') {
      // SM-32 (b): narracao de marco persistida. Re-hidrata como bolha do Maestro
      // ja SELADA (streaming: false - turno encerrado). Acumula sem substituir:
      // o reconcileMaestroThread preserva a cauda viva em reloads durante o run.
      out.push({ id: `db-${m.id}`, role: 'maestro', content: m.content });
    }
  }
  return out;
}

/**
 * P0-RECOVERY (SM-10/SM-22): RE-HIDRATA a thread do closer das mensagens
 * persistidas. O closer grava: mensagem humana (role 'user', source 'human', kind
 * 'text') e resposta (role 'assistant', source 'closer'). Filtramos por source
 * para nao misturar com o chat do Maestro (que usa source 'human'/'workflow-
 * orchestrator-agent' com kind 'maestro-*'). PURA, exportada para teste.
 */
export function deriveCloserThreadFromMessages(
  messages: DynamicWorkflowMessage[],
): CloserThreadMessage[] {
  const out: CloserThreadMessage[] = [];
  for (const m of messages) {
    if (m.source === 'closer') {
      out.push({ id: `db-${m.id}`, role: 'closer', content: m.content });
    } else if (m.source === 'human' && m.kind === 'text') {
      // Eco humano do closer (kind 'text'); o eco do Maestro usa kind 'maestro-chat'.
      out.push({ id: `db-${m.id}`, role: 'human', content: m.content });
    }
  }
  return out;
}

/**
 * P0-RECOVERY: RECONCILIA o thread do Maestro persistido (DB, autoritativo e
 * SELADO) com o thread em memoria (que pode ter estado AO VIVO ainda nao gravado:
 * eco humano otimista + bolha do Maestro em construcao por deltas). O `openRun` e
 * chamado tanto na revisita (thread vazio -> usa o DB) quanto no reload durante o
 * run (`_scheduleRunnerReload`): neste segundo caso NAO pode CLOBBERAR a bolha viva
 * (o DB ainda nao tem a resposta em voo). Regra:
 *  - base = thread do DB;
 *  - PRESERVA a CAUDA viva do thread atual (eco otimista do humano e/ou bolha do
 *    Maestro streaming) que ainda nao apareceu no DB, anexando-a apos a base.
 * Idempotente: se o DB ja absorveu tudo (turno selado), a cauda viva some e fica so
 * o DB. PURA, exportada para teste.
 */
export function reconcileMaestroThread(
  current: MaestroThreadMessage[],
  fromDb: MaestroThreadMessage[],
): MaestroThreadMessage[] {
  // Coleta a cauda VIVA do thread atual: bolha do Maestro em construcao (streaming)
  // e/ou eco do humano otimista que o DB ainda nao refletiu. Caminha de tras pra
  // frente enquanto a mensagem for "viva" (streaming) ou um eco humano cuja copia
  // nao esteja na cauda do DB.
  const dbLastUser = [...fromDb].reverse().find((m) => m.role === 'user');
  const liveTail: MaestroThreadMessage[] = [];
  for (let i = current.length - 1; i >= 0; i -= 1) {
    const m = current[i];
    if (m.role === 'maestro' && m.streaming) {
      liveTail.unshift(m);
      continue;
    }
    if (m.role === 'user') {
      // Eco humano que o DB ainda nao gravou (conteudo != ultimo user do DB).
      if (!dbLastUser || dbLastUser.content !== m.content) {
        liveTail.unshift(m);
        continue;
      }
    }
    break;
  }
  if (liveTail.length === 0) return fromDb;
  return [...fromDb, ...liveTail];
}

/**
 * P0-RECOVERY: reconcilia o thread do CLOSER (mesma ideia do Maestro). O closer
 * grava o eco humano ANTES do turno e a resposta depois; entre o eco otimista do
 * renderer e a persistencia ha uma janela. Base = DB; PRESERVA a cauda viva (eco
 * humano otimista cujo conteudo nao bate com o ultimo humano do DB). PURA.
 */
export function reconcileCloserThread(
  current: CloserThreadMessage[],
  fromDb: CloserThreadMessage[],
): CloserThreadMessage[] {
  const dbLastHuman = [...fromDb].reverse().find((m) => m.role === 'human');
  const liveTail: CloserThreadMessage[] = [];
  for (let i = current.length - 1; i >= 0; i -= 1) {
    const m = current[i];
    if (m.role === 'human' && (!dbLastHuman || dbLastHuman.content !== m.content)) {
      liveTail.unshift(m);
      continue;
    }
    break;
  }
  if (liveTail.length === 0) return fromDb;
  return [...fromDb, ...liveTail];
}

/** Marca todos os node streams como nao-streaming (fim do turno do run). */
function freezeNodeStreams(
  streams: Record<string, WorkflowNodeStreamState>,
): Record<string, WorkflowNodeStreamState> {
  const entries = Object.entries(streams);
  if (entries.length === 0) return streams;
  const next: Record<string, WorkflowNodeStreamState> = {};
  for (const [k, v] of entries) {
    next[k] = v.isStreaming ? { ...v, isStreaming: false } : v;
  }
  return next;
}

// Listener UNICO do canal `dynamic-workflow:stream`, com refcount: tanto o App
// (app-level, ciclo de vida inteiro) quanto o ChatPage (cockpit, monta/desmonta)
// chamam init(). Sem isto, montar em ambos registraria 2 listeners e
// `_handleStreamChunk` rodaria 2x por evento (2x loadRuns/openRun). O refcount
// garante UM listener enquanto houver >=1 caller montado. Bug do smoke: o init
// so estava no ChatPage; na pagina de Workflows (ChatPage desmontado) NAO havia
// listener e o run view congelava apesar dos eventos chegarem no DB.
let _wfStreamCleanup: (() => void) | null = null;
let _wfStreamRefCount = 0;

// ---------------------------------------------------------------------------
// Inc3: debounce trailing dos reloads do branch `kind: 'runner'`. O motor emite
// uma rajada de eventos (node-started, tool, checkpoint, ...) e o handler antigo
// chamava loadRuns()+openRun() em CADA um (5 IPC reads/evento + flicker). Aqui
// coalescemos por runId: o ULTIMO evento da janela (~120ms) dispara UM refetch
// (loadRuns sempre; openRun so se o run for o aberto). Correcao mantida: como e
// trailing, o estado final do DB sempre e relido apos a rajada parar.
//
// Os timers vivem em escopo de modulo (nao no estado Zustand) porque sao
// detalhe de agendamento, nao dado de UI. `_flushRunnerReload` resolve o store
// no momento do disparo (get()), entao reflete o run aberto ATUAL.
// ---------------------------------------------------------------------------

const RUNNER_RELOAD_DEBOUNCE_MS = 120;
const _runnerReloadTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Cancela timers pendentes (teste/cleanup); exportado para teste determinista. */
export function _cancelRunnerReloadTimers(): void {
  for (const t of _runnerReloadTimers.values()) clearTimeout(t);
  _runnerReloadTimers.clear();
}

export const useDynamicWorkflowStore = create<DynamicWorkflowState>((set, get) => ({
  runs: [],
  isLoading: false,
  error: null,
  selectedRunId: null,
  selectedRun: null,
  nodes: [],
  events: [],
  artifacts: [],
  snapshot: null,
  nodeRuns: [],
  manifest: null,
  nodeStreams: {},
  selectedRoundIndex: null,
  closerThread: [],
  maestroThread: [],
  pendingQuestion: null,
  pendingBuilds: [],
  scheduledResumeAt: {},
  stalledByRun: {},
  narrationByRun: {},
  closerBusyRunIds: new Set<string>(),
  maestroBusyRunIds: new Set<string>(),
  streamingRunIds: new Set<string>(),
  awaitingUserRunIds: new Set<string>(),
  pausingRunIds: new Set<string>(),

  // ---- Selectors ----

  getUIStatus: (runId: string): DynamicWorkflowUIStatus => {
    const { runs, selectedRun, streamingRunIds, awaitingUserRunIds, pausingRunIds } = get();
    const run =
      selectedRun?.id === runId
        ? selectedRun
        : runs.find((r) => r.id === runId) ?? null;
    if (!run) return 'created';
    return deriveWorkflowUIStatus(run.status, {
      isStreaming: streamingRunIds.has(runId),
      awaitingUser: awaitingUserRunIds.has(runId),
      isPausing: pausingRunIds.has(runId),
    });
  },

  // ---- Data loading ----

  loadRuns: async () => {
    set({ isLoading: true, error: null });
    try {
      const runs = await window.lionclaw.dynamicWorkflow.listRuns();
      set({ runs, isLoading: false });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message, isLoading: false });
    }
  },

  openRun: async (runId: string) => {
    // Abrir um run diferente zera o estado de detalhe transiente (stream por
    // node, rodada selecionada, snapshot) para nao vazar de um run pro outro.
    const switching = get().selectedRunId !== runId;
    set({
      selectedRunId: runId,
      error: null,
      ...(switching
        ? {
            nodeStreams: {},
            selectedRoundIndex: null,
            artifacts: [],
            snapshot: null,
            nodeRuns: [],
            manifest: null,
            // S14: thread do closer e pergunta pendente sao por-run; nao vazam.
            closerThread: [],
            // F6: thread do Maestro tambem e por-run; zera ao trocar de run.
            maestroThread: [],
            pendingQuestion: null,
            // Inc3: flag "closer digitando" e por-run e transiente; ao trocar de
            // run o eco do run anterior nao pode pintar o closer do novo run.
            closerBusyRunIds: withRemoved(get().closerBusyRunIds, runId),
            // F6: idem para o "Maestro pensando" - eco do run antigo nao vaza.
            maestroBusyRunIds: withRemoved(get().maestroBusyRunIds, runId),
          }
        : {}),
    });
    try {
      // P0-RECOVERY (SM-22/SM-10): le TAMBEM as mensagens persistidas (get-messages)
      // para RE-HIDRATAR o chat do Maestro e do closer. Um run reaberto/revisitado
      // (ou apos restart) NUNCA pode aparecer com o chat vazio - o thread ja esta no
      // DB. Os deltas que ainda chegarem pelo stream apenas ESTENDEM o thread.
      const [run, nodes, events, artifacts, snapshotResult, messages] =
        await Promise.all([
          window.lionclaw.dynamicWorkflow.getRun(runId),
          window.lionclaw.dynamicWorkflow.getNodes(runId),
          window.lionclaw.dynamicWorkflow.getEvents(runId),
          window.lionclaw.dynamicWorkflow.getArtifacts(runId),
          window.lionclaw.dynamicWorkflow.getSnapshot(runId),
          window.lionclaw.dynamicWorkflow.getMessages(runId),
        ]);
      // O run pode ter sido removido entre a abertura e a resposta; so aplica se
      // ainda for o run selecionado (evita corrida de navegacao rapida).
      if (get().selectedRunId !== runId) return;
      const eventList = Array.isArray(events) ? events : [];
      const nodeList = Array.isArray(nodes) ? nodes : [];
      const messageList = Array.isArray(messages) ? messages : [];
      const snapshot =
        snapshotResult && !('error' in snapshotResult) ? snapshotResult : null;
      // Re-hidrata os threads do DB (sealados: turno encerrado), reconciliando com
      // o estado AO VIVO em memoria: este openRun roda tanto na revisita (thread
      // vazio -> usa o DB) quanto no reload durante o run (`_scheduleRunnerReload`),
      // e nesse segundo caso a bolha do Maestro em construcao por deltas ainda NAO
      // esta no DB - o reconcile preserva a cauda viva. Apos `switching` os threads
      // ja foram zerados, entao a revisita usa o DB puro.
      const dbMaestro = deriveMaestroThreadFromMessages(messageList);
      const dbCloser = deriveCloserThreadFromMessages(messageList);
      set({
        selectedRun: run,
        nodes: nodeList,
        events: eventList,
        artifacts: Array.isArray(artifacts) ? artifacts : [],
        snapshot,
        nodeRuns: deriveNodeRunsFromEvents(runId, eventList),
        manifest: deriveManifestFromNodes(nodeList),
        maestroThread: reconcileMaestroThread(get().maestroThread, dbMaestro),
        closerThread: reconcileCloserThread(get().closerThread, dbCloser),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
    }
  },

  closeRun: () => {
    set({
      selectedRunId: null,
      selectedRun: null,
      nodes: [],
      events: [],
      artifacts: [],
      snapshot: null,
      nodeRuns: [],
      manifest: null,
      nodeStreams: {},
      selectedRoundIndex: null,
      closerThread: [],
      maestroThread: [],
      pendingQuestion: null,
    });
  },

  selectRound: (index: number | null) => {
    set({ selectedRoundIndex: index });
  },

  // ---- Creation ----

  createFromSpec: async (data) => {
    try {
      const result = await window.lionclaw.dynamicWorkflow.createFromSpec(data);
      if ('error' in result) {
        set({ error: result.error });
        return result;
      }
      await get().loadRuns();
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
      return { error: message };
    }
  },

  createFromWorkflow: async (data) => {
    try {
      const result = await window.lionclaw.dynamicWorkflow.createFromWorkflow(data);
      if ('error' in result) {
        set({ error: result.error });
        return result;
      }
      await get().loadRuns();
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
      return { error: message };
    }
  },

  generateAndStart: async (data) => {
    try {
      const result = await window.lionclaw.dynamicWorkflow.generateAndStart(data);
      if ('error' in result) {
        set({ error: result.error });
        return result;
      }
      await get().loadRuns();
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
      return { error: message };
    }
  },

  generateAndStartBackground: (data) => {
    // Cria o card de build NA HORA (cronometro comeca a contar) e dispara o
    // generate-and-start em background. Retorna o id do build sem esperar.
    const buildId = `build-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const name =
      data.name?.trim() ||
      data.projectPath.split('/').filter(Boolean).pop() ||
      'workflow';
    const pending: DynamicWorkflowPendingBuild = {
      id: buildId,
      name,
      projectPath: data.projectPath,
      startedAt: Date.now(),
      status: 'building',
    };
    set((state) => ({ pendingBuilds: [...state.pendingBuilds, pending], error: null }));

    void window.lionclaw.dynamicWorkflow
      .generateAndStart(data)
      .then(async (result) => {
        if ('error' in result) {
          // Build falhou: o card vira 'failed' (motivo visivel). Nenhum run/dado a
          // perder (o run so existe quando o build conclui) - REGRA MAXIMA ok.
          set((state) => ({
            pendingBuilds: state.pendingBuilds.map((b) =>
              b.id === buildId ? { ...b, status: 'failed', error: result.error } : b,
            ),
          }));
          return;
        }
        // Sucesso (inclui fallback p/ template semeado, que tambem entrega runId e ja
        // iniciou): remove o card e relê a lista - o run real aparece sozinho.
        set((state) => ({
          pendingBuilds: state.pendingBuilds.filter((b) => b.id !== buildId),
        }));
        await get().loadRuns();
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        set((state) => ({
          pendingBuilds: state.pendingBuilds.map((b) =>
            b.id === buildId ? { ...b, status: 'failed', error: message } : b,
          ),
        }));
      });

    return buildId;
  },

  dismissPendingBuild: (buildId: string) => {
    set((state) => ({
      pendingBuilds: state.pendingBuilds.filter((b) => b.id !== buildId),
    }));
  },

  // ---- Run lifecycle ----

  start: async (runId: string) => {
    set({ error: null });
    try {
      const result = await window.lionclaw.dynamicWorkflow.start(runId);
      if ('error' in result) {
        set({ error: result.error });
      } else {
        await get().loadRuns();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
    }
  },

  pause: async (runId: string) => {
    set({ error: null });
    try {
      const result = await window.lionclaw.dynamicWorkflow.pause(runId);
      if ('error' in result) {
        set({ error: result.error });
      } else {
        await get().loadRuns();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
    }
  },

  resume: async (runId: string) => {
    set({ error: null });
    try {
      const result = await window.lionclaw.dynamicWorkflow.resume(runId);
      if ('error' in result) {
        set({ error: result.error });
      } else {
        await get().loadRuns();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
    }
  },

  scheduleResume: async (runId: string, delayMs?: number) => {
    set({ error: null });
    // Default da janela de provedor (R2-F4): 5min. O motor persiste o
    // scheduledResumeAt e dispara a nova attempt ao vencer; o broadcast
    // `resume-scheduled` alimenta o countdown da UI.
    const effectiveDelayMs = typeof delayMs === 'number' && delayMs > 0 ? delayMs : 5 * 60 * 1000;
    try {
      const result = await window.lionclaw.dynamicWorkflow.resume(runId, {
        delayMs: effectiveDelayMs,
      });
      if ('error' in result) {
        set({ error: result.error });
      } else {
        await get().loadRuns();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
    }
  },

  abort: async (runId: string) => {
    set({ error: null });
    try {
      const result = await window.lionclaw.dynamicWorkflow.abort(runId);
      if ('error' in result) {
        set({ error: result.error });
      } else {
        await get().loadRuns();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
    }
  },

  // SM-37: reabre um run abortado (REGRA MAXIMA - recuperabilidade).
  reopenRun: async (runId: string) => {
    set({ error: null });
    try {
      const result = await window.lionclaw.dynamicWorkflow.reopen(runId);
      if ('error' in result) {
        set({ error: result.error });
      } else {
        await get().loadRuns();
        // Se o run aberto for este, recarrega os detalhes para refletir o novo status.
        if (get().selectedRunId === runId) {
          await get().openRun(runId);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
    }
  },

  deleteWorkflow: async (runId: string) => {
    set({ error: null });
    try {
      const result = await window.lionclaw.dynamicWorkflow.deleteRun(runId);
      if ('error' in result) {
        set({ error: result.error });
        return result;
      }
      // Sucesso: se o run apagado era o aberto, volta para a lista (o detalhe nao
      // pode apontar para um run que nao existe mais). Recarrega a lista sempre.
      if (get().selectedRunId === runId) {
        get().closeRun();
      }
      await get().loadRuns();
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
      return { error: message };
    }
  },

  approveGate: async (
    runId: string,
    gateId: string,
    decision: DynamicWorkflowGateDecisionInput,
  ) => {
    set({ error: null });
    try {
      const res = await window.lionclaw.dynamicWorkflow.approveGate(
        runId,
        gateId,
        decision,
      );
      if (res && 'error' in res) {
        set({ error: res.error });
        return res.error;
      }
      // SM-20: a decisao FOI tomada. Limpa OTIMISTICAMENTE o awaiting (o banner
      // "pendente" some na hora) e relê run+snapshot para o estado real do gate, sem
      // depender do evento do motor chegar primeiro (o bug do banner grudado).
      set((state) => ({ awaitingUserRunIds: withRemoved(state.awaitingUserRunIds, runId) }));
      await get().loadRuns();
      if (get().selectedRunId === runId) {
        await get().openRun(runId);
      }
      return null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
      return message;
    }
  },

  intervene: async (runId: string, intervention: DynamicWorkflowIntervention) => {
    set({ error: null });
    try {
      const result = await window.lionclaw.dynamicWorkflow.intervene(
        runId,
        intervention,
      );
      if ('error' in result) {
        set({ error: result.error });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
    }
  },

  // ---- S14: composer / replan / closer / finalize ----

  sendMessage: async (runId: string, message: string) => {
    set({ error: null });
    try {
      const result = await window.lionclaw.dynamicWorkflow.sendMessage(runId, message);
      if ('error' in result) {
        set({ error: result.error });
        return result;
      }
      return result;
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      set({ error: m });
      return { error: m };
    }
  },

  sendMaestroMessage: async (runId: string, message: string) => {
    set({ error: null });
    // SM-1/F6/SB-5/SB-6: eco OTIMISTA da mensagem humana na thread do Maestro. A
    // resposta/acao do Maestro chega pela narracao `kind: 'narrator'` (o handler
    // SM-1 RODA o Maestro de verdade e faz streaming do texto como narrator). O
    // flag "Maestro pensando" limpa quando chega a 1a narracao no
    // _handleStreamChunk. LIVENESS GARANTIDA: o handler do main SEMPRE emite ao
    // menos uma linha narrator (sucesso, vazio, erro ou timeout caem em
    // `finalizeNarration`), entao o "respondendo" NUNCA fica infinito. Falha de
    // PRE-CONDICAO/transporte (run inexistente, mensagem vazia, IPC quebrado) e
    // limpa aqui, pois ai NAO havera turno do Maestro (nem narrator).
    //
    // CANAL DEDICADO: passa o marcador MAESTRO_CHAT_MARKER no slot de attachments
    // (canal tipado ja existente) para o handler `send-message` rotear ao Maestro,
    // em vez de enfileirar ajuste (que e o caminho do composer S14).
    set((state) => {
      // SM-18: SELA a bolha do turno anterior antes de comecar um novo (o proximo
      // delta narrator abre uma bolha nova em vez de crescer a do turno passado).
      const sealed = sealMaestroStreamingBubble(state.maestroThread);
      return {
        maestroThread: [
          ...sealed,
          { id: `user-${Date.now()}-${sealed.length}`, role: 'user', content: message },
        ],
        maestroBusyRunIds: withAdded(state.maestroBusyRunIds, runId),
      };
    });
    try {
      const result = await window.lionclaw.dynamicWorkflow.sendMessage(runId, message, [
        MAESTRO_CHAT_MARKER,
      ]);
      if ('error' in result) {
        // Falha de pre-condicao no envio (run inexistente, mensagem vazia): limpa
        // o "pensando" (nao havera turno do Maestro, logo nenhuma narracao).
        set((state) => ({
          error: result.error,
          maestroBusyRunIds: withRemoved(state.maestroBusyRunIds, runId),
        }));
        return result;
      }
      return result;
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      set((state) => ({
        error: m,
        maestroBusyRunIds: withRemoved(state.maestroBusyRunIds, runId),
      }));
      return { error: m };
    }
  },

  requestReplan: async (runId, request) => {
    set({ error: null });
    try {
      const result = await window.lionclaw.dynamicWorkflow.requestReplan(runId, request);
      if ('error' in result) {
        set({ error: result.error });
        return result;
      }
      // Replan muda a definition: relê a lista (status/cadeia) sem polling.
      await get().loadRuns();
      return result;
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      set({ error: m });
      return { error: m };
    }
  },

  resolveWithCloser: async (runId: string, reason: string) => {
    set({ error: null });
    // Inc3: abrir/retomar o closer dispara um turno (o walkthrough do problema);
    // marca "digitando" ate o primeiro chunk `kind: 'closer'` (ou done) chegar.
    set((state) => ({ closerBusyRunIds: withAdded(state.closerBusyRunIds, runId) }));
    try {
      const result = await window.lionclaw.dynamicWorkflow.resolveWithCloser(runId, reason);
      if ('error' in result) {
        set((state) => ({
          error: result.error,
          closerBusyRunIds: withRemoved(state.closerBusyRunIds, runId),
        }));
        return result;
      }
      return result;
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      set((state) => ({
        error: m,
        closerBusyRunIds: withRemoved(state.closerBusyRunIds, runId),
      }));
      return { error: m };
    }
  },

  sendCloserMessage: async (runId: string, message: string) => {
    set({ error: null });
    // Eco otimista da mensagem humana na thread (a resposta do closer chega pelo
    // stream `kind: 'closer'`). Mantem o chat fluido sem esperar o turno. Inc3:
    // marca o closer "digitando" ja no envio; o flag limpa quando chega o proximo
    // chunk `kind: 'closer'` (ou um done) no _handleStreamChunk.
    set((state) => ({
      closerThread: [
        ...state.closerThread,
        { id: `human-${Date.now()}-${state.closerThread.length}`, role: 'human', content: message },
      ],
      closerBusyRunIds: withAdded(state.closerBusyRunIds, runId),
    }));
    try {
      const result = await window.lionclaw.dynamicWorkflow.sendCloserMessage(runId, message);
      if ('error' in result) {
        // Falha no envio: limpa o "digitando" (nao havera turno do closer).
        set((state) => ({
          error: result.error,
          closerBusyRunIds: withRemoved(state.closerBusyRunIds, runId),
        }));
        return result;
      }
      return result;
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      set((state) => ({
        error: m,
        closerBusyRunIds: withRemoved(state.closerBusyRunIds, runId),
      }));
      return { error: m };
    }
  },

  finalizeWorkflow: async (runId: string) => {
    set({ error: null });
    try {
      const result = await window.lionclaw.dynamicWorkflow.finalizeWorkflow(runId);
      if ('error' in result) {
        set({ error: result.error });
        return result;
      }
      // delivered -> completed: relê o run aberto + a lista para refletir o estado
      // terminal (read-only) sem polling.
      await get().loadRuns();
      if (get().selectedRunId === runId) {
        await get().openRun(runId);
      }
      return result;
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      set({ error: m });
      return { error: m };
    }
  },

  // ---- S17: jornada de recuperacao (13.8) ----

  switchAgent: async (runId, nodeId, newAgentId, reason) => {
    set({ error: null });
    try {
      const result = await window.lionclaw.dynamicWorkflow.intervene(runId, {
        type: 'switch-agent',
        nodeId,
        newAgentId,
        reason,
      });
      if ('error' in result) {
        set({ error: result.error });
        return result;
      }
      // Switch-agent muda a definition (nova versao): relê a lista sem polling.
      await get().loadRuns();
      return result;
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      set({ error: m });
      return { error: m };
    }
  },

  resetNodeRound: async (runId, nodeId, reason) => {
    set({ error: null });
    try {
      const result = await window.lionclaw.dynamicWorkflow.requestReplan(runId, {
        scope: 'node',
        reason,
        nodeId,
      });
      if ('error' in result) {
        set({ error: result.error });
        return result;
      }
      await get().loadRuns();
      return result;
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      set({ error: m });
      return { error: m };
    }
  },

  // ---- Stream listener ----

  init: () => {
    _wfStreamRefCount += 1;
    if (!_wfStreamCleanup) {
      _wfStreamCleanup = window.lionclaw.dynamicWorkflow.onEvent((chunk) => {
        get()._handleStreamChunk(chunk);
      });
    }
    return () => {
      _wfStreamRefCount -= 1;
      if (_wfStreamRefCount <= 0 && _wfStreamCleanup) {
        _wfStreamCleanup();
        _wfStreamCleanup = null;
        _wfStreamRefCount = 0;
      }
    };
  },

  _handleStreamChunk: (chunk: DynamicWorkflowStreamChunk) => {
    const { runId } = chunk;
    if (!runId) return;

    // Atualiza as flags transientes de UIStatus (10.2/13.3.4): chunks de node
    // marcam streaming; o `done` limpa; eventos de decisao pendente marcam
    // awaiting-user. Tudo derivado, nada persistido aqui.
    if (chunk.type === 'done') {
      set((state) => ({
        streamingRunIds: withRemoved(state.streamingRunIds, runId),
        // Inc3: o fim do turno tambem encerra o "closer digitando" (se o turno
        // resolvido era do closer e nenhum chunk `kind: 'closer'` o limpou antes).
        closerBusyRunIds: withRemoved(state.closerBusyRunIds, runId),
        // F6: idem para o "Maestro pensando" (se o turno era do Maestro e nenhuma
        // narracao o limpou antes).
        maestroBusyRunIds: withRemoved(state.maestroBusyRunIds, runId),
        ...(state.selectedRunId === runId
          ? { nodeStreams: freezeNodeStreams(state.nodeStreams) }
          : {}),
      }));
      return;
    }

    if (chunk.kind === 'node' && (chunk.type === 'text' || chunk.type === 'tool_call')) {
      set((state) => {
        const patch: Partial<DynamicWorkflowState> = {
          streamingRunIds: withAdded(state.streamingRunIds, runId),
        };
        // Acumula o stream por node SO para o run aberto no detalhe (a
        // WorkflowStreamView consome `nodeStreams`). Runs em background so
        // marcam o flag de streaming acima; nao guardamos o texto deles.
        if (state.selectedRunId === runId && chunk.nodeId) {
          patch.nodeStreams = accumulateNodeStream(state.nodeStreams, chunk);
        }
        return patch;
      });
    }

    // S14: chunk do closer (14.1) -> mensagem na thread do run aberto. Cada chunk
    // `kind: 'closer'` e uma resposta/walkthrough do closer (o IPC faz broadcast
    // de UMA mensagem por turno). So acumula para o run aberto no detalhe.
    if (chunk.kind === 'closer' && chunk.type === 'text' && chunk.content) {
      const content = chunk.content;
      set((state) => {
        // Inc3: chegou a resposta do closer -> ele nao esta mais "digitando".
        // O flag e por-run (limpa mesmo em background), mas a thread so cresce
        // para o run aberto no detalhe (os runs de fundo nao guardam texto).
        const closerBusyRunIds = withRemoved(state.closerBusyRunIds, runId);
        if (state.selectedRunId !== runId) return { closerBusyRunIds };
        return {
          closerBusyRunIds,
          closerThread: [
            ...state.closerThread,
            { id: `closer-${Date.now()}-${state.closerThread.length}`, role: 'closer', content },
          ],
        };
      });
    }

    // Inc7 (narrador) + F6 (Maestro): chunk `kind: 'narrator'` type 'text' e a
    // voz do Maestro (SPEC 4.2: narra proativo/seletivo, responde, traduz banner).
    // Vai para DOIS lugares do run aberto:
    //  - `narrationByRun`: o feed curto "o que esta acontecendo" do rail (Inc7,
    //    mantido sem regressao);
    //  - `maestroThread`: o chat do Maestro (F6, role 'maestro').
    // SM-18: os deltas do MESMO turno CRESCEM UMA bolha (appendMaestroNarratorDelta)
    // em vez de criar uma bolha por delta (o bug que cortava palavras). A bolha e
    // selada no proximo envio do humano / re-hidratacao.
    // Tambem encerra o "Maestro pensando" (chegou a resposta/narracao). Mesma
    // regra dos demais detalhes transientes: so acumula para o run selecionado.
    if (chunk.kind === 'narrator' && chunk.type === 'text' && chunk.content) {
      const content = chunk.content;
      // SM-23: dois produtores de `kind: 'narrator'`. `final: true` = narracao de
      // MARCO (chunk completo, uma frase por marco) -> entra como bolha PROPRIA
      // (appendMaestroMilestoneNarration). Ausente = delta do streaming do CHAT do
      // Maestro -> CRESCE a mesma bolha (appendMaestroNarratorDelta, SM-18). Sem
      // isto, marcos consecutivos concatenavam num unico "muro" repetitivo.
      const isMilestone = chunk.final === true;
      set((state) => {
        const maestroBusyRunIds = withRemoved(state.maestroBusyRunIds, runId);
        if (state.selectedRunId !== runId) return { maestroBusyRunIds };
        return {
          maestroBusyRunIds,
          narrationByRun: {
            ...state.narrationByRun,
            [runId]: appendNarrationLine(state.narrationByRun[runId], content),
          },
          maestroThread: isMilestone
            ? appendMaestroMilestoneNarration(state.maestroThread, content)
            : appendMaestroNarratorDelta(state.maestroThread, content),
        };
      });
    }

    if (chunk.kind === 'runner' && chunk.type === 'event') {
      const et = chunk.eventType ?? '';
      // S17/13.8: countdown do backoff/retomada agendada. Os eventos do motor
      // carregam o timestamp-alvo no payload; armazenamos por run para a UI mostrar
      // "nova tentativa em Xmin" e limpamos quando a tentativa dispara/cancela.
      const schedAt = extractScheduledResumeAt(chunk.payload);
      if (
        schedAt &&
        (et === 'node-retry-scheduled' || et === 'resume-scheduled' || et === 'resume-rearmed')
      ) {
        set((state) => ({ scheduledResumeAt: { ...state.scheduledResumeAt, [runId]: schedAt } }));
      } else if (
        et === 'scheduled-resume-fired' ||
        et === 'run-started' ||
        et === 'run-aborted' ||
        et === 'run-delivered'
      ) {
        set((state) => {
          if (!(runId in state.scheduledResumeAt)) return {};
          const next = { ...state.scheduledResumeAt };
          delete next[runId];
          return { scheduledResumeAt: next };
        });
      }
      // SM-34: feedback intermediario de pausa. O motor emite `pause-requested`
      // assim que o AbortController do no e sinalizado; `run-paused` chega depois,
      // quando o no encerrou e o status do DB mudou. Entre os dois, mostramos
      // 'pausing' (pausando...) em vez de 'running' para o dono saber que a pausa
      // foi registrada e que o no esta encerrando. Limpamos em qualquer evento
      // terminal (run-paused/run-aborted/run-delivered/run-finished) para nao
      // deixar o flag preso caso o motor emita um terminal sem `run-paused`.
      if (et === 'pause-requested') {
        set((state) => ({ pausingRunIds: withAdded(state.pausingRunIds, runId) }));
      } else if (
        et === 'run-paused' ||
        et === 'run-aborted' ||
        et === 'run-delivered' ||
        et === 'run-finished' ||
        et === 'run-started' ||
        et === 'resume-requested'
      ) {
        set((state) => ({
          pausingRunIds: withRemoved(state.pausingRunIds, runId),
        }));
      }
      // Inc5: stall na UI. O watchdog do runner emite `node-stalled` (sem progresso
      // ha Xmin) e pausa o run; guardamos o motivo + instante por run para o
      // RecoveryBanner renderizar o cenario 'stall' (motivo + Retomar/Abortar).
      if (et === 'node-stalled') {
        set((state) => ({
          stalledByRun: {
            ...state.stalledByRun,
            [runId]: { message: extractStallMessage(chunk.payload), at: chunk.payload && typeof chunk.payload === 'object' && typeof (chunk.payload as Record<string, unknown>).at === 'string' ? (chunk.payload as Record<string, string>).at : new Date().toISOString() },
          },
        }));
      } else if (
        et === 'run-started' ||
        et === 'resume-requested' ||
        et === 'scheduled-resume-fired' ||
        et === 'node-started' ||
        et === 'run-aborted' ||
        et === 'run-delivered'
      ) {
        // Run voltou a progredir (ou encerrou): o stall foi resolvido. Limpa.
        set((state) => {
          if (!(runId in state.stalledByRun)) return {};
          const next = { ...state.stalledByRun };
          delete next[runId];
          return { stalledByRun: next };
        });
      }
      // Eventos que abrem/fecham uma decisao pendente para o humano. Os nomes
      // canonicos sao do motor (S11); aqui so reagimos pelo sufixo/conteudo.
      const opensDecision =
        et.includes('pending') ||
        et.includes('gate-awaiting') ||
        et.includes('awaiting-decision') ||
        et.includes('blocked');
      // Fecha a decisao pendente. ALEM dos canonicos, inclui os eventos REAIS de
      // resolucao que o motor emite (gate-approved/rejected, resume re-arranca via
      // run-started/resume-requested, entrega/fim) - sem isto o flag awaitingUser
      // GRUDAVA e o run ficava preso em 'awaiting-user' mesmo ja rodando (P1).
      const closesDecision =
        et.includes('resolved') ||
        et.includes('gate-decided') ||
        et.includes('decision-made') ||
        et.includes('resumed') ||
        et.includes('approved') ||
        et.includes('rejected') ||
        et === 'run-started' ||
        et === 'resume-requested' ||
        et === 'scheduled-resume-fired' ||
        et === 'run-delivered' ||
        et === 'run-finished' ||
        et === 'run-aborted';
      // S14: pergunta de agente (13.3.4.2). O evento `question-pending` deriva
      // awaiting-user (a attempt segue `running` no DB - AC-23) E preenche a
      // pendingQuestion para a UI mostrar o prompt no feed. Fecha quando a
      // pergunta e respondida/resolvida. So mexe na pendingQuestion do run aberto.
      const isQuestion = et.includes('question');
      if (opensDecision) {
        set((state) => ({
          awaitingUserRunIds: withAdded(state.awaitingUserRunIds, runId),
          ...(isQuestion && state.selectedRunId === runId
            ? {
                pendingQuestion: {
                  nodeId: chunk.nodeId ?? null,
                  prompt: extractQuestionPrompt(chunk.payload),
                },
              }
            : {}),
        }));
      } else if (closesDecision) {
        set((state) => ({
          awaitingUserRunIds: withRemoved(state.awaitingUserRunIds, runId),
          ...(isQuestion && state.selectedRunId === runId
            ? { pendingQuestion: null }
            : {}),
        }));
      }
      // Eventos do motor podem alterar o run (status/fase/node): reler a lista
      // mantem os cards e o badge de status vivos sem polling. Inc2: coalescido
      // por debounce trailing (~120ms) para nao disparar 5 IPC reads por evento
      // numa rajada do motor (flicker). A correcao se mantem: o ULTIMO evento da
      // janela sempre dispara o refetch (trailing).
      get()._scheduleRunnerReload(runId);
    }
  },

  _scheduleRunnerReload: (runId: string) => {
    const existing = _runnerReloadTimers.get(runId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      _runnerReloadTimers.delete(runId);
      // Resolve o store no DISPARO (nao na hora do agendamento): reflete o run
      // aberto atual e evita openRun de um run que ja foi fechado/trocado.
      void get().loadRuns();
      if (get().selectedRunId === runId) {
        void get().openRun(runId);
      }
    }, RUNNER_RELOAD_DEBOUNCE_MS);
    _runnerReloadTimers.set(runId, timer);
  },
}));
