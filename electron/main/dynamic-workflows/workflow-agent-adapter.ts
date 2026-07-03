/**
 * workflow-agent-adapter.ts (SPEC-010 S08)
 *
 * O `agent()` de verdade por baixo do runner dinamico (SPEC 2.2, 8.2, 8.7). NAO
 * existe filtro generico que sirva para os 6 runtimes: o adapter resolve a config
 * do agente, APLICA A POLICY (S04) e monta as options POR RUNTIME ANTES do
 * executor, despachando por `AgentConfig['runtime']` (types/index.ts:388):
 *
 *  (a) Claude-compatible (cloud/zai/minimax-tp): tools SEGURAS/read-only entram em
 *      `allowedTools` (auto-aprova, pula canUseTool); guard-gated
 *      (Bash/Write/Edit, `GUARD_GATED_TOOL_NAMES`) ficam FORA da lista e sao
 *      roteadas para o `canUseTool` COMPOSTO do workflow (read-only NEGA
 *      Write/Edit/Bash incondicional; writer valida path guard + allowedCommands
 *      - 8.3). MCP filtrado por servidor + tool. Perfil tipo
 *      `PERM_DEFAULT_NO_BYPASS` via request: NUNCA bypass como autorizacao final
 *      (8.2 - a policy do workflow fica acima de qualquer bypass herdado);
 *  (b) codex: `createCodexSession` DIRETO (8.7.2; NAO `codexExecutor.run`, que
 *      ignora a config transformada e le sandbox do DB) com `sandbox` derivado do
 *      access (read-only/workspace-write), cwd do workspace, timeoutMs do node,
 *      `ownerKind: 'pipeline'`, `projectId = runId`,
 *      `ownerId = 'dynamic-workflow:<runId>'`;
 *  (c) local/external/google-genai: via `workflow-local-dispatcher` (8.7.3), que
 *      so oferece schemas permitidos e recusa tool fora do set;
 *  watchdog/abort respeitando a matriz (google-genai com abortSignal real;
 *  local/external param de esperar e descartam - 14.1.1).
 *
 * Apos a execucao: NORMALIZA o custo (S06, secao 9), CLASSIFICA a falha (S08,
 * 10.4) e persiste metrics via CALLBACK (`onNodeRunResult`). O modulo NAO escreve
 * no DB nem no IPC; quem persiste e o runner (S11). Toda dependencia externa
 * (resolver de config, executor claude-compat, createCodexSession, dispatcher
 * local) entra por INJECAO com DEFAULT para a impl real, para o teste mockar
 * executors/bridge sem o wiring do main (AC-3/AC-4/AC-6/AC-7).
 *
 * specRefs: 2.2, 2.3, 8.2, 8.3, 8.7, 8.7.2, 8.7.3, 9, 10.4; AC-3, AC-4, AC-6,
 *           AC-7; riscos 16, 17, 18, 19.
 */

import { createLogger } from '../logger';
import { resolveAgentQueryConfig } from '../agent-config-resolver';
import { resolveCodexSessionForRun } from '../agent-runtime/codex-session-factory';
import { getAgent } from '../db';
import type { AgentConfig } from '../../../src/types';
import type { AgentQueryConfig } from '../agent-config-resolver';
import type { CodexBridgeOptions, CodexSession } from '../codex-bridge';
import {
  deriveNodeExecutionPolicy,
  GUARD_GATED_TOOL_NAMES,
  isSideRouteTool,
  type NodePolicyGrants,
  type PolicyWorkspace,
} from './workflow-policy';
import { preflightNode, type PreflightResult } from './workflow-preflight';
import { WorkflowPathGuard } from './workflow-path-guard';
import { normalizeCost, type NormalizedCost } from './workflow-cost';
import {
  classifyFailure,
  type WorkflowFailureRuntime,
} from './workflow-failure';
import {
  runLocalDispatcher,
  type LocalModelRound,
  type LocalToolExecutor,
} from './workflow-local-dispatcher';
import {
  resolveStructuredOutput,
  type SchemaAttemptFn,
  type SchemaValidator,
  type WorkflowOutputSchema,
} from './workflow-schema';
import type {
  DynamicWorkflowFailureClass,
  WorkflowNodeExecutionPolicy,
} from '../../../src/types/dynamic-workflow';

/**
 * Universo de runtime de NODE (espelha `AgentConfig['runtime']`,
 * types/index.ts:388). O teste de DRIFT (risco 19) compara
 * `ADAPTER_RUNTIME_CASES` com este union: runtime novo no agent-runtime nao pode
 * passar silencioso pelo adapter.
 */
export type AdapterRuntime =
  | 'cloud'
  | 'local'
  | 'external'
  | 'codex'
  | 'kimi'
  | 'zai'
  | 'minimax-tp';

/**
 * Logger ESTRUTURADO do ciclo de vida do node (SM-6: observabilidade auditavel).
 * O dono audita o run inteiro pelos logs: o que cada node recebeu (policy/options
 * efetivas) ao INICIAR e o que devolveu (status/custo/tokens/duracao) ao TERMINAR.
 * O ponto exato do despacho ao executor tambem e logado (SM-7: instrumentacao do
 * hang -- o proximo run live mostra se o subprocess chegou ou nao a 1a request).
 */
const logger = createLogger('dynamic-workflow-agent-adapter');

/** Familia de despacho do adapter (8.7). */
export type AdapterDispatchFamily = 'claude-compatible' | 'codex' | 'local-family';

/**
 * Os 6 runtimes que o adapter despacha, com a familia de cada um. EXPORTADO para
 * o teste de drift (risco 19): se `AgentConfig['runtime']` ganhar um valor, este
 * mapa precisa cobri-lo, senao o teste falha.
 */
export const ADAPTER_RUNTIME_CASES: Record<AdapterRuntime, AdapterDispatchFamily> =
  {
    cloud: 'claude-compatible',
    zai: 'claude-compatible',
    'minimax-tp': 'claude-compatible',
    codex: 'codex',
    // kimi is CLI-owned (its own sandbox/yoloMode + auto-approve, no Lion
    // canUseTool), the same enforcement FAMILY as codex (8.7 "codex" column).
    // It does NOT ride the codex bridge though: dispatchOnce routes the 'codex'
    // family to dispatchKimi for runtime==='kimi' (executeAgent -> kimiExecutor),
    // and to dispatchCodex (createCodexSession) for runtime==='codex'.
    kimi: 'codex',
    local: 'local-family',
    external: 'local-family',
  };

/** Familia de despacho de um runtime (ou null se desconhecido). */
export function dispatchFamilyOf(
  runtime: string,
): AdapterDispatchFamily | null {
  return runtime in ADAPTER_RUNTIME_CASES
    ? ADAPTER_RUNTIME_CASES[runtime as AdapterRuntime]
    : null;
}

