import { BrowserWindow } from 'electron';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createLogger } from './logger';
import { getAllAgents, getAgent, insertMessage, insertAuditEntry, createSession, getSetting, updateSessionTokens, getActiveSession, getActiveChatSession, getSession, getEnabledTools, getSessionMessages, insertTaskExecution, getTurnIndexForUserMessage, getLatestUserTurnIndex, getHarnessProject } from './db';
import { recordActivity, isWriteTool, deriveToolDetail } from './activity-log';
import { setActiveAgentId } from './knowledge-state';
import { extractAndProcessOnboardingData } from './onboarding';
import { calculateCost } from './pricing';
import { getApiKey, getSecret } from './secrets-vault';
import { createPermissionGuard, GUARD_GATED_TOOLS } from './permission-guard';
import { getMCPConfigForAgent } from './mcp-manager';
import {
  resolveAgentQueryConfig,
  // (A3, F12/11.1) merge repo-aware das definitions de subagents cloud
  mergeRepoGraphAllowlist,
  buildRepoGraphMcpSpec,
  REPO_GRAPH_MCP_SERVER_ID,
  type McpServerEntry,
} from './agent-config-resolver';
import { getDisabledSDKMcps } from './mcp-discovery';
import { captureToolUse, captureToolResult, resetArtifactDetector } from './artifact-detector';
import { buildSystemPrompt } from './prompt-builder';
import { getAgentCwd, getBackgroundCwd, getLionClawHome } from './paths';
// codex-agents-mcp uses lazy initialization via dynamic import (the SDK is ESM-only).
// We import the factory function statically but the server itself is built on first use.
import { getCodexAgentsServer } from './codex-agents-mcp';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import crypto from 'crypto';
import type { StreamChunk, AuditEntry, AgentConfig, ArtifactData, LiveActivityEvent } from '../../src/types';
import { ensureInitialSessionTitle, generateSessionTitle } from './title-generator';
import { messageQueue } from './message-queue';
import { resolveOrchestratorSelection, type OrchestratorSelection } from './orchestrator-selection';
import {
  executeClaudeCompatSdkQuery,
  isClaudeCompatQueryActive,
  resetClaudeCompatSdkSessionState,
  stopClaudeCompatQuery,
} from './claude-compat-sdk';
import {
  executeCodexSdkQuery,
  isCodexSdkQueryActive,
  resetCodexSdkSessionState,
  stopCodexSdkQuery,
} from './codex-sdk';
import {
  executeKimiSdkQuery,
  isKimiSdkQueryActive,
  resetKimiSdkSessionState,
  stopKimiSdkQuery,
} from './kimi-sdk';
import {
  executeLionSdkQuery,
  isLionSdkQueryActive,
  resetLionSdkSessionState,
  stopLionSdkQuery,
} from './lion-sdk';
import { recordCompletedMainChatTurn } from './dreaming-turn-engine';
import { reportDriveTurnUsage, reportDriveTurnComplete } from './drive-usage-sink';
// (A2) repo mode com CodeGraph: hook ADITIVO F6 (turn-context) + secao
// condicional de prompt. Arquivo NOVO prompt-builder-repo-graph.ts — a Parte A
// nao toca prompt-builder.ts (SPEC spec-chat-repo-codegraph.md, secao 18).
import {
  setRepoGraphTurnSession,
  clearRepoGraphTurnSession,
  setRepoGraphTurnContext,
  getRepoGraphTurnContext,
  type RepoChatContext,
} from './repo-graph/turn-context';
import {
  appendRepoGraphSection,
  summarizeRepoGraphStats,
  buildRepoGraphSubagentSection,
} from './prompt-builder-repo-graph';

const logger = createLogger('orchestrator');

// ---- SDK Lanes: independent subprocess state ----
// Desktop lane: serves the main chat UI
// Background lane: serves Telegram + Scheduler (isolated from desktop)

interface SdkLane {
  name: string;
  sdkActiveSessionId: string | null;
  currentAbortController: AbortController | null;
}

const desktopLane: SdkLane = {
  name: 'desktop',
  sdkActiveSessionId: null,
  currentAbortController: null,
};

const backgroundLane: SdkLane = {
  name: 'background',
  sdkActiveSessionId: null,
  currentAbortController: null,
};

// Serializes background queries so Telegram and scheduler don't overlap
let backgroundQueueChain: Promise<void> = Promise.resolve();
let desktopQueueProcessorId = 0;
const STALE_QUEUE_GRACE_MS = 30_000;

function hasActiveDesktopRuntimeQuery(): boolean {
  return (
    desktopLane.currentAbortController !== null ||
    isClaudeCompatQueryActive() ||
    isCodexSdkQueryActive() ||
    isKimiSdkQueryActive() ||
    isLionSdkQueryActive()
  );
}

function abandonDesktopQueueProcessor(reason: string): void {
  desktopQueueProcessorId++;
  messageQueue.isProcessing = false;
  logger.warn({ reason }, 'Desktop message queue processor abandoned');
}

/** Reset SDK session state for desktop lane. Called by ipc-handlers after clearing session files. */
export function resetSdkSessionState(): void {
  desktopLane.sdkActiveSessionId = null;
  resetClaudeCompatSdkSessionState();
  resetCodexSdkSessionState();
  resetKimiSdkSessionState();
  resetLionSdkSessionState();
  messageQueue.clear();
  if (messageQueue.isProcessing) {
    abandonDesktopQueueProcessor('reset-sdk-session-state');
  }
}

// ---- Message Queue Integration ----

/**
 * Public entry point: enqueues a message and starts processing if idle.
 * Returns immediately - the queue processes in the background.
 */
export function submitMessage(
  message: string,
  options: QueryOptions,
  getWindow: () => BrowserWindow | null,
): void {
  messageQueue.enqueue({
    message,
    options,
    enqueuedAt: Date.now(),
  });

  if (!messageQueue.isProcessing) {
    processQueue(getWindow);
    return;
  }

  if (
    messageQueue.processingDurationMs > STALE_QUEUE_GRACE_MS &&
    !hasActiveDesktopRuntimeQuery()
  ) {
    logger.warn(
      { queueLength: messageQueue.length, processingDurationMs: messageQueue.processingDurationMs },
      'Recovering stale desktop message queue processor',
    );
    abandonDesktopQueueProcessor('stale-without-active-runtime');
    processQueue(getWindow);
  }
}

/**
 * (F7 - SPEC estrada-fixes) Guard de DEQUEUE dos turnos de drive defasados.
 *
 * O prompt do turno de drive e montado no ENQUEUE (fireOrchestratorTurn le
 * fase/pendingQuestion frescos) mas EXECUTADO minutos depois pela fila FIFO do
 * chat — quando executa, a fase real pode ja ter avancado (header defasado,
 * eco de pergunta resolvida, risco de re-aprovar gate vencido). O turno viaja
 * com identidade ESTRUTURADA ({ driveProjectId, drivePhase }, setada SO pelo
 * pipeline-drive-coordinator junto com origin:'system-event'); aqui comparamos
 * com a fase real do DB e descartamos o turno se `drivePhase` ficou para tras.
 *
 * FAIL-OPEN (nunca bloqueia o chat): mensagens sem origin/driveProjectId nao
 * entram no guard; projeto inexistente ou fase null deixam passar; erro de DB
 * e logado (WARN) e deixa passar.
 *
 * Nota de borda (reset): apos um RESET de pipeline a fase real pode RECUAR; a
 * comparacao so descarta `drivePhase < fase real`, entao um turno antigo com
 * fase MAIOR que a real pos-reset passa — aceitavel: o re-engage pos-reset
 * gera turno novo (fix estrutural = spec-drive-condutor, executeAgent imediato
 * sem fila, que elimina a classe inteira).
 *
 * Fix TATICO, descartavel quando o Condutor chegar. Exportado para unit test.
 */
