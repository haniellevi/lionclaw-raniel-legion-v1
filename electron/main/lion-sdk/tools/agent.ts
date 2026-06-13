// SPEC-001 §12.6 (SP-11.3d): Lion-SDK Agent tool.
//
// Validates that `agent_id`:
//   1. Exists in the DB and is active.
//   2. Belongs to a chat-eligible squad (i.e. NOT one of the pipeline-internal
//      squads: harness, pipeline, security, feature, enrich).
// Dispatches via the runtime-abstraction `executeAgent`, which preserves the
// agent's configured runtime (cloud / codex / local / external).

import { getAgent } from '../../db';
import { executeAgent } from '../../agent-runtime';
import { PERM_BYPASS_NO_GUARD } from '../../agent-runtime/permission-profiles';
import { getAgentCwd } from '../../paths';
import { createLogger } from '../../logger';
import type { AgentExecutionResult } from '../../agent-runtime/types';

const logger = createLogger('lion-sdk-agent');

/**
 * Squads whose agents are pipeline-internal and MUST NOT be exposed to the
 * Lion-SDK main-chat surface via the `Agent` tool. SPEC §12.6 ("validate
 * agent_id active AND chat-eligible (squad NOT IN pipeline-internal squads)").
 */
export const PIPELINE_INTERNAL_SQUADS = new Set<string>([
  'harness',
  'pipeline',
  'security',
  'feature',
  'enrich',
]);

export interface AgentInput {
  agent_id: string;
  task: string;
  context?: Record<string, unknown>;
  expected_output?: string;
}

export interface AgentToolResult {
  ok: boolean;
  summary?: string;
  output?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  };
  error?: string;
}

export interface AgentToolDependencies {
  /**
   * Override the executor for tests. Default uses `executeAgent` from
   * `agent-runtime/execute.ts`.
   */
  executor?: typeof executeAgent;
  /**
   * Override the agent lookup for tests. Default uses `getAgent` from DB.
   */
  getAgent?: typeof getAgent;
}

export async function lionAgentDispatch(
  input: AgentInput,
  deps: AgentToolDependencies = {},
): Promise<AgentToolResult> {
  if (!input || typeof input.agent_id !== 'string' || input.agent_id.length === 0) {
    return { ok: false, error: 'Agent: agent_id obrigatorio.' };
  }
  if (typeof input.task !== 'string' || input.task.length === 0) {
    return { ok: false, error: 'Agent: task obrigatoria.' };
  }

  const lookup = deps.getAgent ?? getAgent;
  const agent = lookup(input.agent_id);
  if (!agent) {
    return { ok: false, error: `Agent: agent_id desconhecido: ${input.agent_id}` };
  }
  if (!agent.isActive) {
    return { ok: false, error: `Agent: agente ${input.agent_id} esta desativado.` };
  }
  const squad = (agent.squad ?? '').trim().toLowerCase();
  if (squad && PIPELINE_INTERNAL_SQUADS.has(squad)) {
    return {
      ok: false,
      error: `Agent: o agente ${input.agent_id} pertence ao squad "${squad}" (pipeline-internal) e nao e elegivel para chat.`,
    };
  }

  const executor = deps.executor ?? executeAgent;
  const promptParts: string[] = [];
  promptParts.push(input.task);
  if (input.expected_output) {
    promptParts.push('', `Formato esperado de saida: ${input.expected_output}`);
  }
  if (input.context && Object.keys(input.context).length > 0) {
    promptParts.push('', 'Contexto adicional (JSON):');
    try {
      promptParts.push('```json', JSON.stringify(input.context, null, 2), '```');
    } catch {
      promptParts.push(String(input.context));
    }
  }

  try {
    const result: AgentExecutionResult = await executor({
      agentId: input.agent_id,
      prompt: promptParts.join('\n'),
      cwd: getAgentCwd(false),
      abortController: new AbortController(),
      permission: PERM_BYPASS_NO_GUARD,
    });

    const summary = `agent=${input.agent_id} runtime=${result.runtime} model=${result.model} tokens=${result.metrics.inputTokens + result.metrics.outputTokens} cost=$${result.metrics.costUsd.toFixed(6)}`;

    return {
      ok: true,
      summary,
      output: result.output,
      usage: {
        inputTokens: result.metrics.inputTokens,
        outputTokens: result.metrics.outputTokens,
        cacheReadTokens: result.metrics.cacheReadTokens,
        cacheCreationTokens: result.metrics.cacheCreationTokens,
      },
    };
  } catch (e) {
    logger.error({ err: e, agentId: input.agent_id }, 'Agent dispatch falhou');
    return {
      ok: false,
      error: `Agent dispatch falhou: ${(e as Error).message}`,
    };
  }
}
