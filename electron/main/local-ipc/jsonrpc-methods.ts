/**
 * Local IPC JSON-RPC method handlers.
 *
 * SPEC-001 §11.6 - JSON-RPC surface:
 *   list_agents()
 *   call_agent({ agent_id, task, context?, expected_output? })
 *   list_skills()
 *   load_skill({ skill_name })
 *   ask_user_question({ questions })
 *   get_mcp_env({ server_id, caller_pid? })
 *
 * `get_mcp_env` has narrow scope: it returns ONLY the env-key bundle declared
 * by THIS server's `envKeys` list, never a free-form vault lookup. An audit
 * row is recorded with server_id + key NAMES (never values) + caller_pid.
 */

import crypto from 'crypto';
import type { BrowserWindow } from 'electron';
import {
  getAllAgents,
  insertAuditEntry,
  getAgent,
  getActiveChatSession,
  getPermissionBypass,
} from '../db';
import { getAllMCPServers } from '../mcp-manager';
import { getSecret } from '../secrets-vault';
import { listSkills, getSkill } from '../skills';
import { sendAskQuestion } from '../ask-question';
import { createPermissionGuard } from '../permission-guard';
import {
  isPipelineWriteAction,
  pipelineListCore,
  pipelineInspectCore,
  pipelineCreateCore,
  pipelineDriveCore,
  pipelineReplyCore,
  pipelineApproveCore,
  pipelineEscalateCore,
  pipelineAbortCore,
  pipelinePauseCore,
  designSessionConfigCore,
  normalizeApproveMetadata,
  type ControlResult,
  type PipelineControlType,
  type DriveMode,
} from '../pipeline-control-core';
import { previewOpenCore } from '../preview-open';
// (SPEC-010 secao 14.1) tools `dynamic_workflow_*` do orquestrador. Espelham o
// padrao pipeline_*: caller gate + gate de permissao de WRITE no dispatch,
// chamando o modulo COMPARTILHADO `workflow-control-core.ts` (mesma logica para
// todos os runtimes). NAO toca pipeline-engine/** nem agent-runtime/**.
import {
  isDynamicWorkflowWriteAction,
  dynamicWorkflowGenerateCore,
  dynamicWorkflowStartCore,
  dynamicWorkflowGenerateAndStartCore,
  dynamicWorkflowInspectCore,
  dynamicWorkflowReplyCore,
  dynamicWorkflowApproveCore,
  dynamicWorkflowInterveneCore,
  dynamicWorkflowAbortCore,
  dynamicWorkflowEditCoordinatorCore,
  type WorkflowControlResult,
} from '../dynamic-workflows/workflow-control-core';
import type { DynamicWorkflowIntervention } from '../dynamic-workflows/types';
// (A2) turn-context: resolucao de sessao do repo-graph (Z2). O engine e o CRUD
// de db chegam por DYNAMIC IMPORT dentro do handler (mesmo pattern do
// lion-sdk/tools/agent acima): ipc/repo-graph importa electron + 13 funcoes de
// CRUD de db.ts, e o import estatico quebraria testes existentes deste modulo
// que mockam '../db' parcialmente (ABI trap).
import {
  resolveRepoGraphSessionId,
  getRepoGraphTurnSession,
  getRepoGraphTurnRuntime,
} from '../repo-graph/turn-context';
import type { RepoGraphReader } from '../repo-graph/types';
import { createLogger } from '../logger';
import type {
  AskQuestionRequest,
  AskQuestionResponse,
  LiveActivityEvent,
  RepoGraphChunkPayload,
} from '../../../src/types';

const logger = createLogger('local-ipc:jsonrpc');

// ---- Squad filter (exclude pipeline-internal squads) ----

const HIDDEN_SQUADS = new Set(['harness', 'pipeline', 'security', 'feature', 'enrich']);

export interface ListAgentsEntry {
  id: string;
  name: string;
  runtime: string;
  model: string;
  description: string;
  tools: string[];
  skills: string[];
}

export interface JsonRpcContext {
  /**
   * Provider for the renderer BrowserWindow. ask_user_question forwards
   * the question through this window's `chat:ask-question` channel and
   * blocks until `chat:ask-response` is received.
   */
  getWindow: () => BrowserWindow | null;
}

// ---- list_agents ----

export function handleListAgents(): ListAgentsEntry[] {
  const agents = getAllAgents();
  return agents
    .filter((a) => a.isActive)
    .filter((a) => !a.squad || !HIDDEN_SQUADS.has(a.squad))
    .map((a) => ({
      id: a.id,
      name: a.name,
      runtime: a.runtime || 'cloud',
      model: a.model,
      description: a.description,
      tools: Array.isArray(a.allowedTools) ? a.allowedTools : [],
      skills: Array.isArray(a.skills) ? a.skills : [],
    }));
}

// ---- call_agent ----

export interface CallAgentParams {
  agent_id: string;
  task: string;
  context?: Record<string, unknown>;
  expected_output?: string;
}

// ---- FX3 / TOOLS-2: re-entrancy guard p/ o gate de CALLER das tools pipeline_* ----
//
// Diferente de Claude/Lion (que isolam pipeline_* NO TRANSPORTE - injecao MCP
// gated `!options.agentId` / tool-registry so do orquestrador), no Codex o bridge
// JSON-RPC e COMPARTILHADO: a sessao de chat do orquestrador E as sessoes de
// subagente (spawnadas por call_agent) conectam no MESMO socket e poderiam
// invocar pipeline_*. So o prompt+gate de permissao isolava - fraco.
//
// Este contador marca quando ha um dispatch de subagente EM CURSO (call_agent ->
// lionAgentDispatch -> executeAgent). Enquanto > 0, qualquer pipeline_* que chegue
// pelo bridge vem de um subagente e deve ser RECUSADO (inclusive READ list/inspect).
let subagentDispatchDepth = 0;

/** True quando ha pelo menos um dispatch de subagente (call_agent) em curso. */
export function isSubagentDispatchInFlight(): boolean {
  return subagentDispatchDepth > 0;
}

