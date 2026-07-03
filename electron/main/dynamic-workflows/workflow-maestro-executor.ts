/**
 * dynamic-workflows/workflow-maestro-executor.ts (SPEC-010 F4a, sec 4.1/D-11)
 *
 * Caminho/executor DEDICADO do dominio para rodar o MAESTRO (autor+controlador do
 * run). Existe para GARANTIR a leanness do Maestro SEM tocar a zona protegida:
 *
 *   O `executeAgent(req)` do agent-runtime resolve a config SEMPRE via
 *   `resolveAgentQueryConfig(req.agentId)` (execute.ts:42), que e o INJETOR GLOBAL:
 *   prefixa `RULES.md` por agente, auto-injeta Knowledge-Base (se kb_enabled+docs) e
 *   auto-injeta Skills MCP (agent-config-resolver.ts:156/178/197). O Maestro NAO pode
 *   herdar nada disso (sec 4.1): ele e enxuto e carrega os guardrails EXPLICITOS no
 *   proprio prompt do seed.
 *
 * Por isso este modulo monta um `AgentQueryConfig` MINIMO direto do registro do seed
 * (sem passar pelo resolver) e despacha para o EXECUTOR de runtime por IMPORT - o
 * MESMO consumo import-only que o resto do dominio ja faz com
 * `executeAgent`/`resolveAgentQueryConfig`/`createCodexSession`. NADA do agent-runtime,
 * do agent-config-resolver nem do permission-guard e editado: tudo permanece
 * byte-intacto.
 *
 * Leanness garantida (o que ESTE caminho faz e o `executeAgent` NAO faria):
 *  - systemPrompt = SO o `agent.systemPrompt` do seed (guardrails ja explicitos);
 *    nunca o prefixo de RULES.md global.
 *  - SEM auto-inject de Knowledge-Base (o seed tem kb_enabled=0 via migration; aqui
 *    nem se consulta KB).
 *  - SEM auto-inject de Skills MCP (o seed tem skills=[]).
 *  - MCP = SOMENTE o servidor do dominio dynamic-workflow (tools de conducao +
 *    edicao transacional), injetado AQUI, nunca os MCPs gerais.
 *  - tools = `Read/Glob/Grep` do seed (restritas ao run dir pelo cwd) + as tools do
 *    MCP do dominio.
 *
 * Modelo (D-11, SM-11): o modelo de edicao de topologia/JS e CONFIGURAVEL pelo
 * proprio agent (campo `model` da linha do DB, editavel em SubAgents) - NUNCA
 * hardcoded. `intent: 'edit-coordinator'` resolve o modelo nesta ordem:
 *   1. override explicito do caller (`input.editModel`), se passado;
 *   2. o `model` configurado no agent (a fonte editavel pelo dono);
 *   3. `MAESTRO_EDIT_MODEL_DEFAULT` so como ultima rede de seguranca (agent sem
 *      model resolvido). Como o seed sempre nasce com `model` preenchido e a
 *      migration garante a linha, o passo 2 e o caminho normal: editar o modelo
 *      do Maestro em SubAgents controla tanto o controle (sonnet) quanto a edicao.
 *
 * ABI-safe: o registro do seed entra por INJECAO (`deps.getAgent`, default = o real
 * do db.ts) e os executores/MCP helpers por import direto (consumo, nunca edicao).
 * Os testes mockam `deps` sem tocar SQLite/SDK.
 *
 * specRefs: 4.1, 4.2, 4.3, 6, 7; D-4, D-5, D-11.
 */

