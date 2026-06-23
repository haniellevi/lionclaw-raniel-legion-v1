/**
 * workflow-claude-compat-executor.ts (SPEC-010, painel-final)
 *
 * Executor Claude-compatible DEDICADO do dominio dynamic-workflows. Existe para
 * fechar o seam que estava cego: `dispatchClaudeCompat` (adapter S08) precisa rodar
 * o agente com o `allowedTools` AUTO-APROVADO JA PARTICIONADO pela policy (8.3) -
 * guard-gated FORA da lista, roteadas ao `canUseTool` composto - e o
 * `executeAgent(req)` do agent-runtime NAO expoe override de `allowedTools`/MCP
 * (re-resolveria a config do DB e auto-aprovaria Bash/Write/Edit, desligando o
 * guard; risco 16 / validacao 2.2 do spec).
 *
 * CONTAINMENT: este modulo NAO edita o agent-runtime. Ele CONSOME (igual o resto do
 * dominio ja consome `resolveAgentQueryConfig`/`createCodexSession`/`executeAgent`):
 *  - os BUILDERS de options exportados (`buildClaudeQueryOptions`/`buildZaiQueryOptions`/
 *    `buildMinimaxTpQueryOptions`), passando uma COPIA LOCAL da config resolvida com
 *    `allowedTools`/`mcpServers` ja substituidos pela policy. O builder le
 *    `config.allowedTools` direto, entao a particao da policy fica enforced no SDK
 *    sem tocar o builder;
 *  - o `query()` do SDK + `processAgentStream` + `calculateCost` (mesmos modulos que
 *    os executores usam), por import DINAMICO (load ABI-safe).
 *
 * Particao (8.2/8.3): `permission.canUseTool` carrega o guard composto do workflow
 * (read-only nega Write/Edit/Bash; writer valida path/allowedCommands; closer =
 * git-first). mode 'default', SEM bypass: a policy e a autorizacao FINAL.
 *
 * specRefs: 2.2, 8.2, 8.3, 8.7, 9; AC-4, AC-20, AC-26; risco 16.
 */

import type { AgentQueryConfig } from '../agent-config-resolver';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';

/** Runtime claude-compatible que este executor cobre. */
export type ClaudeCompatExecutorRuntime = 'cloud' | 'zai' | 'minimax-tp';

/** Saida bruta (antes da normalizacao de custo do adapter, S06). */
export interface ClaudeCompatExecResult {
  output: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  /**
   * SM-16: contadores de atividade do stream (chamadas de API + usos de tool),
   * para popular node_run.api_requests/tool_uses. Default 0 quando o stream nao
   * reportou (processAgentStream sempre conta; default defensivo).
   */
  apiRequests: number;
  toolUses: number;
}

/**
 * Entrada do executor dedicado. A config resolvida JA vem do adapter (mesmo
 * `resolveAgentQueryConfig` que o `runNodeAgent` chamou); `allowedTools`/`mcpServers`
 * sao os EFETIVOS da policy (auto-aprovado particionado / filtrado por servidor).
 */
export interface ClaudeCompatExecInput {
  runtime: ClaudeCompatExecutorRuntime;
  config: AgentQueryConfig;
  prompt: string;
  cwd: string;
  /** allowedTools AUTO-APROVADO da policy (8.3): guard-gated NAO entram aqui. */
  allowedTools: string[];
  /** MCP servers efetivos (filtrados por policy). */
  mcpServers: AgentQueryConfig['mcpServers'];
  /** canUseTool COMPOSTO do workflow (autorizacao final, nunca bypass). */
  canUseTool: CanUseTool;
  abortSignal: AbortSignal;
  /**
   * Stream ao vivo do node (8.x UI): chamado com o texto do agente em lotes e
   * cada tool conforme completa. O caller (host-api) embrulha em chunk
   * `kind:'node'` e faz broadcast `dynamic-workflow:stream`. Ausente = silencioso.
   */
  onStreamChunk?: (partial: {
    type: 'text' | 'tool_call' | 'tool_call_start';
    content?: string;
    toolName?: string;
  }) => void;
}