// ---------------------------------------------------------------------------
// canUseTool COMPOSTO do workflow (8.3) - PURO, testado direto (AC-4 cloud).
// ---------------------------------------------------------------------------

/** Entrada de uma decisao de tool (subset do que o SDK passa ao canUseTool). */
export interface ComposedToolInput {
  toolName: string;
  input: Record<string, unknown>;
}

export interface ToolDecisionAllow {
  behavior: 'allow';
}
export interface ToolDecisionDeny {
  behavior: 'deny';
  message: string;
}
export type ToolDecision = ToolDecisionAllow | ToolDecisionDeny;

/**
 * Constroi o `canUseTool` COMPOSTO de um node Claude-compatible a partir da
 * policy efetiva (8.3). Semantica:
 *
 * - rota lateral (Task, Agent, mcp__lionclaw-agents__, dynamic_workflow_,
 *   pipeline_) -> DENY estrutural SEMPRE (AC-20), mesmo que apareca;
 * - node read-only -> DENY incondicional de Write/Edit/Bash (deny com mensagem),
 *   independente do prompt (8.3 / AC-4);
 * - node writer -> Write/Edit validados contra workspaceRoot + writeSet (path
 *   guard 8.5); Bash validado contra allowedCommands (match deterministico) e so
 *   quando allowBash; fora disso, DENY;
 * - demais tools (read-only seguras / MCP concedido) -> ALLOW (ja estao no
 *   allowedTools auto-aprovado; o canUseTool nem e consultado para elas no SDK,
 *   mas o compositor responde ALLOW por completude/idempotencia).
 *
 * O path guard e injetado (mesma instancia que o adapter usa) para reaproveitar a
 * canonicalizacao da raiz. `bashCommandOf` extrai o comando da tool Bash.
 */
export function createComposedCanUseTool(
  policy: WorkflowNodeExecutionPolicy,
  pathGuard: WorkflowPathGuard,
): (input: ComposedToolInput) => ToolDecision {
  const isReadOnly = policy.access === 'read-only';
  const allowedCommands = policy.allowedCommands;
  const guardGated = new Set<string>(GUARD_GATED_TOOL_NAMES);
  // Refinamento de MCP a nivel de TOOL (8.3 L792 / 8.7 "server-level + tool-level"):
  // quando policy.allowedMcpTools e NAO-vazio, ele e um subset explicito; toda tool
  // mcp__<server>__<tool> fora dele e negada (mesmo com o servidor concedido). Vazio
  // /ausente = todas as tools dos servidores concedidos (default 8.3): nada a checar.
  const mcpToolSubset =
    policy.allowedMcpTools.length > 0
      ? new Set<string>(policy.allowedMcpTools)
      : null;

  return ({ toolName, input }): ToolDecision => {
    // Rota lateral: deny estrutural SEMPRE (AC-20). Cobre mcp__lionclaw-agents__*
    // antes do refinamento de MCP abaixo (ela nunca e grantavel).
    if (isSideRouteTool(toolName)) {
      return {
        behavior: 'deny',
        message: `tool ${toolName} e rota lateral de spawn e nunca e permitida em node de workflow`,
      };
    }

    // Refinamento de MCP por tool (8.3): so quando ha subset explicito. O filtro
    // de SERVIDOR ja roda antes (filterMcpServersByPolicy: servidor fora de policy
    // nem sobe); aqui barramos uma tool de servidor CONCEDIDO que o node decidiu
    // estreitar (ex: validator read-only barrando uma tool perigosa de um MCP).
    if (mcpToolSubset && isMcpToolName(toolName) && !mcpToolSubset.has(toolName)) {
      return {
        behavior: 'deny',
        message: `tool MCP ${toolName} fora do allowedMcpTools do node (subset explicito; servidor concedido, tool nao)`,
      };
    }

    // Tools nao guard-gated: ALLOW (read-only seguras / MCP concedido).
    if (!guardGated.has(toolName)) {
      return { behavior: 'allow' };
    }

    // A partir daqui: Bash/Write/Edit.
    if (isReadOnly) {
      return {
        behavior: 'deny',
        message: `node read-only: ${toolName} negada incondicionalmente (a policy limita tools antes da execucao, nao o prompt)`,
      };
    }

    // Node writer.
    if (toolName === 'Write' || toolName === 'Edit') {
      const fp = typeof input.file_path === 'string' ? input.file_path : null;
      if (fp === null) {
        return {
          behavior: 'deny',
          message: `${toolName}: file_path ausente ou invalido`,
        };
      }
      const verdict = pathGuard.checkWrite(fp);
      return verdict.ok
        ? { behavior: 'allow' }
        : { behavior: 'deny', message: verdict.message };
    }

    if (toolName === 'Bash') {
      if (!policy.allowBash) {
        return {
          behavior: 'deny',
          message: 'Bash negado: o node nao concede allowBash',
        };
      }
      const command = typeof input.command === 'string' ? input.command : '';
      if (!isCommandAllowed(command, allowedCommands)) {
        return {
          behavior: 'deny',
          message: `Bash negado: comando fora do allowedCommands do node (${command})`,
        };
      }
      return { behavior: 'allow' };
    }

    // Qualquer outra guard-gated nao prevista: deny conservador.
    return {
      behavior: 'deny',
      message: `tool ${toolName} guard-gated sem regra de liberacao no node`,
    };
  };
}

/**
 * true se `toolName` tem o shape de uma tool MCP (`mcp__<server>__<tool>`). Mesmo
 * criterio que a policy usa para extrair o servidor (workflow-policy.ts), para
 * que o refinamento a nivel de tool (8.3) so atinja tools MCP e nunca uma builtin
 * (Read/Grep/...) ou um nome arbitrario. So checa o prefixo + presenca do segundo
 * separador (server e tool nao-vazios); a validacao de servidor concedido ja
 * aconteceu no filtro de servidor.
 */
export function isMcpToolName(toolName: string): boolean {
  return /^mcp__[^_]+(?:_[^_]+)*__.+/.test(toolName);
}

/**
 * Match deterministico de comando contra a allowlist (8.3). Um comando e
 * permitido quando o PRIMEIRO token (o executavel) bate com algum prefixo da
 * allowlist. Match por prefixo de token, nao substring crua (evita que `rm` na
 * allowlist libere `format`). Allowlist vazia = nenhum comando permitido.
 */
export function isCommandAllowed(
  command: string,
  allowedCommands: string[],
): boolean {
  if (allowedCommands.length === 0) return false;
  const normalized = command.trim();
  if (!normalized) return false;
  return allowedCommands.some((allowed) => {
    const a = allowed.trim();
    if (!a) return false;
    // Match exato, ou o comando comeca com "<allowed> " (allowed e o prefixo do
    // comando seguido de espaco/flag), ou o primeiro token == allowed.
    if (normalized === a) return true;
    if (normalized.startsWith(a + ' ')) return true;
    return false;
  });
}