export async function handleCallAgent(
  ctx: JsonRpcContext,
  params: CallAgentParams,
): Promise<unknown> {
  logger.info(
    {
      agent_id: params.agent_id,
      hasContext: !!params.context,
      hasExpectedOutput: !!params.expected_output,
    },
    'call_agent invoked',
  );

  // SPEC K2: este e o unico chokepoint por onde Codex/Lion despacham subagentes
  // (via MCP lionclaw-agents.call_agent), pois esses runtimes nao usam a Task
  // tool nativa instrumentada no claude-sdk/compat. Emitimos atividade
  // start/end no canal chat:stream para o painel de atividade ao vivo.
  const agent = getAgent(params.agent_id);
  const label = agent?.name ?? params.agent_id;
  const configuredModel = agent?.model;
  const activityId = `call_agent-${params.agent_id}-${crypto.randomUUID()}`;
  const sessionId = getActiveChatSession()?.id;
  const startMs = Date.now();

  const emitActivity = (activity: LiveActivityEvent): void => {
    try {
      ctx.getWindow()?.webContents.send('chat:stream', {
        type: 'activity',
        activity,
        sessionId,
      });
    } catch (err) {
      logger.warn({ err }, 'falha ao emitir atividade call_agent');
    }
  };

  emitActivity({
    id: activityId,
    kind: 'subagent',
    phase: 'start',
    label,
    status: 'running',
    agentId: params.agent_id,
    model: configuredModel,
    startedAt: new Date().toISOString(),
  });

  const { lionAgentDispatch } = await import('../lion-sdk/tools/agent');
  // FX3 / TOOLS-2: marca o dispatch de subagente em curso. Qualquer pipeline_*
  // que o subagente tentar pelo bridge JSON-RPC sera recusado pelo gate de caller
  // (assertOrchestratorCaller) enquanto este contador > 0.
  subagentDispatchDepth += 1;
  try {
    const result = await lionAgentDispatch(params);
    emitActivity({
      id: activityId,
      kind: 'subagent',
      phase: 'end',
      label,
      status: result.ok ? 'done' : 'error',
      agentId: params.agent_id,
      model: result.model ?? configuredModel,
      tokens: result.usage
        ? {
            input: result.usage.inputTokens,
            output: result.usage.outputTokens,
            cacheRead: result.usage.cacheReadTokens,
            cacheCreation: result.usage.cacheCreationTokens,
          }
        : undefined,
      costUsd: result.costUsd,
      durationMs: Date.now() - startMs,
      summary: result.ok ? result.summary : result.error,
      endedAt: new Date().toISOString(),
    });
    return result;
  } catch (err) {
    emitActivity({
      id: activityId,
      kind: 'subagent',
      phase: 'end',
      label,
      status: 'error',
      agentId: params.agent_id,
      model: configuredModel,
      durationMs: Date.now() - startMs,
      summary: err instanceof Error ? err.message : String(err),
      endedAt: new Date().toISOString(),
    });
    throw err;
  } finally {
    // FX3 / TOOLS-2: libera o gate de caller ao fim do dispatch (sucesso ou erro).
    subagentDispatchDepth = Math.max(0, subagentDispatchDepth - 1);
  }
}

// ---- list_skills ----

export interface ListSkillsEntry {
  name: string;
  description: string;
  category?: string;
}

export function handleListSkills(): ListSkillsEntry[] {
  const skills = listSkills();
  return skills.map((s) => ({
    name: s.name,
    description: s.description,
    category: s.category,
  }));
}

// ---- load_skill ----

export interface LoadSkillParams {
  skill_name: string;
}

export interface LoadSkillResult {
  body: string;
  frontmatter: Record<string, unknown>;
}

export function handleLoadSkill(params: LoadSkillParams): LoadSkillResult {
  if (!params || typeof params.skill_name !== 'string' || !params.skill_name.trim()) {
    throw new Error('skill_name is required');
  }
  const skill = getSkill(params.skill_name);
  if (!skill) {
    throw new Error(`Skill not found: ${params.skill_name}`);
  }
  const frontmatter: Record<string, unknown> = {
    name: skill.name,
    description: skill.description,
  };
  if (skill.category) frontmatter['category'] = skill.category;
  if (skill.allowedTools) frontmatter['allowed-tools'] = skill.allowedTools;
  if (skill.model) frontmatter['model'] = skill.model;
  if (skill.disableModelInvocation) frontmatter['disable-model-invocation'] = true;
  if (skill.userInvocable === false) frontmatter['user-invocable'] = false;
  if (skill.argumentHint) frontmatter['argument-hint'] = skill.argumentHint;
  if (skill.context) frontmatter['context'] = skill.context;
  if (skill.agent) frontmatter['agent'] = skill.agent;
  return { body: skill.content, frontmatter };
}

// ---- ask_user_question ----

export interface AskUserQuestionParams {
  questions: AskQuestionRequest['questions'];
}

export async function handleAskUserQuestion(
  ctx: JsonRpcContext,
  params: AskUserQuestionParams,
): Promise<AskQuestionResponse> {
  if (!params || !Array.isArray(params.questions) || params.questions.length === 0) {
    throw new Error('questions array is required and must be non-empty');
  }
  return sendAskQuestion(ctx.getWindow, params.questions);
}

// ---- get_mcp_env ----

export interface GetMcpEnvParams {
  server_id: string;
  caller_pid?: number;
}

export interface GetMcpEnvResult {
  env: Record<string, string>;
}

export async function handleGetMcpEnv(params: GetMcpEnvParams): Promise<GetMcpEnvResult> {
  if (!params || typeof params.server_id !== 'string' || !params.server_id.trim()) {
    throw new Error('server_id is required');
  }
  const serverId = params.server_id;
  const callerPid = typeof params.caller_pid === 'number' ? params.caller_pid : undefined;

  // mcp-manager does not export getMCPServer, so we use getAllMCPServers
  // (read-only, no caller-visible state change) and locate the row here.
  const all = getAllMCPServers();
  const server = all.find((s) => s.id === serverId);

  if (!server) {
    throw new Error(`Unknown MCP server_id: ${serverId}`);
  }
  if (!server.isActive) {
    throw new Error(`MCP server is not active: ${serverId}`);
  }

  const envKeys: string[] = Array.isArray(server.envKeys) ? server.envKeys : [];
  const env: Record<string, string> = {};
  for (const key of envKeys) {
    const value = await getSecret(key);
    if (value !== null && value !== undefined) {
      env[key] = value;
    }
  }

  // SP-6.4: audit row records server_id, env key NAMES (not values), caller_pid,
  // timestamp (created_at default). NEVER record the value.
  insertAuditEntry({
    eventType: 'tool_call',
    toolName: 'get_mcp_env',
    input: JSON.stringify({
      server_id: serverId,
      env_key_names: envKeys,
      caller_pid: callerPid,
    }),
  });

  return { env };
}