/** Deps injetaveis: o teste fornece tudo para nao arrastar SDK/DB/vault. */
export interface ClaudeCompatExecDeps {
  /** query() do SDK. Default: import dinamico de @anthropic-ai/claude-agent-sdk. */
  query?: (opts: Record<string, unknown>) => AsyncIterable<Record<string, unknown>>;
  /** Builders de options por runtime (default: os exportados do agent-runtime). */
  buildCloudOptions?: BuildOptionsFn;
  buildZaiOptions?: BuildOptionsWithKeyFn;
  buildMinimaxOptions?: BuildOptionsWithKeyFn;
  /** Processador de stream (default: processAgentStream). */
  processStream?: ProcessStreamFn;
  /** Calculo de custo (default: calculateCost). */
  calculateCost?: (
    model: string,
    inT: number,
    outT: number,
    cacheR: number,
    cacheC: number,
  ) => number;
  /** Resolve a path do cli.js do SDK (default: getClaudeCodeExecutablePath). */
  resolveCliPath?: () => string | Promise<string>;
  /** Resolve a api key zai/minimax do vault (default: getSetting+getSecret). */
  resolveProviderApiKey?: (runtime: 'zai' | 'minimax-tp') => Promise<string>;
}

type BuildOptionsFn = (
  req: { agentId: string; prompt: string; cwd: string; permission: { mode: 'default'; dangerouslySkipPermissions: false; canUseTool: CanUseTool } },
  config: AgentQueryConfig,
  cliPath: string,
  childAbort: AbortController,
) => Record<string, unknown>;

type BuildOptionsWithKeyFn = (
  req: { agentId: string; prompt: string; cwd: string; permission: { mode: 'default'; dangerouslySkipPermissions: false; canUseTool: CanUseTool } },
  config: AgentQueryConfig,
  cliPath: string,
  childAbort: AbortController,
  apiKey: string,
) => Record<string, unknown>;

type ProcessStreamFn = (
  q: AsyncIterable<Record<string, unknown>>,
  opts: {
    shouldAbort: () => boolean;
    onText?: (text: string) => void;
    onToolUse?: (toolName: string) => void;
    onToolUseComplete?: (toolName: string, input: unknown) => void;
  },
) => Promise<{
  output: string;
  metrics: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    // SM-16: contadores de atividade que o processAgentStream ja produz.
    toolUses: number;
    apiRequests: number;
  };
}>;

/** Detalhe curto da tool p/ a linha de stream (file/pattern/query/comando). */
function nodeToolDetail(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  const v = o.file_path ?? o.path ?? o.pattern ?? o.query ?? o.command ?? o.url;
  return typeof v === 'string' ? v : '';
}

/**
 * Roda UM turno claude-compatible com a particao da policy enforced no SDK. NAO
 * captura erros: o adapter (`runNodeAgent`) ja roda dentro de try/catch e classifica
 * falha recuperavel (10.4); o turno do closer tambem captura. Aqui so propagamos.
 */