// ---------------------------------------------------------------------------
// allowedTools do SDK (8.3): seguras auto-aprovadas; guard-gated FORA da lista.
// ---------------------------------------------------------------------------

/**
 * Particiona os `effectiveTools` da policy nas tools que vao para o `allowedTools`
 * AUTO-APROVADO do SDK (read-only seguras, sem guard-gated, sem rota lateral) e
 * nas que ficam de FORA, roteadas ao `canUseTool` composto (8.3). Rotas laterais
 * nunca entram em nenhum dos dois (ja foram removidas na policy; reforco aqui).
 */
export function partitionSdkTools(policy: WorkflowNodeExecutionPolicy): {
  autoApproved: string[];
  guardRouted: string[];
} {
  const guardGated = new Set<string>(GUARD_GATED_TOOL_NAMES);
  const autoApproved: string[] = [];
  const guardRouted: string[] = [];
  for (const tool of policy.effectiveTools) {
    if (isSideRouteTool(tool)) continue; // nunca (defensivo).
    if (guardGated.has(tool)) {
      guardRouted.push(tool);
    } else {
      autoApproved.push(tool);
    }
  }
  return { autoApproved, guardRouted };
}

// ---------------------------------------------------------------------------
// Resultado da execucao de node + callback de persistencia.
// ---------------------------------------------------------------------------

/** Resultado de UMA attempt de node, pronto para o runner persistir (S11). */
export interface NodeRunResult {
  ok: boolean;
  /** Saida textual do agente (vazia em falha sem output). */
  output: string;
  /**
   * Objeto ESTRUTURADO validado contra o schema do node (SPEC-010 sec 3/5.1, S08).
   * Presente APENAS quando o node declara `schemaRef` (forced structured output):
   * a saida do agente foi resolvida via `resolveStructuredOutput` (forced-tool
   * cloud/claude-compat; parse-repair codex/local) e bate o schema. O host devolve
   * ESTE objeto ao `.js` (em vez do texto cru via `parseNodeOutput`). Nodes SEM
   * `schemaRef` deixam isto `undefined` e seguem com texto, exatamente como antes.
   * Saida fora do schema apos os retries vira `ok:false`+`failureClass:'schema'`,
   * NUNCA um `structuredOutput` invalido.
   */
  structuredOutput?: unknown;
  runtime: AdapterRuntime;
  family: AdapterDispatchFamily;
  /** Custo normalizado (S06, secao 9). undefined em falha antes de qualquer custo. */
  cost?: NormalizedCost;
  /** Classe de falha quando `ok: false` (10.4). */
  failureClass?: DynamicWorkflowFailureClass;
  /** Mensagem de erro quando `ok: false`. */
  errorMessage?: string;
  /** Snapshot da policy efetiva aplicada (12.1: policy_snapshot_json). */
  policy: WorkflowNodeExecutionPolicy;
  /** Mecanismo de enforcement usado (entra no policy_hash, ja no policy). */
  mechanism: string;
  durationMs: number;
}

/** Callback de persistencia (o runner S11 grava em dynamic_workflow_node_runs). */
export type NodeRunResultSink = (result: NodeRunResult) => void;

// ---------------------------------------------------------------------------
// Backends injetaveis (default: impl real). Permitem testar sem o wiring do main.
// ---------------------------------------------------------------------------

/** O que um backend Claude-compatible recebe para rodar (options ja montadas). */
export interface ClaudeCompatRunInput {
  agentId: string;
  runtime: AdapterRuntime;
  model: string;
  systemPrompt: string;
  prompt: string;
  cwd: string;
  /** allowedTools AUTO-APROVADO do SDK (sem guard-gated). */
  allowedTools: string[];
  /** MCP servers efetivos (filtrados por policy). */
  mcpServers: AgentQueryConfig['mcpServers'];
  /** canUseTool COMPOSTO (decide as guard-gated por chamada). */
  canUseTool: (input: ComposedToolInput) => ToolDecision;
  abortSignal: AbortSignal;
  timeoutMs: number;
  /** Stream ao vivo do node (repassado ao executor dedicado). */
  onStreamChunk?: (partial: {
    // 'tool_call_start' = INICIO da tool (Inc2/question-pending); 'tool_call' = fim.
    type: 'text' | 'tool_call' | 'tool_call_start';
    content?: string;
    toolName?: string;
  }) => void;
}

/** Saida bruta de um backend (antes da normalizacao de custo). */
export interface BackendRawResult {
  output: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsd?: number;
  costStatus?: string;
  tokenStatus?: string;
  costUnknownReason?: string;
  /**
   * SM-16: contadores de atividade reportados pelo backend (chamadas de API e
   * usos de tool). Aditivos: backends que nao os reportam deixam undefined ->
   * normalizam para 0. Populam node_run.api_requests/tool_uses (eram sempre 0).
   */
  apiRequests?: number;
  toolUses?: number;
  /**
   * Objeto JA estruturado capturado na camada de TOOL-CALL (forced tool,
   * cloud/zai/minimax-tp). Quando presente, o validador de schema (S08) o usa
   * direto, sem parse do texto. Ausente = o schema cai no parse-repair do
   * `output`. Aditivo: backends de texto puro nao o preenchem.
   */
  structured?: unknown;
}

/** Backend Claude-compatible injetavel (default: liga no cloud/zai/minimax executor). */
export type ClaudeCompatBackend = (
  input: ClaudeCompatRunInput,
) => Promise<BackendRawResult>;

/** Fabrica de sessao codex injetavel (default: createCodexSession real). */
export type CreateCodexSessionFn = (
  opts: CodexBridgeOptions,
) => Promise<CodexSession>;

/**
 * Backend Kimi injetavel (default: liga no kimiExecutor via executeAgent). kimi
 * compartilha a FAMILIA de enforcement do codex (CLI-owned), mas NAO o bridge:
 * vai pelo executeAgent (que despacha por config.runtime -> kimiExecutor), nao
 * por createCodexSession. Reusa o shape do ClaudeCompatRunInput (mesmos campos).
 */
export type KimiBackend = (
  input: ClaudeCompatRunInput,
) => Promise<BackendRawResult>;

/** Resolver de config injetavel (default: resolveAgentQueryConfig real). */
export type ResolveConfigFn = (agentId: string) => Promise<AgentQueryConfig>;