export function shouldDiscardStaleDriveTurn(options: QueryOptions): boolean {
  if (options.origin !== 'system-event' || !options.driveProjectId) return false;
  if (typeof options.drivePhase !== 'number') return false;
  try {
    const project = getHarnessProject(options.driveProjectId);
    const realPhase = project?.pipelineCurrentPhase;
    if (typeof realPhase !== 'number') return false; // fail-open: projeto/fase desconhecidos
    if (options.drivePhase < realPhase) {
      logger.warn(
        { driveProjectId: options.driveProjectId, drivePhase: options.drivePhase, realPhase },
        '(F7) turno de drive DEFASADO descartado no dequeue (fase real ja avancou)',
      );
      return true;
    }
    return false;
  } catch (err) {
    logger.warn(
      {
        driveProjectId: options.driveProjectId,
        error: err instanceof Error ? err.message : String(err),
      },
      '(F7) guard de dequeue falhou ao ler o projeto; fail-open (turno passa)',
    );
    return false;
  }
}

async function processQueue(getWindow: () => BrowserWindow | null): Promise<void> {
  if (messageQueue.isProcessing) return;
  const processorId = ++desktopQueueProcessorId;
  messageQueue.isProcessing = true;

  try {
    while (desktopQueueProcessorId === processorId && messageQueue.length > 0) {
      const item = messageQueue.dequeue()!;
      // (F7) Turno de drive defasado: descarta SEM executeQuery (log no guard).
      if (shouldDiscardStaleDriveTurn(item.options)) {
        // (W2.3) Turno descartado = turno CONCLUIDO para o gate one-in-flight:
        // emite o sinal de fim de turno com o driveTurnId do item descartado
        // (ignorado pelo coordinator se nao for o turno corrente).
        if (item.options?.origin === 'system-event' && item.options?.driveProjectId) {
          reportDriveTurnComplete(item.options.driveProjectId, item.options.driveTurnId);
        }
        continue;
      }
      logger.info(
        { queueLength: messageQueue.length, message: item.message.substring(0, 80) },
        'Processing queued message',
      );
      // (W2.3) try/finally ADITIVO: TODO turno origin:'system-event' (drive)
      // emite o sinal universal de fim de turno no fechamento - runtime-agnostico,
      // cobrindo sucesso, erro e abort. Libera o gate one-in-flight do coordinator
      // sem depender de tokens (Claude SDK) nem de phase-changed.
      try {
        await executeQuery(item.message, item.options, getWindow, desktopLane);
      } finally {
        if (item.options?.origin === 'system-event' && item.options?.driveProjectId) {
          reportDriveTurnComplete(item.options.driveProjectId, item.options.driveTurnId);
        }
      }
    }
  } finally {
    if (desktopQueueProcessorId === processorId) {
      messageQueue.isProcessing = false;
    }
  }
}

/**
 * (A3, SPEC spec-chat-repo-codegraph.md 11.1/F1) `repoChatContext` OPCIONAL:
 * com repo ativo + graph pronto (ready/stale), cada subagent CLOUD ganha
 *  - prompt curto repo-aware (buildRepoGraphSubagentSection);
 *  - o subprocess MCP repo-graph na definition;
 *  - MERGE da allowlist via agent-config-resolver (F12): toolSet.add das 7
 *    tools mcp__repo-graph__* SEM sobrescrever a allowlist existente. Allowlist
 *    VAZIA (= herda todas as tools) fica vazia — restringir seria regressao.
 * Subagent NUNCA ganha tool de build/update (inexistente no reader, 5.2).
 * SEM ctx, retorno byte-identico ao anterior (regressao item 3 da secao 15).
 * Exportada para os testes de definition (repo-graph-subagent-defs.test.ts).
 */
export async function buildAgentDefinitions(
  repoChatContext?: RepoChatContext,
): Promise<Record<string, Record<string, unknown>>> {
  // Only CLOUD agents become SDK subagents.
  // Local agents → run_local_agent MCP tool. External agents → run_external_agent MCP tool.
  const agents = getAllAgents().filter(
    (a: AgentConfig) => a.isActive && a.runtime === 'cloud',
  );
  const definitions: Record<string, Record<string, unknown>> = {};

  // Bloco repo-aware computado UMA vez (mesma secao/spec para todos os subagents)
  const repoGraphSpec = repoChatContext ? buildRepoGraphMcpSpec() : null;
  const repoGraphSection = repoChatContext
    ? buildRepoGraphSubagentSection(repoChatContext)
    : null;

  for (const agent of agents) {
    const config = await resolveAgentQueryConfig(agent.id);

    let tools: string[] | undefined =
      config.allowedTools.length > 0 ? config.allowedTools : undefined;
    let prompt: string | undefined = config.systemPrompt || undefined;
    let mcpServers: McpServerEntry[] =
      config.mcpServers.length > 0 ? config.mcpServers : [];

    if (repoChatContext && repoGraphSection) {
      // F12: merge SO quando ha allowlist explicita; vazia = herda tudo.
      if (tools) tools = mergeRepoGraphAllowlist(tools);
      prompt = prompt ? `${prompt}\n\n${repoGraphSection}` : repoGraphSection;
      if (
        repoGraphSpec &&
        !mcpServers.some((spec) => REPO_GRAPH_MCP_SERVER_ID in spec)
      ) {
        mcpServers = [...mcpServers, repoGraphSpec];
      }
    }

    definitions[agent.id] = {
      description: agent.description,
      tools,
      prompt,
      model: agent.model !== 'default' ? agent.model : undefined,
      maxTurns: config.maxTurns || undefined,
      mcpServers,
    };
  }

  return definitions;
}

export interface QueryOptions {
  sessionId?: string;
  agentId?: string;
  model?: string;
  silent?: boolean;
  /** When set, this text is saved to the DB instead of the full message.
   *  Useful for Telegram where system context is prepended but should not be visible. */
  displayMessage?: string;
  /** Force a fresh SDK session (skip resume). Used internally for retry after EPIPE. */
  _forceNewSession?: boolean;
  /** K1/R3 (pipe-control): origem do turno. `'system-event'` = turno semeado pelo
   *  coordenador de drive (NAO uma mensagem digitada pelo humano). Honrado nos 4
   *  executores: NAO persiste o prompt como user message (so a resposta do assistant
   *  streama). `'user'` (default) preserva o comportamento atual. */
  origin?: 'user' | 'system-event';
  /** Atalho equivalente a `origin:'system-event'` no ponto de persistencia da user
   *  message. Quando true (ou origin==='system-event'), o prompt NAO vira bolha de user. */
  skipUserMessagePersistence?: boolean;
  /** (F7 - SPEC estrada-fixes) Identidade ESTRUTURADA do turno de DRIVE na fila
   *  (so o pipeline-drive-coordinator seta, junto com origin:'system-event').
   *  Projeto que o turno semeado dirige; usado pelo guard de dequeue do
   *  processQueue para descartar turnos defasados. Executores IGNORAM. */
  driveProjectId?: string;
  /** (F7) Fase do pipeline no momento do ENQUEUE — o MESMO valor fresco do DB
   *  que entrou no header do prompt semeado. Executores IGNORAM. */
  drivePhase?: number;
  /** (W2.3) Identidade UNICA do turno de DRIVE em voo (gerada pelo coordinator
   *  no enqueue via contador incremental deterministico do projeto). Guardada no
   *  runtime do projeto como o turno-em-voo CORRENTE; o sinal universal de fim de
   *  turno (reportDriveTurnComplete) so limpa o gate one-in-flight se o id bater
   *  com o turno corrente - assim o complete de um turno DEFASADO descartado pelo
   *  guard F7 nao libera o gate de um turno mais novo. Executores IGNORAM. */
  driveTurnId?: string;
  attachments?: Array<{
    id: string;
    type: string;
    filename: string;
    mimeType: string;
    data: string;
    size: number;
  }>;
}