export async function runClaudeCompatNode(
  input: ClaudeCompatExecInput,
  deps: ClaudeCompatExecDeps = {},
): Promise<ClaudeCompatExecResult> {
  // COPIA LOCAL da config com a particao da policy (NAO muta a config resolvida nem
  // o agent-runtime): o builder le `config.allowedTools`/`mcpServers` direto, entao
  // o SDK recebe SO o auto-aprovado seguro + MCP filtrado. As guard-gated ficam fora
  // e caem no canUseTool composto.
  const effectiveConfig: AgentQueryConfig = {
    ...input.config,
    allowedTools: input.allowedTools,
    mcpServers: input.mcpServers,
  };

  // Per-session child abort (isola este turno do abort de irmaos, igual executores).
  const childAbort = new AbortController();
  if (input.abortSignal.aborted) childAbort.abort();
  else input.abortSignal.addEventListener('abort', () => childAbort.abort(), { once: true });

  const cliPath = await (deps.resolveCliPath ?? defaultResolveCliPath)();
  const reqForBuilder = {
    agentId: 'dynamic-workflow-node',
    prompt: input.prompt,
    cwd: input.cwd,
    permission: {
      mode: 'default' as const,
      dangerouslySkipPermissions: false as const,
      canUseTool: input.canUseTool,
    },
  };

  let options: Record<string, unknown>;
  if (input.runtime === 'cloud') {
    const build = deps.buildCloudOptions ?? (await defaultBuildCloud());
    options = build(reqForBuilder, effectiveConfig, cliPath, childAbort);
  } else {
    const resolveKey = deps.resolveProviderApiKey ?? defaultResolveProviderApiKey;
    const apiKey = await resolveKey(input.runtime);
    const build =
      input.runtime === 'zai'
        ? deps.buildZaiOptions ?? (await defaultBuildZai())
        : deps.buildMinimaxOptions ?? (await defaultBuildMinimax());
    options = build(reqForBuilder, effectiveConfig, cliPath, childAbort, apiKey);
  }

  const query = deps.query ?? (await defaultQuery());
  const processStream = deps.processStream ?? (await defaultProcessStream());
  const calc = deps.calculateCost ?? (await defaultCalculateCost());

  // Stream ao vivo do node: emite o texto do agente em LOTES (~800ms, p/ nao
  // inundar o IPC com cada delta do SDK) e cada tool conforme COMPLETA. O sink
  // sobe pelo adapter/host-api ate o broadcast `dynamic-workflow:stream`.
  let textBuf = '';
  let lastFlush = 0;
  const flushText = (force: boolean): void => {
    if (!input.onStreamChunk || textBuf.length === 0) return;
    const now = Date.now();
    if (!force && now - lastFlush < 800) return;
    input.onStreamChunk({ type: 'text', content: textBuf });
    textBuf = '';
    lastFlush = now;
  };

  const q = query({ prompt: input.prompt, options });
  const result = await processStream(q, {
    shouldAbort: () => childAbort.signal.aborted,
    onText: input.onStreamChunk
      ? (t: string) => {
          textBuf += t;
          flushText(false);
        }
      : undefined,
    // Inc2/question-pending: o INICIO do tool-use (antes do resultado). O host-api
    // usa isto para detectar a pergunta ao humano (tool ask_user_question) e emitir
    // `question-pending` ANTES de o agente bloquear esperando a resposta.
    onToolUse: input.onStreamChunk
      ? (tool: string) => {
          flushText(true);
          input.onStreamChunk?.({ type: 'tool_call_start', toolName: tool });
        }
      : undefined,
    onToolUseComplete: input.onStreamChunk
      ? (tool: string, toolInput: unknown) => {
          flushText(true);
          input.onStreamChunk?.({
            type: 'tool_call',
            toolName: tool,
            content: nodeToolDetail(toolInput),
          });
        }
      : undefined,
  });
  flushText(true);

  const costUsd = calc(
    input.config.model,
    result.metrics.inputTokens,
    result.metrics.outputTokens,
    result.metrics.cacheReadTokens,
    result.metrics.cacheCreationTokens,
  );

  return {
    output: result.output,
    model: input.config.model,
    inputTokens: result.metrics.inputTokens,
    outputTokens: result.metrics.outputTokens,
    cacheReadTokens: result.metrics.cacheReadTokens,
    cacheCreationTokens: result.metrics.cacheCreationTokens,
    costUsd,
    // SM-16: contadores de atividade do stream (chamadas de API + usos de tool),
    // para popular node_run.api_requests/tool_uses (a tela mostrava sempre 0).
    // `?? 0` defensivo: fakes de processStream em teste podem omiti-los.
    apiRequests: result.metrics.apiRequests ?? 0,
    toolUses: result.metrics.toolUses ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Defaults reais (import DINAMICO: enraizam SDK/DB/vault SO em producao, fora do
// load deste modulo, mantendo o load ABI-safe para os testes do dominio).
// ---------------------------------------------------------------------------

async function defaultBuildCloud(): Promise<BuildOptionsFn> {
  const { buildClaudeQueryOptions } = await import('../agent-runtime/cloud-executor');
  return buildClaudeQueryOptions as unknown as BuildOptionsFn;
}
async function defaultBuildZai(): Promise<BuildOptionsWithKeyFn> {
  const { buildZaiQueryOptions } = await import('../agent-runtime/zai-executor');
  return buildZaiQueryOptions as unknown as BuildOptionsWithKeyFn;
}
async function defaultBuildMinimax(): Promise<BuildOptionsWithKeyFn> {
  const { buildMinimaxTpQueryOptions } = await import(
    '../agent-runtime/minimax-tokenplan-executor'
  );
  return buildMinimaxTpQueryOptions as unknown as BuildOptionsWithKeyFn;
}
async function defaultQuery(): Promise<
  (opts: Record<string, unknown>) => AsyncIterable<Record<string, unknown>>
> {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  return query as unknown as (
    opts: Record<string, unknown>,
  ) => AsyncIterable<Record<string, unknown>>;
}
async function defaultProcessStream(): Promise<ProcessStreamFn> {
  const { processAgentStream } = await import('../stream-processor');
  return processAgentStream as unknown as ProcessStreamFn;
}
type CalculateCostFn = (
  model: string,
  inT: number,
  outT: number,
  cacheR: number,
  cacheC: number,
) => number;
async function defaultCalculateCost(): Promise<CalculateCostFn> {
  const { calculateCost } = await import('../pricing');
  return calculateCost;
}
async function defaultResolveCliPath(): Promise<string> {
  // Lazy via `await import` (MESMO padrao dos outros defaults deste arquivo):
  // nao acopla o load do dominio ao bootstrap em teste (sdk-bootstrap arrasta
  // secrets-vault/keytar nativo) E o bundler resolve o especificador no build.
  // `require()` relativo aqui QUEBRA em producao: o main vira um bundle unico
  // (dist/main/index.js) e o caminho de source nao existe em runtime - foi a
  // causa do "Cannot find module ../pipeline-shared/sdk-bootstrap" que matava
  // todo node cloud no primeiro smoke real.
  const mod = await import('../pipeline-shared/sdk-bootstrap');
  mod.ensureNodeInPath();
  return mod.getClaudeCodeExecutablePath();
}
async function defaultResolveProviderApiKey(
  runtime: 'zai' | 'minimax-tp',
): Promise<string> {
  // Resolve a chave do MESMO vault ref que os executores usam (db + vault sao
  // publicos; NAO duplica logica do agent-runtime, so le o segredo). Os executores
  // mantem suas proprias copias privadas; aqui resolvemos para o caminho dedicado.
  const { getSetting } = await import('../db');
  const { getSecret } = await import('../secrets-vault');
  const settingKey =
    runtime === 'zai'
      ? 'orchestrator_zai_api_key_ref'
      : 'orchestrator_minimax_api_key_ref';
  const vaultRef = getSetting(settingKey);
  if (!vaultRef || vaultRef.trim().length === 0) {
    throw new Error(
      `${runtime} nao esta conectado: configure o provedor em Settings antes de rodar um node ${runtime} no workflow.`,
    );
  }
  const apiKey = await getSecret(vaultRef);
  if (!apiKey) {
    throw new Error(`Chave ${runtime} ausente no Vault (ref=${vaultRef}). Reconecte o provedor.`);
  }
  return apiKey;
}