import type { AgentConfig } from '../../../src/types';
import type { AgentQueryConfig, McpServerEntry } from '../agent-config-resolver';
import type {
  AgentExecutionRequest,
  AgentExecutionResult,
  RuntimeExecutor,
} from '../agent-runtime/types';
import { PERM_DEFAULT_NO_BYPASS } from '../agent-runtime/permission-profiles';
import { createWatchdog, WATCHDOG_TIMEOUT_MS } from '../agent-runtime/watchdog';
import { cloudExecutor } from '../agent-runtime/cloud-executor';
import { zaiExecutor } from '../agent-runtime/zai-executor';
import { minimaxTokenplanExecutor } from '../agent-runtime/minimax-tokenplan-executor';
import { codexExecutor } from '../agent-runtime/codex-executor';
import { localExecutor } from '../agent-runtime/local-executor';
import { externalExecutor } from '../agent-runtime/external-executor';
import { kimiExecutor } from '../agent-runtime/kimi-executor';
import { buildMCPSpecForAgent, getMCPToolsFromRegistry } from '../mcp-manager';
import { getAgent as realGetAgent } from '../db';
import {
  DYNAMIC_WORKFLOW_MAESTRO_ID,
  DYNAMIC_WORKFLOW_MCP_SERVER_ID,
} from '../seed-agents/dynamic-workflow-builder';
import { createLogger } from '../logger';

const logger = createLogger('dynamic-workflow-maestro-executor');

/**
 * Ultima rede de seguranca do modelo de edicao de topologia/JS (D-11/SM-11).
 *
 * NAO e mais o default silencioso: a edicao honra o `model` configurado no agent
 * (campo editavel em SubAgents). Esta constante so entra quando o agent nao tem
 * `model` resolvido (caminho que, na pratica, nao ocorre: o seed nasce com model
 * e a migration garante a linha). Mantida exportada para o teste/seed referenciar.
 */
export const MAESTRO_EDIT_MODEL_DEFAULT = 'claude-opus-4-7';

/**
 * Intencao da chamada do Maestro. `control` (default) = narrar/responder/conduzir
 * com sonnet; `edit-coordinator` = reescrever o workflow JS, promove para opus.
 */
export type MaestroIntent = 'control' | 'edit-coordinator';

/** Dependencias injetaveis (default: impl real). */
export interface MaestroExecutorDeps {
  /** Leitura do registro do seed (default: getAgent real do db.ts). */
  getAgent?: (id: string) => AgentConfig | undefined;
  /**
   * Despacho por runtime. Default: o mapa real dos executores do agent-runtime
   * (consumo import-only). Os testes injetam um fake e NUNCA tocam o SDK.
   */
  runtimeExecutors?: Partial<Record<AgentConfig['runtime'], RuntimeExecutor>>;
  /**
   * Builders das specs/tools do MCP do dominio. Default: os reais do mcp-manager.
   * Injetaveis para o teste nao depender do registry vivo.
   */
  buildDomainMcpSpec?: (serverIds: string[]) => McpServerEntry[] | undefined;
  domainMcpTools?: (serverIds: string[]) => string[];
}

/** Entrada de uma execucao do Maestro. */
export interface ExecuteMaestroInput {
  /** Prompt da vez (mensagem do humano / contexto de marco / pedido de edicao). */
  prompt: string;
  /** cwd da execucao: o run dir / projeto (confina Read/Glob/Grep). */
  cwd: string;
  /** Intencao: 'control' (modelo do agent) ou 'edit-coordinator'. Default 'control'. */
  intent?: MaestroIntent;
  /**
   * Override EXPLICITO do modelo de edicao (D-11/SM-11). Opcional: quando omitido
   * (ou vazio), a edicao honra o `model` configurado no agent (editavel em
   * SubAgents). So passe aqui para forcar um modelo diferente do do agent.
   */
  editModel?: string;
  /** AbortController da execucao (default: novo). */
  abortController?: AbortController;
  /** Continuar a sessao de chat do Maestro (multi-turno). */
  continueSession?: boolean;
  /** Callbacks de stream (mesma forma do AgentExecutionRequest). */
  onText?: (chunk: string) => void;
  onThinking?: (chunk: string) => void;
  onToolUse?: (tool: string) => void;
  onToolUseComplete?: (tool: string, input: unknown) => void;
  onStalled?: (info: { lastChunkAt: number; secondsSinceLastChunk: number }) => void;
  /** Id do seed do Maestro (default: dynamic-workflow-maestro). */
  maestroAgentId?: string;
}