/**
 * SPEC-001 §8 router. Dispatches the desktop main-chat lane through
 * resolveOrchestratorSelection to one of four runtime executors:
 *   - claude-sdk        -> executeClaudeSdkQuery (preserved verbatim from the
 *                          pre-SPEC executeQuery body; see Rule #1 in §2).
 *   - claude-compat-sdk -> executeClaudeCompatSdkQuery (S10).
 *   - codex-sdk         -> executeCodexSdkQuery (S9).
 *   - lion-sdk          -> executeLionSdkQuery (S11).
 *
 * Background lane (Telegram + Scheduler) bypasses the resolver and stays on
 * the Claude SDK path (Rule #7).
 */
export async function executeQuery(
  message: string,
  options: QueryOptions,
  getWindow: () => BrowserWindow | null,
  lane: SdkLane = desktopLane,
): Promise<void> {
  if (lane !== desktopLane) {
    return executeClaudeSdkQuery(message, options, getWindow, lane);
  }

  let selection: Awaited<ReturnType<typeof resolveOrchestratorSelection>>;
  try {
    selection = await resolveOrchestratorSelection({
      surface: 'main-chat',
      requestedModel: options.model,
      agentModel: options.agentId ? getAgent(options.agentId)?.model : undefined,
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.error({ err }, 'Orchestrator selection failed');
    sendStream(getWindow, options.silent, { type: 'error', error });
    return;
  }

  // ---- Hook ADITIVO F6 (A2, SPEC spec-chat-repo-codegraph.md secao 9 / Z2) ----
  // Seta o contexto de TURNO do repo-graph (sessionId REAL + runtime) e resolve
  // o repo ativo ANTES do despacho; o clear roda no finally, DEPOIS do dispatch
  // do runtime retornar (Z2). ZERO mudanca no control-flow do query() (D6): o
  // switch e os executores ficam identicos; sem repo/onboarding o fluxo atual
  // segue INTOCADO (prepareRepoGraphTurn nao seta contexto e nunca lanca).
  const repoTurnSessionId = options.sessionId ?? getActiveChatSession()?.id ?? null;
  try {
    if (repoTurnSessionId) {
      setRepoGraphTurnSession(repoTurnSessionId, selection.runtime);
      await prepareRepoGraphTurn(repoTurnSessionId);
    }
    switch (selection.runtime) {
      case 'claude-sdk':        return await executeClaudeSdkQuery(message, options, getWindow, lane, selection);
      case 'claude-compat-sdk': return await executeClaudeCompatSdkQuery(message, options, getWindow, selection);
      case 'codex-sdk':         return await executeCodexSdkQuery(message, options, getWindow, selection);
      case 'kimi-sdk':          return await executeKimiSdkQuery(message, options, getWindow, selection);
      case 'lion-sdk':          return await executeLionSdkQuery(message, options, getWindow, selection);
    }
  } finally {
    clearRepoGraphTurnSession();
  }
}

/**
 * (A2) Resolucao do repo ativo do turno (hook F6): session_active_repository ->
 * repo -> status com check BARATO de staleness (3.5, throttle 5min via
 * engine.getSessionState). Graph ready/stale -> monta o RepoChatContext e
 * deixa no turn-context para a secao condicional de prompt do runtime da vez.
 * Sem repo ativo / onboarding / graph nao consultavel -> nao seta nada (AC-1:
 * prompt sem secao, zero chunk, turn_usage vazia). NUNCA lanca (best-effort).
 */
async function prepareRepoGraphTurn(sessionId: string): Promise<void> {
  try {
    if (getSetting('onboarding_completed') !== 'true') return;
    // Dynamic import: ipc/repo-graph puxa electron + CRUD de db.ts; o import
    // lazy mantem testes existentes do orchestrator (mocks parciais) intactos.
    const { getRepoGraphEngine } = await import('./ipc/repo-graph');
    const state = getRepoGraphEngine().getSessionState(sessionId);
    const repo = state.repository;
    if (!repo) return;
    if (repo.status !== 'ready' && repo.status !== 'stale') return;
    setRepoGraphTurnContext({
      repositoryId: repo.id,
      canonicalRootPath: repo.canonicalRootPath,
      status: repo.status,
      statsResumo: summarizeRepoGraphStats(repo.statsJson),
    });
  } catch (err) {
    logger.warn({ err, sessionId }, 'prepareRepoGraphTurn falhou (turno segue sem repo-graph)');
  }
}

export async function executeClaudeSdkQuery(
  message: string,
  options: QueryOptions,
  getWindow: () => BrowserWindow | null,
  lane: SdkLane = desktopLane,
  selection?: OrchestratorSelection,
): Promise<void> {
  const apiKey = await getApiKey();
  if (!apiKey) {
    sendStream(getWindow, options.silent, { type: 'error', error: 'API key nao configurada. Va em Settings.' });
    return;
  }

  // ---- Session management ----
  let sessionId = options.sessionId;
  let shouldContinueSession = false;

  if (!sessionId) {
    const activeSession = lane.name === 'desktop'
      ? getActiveChatSession()
      : getActiveSession();

    if (activeSession) {
      sessionId = activeSession.id;
      // Existing active session: continue the SDK conversation
      shouldContinueSession = true;
    } else {
      sessionId = crypto.randomUUID();
      createSession(sessionId, '');
      // Brand new session: don't continue
      shouldContinueSession = false;
    }
  } else {
    // SessionId was passed explicitly (follow-up message)
    // Only continue if session already has messages (not freshly created after compaction/clear)
    const existingMessages = getSessionMessages(sessionId);
    shouldContinueSession = existingMessages.length > 0;
    if (options._forceNewSession) {
      shouldContinueSession = false;
      logger.info({ sessionId }, 'Forced fresh SDK session (retry after resume failure)');
    } else if (!shouldContinueSession) {
      logger.info({ sessionId }, 'Session has no messages, starting fresh SDK session (post-compaction)');
    }
  }

  // Inform renderer which session is active
  sendStream(getWindow, options.silent, { type: 'session', content: sessionId });

  // Wrapper que inclui sessionId em todos os chunks
  const sendSessionStream = (chunk: StreamChunk) => {
    sendStream(getWindow, options.silent, { ...chunk, sessionId });
  };

  // SPEC K2 v2 (secao 5.2): turnIndex DERIVADO DO DB. No insert da user message
  // usamos getTurnIndexForUserMessage (posicao 1-based da mensagem); no retry /
  // _forceNewSession reutilizamos o ultimo turno (getLatestUserTurnIndex), sem
  // incrementar — e a mesma pergunta sendo refeita. O backend e a fonte unica.
  let currentTurnIndex = 0;

  // SPEC K2: emit aditivo de atividade ao vivo no canal chat:stream existente
  // (sendSessionStream ja injeta sessionId). v2 (secao 5.1): o corpo passa a
  // DELEGAR ao sink recordActivity (stream + persistencia); os sites de chamada
  // ficam inalterados. Control-flow do query() intacto.
  const emitActivity = (a: LiveActivityEvent) =>
    recordActivity(sessionId, currentTurnIndex, a, sendSessionStream);

  // K1/R3 (pipe-control): turno semeado pelo drive do orquestrador NAO vira bolha de
  // user; so a resposta do assistant streama. Reutiliza o ultimo turno (NAO incrementa).
  const skipUserPersistence =
    options.origin === 'system-event' || options.skipUserMessagePersistence === true;

  // Skip inserting user message on retry (already inserted in the first attempt)
  if (skipUserPersistence) {
    currentTurnIndex = getLatestUserTurnIndex(sessionId);
  } else if (!options._forceNewSession) {
    const visibleUserMessage = options.displayMessage ?? message;
    const userMessageId = insertMessage(sessionId, 'user', visibleUserMessage);
    currentTurnIndex = getTurnIndexForUserMessage(sessionId, userMessageId);
    ensureInitialSessionTitle(sessionId, visibleUserMessage);
  } else {
    // Retry / _forceNewSession: reutiliza o ultimo turno (NAO incrementa).
    currentTurnIndex = getLatestUserTurnIndex(sessionId);
  }

  const agent = options.agentId ? getAllAgents().find((a) => a.id === options.agentId) : undefined;
  const model =
    agent?.model ||
    selection?.model ||
    options.model ||
    getSetting('default_model') ||
    'claude-sonnet-4-6';

  // Reasoning effort do orquestrador. Escopo: SOMENTE esta funcao (runtime
  // claude-sdk) -- compat/codex/lion sao funcoes separadas e nao recebem.
  // 'high' e o default documentado do SDK (behavior-preserving). 'max' e o
  // tier mais alto disponivel no 0.2.74.
  const orchestratorEffort =
    (getSetting('orchestrator_effort') as 'low' | 'medium' | 'high' | 'max' | undefined) ||
    'high';

  logger.info(
    {
      model,
      source: selection?.source ?? 'background-lane',
      agentModel: agent?.model ?? null,
      orchestratorModel: selection?.model ?? null,
      lane: lane.name,
    },
    'Claude SDK model resolved',
  );

  // Track which agent is active so the knowledge-base MCP subprocess can resolve the agent scope
  if (options.agentId) {
    setActiveAgentId(options.agentId);
  }

  // Build system prompt with modular architecture
  const isOnboarding = getSetting('onboarding_completed') !== 'true';
  // (A2) appendRepoGraphSection: secao condicional do repo ativo do turno —
  // '' sem repo (prompt byte-identico, AC-1); setada pelo hook F6.
  const fullSystemPrompt = appendRepoGraphSection(
    buildSystemPrompt(options.agentId, {
      mode: 'full',
      isOnboarding,
      model,
    }),
  );

  const permissionGuard = createPermissionGuard(getWindow, { isOnboarding });
  lane.currentAbortController = new AbortController();

  // Process image attachments
  let finalMessage = message;
  if (options.attachments && options.attachments.length > 0) {
    const imagePaths: string[] = [];
    for (const att of options.attachments) {
      if (att.type === 'image') {
        const ext = att.mimeType.split('/')[1] || 'png';
        const tmpPath = path.join(os.tmpdir(), `lionclaw-img-${att.id}.${ext}`);
        fs.writeFileSync(tmpPath, Buffer.from(att.data, 'base64'));
        imagePaths.push(tmpPath);
      }
    }
    if (imagePaths.length > 0) {
      const imageRefs = imagePaths.map((p, i) =>
        `[Imagem ${i + 1}: ${p}]`
      ).join('\n');
      finalMessage = `${imageRefs}\n\n${message || 'O usuario enviou estas imagens. Use a ferramenta Read para visualizar cada uma e responda sobre elas.'}`;
    }
  }

  if (isOnboarding) {
    logger.info({ promptLength: fullSystemPrompt.length, hasTools: false }, 'Onboarding: text-only prompt, no tools');
  }

  // Resolve MCP server config for this agent (or all active servers if no agentId)
  let mcpServers: any = await getMCPConfigForAgent(options.agentId);

  // Auto-inject local-agents MCP server when any agent uses local or external runtime
  const allAgents = getAllAgents();
  const hasLocalAgent = allAgents.some((a: AgentConfig) => a.isActive && a.runtime === 'local');
  const hasExternalAgent = allAgents.some((a: AgentConfig) => a.isActive && a.runtime === 'external');

  if (hasLocalAgent || hasExternalAgent) {
    const localAgentsPath = path.join(__dirname, '../../mcp-servers/local-agents/dist/index.js');
    const resolvedPath = fs.existsSync(localAgentsPath)
      ? localAgentsPath
      : path.join(process.cwd(), 'mcp-servers/local-agents/dist/index.js');

    const lionclawHome = getLionClawHome();

    // Resolve API keys for external agents and pass as env vars
    const envVars: Record<string, string> = { LIONCLAW_HOME: lionclawHome };
    if (hasExternalAgent) {
      const externalAgents = allAgents.filter(
        (a: AgentConfig) => a.isActive && a.runtime === 'external' && a.externalConfig,
      );
      const keyRefs = new Set<string>();
      for (const agent of externalAgents) {
        const ref = agent.externalConfig?.apiKeyRef;
        if (ref) keyRefs.add(ref);
      }
      for (const ref of keyRefs) {
        const value = await getSecret(ref);
        if (value) envVars[ref] = value;
      }
    }

    if (mcpServers) {
      if (!mcpServers['local-agents']) {
        mcpServers['local-agents'] = {
          command: 'node',
          args: [resolvedPath],
          env: envVars,
        };
      }
    } else {
      mcpServers = {
        'local-agents': {
          command: 'node',
          args: [resolvedPath],
          env: envVars,
        },
      };
    }
  }

  // Auto-inject codex-agents in-process MCP server when any codex agent is active.
  // Built lazily on first use because the SDK is ESM-only.
  const hasCodexAgent = allAgents.some((a: AgentConfig) => a.isActive && a.runtime === 'codex');
  if (hasCodexAgent) {
    const codexServerConfig: McpSdkServerConfigWithInstance = await getCodexAgentsServer();
    if (mcpServers) {
      if (!mcpServers['codex-agents']) {
        mcpServers['codex-agents'] = codexServerConfig;
      }
    } else {
      mcpServers = { 'codex-agents': codexServerConfig };
    }
  }

  // pipeline-control (I6, cleanup "um MCP so"): a porta in-process foi removida.
  // As tools pipeline_* chegam ao orquestrador via o subprocess MCP
  // `lionclaw-pipeline-control` (visibleTo 'all', seam unico para todos os
  // runtimes); o gate de WRITE/caller vive em local-ipc/jsonrpc-methods.ts.

  // Pre-compute subagent definitions before entering the SDK query (async-safe).
  // (A3, 11.1) RepoChatContext do turno (setado pelo hook F6) SO na lane
  // desktop: o turn-context e estado do turno do chat; a background lane
  // (Telegram/Scheduler) segue com definitions identicas as atuais.
  const repoChatContext =
    lane.name === 'desktop' ? getRepoGraphTurnContext() ?? undefined : undefined;
  const agentDefinitions = isOnboarding ? {} : await buildAgentDefinitions(repoChatContext);

  try {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');

    resetArtifactDetector();

    let assistantContent = '';
    let inTool = false;
    let currentToolName: string | null = null;
    // SPEC K2: bookkeeping da arvore de atividade (tools + aninhamento sob o subagente ativo).
    let currentParentToolUseId: string | null = null;
    let currentToolActivityId: string | null = null;
    let toolActivitySeq = 0;
    // SPEC K2 v2 (secao 5.3): mapa tool_use_id -> toolName. O resultado da tool
    // (captureToolResult sites) chega sem o nome; este mapa, preenchido no
    // assistant-block onde o nome+input existem, permite derivar `changed`.
    const toolNameById = new Map<string, string>();
    // Collect artifacts so they can be persisted alongside the message in SQLite
    const collectedArtifacts: ArtifactData[] = [];
    // Token tracking (input includes cache_read + cache_creation)
    let turnInputTokens = 0;
    let turnOutputTokens = 0;
    let turnCacheReadTokens = 0;
    let turnCacheCreationTokens = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCacheReadTokens = 0;
    let totalCacheCreationTokens = 0;

    // Subagent token tracking: tool_use_id -> accumulated tokens
    const subagentTokens = new Map<string, {
      agentId: string | null;
      agentName: string | null;
      model: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      requestCount: number;
    }>();

    // Task lifecycle: tool_use_id -> task metadata
    const taskMap = new Map<string, {
      taskId: string;
      description: string;
      agentId: string | null;
    }>();

    // Bridge variable between SubagentStart hook and task_started event
    let pendingAgentId: string | null = null;

    /**
     * EXCECAO D6 (SPEC-refactor-pipelines.md linhas 241-257):
     * Chat orchestrator usa query() direto em vez de executeAgent porque tem
     * necessidades próprias: fila de mensagens, subagent definitions, artifact
     * detector, canUseTool customizado, calculateCost próprio.
     *
     * NÃO migrar para executeAgent.
     */
    const q = query({
      prompt: finalMessage,
      options: {
        cwd: lane === backgroundLane ? getBackgroundCwd() : getAgentCwd(isOnboarding),
        model,
        effort: orchestratorEffort,
        includePartialMessages: true,
        systemPrompt: isOnboarding
          ? fullSystemPrompt
          : {
              type: 'preset',
              preset: 'claude_code' as const,
              append: fullSystemPrompt,
            },
        ...(isOnboarding
          ? {
              allowedTools: [],
              settingSources: [],
              env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
            }
          : {
              // Tools come from user settings (configurable in Settings > Ferramentas).
              // GUARD_GATED_TOOLS (Bash/Write/Edit) ficam FORA de allowedTools
              // para serem roteadas ao canUseTool/guard (estar em allowedTools
              // auto-aprovaria sem consultar o guard). Continuam disponiveis.
              allowedTools: getEnabledTools().filter((t) => !GUARD_GATED_TOOLS.includes(t)),
              // permissionMode 'default' (nao bypass): o SDK consulta o
              // canUseTool/guard para cada tool. O bypass total agora vive
              // DENTRO do guard (setting permission:bypass), fonte unica de
              // verdade compartilhada com compat e lion-sdk. Assim o toggle no
              // menu Permissoes controla a confirmacao de acoes destrutivas
              // sem precisar pular o guard no nivel do SDK.
              permissionMode: 'default' as const,
              settingSources: ['project', 'user'],
              canUseTool: (tool: string, input: Record<string, unknown>) => permissionGuard(tool, input),
              agents: agentDefinitions as any,
              hooks: {
                SubagentStart: [{
                  hooks: [async (input: Record<string, unknown>) => {
                    pendingAgentId = (input as { agent_id: string }).agent_id;
                    return { continue: true };
                  }],
                }],
              },
            }
        ),
        ...(shouldContinueSession && lane.sdkActiveSessionId === sessionId
          ? { continue: true }
          : shouldContinueSession
            ? { resume: sessionId }
            : { sessionId }),
        abortController: lane.currentAbortController,
        ...(!isOnboarding && mcpServers ? { mcpServers } : {}),
      },
    });

    // Toggle off SDK MCPs that the user disabled locally
    // Also disable Claude SDK Excalidraw when our own MCP is active
    if (!isOnboarding) {
      const disabledSdkMcps = getDisabledSDKMcps();

      // Auto-disable Claude SDK Excalidraw if our builtin Excalidraw MCP is registered
      const hasBuiltinExcalidraw = mcpServers && Object.keys(mcpServers).includes('excalidraw');
      if (hasBuiltinExcalidraw) {
        disabledSdkMcps.push('claude_ai_Excalidraw');
      }

      for (const name of disabledSdkMcps) {
        try {
          await q.toggleMcpServer(name, false);
        } catch {
          // Server may not exist anymore, ignore
        }
      }
    }

    for await (const sdkMessage of q) {
      if (sdkMessage.type === 'stream_event') {
        const event = sdkMessage.event as unknown as Record<string, unknown>;

        if (event.type === 'content_block_start') {
          const contentBlock = event.content_block as Record<string, unknown>;
          if (contentBlock.type === 'tool_use') {
            currentToolName = contentBlock.name as string;
            inTool = true;
            sendSessionStream({
              type: 'tool_call',
              tool: currentToolName,
              input: {},
            });
            // SPEC K2: tool START. O 'Task' e o dispatcher de subagente e compartilha o
            // tool_use_id com o no 'subagent' (task_started, mesmo id) -> NAO emitir 'tool'
            // aqui evita colisao de id / no duplicado; o subagente ja representa esse trabalho.
            if (currentToolName === 'Task') {
              currentToolActivityId = null;
            } else {
              // parentId = subagente ativo (best-effort, AC-2): se o parent_tool_use_id casar
              // com o id do subagente, aninha; senao vira no de topo.
              currentToolActivityId = (contentBlock.id as string) || `tool-${++toolActivitySeq}`;
              emitActivity({
                id: currentToolActivityId,
                parentId: currentParentToolUseId ?? undefined,
                kind: 'tool',
                phase: 'start',
                label: currentToolName,
                status: 'running',
                toolName: currentToolName,
                startedAt: new Date().toISOString(),
              });
            }
          }
        } else if (event.type === 'content_block_delta') {
          const delta = event.delta as Record<string, unknown>;
          if (delta.type === 'text_delta' && !inTool) {
            const text = delta.text as string;
            assistantContent += text;
            sendSessionStream({ type: 'text', content: text });
          }
        } else if (event.type === 'content_block_stop') {
          if (inTool && currentToolName) {
            inTool = false;
            currentToolName = null;
            // SPEC K2: tool END best-effort (fim de GERACAO, nao de execucao real - AC-2).
            if (currentToolActivityId) {
              emitActivity({
                id: currentToolActivityId,
                kind: 'tool',
                phase: 'end',
                label: '',
                status: 'done',
                endedAt: new Date().toISOString(),
              });
              currentToolActivityId = null;
            }
          }
        } else if (event.type === 'message_start') {
          // Check if this message belongs to a subagent
          const parentToolUseId = (sdkMessage as Record<string, unknown>).parent_tool_use_id as string | null | undefined;
          // SPEC K2: rastreia o subagente ativo p/ aninhar as tools que vierem nesta message.
          currentParentToolUseId = parentToolUseId ?? null;

          // Accumulate previous turn before starting new one
          totalInputTokens += turnInputTokens;
          totalOutputTokens += turnOutputTokens;
          totalCacheReadTokens += turnCacheReadTokens;
          totalCacheCreationTokens += turnCacheCreationTokens;
          turnOutputTokens = 0;
          turnCacheReadTokens = 0;
          turnCacheCreationTokens = 0;

          const msg = event.message as Record<string, unknown> | undefined;
          const usage = msg?.usage as Record<string, number> | undefined;
          if (usage) {
            const inputBase = usage.input_tokens || 0;
            const cacheRead = usage.cache_read_input_tokens || 0;
            const cacheCreation = usage.cache_creation_input_tokens || 0;
            turnInputTokens = inputBase + cacheRead + cacheCreation;
            turnCacheReadTokens = cacheRead;
            turnCacheCreationTokens = cacheCreation;

            // Track subagent tokens separately when parent_tool_use_id is set
            if (parentToolUseId) {
              const msgModel = (msg?.model as string) || model;
              logger.debug({ parentToolUseId, msgModel, inputBase, cacheRead, cacheCreation }, 'Subagent stream_event message_start');
              const existing = subagentTokens.get(parentToolUseId);
              if (existing) {
                existing.inputTokens += turnInputTokens;
                existing.cacheReadTokens += cacheRead;
                existing.cacheCreationTokens += cacheCreation;
                existing.requestCount += 1;
                if (msgModel && !existing.model) {
                  existing.model = msgModel;
                }
              } else {
                subagentTokens.set(parentToolUseId, {
                  agentId: null,
                  agentName: null,
                  model: msgModel,
                  inputTokens: turnInputTokens,
                  outputTokens: 0,
                  cacheReadTokens: cacheRead,
                  cacheCreationTokens: cacheCreation,
                  requestCount: 1,
                });
              }
            }

            sendSessionStream({
              type: 'usage',
              usage: {
                inputTokens: totalInputTokens + turnInputTokens,
                outputTokens: totalOutputTokens,
                cacheReadTokens: totalCacheReadTokens + cacheRead,
                cacheCreationTokens: totalCacheCreationTokens + cacheCreation,
              },
            });
          }
        } else if (event.type === 'message_delta') {
          const parentToolUseId = (sdkMessage as Record<string, unknown>).parent_tool_use_id as string | null | undefined;
          const usage = event.usage as Record<string, number> | undefined;
          if (usage) {
            turnOutputTokens = usage.output_tokens || 0;

            // Accumulate subagent output tokens
            if (parentToolUseId) {
              const existing = subagentTokens.get(parentToolUseId);
              if (existing) {
                existing.outputTokens += turnOutputTokens;
              }
            }

            sendSessionStream({
              type: 'usage',
              usage: {
                inputTokens: totalInputTokens + turnInputTokens,
                outputTokens: totalOutputTokens + turnOutputTokens,
                cacheReadTokens: totalCacheReadTokens + turnCacheReadTokens,
                cacheCreationTokens: totalCacheCreationTokens + turnCacheCreationTokens,
              },
            });
          }
        }

      } else if (sdkMessage.type === 'assistant') {
        // Complete assistant message - use for audit log and tool call details
        // Log all block types for debugging
        const blockTypes = sdkMessage.message.content.map((b: any) => b.type);
        logger.info({ blockTypes }, 'Assistant message block types');

        for (const block of sdkMessage.message.content) {
          const blockAny = block as unknown as Record<string, unknown>;

          // Capture both tool_use and mcp_tool_use for artifact detection
          if (block.type === 'tool_use' || blockAny.type === 'mcp_tool_use') {
            const toolName = (blockAny.name as string) || '';
            const toolInput = (blockAny.input as Record<string, unknown>) || {};
            const toolId = (blockAny.id as string) || crypto.randomUUID();

            logger.info({ blockType: blockAny.type, toolName, toolId }, 'Captured tool_use/mcp_tool_use block');

            const toolCallEntry: Omit<AuditEntry, 'id' | 'createdAt'> = {
              sessionId,
              subagent: options.agentId,
              eventType: 'tool_call',
              toolName,
              input: JSON.stringify(toolInput).substring(0, 1000),
            };
            insertAuditEntry(toolCallEntry);
            sendLogEntry(getWindow, toolCallEntry);

            // SPEC K2 v2 (secao 5.3): detalhe de tool. O input COMPLETO so existe
            // neste assistant-block; enriquece o item ja criado no start (mesmo id)
            // via phase:'update'. O 'Task' (dispatcher de subagente) nao tem no de
            // tool proprio (ver content_block_start) -> nao emitir update p/ ele.
            if (toolName !== 'Task') {
              toolNameById.set(toolId, toolName);
              const detail = deriveToolDetail(toolName, toolInput);
              emitActivity({
                id: toolId,
                kind: 'tool',
                phase: 'update',
                label: toolName,
                toolName,
                file: detail.file,
                command: detail.command,
                description: detail.description,
              });
            }

            // Detect artifact from tool input
            const artifact = captureToolUse(toolId, toolName, toolInput);
            if (artifact) {
              collectedArtifacts.push(artifact);
              sendSessionStream({ type: 'artifact', artifact });
            }
          }

          // Capture MCP tool results for pending artifacts
          if (blockAny.type === 'mcp_tool_result' || blockAny.type === 'tool_result') {
            const resultContent = typeof blockAny.content === 'string'
              ? blockAny.content
              : Array.isArray(blockAny.content)
                ? (blockAny.content as Array<{ text?: string }>).map((b) => b.text || '').join('')
                : '';
            logger.info(
              { toolUseId: blockAny.tool_use_id, isError: blockAny.is_error, contentLength: resultContent.length, contentSnippet: resultContent.substring(0, 200) },
              'Captured mcp_tool_result block',
            );
            // SPEC K2 v2 (secao 5.3): resultado da tool -> marca changed/status no
            // item ja existente (phase:'update'). changed = !isError && isWriteTool;
            // status = error quando falhou. name resolvido via toolNameById.
            const resultToolUseId = blockAny.tool_use_id as string | undefined;
            if (resultToolUseId) {
              const isError = blockAny.is_error === true;
              const resultToolName = toolNameById.get(resultToolUseId);
              emitActivity({
                id: resultToolUseId,
                kind: 'tool',
                phase: 'update',
                label: resultToolName ?? '',
                status: isError ? 'error' : 'done',
                changed: !isError && isWriteTool(resultToolName),
                endedAt: new Date().toISOString(),
              });
            }

            const artifact = captureToolResult(
              blockAny.tool_use_id as string,
              resultContent,
              blockAny.is_error as boolean,
            );
            if (artifact) {
              logger.info({ artifactType: artifact.type, artifactTitle: artifact.title }, 'Artifact created, sending to renderer');
              collectedArtifacts.push(artifact);
              sendSessionStream({ type: 'artifact', artifact });
            }
          }
        }
        // Fallback: if we missed any text deltas, send what's missing
        const fullText = sdkMessage.message.content
          .filter((b: { type: string }) => b.type === 'text')
          .map((b: { type: string; text?: string }) => b.text || '')
          .join('');
        if (fullText && fullText.length > assistantContent.length) {
          const missing = fullText.slice(assistantContent.length);
          if (missing) {
            sendSessionStream({ type: 'text', content: missing });
          }
          assistantContent = fullText;
        }

      } else if (sdkMessage.type === 'user') {
        // Tool results arrive in user-role messages, not assistant messages.
        // This is where mcp_tool_result and tool_result blocks actually live.
        // The SDK shape mirrors the assistant message: sdkMessage.message.content[].
        const userMsg = sdkMessage.message as unknown as { content?: Array<Record<string, unknown>> };
        const userContent = Array.isArray(userMsg?.content) ? userMsg.content : [];
        for (const block of userContent) {
          if (block.type === 'mcp_tool_result' || block.type === 'tool_result') {
            const resultContent = typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? (block.content as Array<{ text?: string }>).map((b) => b.text || '').join('')
                : '';
            logger.info(
              { toolUseId: block.tool_use_id, isError: block.is_error, contentLength: resultContent.length, contentSnippet: resultContent.substring(0, 200) },
              'Captured tool_result from user message',
            );
            // SPEC K2 v2 (secao 5.3): resultado da tool (chega na message user) ->
            // marca changed/status no item ja existente (phase:'update').
            const resultToolUseId = block.tool_use_id as string | undefined;
            if (resultToolUseId) {
              const isError = block.is_error === true;
              const resultToolName = toolNameById.get(resultToolUseId);
              emitActivity({
                id: resultToolUseId,
                kind: 'tool',
                phase: 'update',
                label: resultToolName ?? '',
                status: isError ? 'error' : 'done',
                changed: !isError && isWriteTool(resultToolName),
                endedAt: new Date().toISOString(),
              });
            }

            const artifact = captureToolResult(
              block.tool_use_id as string,
              resultContent,
              block.is_error as boolean,
            );
            if (artifact) {
              logger.info({ artifactType: artifact.type, artifactTitle: artifact.title }, 'Artifact created from user tool_result, sending to renderer');
              collectedArtifacts.push(artifact);
              sendSessionStream({ type: 'artifact', artifact });
            }
          }
        }

      } else if (sdkMessage.type === 'result') {
        // Detect ARQUIVO_AUDIO in assistant text (fallback for MCP tool results
        // that don't appear as mcp_tool_result blocks in assistant messages)
        if (assistantContent.includes('ARQUIVO_AUDIO:')) {
          const audioMatches = assistantContent.matchAll(/ARQUIVO_AUDIO:\s*(.+?)(?:\n|$)/g);
          for (const match of audioMatches) {
            const audioPath = match[1].trim();
            const artifact = captureToolResult('text-detect', `ARQUIVO_AUDIO: ${audioPath}`, false);
            if (artifact) {
              logger.info({ artifactType: artifact.type, audioPath }, 'Audio artifact detected from assistant text');
              collectedArtifacts.push(artifact);
              sendSessionStream({ type: 'artifact', artifact });
            }
          }
        }
        sendSessionStream({ type: 'done', content: sessionId });
      } else {
        // Detectar eventos de sistema do SDK (compactacao, status, task lifecycle)
        const msgAny = sdkMessage as Record<string, unknown>;
        if (msgAny.type === 'system') {
          const subtype = msgAny.subtype as string;

          if (subtype === 'status') {
            const status = msgAny.status as string | null;
            if (status === 'compacting') {
              sendSessionStream({ type: 'compacting', isCompacting: true });
              logger.info({ sessionId }, 'SDK compaction started');
            } else if (status === null) {
              sendSessionStream({ type: 'compacting', isCompacting: false });
              logger.info({ sessionId }, 'SDK compaction finished');
            }
          }

          if (subtype === 'compact_boundary') {
            const metadata = msgAny.compact_metadata as { trigger: string; pre_tokens: number };
            logger.info(
              { sessionId, trigger: metadata.trigger, preTokens: metadata.pre_tokens },
              'SDK compact boundary',
            );
            insertAuditEntry({
              sessionId,
              eventType: 'tool_call',
              toolName: 'system:sdk_compaction',
              output: `Compactacao ${metadata.trigger}: ${metadata.pre_tokens} tokens antes`,
            });
          }

          if (subtype === 'task_started') {
            const taskId = msgAny.task_id as string;
            const toolUseId = msgAny.tool_use_id as string;
            const description = (msgAny.description as string) || '';
            const taskType = (msgAny.task_type as string) || '';

            // Resolve agent_id with multiple strategies:
            // 1. pendingAgentId from SubagentStart hook
            // 2. task_type field (SDK may pass agent key here)
            // 3. Validate against agents table to avoid storing SDK internal IDs
            const capturedAgentId = pendingAgentId;
            pendingAgentId = null;

            let resolvedId: string | null = null;
            let resolvedName: string | null = null;

            // Try pendingAgentId first (from hook)
            if (capturedAgentId) {
              const agentRecord = getAgent(capturedAgentId);
              if (agentRecord) {
                resolvedId = capturedAgentId;
                resolvedName = agentRecord.name;
              }
            }

            // Try task_type as agent key
            if (!resolvedId && taskType) {
              const agentRecord = getAgent(taskType);
              if (agentRecord) {
                resolvedId = taskType;
                resolvedName = agentRecord.name;
              }
            }

            // If no real agent found, use description as display name
            if (!resolvedName) {
              resolvedName = description || taskId;
            }

            taskMap.set(toolUseId, {
              taskId,
              description,
              agentId: resolvedId,
            });

            // Link the agentId to any subagent token entry already started for this toolUseId
            const tokenEntry = subagentTokens.get(toolUseId);
            if (tokenEntry) {
              tokenEntry.agentId = resolvedId;
              tokenEntry.agentName = resolvedName;
            }

            logger.info({ taskId, toolUseId, agentId: resolvedId, agentName: resolvedName, taskType, description, capturedHookAgentId: capturedAgentId }, 'Task started');

            // SPEC K2 (a): subagente START. Dados ja prontos (resolvedName/resolvedId/toolUseId).
            // v2 S2(d): acrescenta description (a TAREFA, ja no taskMap).
            emitActivity({
              id: toolUseId,
              kind: 'subagent',
              phase: 'start',
              label: resolvedName,
              status: 'running',
              agentId: resolvedId,
              description: description || undefined,
              startedAt: new Date().toISOString(),
            });
          }

          if (subtype === 'task_notification') {
            const toolUseId = msgAny.tool_use_id as string;
            const taskId = (msgAny.task_id as string) || '';
            const taskStatus = (msgAny.status as string) || 'completed';
            const summary = (msgAny.summary as string) || '';
            const notifUsage = msgAny.usage as Record<string, number> | undefined;

            const taskMeta = taskMap.get(toolUseId);

            // Try multiple keys to find token entry:
            // The parent_tool_use_id on stream_events may differ from the tool_use_id on task events.
            // SDK may use toolUseId, taskId, or taskMeta.taskId as the parent_tool_use_id.
            const tokenEntry = subagentTokens.get(toolUseId)
              || (taskId ? subagentTokens.get(taskId) : undefined)
              || (taskMeta?.taskId ? subagentTokens.get(taskMeta.taskId) : undefined);

            // Also scan all entries for ones that match this task but were keyed differently
            // This handles the case where parent_tool_use_id is a completely different ID
            let fallbackTokenEntry: typeof tokenEntry | undefined;
            if (!tokenEntry && subagentTokens.size > 0) {
              // Find any unmatched entry that has no agentId (orphaned)
              for (const [key, entry] of subagentTokens) {
                if (!taskMap.has(key) && (entry.inputTokens > 0 || entry.outputTokens > 0)) {
                  fallbackTokenEntry = entry;
                  logger.info({ key, toolUseId, taskId }, 'Using fallback orphaned token entry for task_notification');
                  subagentTokens.delete(key);
                  break;
                }
              }
            }

            const effectiveTokens = tokenEntry || fallbackTokenEntry;

            // Resolve agent info
            const resolvedAgentId = taskMeta?.agentId ?? effectiveTokens?.agentId ?? null;
            let resolvedAgentName = effectiveTokens?.agentName ?? taskMeta?.description ?? '';
            if (!resolvedAgentName && resolvedAgentId) {
              const agentRecord = getAgent(resolvedAgentId);
              resolvedAgentName = agentRecord?.name ?? resolvedAgentId;
            }
            if (!resolvedAgentName) {
              resolvedAgentName = summary || taskId || toolUseId;
            }

            const resolvedModel = effectiveTokens?.model || model;
            const inputTokens = effectiveTokens?.inputTokens ?? 0;
            const outputTokens = effectiveTokens?.outputTokens ?? 0;
            const cacheReadTokens = effectiveTokens?.cacheReadTokens ?? 0;
            const cacheCreationTokens = effectiveTokens?.cacheCreationTokens ?? 0;
            const apiRequests = effectiveTokens?.requestCount ?? 0;
            const toolUsesCount = notifUsage?.tool_uses ?? 0;
            const durationMs = notifUsage?.duration_ms ?? 0;

            const costUsd = calculateCost(resolvedModel, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens);

            // SPEC K2 (b): subagente END. CRITICO (AC-11): emitir ANTES do try/catch de
            // persistencia, para o fim sempre chegar ao renderer mesmo se o DB/audit falhar.
            // Nenhum subagente fica "running" eterno por falha de insertTaskExecution.
            emitActivity({
              id: toolUseId,
              kind: 'subagent',
              phase: 'end',
              label: resolvedAgentName,
              status: taskStatus === 'completed' ? 'done' : 'error',
              agentId: resolvedAgentId,
              model: resolvedModel,
              tokens: { input: inputTokens, output: outputTokens, cacheRead: cacheReadTokens, cacheCreation: cacheCreationTokens },
              costUsd,
              durationMs,
              summary,
              // v2 S2(d): nº de tools que o subagente usou (ja calculado de notifUsage.tool_uses)
              // + description preservada (a TAREFA).
              toolUses: toolUsesCount,
              description: taskMeta?.description || undefined,
              endedAt: new Date().toISOString(),
            });

            try {
              insertTaskExecution({
                sessionId,
                taskId: taskMeta?.taskId ?? toolUseId,
                toolUseId,
                agentId: resolvedAgentId,
                agentName: resolvedAgentName,
                model: resolvedModel,
                description: taskMeta?.description ?? '',
                status: taskStatus,
                summary,
                inputTokens,
                outputTokens,
                cacheReadTokens,
                cacheCreationTokens,
                costUsd,
                apiRequests,
                toolUses: toolUsesCount,
                durationMs,
              });

              insertAuditEntry({
                sessionId,
                subagent: resolvedAgentId ?? undefined,
                eventType: 'tool_call',
                toolName: 'system:task_execution',
                output: `Tarefa concluida (${taskStatus}): ${summary || taskMeta?.description || toolUseId} | tokens: ${inputTokens}in/${outputTokens}out | custo: $${costUsd.toFixed(6)}`,
              });

              logger.info(
                { taskId: taskMeta?.taskId, toolUseId, agentId: resolvedAgentId, agentName: resolvedAgentName, inputTokens, outputTokens, costUsd, taskStatus },
                'Task execution recorded',
              );
            } catch (err) {
              logger.error({ err, toolUseId }, 'Failed to insert task execution');
            }

            // Cleanup tracking maps for this task
            taskMap.delete(toolUseId);
            subagentTokens.delete(toolUseId);
            if (taskId) subagentTokens.delete(taskId);
            if (taskMeta?.taskId) subagentTokens.delete(taskMeta.taskId);
          }
        }
      }
    }

    // SDK session is now alive in this process: future messages can use continue: true
    lane.sdkActiveSessionId = sessionId;

    // Accumulate final turn
    totalInputTokens += turnInputTokens;
    totalOutputTokens += turnOutputTokens;
    totalCacheReadTokens += turnCacheReadTokens;
    totalCacheCreationTokens += turnCacheCreationTokens;

    // Update session-level token totals (drives the chat sidebar counter).
    // token_usage table foi removida na V57; CodeBurn embed cobre o dashboard agora.
    if (totalInputTokens > 0 || totalOutputTokens > 0) {
      const totalCost = calculateCost(model, totalInputTokens, totalOutputTokens, totalCacheReadTokens, totalCacheCreationTokens);
      updateSessionTokens(sessionId, totalInputTokens, totalOutputTokens, totalCost);
      // FX2-b (AC-12): turno semeado pelo drive (origin:'system-event') publica o
      // delta de tokens para o budget anti-runaway AGREGADO do coordenador, que
      // antes so somava tokens das fases loop. Best-effort, ADITIVO. No-op se nao
      // for drive (skipUserPersistence false) ou se ninguem assinou o sink.
      if (skipUserPersistence) {
        reportDriveTurnUsage(sessionId, totalInputTokens + totalOutputTokens);
      }
      sendSessionStream({
        type: 'usage',
        usage: {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          cacheReadTokens: totalCacheReadTokens,
          cacheCreationTokens: totalCacheCreationTokens,
        },
      });
    }

    if (assistantContent) {
      // Process onboarding data if present, strip marker before saving
      const cleaned = extractAndProcessOnboardingData(assistantContent, {
        sendStream: sendSessionStream,
        onAudit: ({ toolName, input, output }) => {
          insertAuditEntry({ sessionId, eventType: 'tool_call', toolName, input, output });
          sendLogEntry(getWindow, { sessionId, eventType: 'tool_call', toolName, input, output });
        },
      });
      if (cleaned !== null) assistantContent = cleaned;

      const messageMetadata = collectedArtifacts.length > 0
        ? JSON.stringify({ artifacts: collectedArtifacts })
        : undefined;
      insertMessage(sessionId, 'assistant', assistantContent, options.agentId, messageMetadata);
      recordCompletedMainChatTurn(sessionId, getWindow);
    }

    // Auto-generate session title (fire and forget)
    // Must run AFTER insertMessage so getSessionMessages finds both user + assistant messages
    if (sessionId) {
      const session = getSession(sessionId);
      if (session
        && session.type !== 'scheduled'
        && session.type !== 'telegram'
      ) {
        const msgs = getSessionMessages(session.id);
        const assistantCount = msgs.filter((msg) => msg.role === 'assistant').length;
        const shouldGenerateTitle = !session.title || assistantCount === 1;

        if (shouldGenerateTitle && msgs.length >= 2) {
          generateSessionTitle(session.id).catch((err) => {
            logger.error({ err, sessionId }, 'Title generation failed');
          });
        }
      }
    }
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      sendSessionStream({ type: 'done', content: sessionId });
      return;
    }
    const errorMsg = error instanceof Error ? error.message : 'Erro desconhecido';
    logger.error({ error, shouldContinueSession, sdkActiveSessionId: lane.sdkActiveSessionId, lane: lane.name }, 'Orchestrator query failed');

    // If we were trying to resume/continue a session and it failed (EPIPE, subprocess crash),
    // retry once with a fresh SDK session. This preserves the resume feature for the main chat
    // while preventing infinite EPIPE loops when session files are missing/corrupted.
    if (shouldContinueSession && lane.sdkActiveSessionId !== sessionId) {
      lane.sdkActiveSessionId = null;
      logger.warn({ sessionId }, 'Resume failed — retrying with fresh SDK session');
      try {
        lane.currentAbortController = null;
        await executeQuery(message, { ...options, sessionId, _forceNewSession: true }, getWindow, lane);
        return;
      } catch (retryErr) {
        const retryMsg = retryErr instanceof Error ? retryErr.message : 'Erro desconhecido';
        logger.error({ retryErr }, 'Retry with fresh session also failed');
        sendSessionStream({ type: 'error', error: retryMsg });
        const errorEntry: Omit<AuditEntry, 'id' | 'createdAt'> = {
          sessionId,
          eventType: 'error',
          output: `Resume failed, retry failed: ${retryMsg}`,
        };
        insertAuditEntry(errorEntry);
        sendLogEntry(getWindow, errorEntry);
        return;
      }
    }

    // Reset session state on any failure to avoid stale continue attempts
    if (shouldContinueSession) {
      lane.sdkActiveSessionId = null;
    }

    sendSessionStream({ type: 'error', error: errorMsg });
    const errorEntry: Omit<AuditEntry, 'id' | 'createdAt'> = {
      sessionId,
      eventType: 'error',
      output: errorMsg,
    };
    insertAuditEntry(errorEntry);
    sendLogEntry(getWindow, errorEntry);
  } finally {
    lane.currentAbortController = null;
  }
}

export function stopCurrentQuery(): void {
  // Clear the queue first so no pending messages are processed after abort
  messageQueue.clear();
  if (desktopLane.currentAbortController) {
    desktopLane.currentAbortController.abort();
    desktopLane.currentAbortController = null;
  }
  stopClaudeCompatQuery();
  stopCodexSdkQuery();
  stopKimiSdkQuery();
  stopLionSdkQuery();
  abandonDesktopQueueProcessor('stop-current-query');
}

function sendStream(getWindow: () => BrowserWindow | null, silent: boolean | undefined, chunk: StreamChunk): void {
  if (silent) return;
  // Inject queueRemaining into 'done' chunks so the renderer knows
  // whether more queued messages are about to be processed
  const finalChunk = chunk.type === 'done' && messageQueue.length > 0
    ? { ...chunk, queueRemaining: messageQueue.length }
    : chunk;
  try {
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('chat:stream', finalChunk);
    }
  } catch {
    // Render frame disposed (e.g. GPU crash, window reload)
  }
}