// ---- pipeline-control (SPEC orchestrator-pipeline-control S5 / secao 4.2 R4) ----
//
// Tools `pipeline_*` do drive do orquestrador, NATIVAS no Codex via os MESMOS
// metodos JSON-RPC que servem o call_agent. Chamam o modulo COMPARTILHADO
// `pipeline-control-core.ts` (a mesma logica do Claude S4 e do Lion).
//
// Escopo orquestrador-only (AC-9): o anuncio destas tools ao modelo vive APENAS
// no prompt da sessao de chat (`buildPipelineControlSection()` via
// buildSystemPrompt full-mode, concatenado a `CODEX_SDK_SYSTEM_PROMPT_V2`).
// Sessoes Codex de subagente usam o systemPrompt do agente (codex-executor.ts) e
// NAO recebem o anuncio, entao nao as invocam.
//
// Gate de permissao (A7): as WRITE actions (create/reply/approve/abort/pause)
// passam pelo MESMO gate do Claude (`mcp__pipeline-control__*` em
// permission-guard.ts, ANTES do bloco MCP generico). READ (list/inspect) e auto.

/**
 * FX3 / TOOLS-2: gate de CALLER. So o ORQUESTRADOR (a sessao de chat ativa) pode
 * invocar pipeline_* pelo bridge; subagentes (spawnados por call_agent) NAO.
 *
 * Diferente de Claude/Lion (isolam pipeline_* no transporte), o bridge JSON-RPC
 * do Codex e compartilhado entre o chat do orquestrador e as sessoes de subagente.
 * Sem este gate, um subagente Codex conseguiria dirigir/inspecionar pipelines.
 * Aplicado a TODAS as actions pipeline_* (inclusive READ list/inspect), ANTES de
 * qualquer trabalho.
 *
 * Recusa quando:
 *  1. ha um dispatch de subagente em curso (call_agent re-entrante), OU
 *  2. nao ha sessao de chat ativa (sem orquestrador para dirigir).
 */
function assertOrchestratorCaller(action: string): void {
  if (isSubagentDispatchInFlight()) {
    throw new Error(
      `Acao ${action} indisponivel para subagentes: as tools pipeline_* sao exclusivas do orquestrador (sessao de chat).`,
    );
  }
  if (!getActiveChatSession()) {
    throw new Error(
      `Acao ${action} indisponivel: nenhuma sessao de chat de orquestrador ativa.`,
    );
  }
}

/**
 * Aplica o gate de permissao do drive a uma WRITE action. Reusa o
 * createPermissionGuard, que roteia `mcp__pipeline-control__<action>` pelo ramo
 * dedicado (risco alto -> confirmUnlessBypass). Lanca se o humano negar.
 */
async function gatePipelineWrite(
  ctx: JsonRpcContext,
  action: string,
  input: Record<string, unknown>,
): Promise<void> {
  if (!isPipelineWriteAction(action)) return;
  const guard = createPermissionGuard(ctx.getWindow);
  const decision = await guard(`mcp__pipeline-control__${action}`, input);
  if (decision.behavior === 'deny') {
    throw new Error(
      `Acao ${action} negada pelo gate de permissao do drive: ${decision.message ?? 'sem detalhes'}`,
    );
  }
}

