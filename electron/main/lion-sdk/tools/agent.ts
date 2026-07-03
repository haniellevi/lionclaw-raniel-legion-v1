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
// (A3, SPEC spec-chat-repo-codegraph.md 11.2/11.4) repo mode: repoRoot validado
// por igualdade com o canonical root da sessao (13.2) + contexto precomputado
// (prefetch) para runtimes sem MCP (local/external).
import { resolveSubagentRepoRoot } from '../../repo-graph/validate-root';
import { prefetchRepoGraphTurnContext } from '../../repo-graph/minimal-context';
import { getRepoGraphTurnContext } from '../../repo-graph/turn-context';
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
  /**
   * (A3, 11.4) ADITIVO — repo mode: raiz do repositorio ativo da sessao.
   * Validado por IGUALDADE com o canonical root (realpath, 13.2); exige
   * `sessionId`. `../`/symlink que escape -> { ok: false, error }.
   */
  repoRoot?: string;
  /** (A3, 11.4) ADITIVO — sessao dona do repo ativo (obrigatorio com repoRoot). */
  sessionId?: string;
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
  /** Modelo efetivamente usado pelo runtime (SPEC K2: alimenta o painel de atividade). */
  model?: string;
  /** Custo em USD reportado pelo runtime (SPEC K2: alimenta o painel de atividade). */
  costUsd?: number;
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
  /** (A3) Override da validacao de repoRoot (testes de containment). */
  resolveRepoRoot?: typeof resolveSubagentRepoRoot;
  /** (A3) Override do prefetch do contexto precomputado (testes). */
  prefetchContext?: typeof prefetchRepoGraphTurnContext;
  /** (A3) Override do RepoChatContext do turno (testes). */
  getTurnContext?: typeof getRepoGraphTurnContext;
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

  // (A3, 11.4/Y3) repoRoot ADITIVO: valido -> cwd EXPLICITO = canonical root da
  // sessao (getAgentCwd permanece intocado para todo o resto). Invalido
  // (../, symlink, root divergente, sessionId ausente) -> { ok: false, error }.
  // SEM repoRoot -> comportamento atual byte-identico.
  let cwd = getAgentCwd(false);
  let repoRootValidated = false;
  if (input.repoRoot !== undefined) {
    const resolveRoot = deps.resolveRepoRoot ?? resolveSubagentRepoRoot;
    const resolved = await resolveRoot({
      repoRoot: input.repoRoot,
      sessionId: input.sessionId,
    });
    if ('error' in resolved) {
      return { ok: false, error: `Agent: ${resolved.error}` };
    }
    cwd = resolved.cwd;
    repoRootValidated = true;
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

  // (A3, 11.2) injecao de contexto precomputado: runtimes SEM MCP
  // (local/external) recebem o renderedMarkdown (<=10KB, paths absolutos) do
  // repo_graph_minimal_context quando o turno tem repo ativo; com repoRoot
  // validado a injecao vale para qualquer runtime (baseline 11.3/11.4). O
  // prefetch registra turn_usage com source 'prefetch' ('runtime-limited'
  // 1x/turno em falha) e NUNCA lanca. Sem repo ativo: prompt byte-identico.
  const agentRuntime = agent.runtime ?? 'cloud';
  const runtimeSemMcp = agentRuntime === 'local' || agentRuntime === 'external';
  const turnCtx = (deps.getTurnContext ?? getRepoGraphTurnContext)();
  let repoBaseline: string | null = null;
  if (repoRootValidated || (runtimeSemMcp && turnCtx !== null)) {
    const prefetch = deps.prefetchContext ?? prefetchRepoGraphTurnContext;
    const prefetched = await prefetch(input.task);
    repoBaseline = prefetched?.renderedMarkdown ?? null;
  }

  const basePrompt = promptParts.join('\n');
  const prompt = repoBaseline ? `${repoBaseline}\n\n${basePrompt}` : basePrompt;

  try {
    const result: AgentExecutionResult = await executor({
      agentId: input.agent_id,
      prompt,
      cwd,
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
      model: result.model,
      costUsd: result.metrics.costUsd,
    };
  } catch (e) {
    logger.error({ err: e, agentId: input.agent_id }, 'Agent dispatch falhou');
    return {
      ok: false,
      error: `Agent dispatch falhou: ${(e as Error).message}`,
    };
  }
}