/** Mapa real dos executores por runtime (consumo import-only do agent-runtime). */
const REAL_RUNTIME_EXECUTORS: Record<AgentConfig['runtime'], RuntimeExecutor> = {
  cloud: cloudExecutor,
  zai: zaiExecutor,
  'minimax-tp': minimaxTokenplanExecutor,
  codex: codexExecutor,
  local: localExecutor,
  external: externalExecutor,
  kimi: kimiExecutor,
};

/**
 * Monta o `AgentQueryConfig` MINIMO do Maestro a partir do registro do seed, SEM
 * passar pelo injetor global. Exportado para o teste afirmar a leanness do config
 * (sem RULES.md, sem KB, sem Skills; MCP so do dominio).
 *
 * - `systemPrompt` = SO `agent.systemPrompt` (os guardrails ja estao explicitos
 *   nele); nunca prefixa RULES.md.
 * - `model` = `agent.model` por padrao (controle); para `intent ===
 *   'edit-coordinator'` usa `opts.editModel` quando informado (override explicito
 *   do caller), senao cai de volta para `agent.model` (campo configuravel em
 *   SubAgents) - NUNCA um modelo hardcoded (SM-11).
 * - `allowedTools` = as do seed (Read/Glob/Grep) + as tools do MCP do dominio.
 * - `mcpServers` = SO o servidor do dominio dynamic-workflow.
 */
export function buildMaestroQueryConfig(
  agent: AgentConfig,
  opts: {
    intent: MaestroIntent;
    /**
     * Modelo de edicao a usar quando `intent === 'edit-coordinator'`. String
     * vazia = sem override do caller: o config cai para `agent.model` (campo
     * editavel). Nunca hardcode aqui (SM-11).
     */
    editModel: string;
    buildDomainMcpSpec: (serverIds: string[]) => McpServerEntry[] | undefined;
    domainMcpTools: (serverIds: string[]) => string[];
  },
): AgentQueryConfig {
  // MCP do dominio: SO o servidor dynamic-workflow (conducao + edicao transacional).
  // Nunca KB, skills ou MCPs gerais. Se o registry ainda nao populou (boot em curso),
  // o Maestro sobe sem as tools MCP chamaveis - degrada para narrar/responder, sem
  // quebrar (mesma tolerancia do resolver com skills).
  const domainSpec = opts.buildDomainMcpSpec([DYNAMIC_WORKFLOW_MCP_SERVER_ID]) ?? [];
  const domainTools = opts.domainMcpTools([DYNAMIC_WORKFLOW_MCP_SERVER_ID]);

  if (domainTools.length === 0) {
    logger.warn(
      { serverId: DYNAMIC_WORKFLOW_MCP_SERVER_ID },
      'MCP do dominio sem tools no registry: Maestro sobe sem as tools de conducao chamaveis (descoberta de tools MCP ainda nao concluida ou falhou)',
    );
  }

  // tools = leitura do seed (confinada ao cwd) + tools do MCP do dominio. Dedupe.
  const tools = [...new Set([...agent.allowedTools, ...domainTools])];

  // Edit-coordinator: usa o override explicito do caller se houver; senao honra o
  // `model` configurado no agent (editavel em SubAgents). Nunca hardcoded (SM-11).
  const editModel = opts.editModel.trim().length > 0 ? opts.editModel : agent.model;
  const model = opts.intent === 'edit-coordinator' ? editModel : agent.model;

  return {
    model,
    // SO o prompt do seed: guardrails explicitos, sem RULES.md global, sem KB, sem skills.
    systemPrompt: agent.systemPrompt,
    allowedTools: tools,
    mcpServers: domainSpec,
    maxTurns: agent.maxTurns ?? undefined,
    effort: agent.effort,
    thinking: agent.thinking,
    thinkingBudget: agent.thinkingBudget ?? undefined,
    runtime: agent.runtime,
  };
}

