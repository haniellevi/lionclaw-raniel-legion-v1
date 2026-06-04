/**
 * mcp-warning.ts
 *
 * Helpers para emitir warnings estruturados quando MCP tools sao detectadas
 * em runtimes que nao suportam MCP (external, google-genai).
 *
 * Emite UMA vez por agente para evitar spam de logs.
 *
 * SPEC-005 Sprint 2.2.3.
 */

import { createLogger } from '../logger';

const logger = createLogger('mcp-warning');

/**
 * Set de chaves ja avisadas. Chave = "<runtime>:<agentId>" para MCP warning
 * ou "<reasonKey>:<agentId>" para warnings genericos.
 *
 * Em RAM, sem persistencia. Em cada restart do processo, os warnings sao emitidos
 * novamente na primeira chamada de cada agente.
 */
const warnedAgents = new Set<string>();

/**
 * Detecta tools MCP (prefixo `mcp__`) em `allowedTools`, dropa-as e emite
 * um `warn` estruturado UMA vez por (runtime, agentId).
 *
 * Chamado no inicio do executor, antes de qualquer fetch.
 * Nao altera allowedTools — apenas observabilidade.
 */
export function warnMcpToolsDroppedOnce(args: {
  agentId: string;
  runtime: string;
  provider: string;
  allowedTools: string[];
}): void {
  const droppedTools = args.allowedTools.filter((t) => t.startsWith('mcp__'));
  if (droppedTools.length === 0) return;

  const key = `${args.runtime}:${args.agentId}`;
  if (warnedAgents.has(key)) return;
  warnedAgents.add(key);

  logger.warn(
    {
      agentId: args.agentId,
      runtime: args.runtime,
      provider: args.provider,
      droppedTools,
    },
    `Runtime ${args.runtime} nao suporta MCP tools; ${droppedTools.length} tools dropadas para o agente`,
  );
}

/**
 * Emite um warning generico UMA vez por (reasonKey, agentId).
 *
 * Usado por external-executor e google-genai-executor para avisar sobre
 * situacoes como "no-usage-reported" sem repetir a cada chamada.
 */
export function warnOncePerAgent(
  agentId: string,
  reasonKey: string,
  payload: Record<string, unknown>,
): void {
  const key = `${reasonKey}:${agentId}`;
  if (warnedAgents.has(key)) return;
  warnedAgents.add(key);
  logger.warn(payload, reasonKey);
}

/**
 * Reseta o estado interno de warnings ja emitidos.
 *
 * Exposto APENAS para testes. Em producao nao ha razao para resetar.
 *
 * @internal
 */
export function __resetWarnedAgentsForTests(): void {
  warnedAgents.clear();
}