function sendLogEntry(
  getWindow: () => BrowserWindow | null,
  entry: Omit<AuditEntry, 'id' | 'createdAt'>,
): void {
  try {
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      const liveEntry: AuditEntry = {
        id: -1,
        createdAt: new Date().toISOString(),
        ...entry,
      };
      win.webContents.send('logs:entry', liveEntry);
    }
  } catch {
    // Render frame disposed (e.g. GPU crash, window reload)
  }
}

// ---- Background lane API (Telegram + Scheduler) ----

/**
 * Execute a query on the background lane, serialized.
 * Telegram and Scheduler must use this instead of executeQuery directly
 * to avoid interfering with the desktop chat subprocess.
 */
export function executeBackgroundQuery(
  message: string,
  options: QueryOptions,
  getWindow: () => BrowserWindow | null,
): Promise<void> {
  backgroundQueueChain = backgroundQueueChain.then(() =>
    executeQuery(message, options, getWindow, backgroundLane),
  ).catch((err) => {
    logger.error({ err }, 'Background query failed in chain');
  });
  return backgroundQueueChain;
}

export function stopBackgroundQuery(): void {
  if (backgroundLane.currentAbortController) {
    backgroundLane.currentAbortController.abort();
    backgroundLane.currentAbortController = null;
  }
}

export function resetBackgroundSessionState(): void {
  backgroundLane.sdkActiveSessionId = null;
}