/**
 * Roda o Maestro pelo caminho DEDICADO do dominio (lean). NAO chama `executeAgent`
 * (que re-resolveria a config pelo injetor global) e NAO toca agent-runtime/resolver/
 * permission-guard. Despacha direto para o executor do runtime do seed.
 */
export async function executeMaestro(
  input: ExecuteMaestroInput,
  deps: MaestroExecutorDeps = {},
): Promise<AgentExecutionResult> {
  const getAgent = deps.getAgent ?? realGetAgent;
  const runtimeExecutors = deps.runtimeExecutors ?? REAL_RUNTIME_EXECUTORS;
  const buildDomainMcpSpec = deps.buildDomainMcpSpec ?? buildMCPSpecForAgent;
  const domainMcpTools = deps.domainMcpTools ?? getMCPToolsFromRegistry;

  const agentId = input.maestroAgentId ?? DYNAMIC_WORKFLOW_MAESTRO_ID;
  const intent: MaestroIntent = input.intent ?? 'control';

  const agent = getAgent(agentId);
  if (!agent) {
    throw new Error(`Maestro seed nao encontrado: ${agentId}`);
  }

  // Modelo de edicao (SM-11): override explicito do caller > `agent.model`
  // (campo editavel em SubAgents) > MAESTRO_EDIT_MODEL_DEFAULT como ultima rede de
  // seguranca (so se o agent vier sem model resolvido). Nunca hardcode no caminho
  // normal. Passamos '' para buildMaestroQueryConfig quando nao ha override nem
  // model do agent, deixando o build cair no agent.model; se ESSE tambem for vazio,
  // usamos a rede de seguranca aqui.
  const explicitEditModel = (input.editModel ?? '').trim();
  const editModel =
    explicitEditModel.length > 0
      ? explicitEditModel
      : agent.model.trim().length > 0
        ? '' // sem override: buildMaestroQueryConfig honra agent.model
        : MAESTRO_EDIT_MODEL_DEFAULT;

  const config = buildMaestroQueryConfig(agent, {
    intent,
    editModel,
    buildDomainMcpSpec,
    domainMcpTools,
  });

  const executor = runtimeExecutors[config.runtime];
  if (!executor) {
    throw new Error(
      `Runtime do Maestro sem executor: ${String(config.runtime)} (agent ${agentId})`,
    );
  }

  const abortController = input.abortController ?? new AbortController();

  // Watchdog igual ao executeAgent (3min): qualquer prova de vida reseta. Importado
  // do agent-runtime por consumo (sem editar a zona protegida).
  const watchdog = createWatchdog(WATCHDOG_TIMEOUT_MS, (info) => {
    logger.warn(
      { agentId, runtime: config.runtime, ...info },
      'Maestro stalled: sem progresso por 3min',
    );
    input.onStalled?.(info);
  });

  const req: AgentExecutionRequest = {
    agentId,
    prompt: input.prompt,
    cwd: input.cwd,
    abortController,
    // Conducao + leitura no run dir: sem bypass, sem guard customizado. A edicao do
    // coordinator e a conducao passam pelas tools transacionais/MCP do dominio, que
    // tem o proprio enforcement; o Maestro nao recebe filesystem geral nem shell.
    permission: PERM_DEFAULT_NO_BYPASS,
    continueSession: input.continueSession,
    onText: watchdog.wrapOnText(input.onText),
    onThinking: watchdog.wrapOnThinking(input.onThinking),
    onToolUse: watchdog.wrapOnToolUse(input.onToolUse),
    onToolUseComplete: watchdog.wrapOnToolUseComplete(input.onToolUseComplete),
  };

  try {
    return await executor.run(req, config);
  } finally {
    watchdog.stop();
  }
}