export interface WorkflowAdapterDeps {
  resolveConfig?: ResolveConfigFn;
  claudeCompat?: ClaudeCompatBackend;
  createCodexSession?: CreateCodexSessionFn;
  /**
   * Resolver de config do agente injetavel (A3). Default: getAgent do db. Usado por
   * dispatchCodex para derivar `reasoningEffort` do `codexConfig` do agente do no.
   */
  getAgentConfig?: (agentId: string) => AgentConfig | undefined;
  /** Backend Kimi (CLI-owned, familia codex) injetavel. Default liga no kimiExecutor. */
  kimiBackend?: KimiBackend;
  /** Round do modelo local-family (injetado no dispatcher). */
  localModelRound?: LocalModelRound;
  /** Executor de tool local injetavel (default: executeLocalTool dentro do dispatcher). */
  localToolExecutor?: LocalToolExecutor;
  /** Sink de resultado (persistencia pelo runner S11). */
  onNodeRunResult?: NodeRunResultSink;
}

// ---------------------------------------------------------------------------
// Entrada de execucao de node.
// ---------------------------------------------------------------------------

export interface RunNodeAgentInput {
  runId: string;
  /** agentId OBRIGATORIO (AC-3): label nunca resolve agente real. */
  agentId: string;
  grants: NodePolicyGrants;
  workspace: PolicyWorkspace;
  prompt: string;
  /**
   * writeSet do node (7.4/8.6): globs onde o writer pode escrever. Usado pelo
   * path guard que gateia Write/Edit no canUseTool composto (8.5). Vazio/ausente
   * em node read-only (que nem chega a escrever). Vem do manifest (mapeado pela
   * S09); o adapter so o consome.
   */
  writeSet?: string[];
  /** Globs de paths protegidos (negados para escrita mesmo dentro da raiz, 8.5). */
  protectedPaths?: string[];
  /** Sinal de cancelamento da attempt (14.1.1). */
  abortSignal?: AbortSignal;
  /** true quando o node concede lionclaw-user-question (13.3.4, preflight). */
  grantsUserQuestion?: boolean;
  /** Papel: 'node' (default) ou 'closer' (exige guard-capable, 8.8). */
  role?: 'node' | 'closer';
  /**
   * Schema de saida resolvido (SPEC-010 sec 3/5.1, S08). PRESENTE so quando o node
   * declara `schemaRef` no manifest e o host resolveu o arquivo do pacote
   * (`schemas/<ref>`). Quando presente, a attempt passa por
   * `resolveStructuredOutput`: estrategia por runtime (forced-tool cloud/claude-compat
   * via tool-call; parse-repair codex/local via texto), reprompt BOUNDED no mismatch,
   * retorno do OBJETO estruturado em `NodeRunResult.structuredOutput`. Saida fora do
   * schema apos os retries vira `failureClass:'schema'`. AUSENTE = caminho legado
   * (texto cru, sem validacao), exatamente como antes.
   */
  outputSchema?: WorkflowOutputSchema;
  /** Validador de schema injetavel (default: minimalShapeValidator do S08). */
  schemaValidator?: SchemaValidator;
  /** Tentativas TOTAIS de structured output (1 + retries); default do S08 (3). */
  maxSchemaAttempts?: number;
  /**
   * Stream ao vivo do node (UI): texto do agente em lotes + tools conforme
   * completam. So o backend claude-compat (cloud/zai/minimax) o honra hoje; o
   * host-api injeta o broadcast `dynamic-workflow:stream` (kind 'node').
   */
  onStreamChunk?: (partial: {
    // 'tool_call_start' = INICIO da tool (Inc2/question-pending); 'tool_call' = fim.
    type: 'text' | 'tool_call' | 'tool_call_start';
    content?: string;
    toolName?: string;
  }) => void;
}

/**
 * Resolve o runtime de um runtime string para o universo do adapter, ou null.
 */
function asAdapterRuntime(runtime: string): AdapterRuntime | null {
  return runtime in ADAPTER_RUNTIME_CASES ? (runtime as AdapterRuntime) : null;
}

/**
 * Subset da config resolvida que a policy consome (extrai allowedTools/mcp/runtime).
 */
function toPolicyConfig(resolved: AgentQueryConfig): {
  allowedTools: string[];
  mcpServers: Array<Record<string, unknown>>;
  runtime: string;
} {
  return {
    allowedTools: resolved.allowedTools,
    mcpServers: resolved.mcpServers as Array<Record<string, unknown>>,
    runtime: resolved.runtime,
  };
}

/**
 * Erro nomeado do preflight transformado em NodeRunResult de falha (sem custo).
 * Preflight bloqueante NAO e attempt executada: marca failureClass 'logic'
 * (decisao do motor, nao falha de provider) - o runner trata como erro de
 * configuracao do node, nao como retry de provider.
 */