/** Desembrulha o ControlResult compartilhado para o JSON-RPC (result | throw). */
function unwrap(result: ControlResult): unknown {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

/**
 * (SPEC-010 14.1 / AC-21) Gate de permissao das WRITE actions `dynamic_workflow_*`:
 * o "confirmacao em acoes write no modo semi". READ (inspect) nao passa por aqui.
 * Lanca se o humano negar (fail-closed).
 *
 * Por que NAO basta delegar ao createPermissionGuard (como o gatePipelineWrite faz):
 * o permission-guard tem um ramo DEDICADO `mcp__pipeline-control__` que roteia as
 * WRITE actions por confirmUnlessBypass(risk:'high'); NAO existe ramo equivalente
 * para `mcp__dynamic-workflows__`, e o guard esta na zona protegida (containment
 * SPEC-010, secao 16) - nao podemos adicionar o ramo la. Sem isso, o nome cai no
 * bloco generico `mcp__`, nao casa nenhum padrao DESTRUCTIVE/MEDIUM (as actions
 * generate/start/approve/abort/intervene/reply nao terminam em -delete/-send/etc) e
 * o guard auto-aprova INCONDICIONALMENTE. Resultado: com o bypass DESLIGADO (config
 * consciente de seguranca; getPermissionBypass default = true) as WRITE de
 * dynamic_workflow_* NAO pediam confirmacao - exatamente o cenario em que a
 * confirmacao do modo semi deveria existir.
 *
 * Por isso o gate e enforcado AQUI, do lado dynamic-workflow (sem editar o guard):
 * espelhamos a semantica do confirmUnlessBypass - com bypass LIGADO (default) a
 * acao e auto-aprovada; com bypass DESLIGADO exigimos uma decisao HUMANA explicita
 * antes de despachar a WRITE. A confirmacao usa sendAskQuestion (round-trip humano
 * ja cabeado main<->renderer, sem canal IPC novo); qualquer desfecho que nao seja
 * "Aprovar" explicito (negar, sem janela, timeout, erro) recusa a acao. A chamada
 * ao createPermissionGuard e mantida como camada extra: se o guard um dia passar a
 * reconhecer o prefixo (ou negar por outra regra), continuamos honrando o deny.
 */
async function gateDynamicWorkflowWrite(
  ctx: JsonRpcContext,
  action: string,
  input: Record<string, unknown>,
): Promise<void> {
  if (!isDynamicWorkflowWriteAction(action)) return;

  // Camada 1: o guard generico (honra um eventual deny; hoje auto-aprova o prefixo).
  const guard = createPermissionGuard(ctx.getWindow);
  const decision = await guard(`mcp__dynamic-workflows__${action}`, input);
  if (decision.behavior === 'deny') {
    throw new Error(
      `Acao ${action} negada pelo gate de permissao do workflow: ${decision.message ?? 'sem detalhes'}`,
    );
  }

  // Camada 2 (a que de fato impoe a confirmacao do modo semi): bypass LIGADO
  // (default) auto-aprova; bypass DESLIGADO exige confirmacao humana explicita.
  if (getPermissionBypass()) return;
  await confirmDynamicWorkflowWriteOrThrow(ctx, action, input);
}

/**
 * Confirmacao humana de uma WRITE de `dynamic_workflow_*` quando o bypass esta
 * desligado (modo semi). Fail-closed: sem janela, negacao, timeout ou erro de
 * round-trip = recusa (lanca). Usa sendAskQuestion (mesmo canal humano do
 * ask_user_question), evitando um canal IPC novo (containment da S15).
 */
async function confirmDynamicWorkflowWriteOrThrow(
  ctx: JsonRpcContext,
  action: string,
  input: Record<string, unknown>,
): Promise<void> {
  const runId = typeof input['runId'] === 'string' ? (input['runId'] as string) : undefined;
  const alvo = runId ? `o run "${runId}"` : 'um novo workflow';
  const APPROVE = 'Aprovar';
  const DENY = 'Recusar';
  const header = 'Workflow dinamico (modo semi)';
  const question = `O orquestrador quer executar "${action}" sobre ${alvo}. Aprovar esta acao?`;

  let response: AskQuestionResponse;
  try {
    response = await sendAskQuestion(ctx.getWindow, [
      {
        question,
        header,
        options: [
          { label: APPROVE, description: `Executa ${action} agora.` },
          { label: DENY, description: 'Cancela a acao; nada e despachado.' },
        ],
      },
    ]);
  } catch (err) {
    // Sem janela / timeout / erro = fail-closed.
    const reason = err instanceof Error ? err.message : String(err);
    insertAuditEntry({
      eventType: 'confirm_response',
      toolName: `mcp__dynamic-workflows__${action}`,
      input: JSON.stringify(input).substring(0, 500),
      approved: false,
    });
    throw new Error(
      `Acao ${action} recusada: confirmacao do modo semi nao foi concluida (${reason}).`,
    );
  }

  const answers = Object.values(response.answers).flat();
  const approved = answers.includes(APPROVE);
  insertAuditEntry({
    eventType: 'confirm_response',
    toolName: `mcp__dynamic-workflows__${action}`,
    input: JSON.stringify(input).substring(0, 500),
    approved,
  });
  if (!approved) {
    throw new Error(`Acao ${action} negada pelo humano no modo semi (confirmacao recusada).`);
  }
}

/** Desembrulha o WorkflowControlResult para o JSON-RPC (result | throw). */
function unwrapWorkflow(result: WorkflowControlResult): unknown {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

export interface PipelineInspectParams {
  id: string;
}
export interface PipelineCreateParams {
  projectPath: string;
  pipelineType: PipelineControlType;
  name: string;
  brief: string;
  drive?: DriveMode;
}
export interface PipelineDriveParams {
  id: string;
  mode: DriveMode;
}
export interface PipelineReplyParams {
  id: string;
  message: string;
}
export interface PipelineEscalateParams {
  id: string;
  message: string;
}
export interface PipelineApproveParams {
  id: string;
  /**
   * (F2 - SPEC estrada-fixes) Objeto OU string JSON do objeto: alguns clientes
   * MCP serializam o metadata aninhado como string; o dispatch normaliza via
   * `normalizeApproveMetadata` (defesa em profundidade; a camada primaria vive
   * no subprocess lionclaw-pipeline-control).
   */
  metadata?: Record<string, unknown> | string;
}
export interface PipelineIdParams {
  id: string;
}
export interface PreviewOpenParams {
  target: string;
}
export interface DesignSessionConfigParams {
  id: string;
  agentId?: string;
  model?: string;
  reasoning?: 'low' | 'medium' | 'high';
  designSystemId?: string;
}

// ---- dynamic-workflow params (SPEC-010 14.1) ----

export interface DynamicWorkflowGenerateRpcParams {
  projectPath: string;
  specPath?: string;
  specText?: string;
  name?: string;
  budgetMaxUsd?: number;
  defaultGateMode?: string;
  builderAgentId?: string;
}
export interface DynamicWorkflowRunIdParams {
  runId: string;
}
export interface DynamicWorkflowReplyRpcParams {
  runId: string;
  message: string;
  targetNodeId?: string;
}
export interface DynamicWorkflowApproveRpcParams {
  runId: string;
  gateId: string;
  decision: 'approve' | 'reject';
  reason?: string;
  /**
   * SM-2 (gate humano leve): payload livre da decisao. Carrega
   * `{ action: 'replan' }` para pedir "voltar pro planner" num gate de plano. O core
   * (workflow-control-core) decide o que aceitar. Aditivo/opcional.
   */
  payload?: Record<string, unknown>;
}
export interface DynamicWorkflowInterveneRpcParams {
  runId: string;
  intervention: DynamicWorkflowIntervention;
}
/** F4b: edicao-ao-vivo transacional do coordenador (Maestro). */
export interface DynamicWorkflowEditCoordinatorRpcParams {
  runId: string;
  workflowJsSource: string;
  manifestJson?: string;
  reason: string;
  resume?: boolean;
}

// ---- repo-graph (SPEC spec-chat-repo-codegraph.md, Sprint A2) ----
//
// Methods `repo_graph_*` READER-ONLY (enforcement ESTRUTURAL 5.2): o dispatch
// agent-facing recebe APENAS o `RepoGraphReader` (engine.asReader()) — os
// metodos de escrita build/update NAO existem aqui (method not found, AC-8);
// escrita so via handlers IPC da UI (ipc/repo-graph.ts, consentimento 13.1).
//
// Resolucao de repo/sessao SERVER-SIDE (Y2/Z2): as tools NAO recebem sessionId
// nem path; a sessao vem do contexto de turno (turn-context.ts, fonte primaria,
// setado pelo hook F6 do orchestrator) com fallback documentado em
// getActiveChatSession(). Sem sessao/sem repo -> { error } instrutivo, SEM
// chunk e SEM linha em repo_graph_turn_usage (AC-1).
//
// NOTA (secao 18): a Parte B NAO toca este arquivo nesta onda (B1 design_prompt
// roda em onda diferente da A2).

const REPO_GRAPH_NO_REPO_ERROR =
  'nenhum repositorio ativo nesta conversa. Peca ao usuario para vincular uma pasta pelo seletor de repositorio do chat.';

export interface RepoGraphSearchParams {
  term: string;
  kind?: string;
  limit?: number;
}
export interface RepoGraphMinimalContextParams {
  task: string;
}
export interface RepoGraphImpactParams {
  symbol: string;
  depth?: number;
}
export interface RepoGraphNodeParams {
  name: string;
}
export interface RepoGraphCallParams {
  symbol: string;
  limit?: number;
}

interface RepoGraphUsageInput {
  sessionId: string;
  repositoryId: string;
  graphStatus: RepoGraphChunkPayload['status'];
  toolName: string;
  used: boolean;
  reason?: string;
  resultCount: number;
  bytesReturned: number;
  durationMs: number;
}

/**
 * Persistencia (Z3) + emissao (politica anti-ruido, secao 8) de um uso do graph
 * em turno: SEMPRE grava linha em repo_graph_turn_usage (used=1 com metricas ou
 * used=0 com reason); chunk `repo_graph` SO quando a tool foi USADA (used=1),
 * 1 chunk por chamada. Progresso de build NUNCA passa por aqui (vive em
 * repo_graph_runs + canal repo-graph:on-status, UI-only).
 */
async function recordRepoGraphUsage(
  ctx: JsonRpcContext,
  input: RepoGraphUsageInput,
): Promise<void> {
  const db = await import('../db');
  // Fonte do caller: bridge compartilhado — dispatch de subagente em curso
  // (call_agent) marca a chamada como subagent-mcp (mesmo seam do gate FX3).
  const source: RepoGraphChunkPayload['source'] = isSubagentDispatchInFlight()
    ? 'subagent-mcp'
    : 'orchestrator-mcp';
  const runtime = getRepoGraphTurnRuntime();
  // turnIndex DERIVADO DO DB (mesmo padrao K2 v2): posicao 1-based da ultima
  // user message da sessao. A tabela exige NOT NULL.
  let turnIndex = 0;
  try {
    turnIndex = db.getLatestUserTurnIndex(input.sessionId);
  } catch (err) {
    logger.warn({ err, sessionId: input.sessionId }, 'getLatestUserTurnIndex falhou (turnIndex=0)');
  }
  try {
    db.insertRepoGraphTurnUsage({
      id: crypto.randomUUID(),
      sessionId: input.sessionId,
      turnIndex,
      repositoryId: input.repositoryId,
      source,
      runtime,
      toolName: input.toolName,
      used: input.used,
      reason: input.reason ?? null,
      resultCount: input.resultCount,
      bytesReturned: input.bytesReturned,
      durationMs: input.durationMs,
    });
  } catch (err) {
    logger.warn({ err, toolName: input.toolName }, 'persistencia de repo_graph_turn_usage falhou');
  }
  if (!input.used) return;
  try {
    const repoGraph: RepoGraphChunkPayload = {
      sessionId: input.sessionId,
      // Z3: turnIndex OPCIONAL — preenchido nos usos em turno; undefined fora
      // de turno (ex: chamada via fallback de sessao, sem hook ativo).
      turnIndex: getRepoGraphTurnSession() ? turnIndex : undefined,
      repositoryId: input.repositoryId,
      status: input.graphStatus,
      used: true,
      source,
      runtime,
      toolName: input.toolName,
      resultCount: input.resultCount,
      bytesReturned: input.bytesReturned,
      durationMs: input.durationMs,
    };
    ctx.getWindow()?.webContents.send('chat:stream', {
      type: 'repo_graph',
      sessionId: input.sessionId,
      repoGraph,
    });
  } catch (err) {
    logger.warn({ err, toolName: input.toolName }, 'emissao de chunk repo_graph falhou');
  }
}

/** Conta resultados por tool (metrica resultCount do chunk/turn_usage). */
function repoGraphResultCount(toolName: string, result: unknown): number {
  const r = result as Record<string, unknown>;
  switch (toolName) {
    case 'repo_graph_search':
      return Array.isArray(r['symbols']) ? r['symbols'].length : 0;
    case 'repo_graph_minimal_context': {
      const files = Array.isArray(r['files']) ? r['files'].length : 0;
      const symbols = Array.isArray(r['symbols']) ? r['symbols'].length : 0;
      return files + symbols;
    }
    case 'repo_graph_impact':
      return Array.isArray(r['affected']) ? r['affected'].length : 0;
    case 'repo_graph_node':
      return r['node'] ? 1 : 0;
    case 'repo_graph_callers':
    case 'repo_graph_callees':
      return Array.isArray(r['related']) ? r['related'].length : 0;
    default:
      return 1;
  }
}

/**
 * Caminho UNICO das 7 tools reader-only. Sem repo ativo -> { error } instrutivo
 * sem efeitos colaterais (AC-1). Com repo: consulta o reader, grava turn_usage
 * e emite 1 chunk por uso (secao 8).
 */
export async function handleRepoGraphRead(
  ctx: JsonRpcContext,
  toolName: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const sessionId = resolveRepoGraphSessionId();
  if (!sessionId) return { error: REPO_GRAPH_NO_REPO_ERROR };
  const db = await import('../db');
  const attach = db.getSessionActiveRepository(sessionId);
  if (!attach) return { error: REPO_GRAPH_NO_REPO_ERROR };
  const repo = db.getLocalRepository(attach.repositoryId);
  if (!repo) return { error: REPO_GRAPH_NO_REPO_ERROR };

  // 5.2: visao tipada como READER — build/update nao existem neste tipo.
  const { getRepoGraphEngine } = await import('../ipc/repo-graph');
  const reader: RepoGraphReader = getRepoGraphEngine().asReader();
  const rootPath = repo.canonicalRootPath;

  // Tools de consulta exigem graph consultavel (ready/stale; stale NUNCA
  // bloqueia, 3.5). Gate falhado nao gera linha nem chunk: nao houve uso.
  if (toolName !== 'repo_graph_status' && repo.status !== 'ready' && repo.status !== 'stale') {
    const motivo =
      repo.status === 'building'
        ? 'o graph deste repositorio esta sendo indexado; tente novamente quando o build concluir.'
        : 'o graph deste repositorio ainda nao foi criado; o usuario precisa criar pela badge CodeGraph do chat.';
    return { error: motivo };
  }

  const startedMs = Date.now();
  try {
    let result: unknown;
    switch (toolName) {
      case 'repo_graph_status': {
        const detect = await reader.detect(rootPath);
        result = {
          repository: {
            id: repo.id,
            name: repo.name,
            rootPath,
            status: repo.status,
            indexedCommit: repo.indexedCommit,
            lastIndexedAt: repo.lastIndexedAt,
          },
          graphExists: detect.exists,
          stats: detect.stats ?? null,
          ...(detect.error ? { providerError: detect.error } : {}),
        };
        break;
      }
      case 'repo_graph_search': {
        const p = params as unknown as RepoGraphSearchParams;
        if (typeof p.term !== 'string' || !p.term.trim()) throw new Error('term is required');
        result = await reader.search({ rootPath, term: p.term, kind: p.kind, limit: p.limit });
        break;
      }
      case 'repo_graph_minimal_context': {
        const p = params as unknown as RepoGraphMinimalContextParams;
        if (typeof p.task !== 'string' || !p.task.trim()) throw new Error('task is required');
        result = await reader.minimalContext({ rootPath, repositoryId: repo.id, task: p.task });
        break;
      }
      case 'repo_graph_impact': {
        const p = params as unknown as RepoGraphImpactParams;
        if (typeof p.symbol !== 'string' || !p.symbol.trim()) throw new Error('symbol is required');
        result = await reader.impact({ rootPath, symbol: p.symbol, depth: p.depth });
        break;
      }
      case 'repo_graph_node': {
        const p = params as unknown as RepoGraphNodeParams;
        if (typeof p.name !== 'string' || !p.name.trim()) throw new Error('name is required');
        result = await reader.node({ rootPath, name: p.name });
        break;
      }
      case 'repo_graph_callers': {
        const p = params as unknown as RepoGraphCallParams;
        if (typeof p.symbol !== 'string' || !p.symbol.trim()) throw new Error('symbol is required');
        result = await reader.callers({ rootPath, symbol: p.symbol, limit: p.limit });
        break;
      }
      case 'repo_graph_callees': {
        const p = params as unknown as RepoGraphCallParams;
        if (typeof p.symbol !== 'string' || !p.symbol.trim()) throw new Error('symbol is required');
        result = await reader.callees({ rootPath, symbol: p.symbol, limit: p.limit });
        break;
      }
      default:
        throw new Error(`unknown repo_graph tool: ${toolName}`);
    }

    await recordRepoGraphUsage(ctx, {
      sessionId,
      repositoryId: repo.id,
      graphStatus: repo.status,
      toolName,
      used: true,
      resultCount: repoGraphResultCount(toolName, result),
      bytesReturned: Buffer.byteLength(JSON.stringify(result) ?? '', 'utf8'),
      durationMs: Date.now() - startedMs,
    });
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // used=0 com reason (Z3); SEM chunk (politica: chunk so em uso efetivo).
    await recordRepoGraphUsage(ctx, {
      sessionId,
      repositoryId: repo.id,
      graphStatus: repo.status,
      toolName,
      used: false,
      reason: message,
      resultCount: 0,
      bytesReturned: 0,
      durationMs: Date.now() - startedMs,
    });
    return { error: message };
  }
}

// ---- Dispatcher ----

export interface JsonRpcRequest {
  jsonrpc?: '2.0';
  id?: number | string | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export async function dispatch(
  ctx: JsonRpcContext,
  req: JsonRpcRequest,
): Promise<JsonRpcResponse> {
  const id = req.id ?? null;
  try {
    const params = (req.params ?? {}) as Record<string, unknown>;
    switch (req.method) {
      case 'list_agents': {
        return { jsonrpc: '2.0', id, result: handleListAgents() };
      }
      case 'call_agent': {
        const result = await handleCallAgent(ctx, params as unknown as CallAgentParams);
        return { jsonrpc: '2.0', id, result };
      }
      case 'list_skills': {
        return { jsonrpc: '2.0', id, result: handleListSkills() };
      }
      case 'load_skill': {
        return {
          jsonrpc: '2.0',
          id,
          result: handleLoadSkill(params as unknown as LoadSkillParams),
        };
      }
      case 'ask_user_question': {
        const result = await handleAskUserQuestion(
          ctx,
          params as unknown as AskUserQuestionParams,
        );
        return { jsonrpc: '2.0', id, result };
      }
      case 'get_mcp_env': {
        const result = await handleGetMcpEnv(params as unknown as GetMcpEnvParams);
        return { jsonrpc: '2.0', id, result };
      }
      // ---- pipeline-control (S5) ----
      // FX3 / TOOLS-2: gate de CALLER ANTES de qualquer pipeline_* (read + write):
      // so o orquestrador (chat ativo), nunca subagentes pelo bridge compartilhado.
      case 'pipeline_list': {
        assertOrchestratorCaller('pipeline_list');
        return { jsonrpc: '2.0', id, result: unwrap(pipelineListCore()) };
      }
      case 'pipeline_inspect': {
        assertOrchestratorCaller('pipeline_inspect');
        const p = params as unknown as PipelineInspectParams;
        return { jsonrpc: '2.0', id, result: unwrap(pipelineInspectCore(p.id)) };
      }
      case 'pipeline_create': {
        assertOrchestratorCaller('pipeline_create');
        const p = params as unknown as PipelineCreateParams;
        await gatePipelineWrite(ctx, 'pipeline_create', params);
        return {
          jsonrpc: '2.0',
          id,
          result: unwrap(
            await pipelineCreateCore({
              projectPath: p.projectPath,
              pipelineType: p.pipelineType,
              name: p.name,
              brief: p.brief,
              drive: p.drive,
            }),
          ),
        };
      }
      case 'pipeline_drive': {
        assertOrchestratorCaller('pipeline_drive');
        const p = params as unknown as PipelineDriveParams;
        await gatePipelineWrite(ctx, 'pipeline_drive', params);
        return { jsonrpc: '2.0', id, result: unwrap(pipelineDriveCore(p.id, p.mode)) };
      }
      case 'pipeline_reply': {
        assertOrchestratorCaller('pipeline_reply');
        const p = params as unknown as PipelineReplyParams;
        await gatePipelineWrite(ctx, 'pipeline_reply', params);
        return { jsonrpc: '2.0', id, result: unwrap(await pipelineReplyCore(p.id, p.message)) };
      }
      case 'pipeline_approve': {
        assertOrchestratorCaller('pipeline_approve');
        const p = params as unknown as PipelineApproveParams;
        await gatePipelineWrite(ctx, 'pipeline_approve', params);
        // (F2) Normaliza metadata string JSON -> objeto (defesa em profundidade;
        // string invalida lanca erro instrutivo que vira RPC error).
        const metadata = normalizeApproveMetadata(p.metadata);
        return { jsonrpc: '2.0', id, result: unwrap(await pipelineApproveCore(p.id, metadata)) };
      }
      case 'pipeline_escalate': {
        // (C-02) cede o volante ao humano (pausa o drive em awaiting-human). Mesmo
        // gate de CALLER (orquestrador-only) + permissao das demais pipeline_*.
        assertOrchestratorCaller('pipeline_escalate');
        const p = params as unknown as PipelineEscalateParams;
        await gatePipelineWrite(ctx, 'pipeline_escalate', params);
        return { jsonrpc: '2.0', id, result: unwrap(pipelineEscalateCore(p.id, p.message)) };
      }
      case 'pipeline_abort': {
        assertOrchestratorCaller('pipeline_abort');
        const p = params as unknown as PipelineIdParams;
        await gatePipelineWrite(ctx, 'pipeline_abort', params);
        return { jsonrpc: '2.0', id, result: unwrap(pipelineAbortCore(p.id)) };
      }
      case 'pipeline_pause': {
        assertOrchestratorCaller('pipeline_pause');
        const p = params as unknown as PipelineIdParams;
        await gatePipelineWrite(ctx, 'pipeline_pause', params);
        return { jsonrpc: '2.0', id, result: unwrap(pipelinePauseCore(p.id)) };
      }
      // ---- dynamic-workflow (SPEC-010 14.1) ----
      // MESMO padrao das pipeline_*: caller gate (orquestrador-only,
      // assertOrchestratorCaller, ANTES de qualquer trabalho - read E write) +
      // gate de permissao das WRITE actions (gateDynamicWorkflowWrite, que so age
      // sobre dynamic_workflow_* de WRITE). NAO existem pause/resume: o
      // orquestrador usa dynamic_workflow_intervene { type: 'pause'|'resume' }.
      case 'dynamic_workflow_generate': {
        assertOrchestratorCaller('dynamic_workflow_generate');
        const p = params as unknown as DynamicWorkflowGenerateRpcParams;
        await gateDynamicWorkflowWrite(ctx, 'dynamic_workflow_generate', params);
        return {
          jsonrpc: '2.0',
          id,
          result: unwrapWorkflow(await dynamicWorkflowGenerateCore(p)),
        };
      }
      case 'dynamic_workflow_generate_and_start': {
        assertOrchestratorCaller('dynamic_workflow_generate_and_start');
        const p = params as unknown as DynamicWorkflowGenerateRpcParams;
        await gateDynamicWorkflowWrite(ctx, 'dynamic_workflow_generate_and_start', params);
        return {
          jsonrpc: '2.0',
          id,
          result: unwrapWorkflow(await dynamicWorkflowGenerateAndStartCore(p)),
        };
      }
      case 'dynamic_workflow_start': {
        assertOrchestratorCaller('dynamic_workflow_start');
        const p = params as unknown as DynamicWorkflowRunIdParams;
        await gateDynamicWorkflowWrite(ctx, 'dynamic_workflow_start', params);
        return {
          jsonrpc: '2.0',
          id,
          result: unwrapWorkflow(await dynamicWorkflowStartCore(p.runId)),
        };
      }
      case 'dynamic_workflow_inspect': {
        assertOrchestratorCaller('dynamic_workflow_inspect');
        const p = params as unknown as DynamicWorkflowRunIdParams;
        return {
          jsonrpc: '2.0',
          id,
          result: unwrapWorkflow(await dynamicWorkflowInspectCore(p.runId)),
        };
      }
      case 'dynamic_workflow_reply': {
        assertOrchestratorCaller('dynamic_workflow_reply');
        const p = params as unknown as DynamicWorkflowReplyRpcParams;
        await gateDynamicWorkflowWrite(ctx, 'dynamic_workflow_reply', params);
        return {
          jsonrpc: '2.0',
          id,
          result: unwrapWorkflow(
            await dynamicWorkflowReplyCore(p.runId, p.message, p.targetNodeId),
          ),
        };
      }
      case 'dynamic_workflow_approve': {
        assertOrchestratorCaller('dynamic_workflow_approve');
        const p = params as unknown as DynamicWorkflowApproveRpcParams;
        await gateDynamicWorkflowWrite(ctx, 'dynamic_workflow_approve', params);
        return {
          jsonrpc: '2.0',
          id,
          result: unwrapWorkflow(
            await dynamicWorkflowApproveCore(p.runId, p.gateId, {
              decision: p.decision,
              reason: p.reason,
              // SM-2: repassa o payload (ex.: `{ action: 'replan' }`); o core decide
              // o que aceitar (carve-out de re-plan no gate de plano).
              ...(p.payload ? { payload: p.payload } : {}),
            }),
          ),
        };
      }
      case 'dynamic_workflow_intervene': {
        assertOrchestratorCaller('dynamic_workflow_intervene');
        const p = params as unknown as DynamicWorkflowInterveneRpcParams;
        await gateDynamicWorkflowWrite(ctx, 'dynamic_workflow_intervene', params);
        return {
          jsonrpc: '2.0',
          id,
          result: unwrapWorkflow(
            await dynamicWorkflowInterveneCore(p.runId, p.intervention),
          ),
        };
      }
      case 'dynamic_workflow_abort': {
        assertOrchestratorCaller('dynamic_workflow_abort');
        const p = params as unknown as DynamicWorkflowRunIdParams;
        await gateDynamicWorkflowWrite(ctx, 'dynamic_workflow_abort', params);
        return {
          jsonrpc: '2.0',
          id,
          result: unwrapWorkflow(await dynamicWorkflowAbortCore(p.runId)),
        };
      }
      // F4b: edicao-ao-vivo TRANSACIONAL do coordenador (quiescence -> temp ->
      // compile -> validate -> revision -> resume). Gate de CALLER (orquestrador-
      // only) + gate de permissao da WRITE (gateDynamicWorkflowWrite reconhece a
      // action via isDynamicWorkflowWriteAction).
      case 'dynamic_workflow_edit_coordinator': {
        assertOrchestratorCaller('dynamic_workflow_edit_coordinator');
        const p = params as unknown as DynamicWorkflowEditCoordinatorRpcParams;
        await gateDynamicWorkflowWrite(ctx, 'dynamic_workflow_edit_coordinator', params);
        return {
          jsonrpc: '2.0',
          id,
          result: unwrapWorkflow(
            await dynamicWorkflowEditCoordinatorCore({
              runId: p.runId,
              workflowJsSource: p.workflowJsSource,
              ...(p.manifestJson ? { manifestJson: p.manifestJson } : {}),
              reason: p.reason,
              ...(p.resume !== undefined ? { resume: p.resume } : {}),
            }),
          ),
        };
      }
      // ---- preview_open (SPEC drive-ux-pack I8) ----
      // Mesmo padrao das pipeline_* de WRITE: gate de CALLER (orquestrador-only,
      // assertOrchestratorCaller) + gate de permissao (gatePipelineWrite, que so
      // age porque 'preview_open' esta em PIPELINE_WRITE_ACTIONS). Sem esses
      // gates um subagente conseguiria abrir janela/URL na maquina do usuario.
      case 'preview_open': {
        assertOrchestratorCaller('preview_open');
        const p = params as unknown as PreviewOpenParams;
        await gatePipelineWrite(ctx, 'preview_open', params);
        return { jsonrpc: '2.0', id, result: unwrap(await previewOpenCore(p.target)) };
      }
      // ---- design_session_config (F6 - SPEC estrada-fixes) ----
      // Mesmo padrao das pipeline_* de WRITE: gate de CALLER (orquestrador-only)
      // + gate de permissao ('design_session_config' em PIPELINE_WRITE_ACTIONS).
      // O core aplica driveConductBlocked e delega ao handler do integration
      // layer (open-design/session-config-tool.ts), que valida projeto/dev-v2,
      // faz o merge sobre o config atual (ou a base do autostart), aplica via
      // setSessionConfig (o MESMO helper do form humano) e re-garante a sessao
      // via ensureSession main-side.
      case 'design_session_config': {
        assertOrchestratorCaller('design_session_config');
        const p = params as unknown as DesignSessionConfigParams;
        await gatePipelineWrite(ctx, 'design_session_config', params);
        return { jsonrpc: '2.0', id, result: unwrap(await designSessionConfigCore(p)) };
      }
      // ---- telegram_notify (push proativo pro Telegram do dono) ----
      // Gate de CALLER orquestrador-only (mesmo padrao das pipeline_* / preview_open):
      // so o orquestrador (chat ativo) empurra, nunca subagentes pelo seam
      // compartilhado. NAO passa por gatePipelineWrite/PIPELINE_WRITE_ACTIONS: o icone
      // de ARM no chat e o gate (sem popup por chamada). O envio so ocorre quando o
      // arm-state esta ARMADO; desarmado/offline retornam um result estruturado PT-BR
      // que o agente repassa ao usuario, sem throw. IMPORTANTE: retornar o objeto
      // direto como result (NAO via unwrap/fail/done): unwrap so serve para
      // ControlResult e converteria desarmado/offline em erro RPC lancado, quebrando
      // o relay da instrucao "acenda o icone".
      case 'telegram_notify': {
        assertOrchestratorCaller('telegram_notify');
        const message = typeof params['message'] === 'string' ? (params['message'] as string) : '';
        const { getTelegramArmed } = await import('../db');
        if (!getTelegramArmed()) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              sent: false,
              disarmed: true,
              message:
                'O envio para o Telegram esta DESARMADO. Peca ao usuario para acender o icone do Telegram ao lado do chip Repo no chat para habilitar o envio.',
            },
          };
        }
        const { isTelegramRunning, sendTelegramNotification } = await import('../telegram-bridge');
        if (!isTelegramRunning()) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              sent: false,
              reason: 'bot-offline',
              message: 'O bot do Telegram esta offline ou sem destinatario configurado.',
            },
          };
        }
        await sendTelegramNotification(message);
        return { jsonrpc: '2.0', id, result: { sent: true } };
      }
      // ---- repo-graph (Sprint A2) ----
      // SOMENTE as 7 tools READER (5.2/AC-8): repo_graph_build / repo_graph_update
      // NAO existem como method — caem no default (-32601 Method not found).
      case 'repo_graph_status':
      case 'repo_graph_search':
      case 'repo_graph_minimal_context':
      case 'repo_graph_impact':
      case 'repo_graph_node':
      case 'repo_graph_callers':
      case 'repo_graph_callees': {
        const result = await handleRepoGraphRead(ctx, req.method, params);
        return { jsonrpc: '2.0', id, result };
      }
      default: {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { jsonrpc: '2.0', id, error: { code: -32000, message } };
  }
}