function preflightBlockToResult(
  block: Extract<PreflightResult, { ok: false }>,
  runtime: AdapterRuntime,
  family: AdapterDispatchFamily,
  policy: WorkflowNodeExecutionPolicy,
  startedAt: number,
): NodeRunResult {
  return {
    ok: false,
    output: '',
    runtime,
    family,
    failureClass: 'logic',
    errorMessage: `${block.message}. Sugestao: ${block.suggestion}`,
    policy,
    mechanism: 'preflight-block',
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Executa UMA attempt de node via o runtime do agente (8.7). Orquestra:
 * resolve config -> preflight (AC-19) -> deriva policy efetiva (mecanismo no
 * hash) -> despacha por familia -> normaliza custo -> classifica falha ->
 * emite o resultado pelo sink. Retorna o NodeRunResult (o runner persiste).
 *
 * Contrato de falha: erro do backend NAO derruba o adapter; vira
 * `{ ok: false, failureClass }` (o runner decide retry/replan via 10.4). A
 * unica via de erro fatal e bug de programacao (nao capturado aqui de proposito).
 */
export async function runNodeAgent(
  input: RunNodeAgentInput,
  deps: WorkflowAdapterDeps = {},
): Promise<NodeRunResult> {
  const startedAt = Date.now();
  const resolveConfig = deps.resolveConfig ?? resolveAgentQueryConfig;

  // AC-3: agentId obrigatorio. label nunca resolve agente real.
  if (!input.agentId || input.agentId.trim().length === 0) {
    const result: NodeRunResult = {
      ok: false,
      output: '',
      runtime: 'cloud',
      family: 'claude-compatible',
      failureClass: 'logic',
      errorMessage: 'node agent: agentId obrigatorio (label nunca resolve agente real)',
      policy: emptyPolicy(input),
      mechanism: 'none',
      durationMs: Date.now() - startedAt,
    };
    deps.onNodeRunResult?.(result);
    return result;
  }

  const resolved = await resolveConfig(input.agentId);
  const runtime = asAdapterRuntime(resolved.runtime);
  if (!runtime) {
    const result: NodeRunResult = {
      ok: false,
      output: '',
      runtime: 'cloud',
      family: 'claude-compatible',
      failureClass: 'logic',
      errorMessage: `runtime ${resolved.runtime} nao e um runtime de node valido`,
      policy: emptyPolicy(input),
      mechanism: 'none',
      durationMs: Date.now() - startedAt,
    };
    deps.onNodeRunResult?.(result);
    return result;
  }
  const family = ADAPTER_RUNTIME_CASES[runtime];

  // Preflight (8.7.1 / AC-19): cruza grants x runtime contra a matriz.
  const preflight = preflightNode({
    grants: input.grants,
    runtime: resolved.runtime,
    grantsUserQuestion: input.grantsUserQuestion,
    role: input.role ?? 'node',
  });
  if (!preflight.ok) {
    // Sem policy efetiva ainda; usa um snapshot minimo so para auditoria.
    const policy = emptyPolicy(input);
    const result = preflightBlockToResult(preflight, runtime, family, policy, startedAt);
    deps.onNodeRunResult?.(result);
    return result;
  }

  // Policy efetiva (8.3): intersecao sobre config RESOLVIDA + mecanismo do
  // preflight no hash.
  const policy = deriveNodeExecutionPolicy(
    toPolicyConfig(resolved),
    input.grants,
    input.workspace,
    preflight.mechanism,
  );

  const abortSignal = input.abortSignal ?? new AbortController().signal;

  // SM-6: log ESTRUTURADO de INICIO do node (auditoria). Cobre runId/nodeId/agentId/
  // runtime/model/cwd/permissionMode/allowedTools(auto-aprovado)/disallowedTools/access
  // + o mecanismo de enforcement e o deadline efetivo. SM-7: a mesma linha registra
  // o que o caminho do WRITER (workspace-write) recebe vs o READ-ONLY, para o run
  // live evidenciar a diferenca que faz o writer pendurar.
  const sdkPartition = partitionSdkTools(policy);
  logger.info(
    {
      phase: 'node-start',
      runId: input.runId,
      nodeId: input.grants.nodeId,
      agentId: input.agentId,
      runtime,
      family,
      model: resolved.model,
      cwd: policy.cwd,
      workspaceRoot: policy.workspaceRoot,
      access: policy.access,
      // mode/canUseTool sao do claude-compat (default + guard composto); codex usa
      // sandbox (sem canUseTool); local usa dispatcher. Reportamos o mecanismo.
      permissionMechanism: preflight.mechanism,
      // allowedTools = AUTO-APROVADO no SDK (sem guard-gated); guardRouted caem no
      // canUseTool composto. disallowedTools = o snapshot declarativo da policy.
      allowedToolsAutoApproved: sdkPartition.autoApproved,
      guardRoutedTools: sdkPartition.guardRouted,
      disallowedTools: policy.deniedTools,
      effectiveMcpServers: policy.effectiveMcpServers,
      allowBash: policy.allowBash,
      allowNetwork: policy.allowNetwork,
      timeoutMs: policy.timeoutMs,
      idleTimeoutMs: policy.idleTimeoutMs,
      hasSchema: input.outputSchema !== undefined,
      role: input.role ?? 'node',
      policyHash: policy.policyHash,
    },
    'node iniciando (policy efetiva + options do executor)',
  );

  // UMA tentativa do backend, com `extraPrompt` (feedback de schema) anexado ao
  // prompt do node. Reusada pelo caminho legado (1 chamada) e pelo
  // resolveStructuredOutput (1 + retries) quando o node declara schemaRef.
  const dispatchOnce = (extraPrompt: string): Promise<BackendRawResult> => {
    const attemptInput =
      extraPrompt.length > 0
        ? { ...input, prompt: `${input.prompt}\n\n${extraPrompt}` }
        : input;
    if (family === 'claude-compatible') {
      return dispatchClaudeCompat(attemptInput, resolved, policy, runtime, abortSignal, deps);
    }
    if (family === 'codex') {
      // kimi shares the codex enforcement FAMILY (CLI-owned) but NOT the codex
      // bridge: it dispatches through executeAgent -> kimiExecutor. codex itself
      // keeps the createCodexSession path (8.7.2).
      if (runtime === 'kimi') {
        return dispatchKimi(attemptInput, resolved, policy, abortSignal, deps);
      }
      return dispatchCodex(attemptInput, resolved, policy, abortSignal, deps);
    }
    return dispatchLocalFamily(attemptInput, resolved, policy, abortSignal, deps);
  };

  let raw: BackendRawResult;
  let failure: { failureClass: DynamicWorkflowFailureClass; message: string } | null =
    null;
  // Objeto estruturado validado contra o schema do node (S08); so quando o node
  // declara schemaRef. undefined => caminho legado (texto cru, parseado pelo host).
  let structuredOutput: unknown = undefined;

  try {
    if (input.outputSchema) {
      // FORCED structured output (SPEC-010 sec 3/5.1, S08): estrategia por runtime
      // (forced-tool cloud/claude-compat; parse-repair codex/local), reprompt
      // bounded no mismatch. Cada attempt re-roda o backend com o feedback da
      // anterior anexado ao prompt; o custo de TODAS as attempts e somado no `raw`
      // (uma unica normalizacao/persistencia depois, igual ao caminho legado).
      const accumulated = createCostAccumulator(resolved.model);
      const schemaAttempt: SchemaAttemptFn = async ({ feedback }) => {
        const out = await dispatchOnce(buildSchemaFeedbackPrompt(input.outputSchema, feedback));
        accumulated.add(out);
        return { text: out.output, structured: out.structured };
      };
      const resolution = await resolveStructuredOutput({
        runtime,
        schema: input.outputSchema,
        attempt: schemaAttempt,
        validator: input.schemaValidator,
        maxAttempts: input.maxSchemaAttempts,
      });
      raw = accumulated.toRaw();
      if (resolution.ok) {
        structuredOutput = resolution.value;
      } else {
        // Saida fora do schema apos os retries => failure_class 'schema' (AC-6).
        failure = {
          failureClass: resolution.failureClass,
          message: `${resolution.message}: ${resolution.errors.join('; ')}`,
        };
      }
    } else {
      // Caminho legado: 1 chamada, texto cru (sem validacao de schema).
      raw = await dispatchOnce('');
    }
  } catch (error) {
    const failureClass = classifyFailure({
      runtime: runtime as WorkflowFailureRuntime,
      error,
      timedOut: abortSignal.aborted,
    });
    failure = {
      failureClass,
      message: error instanceof Error ? error.message : String(error),
    };
    raw = { output: '', model: resolved.model };
  }

  // Normalizacao de custo (S06, secao 9). Mesmo em falha, se houve tokens
  // parciais o backend pode te-los reportado; normaliza o que veio.
  const cost = normalizeCost({
    runtime,
    model: raw.model,
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    cacheReadTokens: raw.cacheReadTokens,
    cacheCreationTokens: raw.cacheCreationTokens,
    costUsd: raw.costUsd,
    costStatus: raw.costStatus,
    tokenStatus: raw.tokenStatus,
    costUnknownReason: raw.costUnknownReason,
    // SM-16: contadores de atividade reportados pelo backend (0 quando ausentes).
    apiRequests: raw.apiRequests,
    toolUses: raw.toolUses,
  });

  const result: NodeRunResult = failure
    ? {
        ok: false,
        output: raw.output,
        runtime,
        family,
        cost,
        failureClass: failure.failureClass,
        errorMessage: failure.message,
        policy,
        mechanism: preflight.mechanism,
        durationMs: Date.now() - startedAt,
      }
    : {
        ok: true,
        output: raw.output,
        // So presente quando o node declara schemaRef e a saida bateu o schema; o
        // host devolve este objeto ao `.js` em vez do texto cru (parseNodeOutput).
        ...(structuredOutput !== undefined ? { structuredOutput } : {}),
        runtime,
        family,
        cost,
        policy,
        mechanism: preflight.mechanism,
        durationMs: Date.now() - startedAt,
      };

  // SM-6: log ESTRUTURADO de FIM do node (auditoria). status/failureClass/error +
  // custo/tokens + duracao. Em falha sai como warn (o run audita o motivo).
  const endFields = {
    phase: 'node-end',
    runId: input.runId,
    nodeId: input.grants.nodeId,
    agentId: input.agentId,
    runtime,
    family,
    status: result.ok ? 'ok' : 'failed',
    failureClass: result.failureClass,
    error: result.errorMessage,
    costUsd: result.cost?.costUsd,
    costStatus: result.cost?.costStatus,
    inputTokens: result.cost?.inputTokens,
    outputTokens: result.cost?.outputTokens,
    cacheReadTokens: result.cost?.cacheReadTokens,
    cacheCreationTokens: result.cost?.cacheCreationTokens,
    durationMs: result.durationMs,
    abortedSignal: abortSignal.aborted,
  };
  if (result.ok) {
    logger.info(endFields, 'node concluido');
  } else {
    logger.warn(endFields, 'node falhou');
  }

  deps.onNodeRunResult?.(result);
  return result;
}

// ---------------------------------------------------------------------------
// Structured output: feedback de reprompt + acumulador de custo por attempt.
// ---------------------------------------------------------------------------

/**
 * Monta o trecho de PROMPT injetado em cada attempt de structured output. A 1a
 * attempt (feedback vazio) so reforca o contrato (retorne o objeto do schema);
 * as seguintes anexam os erros da validacao anterior (reprompt guiado, S08). NAO
 * descreve o caminho do schema (o agente recebe o schema pela tool/system prompt);
 * so amarra o formato de saida.
 */
function buildSchemaFeedbackPrompt(
  schema: WorkflowOutputSchema | undefined,
  feedback: string[],
): string {
  const name = schema?.name ? ` "${schema.name}"` : '';
  if (feedback.length === 0) {
    return `Retorne SOMENTE o objeto JSON que satisfaz o schema${name}. Nada de prosa ou markdown fora do JSON.`;
  }
  const lines = feedback.map((f) => `- ${f}`).join('\n');
  return [
    `A saida anterior NAO bateu o schema${name}. Corrija e retorne SOMENTE o objeto JSON valido:`,
    lines,
  ].join('\n');
}

/**
 * Acumula tokens/custo de TODAS as attempts de structured output num unico
 * `BackendRawResult`, para o host normalizar e persistir UMA vez (igual ao
 * caminho legado). Mantem o `output`/`structured` da ULTIMA attempt (a que
 * vale para o resultado) e SOMA os tokens/custo de cada chamada (cada reprompt
 * custou dinheiro de verdade). `costStatus` degrada para 'unknown' se qualquer
 * attempt for unknown (nao mascara custo nao-precificado).
 */
function createCostAccumulator(fallbackModel: string): {
  add: (r: BackendRawResult) => void;
  toRaw: () => BackendRawResult;
} {
  let lastOutput = '';
  let lastStructured: unknown = undefined;
  let model = fallbackModel;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let costUsd = 0;
  let anyCost = false;
  let costStatus: string | undefined;
  let tokenStatus: string | undefined;
  let costUnknownReason: string | undefined;
  // SM-16: cada reprompt (forced-tool) e uma chamada/tool a mais; soma todas.
  let apiRequests = 0;
  let toolUses = 0;

  return {
    add(r: BackendRawResult): void {
      lastOutput = r.output;
      lastStructured = r.structured;
      model = r.model || model;
      inputTokens += r.inputTokens ?? 0;
      outputTokens += r.outputTokens ?? 0;
      cacheReadTokens += r.cacheReadTokens ?? 0;
      cacheCreationTokens += r.cacheCreationTokens ?? 0;
      apiRequests += r.apiRequests ?? 0;
      toolUses += r.toolUses ?? 0;
      if (r.costUsd !== undefined) {
        costUsd += r.costUsd;
        anyCost = true;
      }
      // costStatus 'unknown' de qualquer attempt contamina o agregado (nunca
      // reportar 'known' se uma das chamadas nao soube precificar).
      if (r.costStatus === 'unknown') costStatus = 'unknown';
      else if (costStatus === undefined) costStatus = r.costStatus;
      if (r.tokenStatus !== undefined) tokenStatus = r.tokenStatus;
      if (r.costUnknownReason !== undefined) costUnknownReason = r.costUnknownReason;
    },
    toRaw(): BackendRawResult {
      return {
        output: lastOutput,
        structured: lastStructured,
        model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        apiRequests,
        toolUses,
        ...(anyCost ? { costUsd } : {}),
        ...(costStatus !== undefined ? { costStatus } : {}),
        ...(tokenStatus !== undefined ? { tokenStatus } : {}),
        ...(costUnknownReason !== undefined ? { costUnknownReason } : {}),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Despacho por familia (8.7).
// ---------------------------------------------------------------------------

/** (a) Claude-compatible: allowedTools auto-aprovado + canUseTool composto (8.3). */
async function dispatchClaudeCompat(
  input: RunNodeAgentInput,
  resolved: AgentQueryConfig,
  policy: WorkflowNodeExecutionPolicy,
  runtime: AdapterRuntime,
  abortSignal: AbortSignal,
  deps: WorkflowAdapterDeps,
): Promise<BackendRawResult> {
  const backend = deps.claudeCompat ?? defaultClaudeCompatBackend;
  const pathGuard = new WorkflowPathGuard({
    workspaceRoot: policy.workspaceRoot,
    writeSet: input.writeSet,
    protectedPaths: input.protectedPaths,
  });
  const { autoApproved } = partitionSdkTools(policy);
  const canUseTool = createComposedCanUseTool(policy, pathGuard);
  // MCP filtrado por servidor: so os effectiveMcpServers (8.3).
  const allowedMcp = filterMcpServersByPolicy(resolved.mcpServers, policy);

  // SM-7: instrumenta o PONTO EXATO do despacho ao executor claude-compat (o
  // executeAgent do node). Log ANTES (timestamp + options efetivas) e DEPOIS
  // (timestamp + duracao). No proximo run live, se o WRITER pendurar, este par
  // mostra: 'despacho ao executor' SEM o 'executor retornou' correspondente dentro
  // do deadline => o subprocess do SDK travou ANTES da 1a request (o adapter NAO
  // recebeu nada do backend). cwd/access/mode distinguem writer (workspace-write,
  // worktree) do read-only (que completa). NAO loga prompt/systemPrompt (ruido +
  // dado sensivel); so o shape das options.
  const dispatchStartedAt = Date.now();
  logger.info(
    {
      phase: 'executor-dispatch',
      runId: input.runId,
      nodeId: input.grants.nodeId,
      agentId: input.agentId,
      runtime,
      model: resolved.model,
      cwd: policy.cwd,
      access: policy.access,
      permissionMode: 'default',
      dangerouslySkipPermissions: false,
      allowedTools: autoApproved,
      guardRoutedTools: partitionSdkTools(policy).guardRouted,
      mcpServerCount: allowedMcp.length,
      timeoutMs: policy.timeoutMs,
      promptChars: input.prompt.length,
      abortedBeforeDispatch: abortSignal.aborted,
    },
    'despacho ao executor claude-compat (antes da 1a request da API)',
  );
  try {
    const out = await backend({
      agentId: input.agentId,
      runtime,
      model: resolved.model,
      systemPrompt: resolved.systemPrompt,
      prompt: input.prompt,
      cwd: policy.cwd,
      allowedTools: autoApproved,
      mcpServers: allowedMcp,
      canUseTool,
      abortSignal,
      timeoutMs: policy.timeoutMs,
      onStreamChunk: input.onStreamChunk,
    });
    logger.info(
      {
        phase: 'executor-returned',
        runId: input.runId,
        nodeId: input.grants.nodeId,
        agentId: input.agentId,
        runtime,
        outputChars: out.output.length,
        inputTokens: out.inputTokens,
        outputTokens: out.outputTokens,
        durationMs: Date.now() - dispatchStartedAt,
        abortedAfterDispatch: abortSignal.aborted,
      },
      'executor claude-compat retornou',
    );
    return out;
  } catch (err) {
    logger.warn(
      {
        phase: 'executor-threw',
        runId: input.runId,
        nodeId: input.grants.nodeId,
        agentId: input.agentId,
        runtime,
        durationMs: Date.now() - dispatchStartedAt,
        abortedAfterDispatch: abortSignal.aborted,
        error: err instanceof Error ? err.message : String(err),
      },
      'executor claude-compat lancou (sera classificado pelo runNodeAgent)',
    );
    throw err;
  }
}

/** (b) codex: createCodexSession DIRETO com sandbox por node (8.7.2). */
async function dispatchCodex(
  input: RunNodeAgentInput,
  resolved: AgentQueryConfig,
  policy: WorkflowNodeExecutionPolicy,
  abortSignal: AbortSignal,
  deps: WorkflowAdapterDeps,
): Promise<BackendRawResult> {
  // A1: default da fabrica passa pelo seletor oficial (surface/profile agent-scoped),
  // com no-fallback (A2) e MCP global isolado (A2b) SO para o no. deps.createCodexSession
  // mantem PRECEDENCIA (testes que injetam fake continuam exercitando o mock).
  const create =
    deps.createCodexSession ??
    ((opts: CodexBridgeOptions) =>
      resolveCodexSessionForRun({
        surface: 'agent-scoped',
        mcpProfile: 'agent-scoped',
        bridgeOptions: opts,
        disableBridgeFallback: true, // A2
        disableGlobalMcp: true, // A2b
      }));
  // sandbox derivado do access (8.7.2): read-only -> read-only;
  // workspace-write -> workspace-write. danger-full-access NUNCA.
  const sandbox: CodexBridgeOptions['sandbox'] =
    policy.access === 'workspace-write' ? 'workspace-write' : 'read-only';

  // A3: reasoning-effort do no por injecao. Le do codexConfig do agente; passthrough
  // identidade sobre low|medium|high (nao ha max/xhigh na cadeia). undefined -> default
  // do driver oficial (official-app-server-driver.ts:711 consome verbatim).
  // Defensivo: getAgent bate no DB e o effort e otimizacao, nao essencial. Se o lookup
  // falhar (DB indisponivel etc), segue sem effort (default do driver) em vez de
  // derrubar o no.
  let reasoningEffort: CodexBridgeOptions['reasoningEffort'];
  try {
    reasoningEffort = (deps.getAgentConfig ?? getAgent)(input.agentId)?.codexConfig?.reasoningEffort;
  } catch {
    reasoningEffort = undefined;
  }

  const session = await create({
    model: resolved.model,
    cwd: policy.cwd,
    systemPrompt: resolved.systemPrompt,
    // approvalPolicy 'never': sem canUseTool no codex; a protecao e o sandbox.
    approvalPolicy: 'never',
    sandbox,
    timeoutMs: policy.timeoutMs,
    idleTimeoutMs: policy.idleTimeoutMs,
    reasoningEffort,
    // ownerKind 'pipeline' (8.7.2): atingivel por resetCodexPool(projectId).
    ownerKind: 'pipeline',
    projectId: input.runId,
    // A5.1: ownerId UNICO por node (inclui nodeId) para que reapSameScope nunca
    // case dois nos distintos do mesmo run (mata o reap de irmao intra-run).
    ownerId: `dynamic-workflow:${input.runId}:${input.grants.nodeId}`,
  });

  try {
    const response = await session.send(input.prompt, undefined, abortSignal);
    if (response.status === 'auth_required') {
      // Sinaliza auth como erro nomeado para o classificador (provider-auth).
      const err = new Error('codex auth required') as Error & { name: string };
      err.name = 'CodexAuthError';
      throw err;
    }
    return {
      output: response.content,
      model: resolved.model,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      cacheReadTokens: response.usage.cachedInputTokens,
      cacheCreationTokens: 0,
      // codex: known (8.7 coluna custo).
      costStatus: 'known',
      // SM-16: o codex bridge faz UM send por despacho (uma conversa = ao menos
      // uma chamada). O bridge nao expoe contagem de tools, entao deixamos 0.
      apiRequests: 1,
    };
  } finally {
    session.close();
  }
}

/**
 * (b') kimi: CLI-owned como o codex, mas via executeAgent -> kimiExecutor (NAO
 * createCodexSession). O kimiExecutor faz o gate ESTRUTURAL (yoloMode auto-aprova,
 * PERM_BYPASS_NO_GUARD => canUseTool nunca chamado) e a propria sandbox/workDir do
 * CLI; o canUseTool composto do workflow nao se aplica (e ignorado pelo executor),
 * igual ao que aconteceria se o codex passasse pelo executor. O backend e injetado
 * pelo runner (S11); o default lanca (caminho "sem backend" nao-silencioso).
 */
async function dispatchKimi(
  input: RunNodeAgentInput,
  resolved: AgentQueryConfig,
  policy: WorkflowNodeExecutionPolicy,
  abortSignal: AbortSignal,
  deps: WorkflowAdapterDeps,
): Promise<BackendRawResult> {
  const backend = deps.kimiBackend ?? defaultKimiBackend;
  const { autoApproved } = partitionSdkTools(policy);
  const allowedMcp = filterMcpServersByPolicy(resolved.mcpServers, policy);
  return backend({
    agentId: input.agentId,
    runtime: 'kimi',
    model: resolved.model,
    systemPrompt: resolved.systemPrompt,
    prompt: input.prompt,
    cwd: policy.cwd,
    allowedTools: autoApproved,
    mcpServers: allowedMcp,
    // canUseTool e ignorado pelo kimiExecutor (gate estrutural); passado por
    // simetria de shape com o backend claude-compat.
    canUseTool: createComposedCanUseTool(
      policy,
      new WorkflowPathGuard({
        workspaceRoot: policy.workspaceRoot,
        writeSet: input.writeSet,
        protectedPaths: input.protectedPaths,
      }),
    ),
    abortSignal,
    timeoutMs: policy.timeoutMs,
    onStreamChunk: input.onStreamChunk,
  });
}

/** (c) local/external/google-genai: dispatcher policy-aware do motor (8.7.3). */
async function dispatchLocalFamily(
  input: RunNodeAgentInput,
  resolved: AgentQueryConfig,
  policy: WorkflowNodeExecutionPolicy,
  abortSignal: AbortSignal,
  deps: WorkflowAdapterDeps,
): Promise<BackendRawResult> {
  if (!deps.localModelRound) {
    // Sem round do modelo injetado, o dispatcher nao tem como falar com o
    // provider. No wiring real (S11) ele e fornecido; aqui falha como logic.
    throw new Error(
      'local-family: localModelRound nao fornecido (o runner deve injetar o round do modelo)',
    );
  }
  const pathGuard = new WorkflowPathGuard({
    workspaceRoot: policy.workspaceRoot,
    writeSet: input.writeSet,
    protectedPaths: input.protectedPaths,
  });
  const dispatched = await runLocalDispatcher({
    policy,
    prompt: input.prompt,
    systemPrompt: resolved.systemPrompt,
    modelRound: deps.localModelRound,
    abortSignal,
    pathGuard,
    toolExecutor: deps.localToolExecutor,
  });
  // local-family: custo via normalizacao (local=known $0; external pode ter custo
  // reportado, mas aqui o round injetado nao traz tokens - o runner real soma do
  // OllamaChatResult. Mantemos minimo; o normalizeCost cobre local com $0).
  return {
    output: dispatched.output,
    model: resolved.model,
  };
}

// ---------------------------------------------------------------------------
// Helpers de MCP e backend default Claude-compatible.
// ---------------------------------------------------------------------------

/**
 * Filtra os McpServerEntry da config resolvida para SO os servidores efetivos da
 * policy (8.3): servidor fora de `effectiveMcpServers` nem sobe.
 */
export function filterMcpServersByPolicy(
  entries: AgentQueryConfig['mcpServers'],
  policy: WorkflowNodeExecutionPolicy,
): AgentQueryConfig['mcpServers'] {
  const allowed = new Set(policy.effectiveMcpServers);
  return entries.filter((entry) =>
    Object.keys(entry).some((serverId) => allowed.has(serverId)),
  );
}

/**
 * Backend Claude-compatible DEFAULT. Liga as options montadas ao executor real
 * via `executeAgent` do agent-runtime (consumo de seam estavel). Importado
 * DINAMICAMENTE dentro da funcao para que o teste, que injeta um
 * `claudeCompat` fake, nunca arraste o agent-runtime (e o SDK) para o grafo do
 * vitest. NUNCA usa bypass como autorizacao final (8.2): passa
 * `PERM_DEFAULT_NO_BYPASS` com o canUseTool composto por cima.
 *
 * Nota: a montagem real do request de executeAgent (que hoje nao aceita override
 * de allowedTools/MCP - validacao 2.2) e responsabilidade do wiring do runner
 * (S11), que tem a seam aditiva. Aqui o default existe para nao deixar o caminho
 * "sem backend" silencioso; em teste ele e sempre substituido.
 */
const defaultClaudeCompatBackend: ClaudeCompatBackend = async () => {
  throw new Error(
    'claudeCompat backend nao injetado: o runner (S11) deve fornecer o executor Claude-compatible com as options montadas',
  );
};

/**
 * Backend Kimi DEFAULT. Como o claude-compat default, existe so para o caminho
 * "sem backend" nao ser silencioso; o runner (S11) injeta o backend real que liga
 * no kimiExecutor via executeAgent. Em teste e sempre substituido por deps.kimiBackend.
 */
const defaultKimiBackend: KimiBackend = async () => {
  throw new Error(
    'kimiBackend nao injetado: o runner (S11) deve fornecer o executor Kimi (executeAgent -> kimiExecutor) com as options montadas',
  );
};

/**
 * Policy "vazia" usada apenas em caminhos de falha ANTES de derivar a policy
 * real (agentId ausente, runtime invalido, preflight block). Snapshot minimo
 * para auditoria; nao representa uma execucao.
 */
function emptyPolicy(input: RunNodeAgentInput): WorkflowNodeExecutionPolicy {
  return {
    runId: input.runId,
    nodeId: input.grants.nodeId,
    agentId: input.agentId || input.grants.agentId,
    workspaceRoot: input.workspace.workspaceRoot,
    cwd: input.workspace.cwd,
    access: input.grants.access ?? 'read-only',
    allowedTools: [],
    deniedTools: [...GUARD_GATED_TOOL_NAMES, 'Task', 'Agent'],
    allowedMcpServers: [],
    allowedMcpTools: [],
    allowedCommands: [],
    effectiveTools: [],
    effectiveMcpServers: [],
    policyHash: '',
    allowBash: false,
    allowNetwork: false,
    timeoutMs: input.grants.timeoutMs ?? 0,
    idleTimeoutMs: input.grants.idleTimeoutMs ?? 0,
    costCeilingUsd: input.grants.costCeilingUsd ?? 0,
  };
}
