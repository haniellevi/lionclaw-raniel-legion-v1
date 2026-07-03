/**
 * prompt-builder-repo-graph.ts
 *
 * Secao condicional de prompt do repo mode (SPEC spec-chat-repo-codegraph.md,
 * secoes 5.3 e 9 — Sprint A2). Arquivo NOVO e SEPARADO de prompt-builder.ts
 * (secao 18: a Parte A nao toca prompt-builder.ts; os call-sites dos 4 runtimes
 * importam daqui).
 *
 * Contrato (AC-1/AC-6): a secao entra no system prompt SOMENTE quando a sessao
 * do turno tem repo ativo com graph `ready` ou `stale` — o hook F6 do
 * orchestrator resolve isso e seta o RepoChatContext no turn-context. Sem repo
 * ativo, `getRepoGraphPromptSection()` retorna '' (zero token de overhead) e
 * `appendRepoGraphSection(prompt)` devolve o prompt INALTERADO (byte-identico).
 *
 * Call-sites:
 *  - claude-sdk:        orchestrator.ts (fullSystemPrompt, buildSystemPrompt full mode)
 *  - claude-compat-sdk: claude-compat-sdk/index.ts (fullSystemPrompt)
 *  - codex-sdk:         codex-sdk/session.ts (systemPrompt da sessao de chat;
 *                       variante codex sera ajustada na A3 para o baseline
 *                       prefetch do FINDING-1)
 *  - lion-sdk:          lion-sdk/index.ts (systemPromptParts)
 */

import { getRepoGraphTurnContext, type RepoChatContext } from './repo-graph/turn-context';

/**
 * Resumo curto das stats do graph a partir do stats_json persistido do repo.
 * Best-effort: null quando nao parseavel (a secao omite a linha).
 */
export function summarizeRepoGraphStats(statsJson: string | null): string | null {
  if (!statsJson) return null;
  try {
    const stats = JSON.parse(statsJson) as { files?: number; nodes?: number; edges?: number };
    const parts: string[] = [];
    if (typeof stats.files === 'number') parts.push(`${stats.files} arquivos`);
    if (typeof stats.nodes === 'number') parts.push(`${stats.nodes} simbolos`);
    if (typeof stats.edges === 'number') parts.push(`${stats.edges} relacoes`);
    return parts.length > 0 ? parts.join(', ') : null;
  } catch {
    return null;
  }
}

/**
 * (A3) Variante da secao por runtime:
 *  - 'mcp'   (default): claude / claude-compat / lion — anuncia as 7 tools MCP.
 *  - 'codex' (FINDING-1/10.4): o codex NAO fala o MCP repo-graph ate o smoke da
 *    A4 validar MCP direto; a secao referencia o CONTEXTO PRECOMPUTADO injetado
 *    no turno (baseline prefetch) em vez de anunciar tools indisponiveis.
 */
export type RepoGraphSectionVariant = 'mcp' | 'codex';

/**
 * Monta a secao de prompt do repo ativo (5.3): anuncia as 7 tools pelo nome
 * EXATO (tool-search do Claude so indexa MCP de subprocess — buscar pelo nome
 * quando deferidas) e instrui o uso ANTES de buscas brutas + o handoff de
 * contexto para subagents sem MCP. Variante 'codex' referencia o contexto
 * precomputado (sem anunciar tools MCP indisponiveis).
 */
export function buildRepoGraphSection(
  ctx: RepoChatContext,
  variant: RepoGraphSectionVariant = 'mcp',
): string {
  const staleNote =
    ctx.status === 'stale'
      ? '\nO graph esta STALE (desatualizado em relacao ao worktree): continua consultavel, mas confirme detalhes recentes no arquivo quando precisar de precisao de linha.'
      : '';
  const statsLine = ctx.statsResumo ? ` Stats do graph: ${ctx.statsResumo}.` : '';

  if (variant === 'codex') {
    return `## Repositorio ativo da conversa (CodeGraph)

Esta conversa esta vinculada ao repositorio local em: ${ctx.canonicalRootPath}
O code graph do repositorio esta ${ctx.status === 'ready' ? 'PRONTO' : 'PRONTO (stale)'}.${statsLine}${staleNote}

Neste runtime as tools MCP do repo-graph NAO estao disponiveis: o app injeta um
CONTEXTO PRECOMPUTADO do graph no inicio do turno (bloco "Contexto do
repositorio (CodeGraph)" com simbolos, arquivos e chamadas relevantes).

Regras de uso:
- Use o contexto precomputado injetado no turno ANTES de buscas brutas (grep/find/cat em massa) neste repositorio.
- Os paths do contexto sao absolutos; va direto aos arquivos citados.
- Criar/atualizar o graph e acao do USUARIO pela UI; voce nao tem tool de build/update.`;
  }

  return `## Repositorio ativo da conversa (CodeGraph)

Esta conversa esta vinculada ao repositorio local em: ${ctx.canonicalRootPath}
O code graph do repositorio esta ${ctx.status === 'ready' ? 'PRONTO' : 'PRONTO (stale)'}.${statsLine}${staleNote}

Tools do graph (MCP repo-graph, read-only; se estiverem deferidas, busque no tool-search pelo nome EXATO):
- repo_graph_status: estado do graph do repo ativo
- repo_graph_search: busca simbolos/arquivos no graph
- repo_graph_minimal_context: contexto compacto para uma tarefa
- repo_graph_impact: blast radius de um simbolo
- repo_graph_node: detalhes de um simbolo (nome exato)
- repo_graph_callers: quem chama um simbolo
- repo_graph_callees: o que um simbolo chama

Regras de uso:
- ANTES de Glob/Grep/Read em massa ou Bash search neste repositorio, use repo_graph_search/repo_graph_minimal_context (mais barato e mais preciso).
- Ao delegar para subagent sem MCP, monte contexto curto com o resultado do graph (repo_graph_minimal_context) e cole no prompt do subagent.
- As tools nao recebem path nem sessionId: o repo ativo e resolvido pelo proprio app.
- Criar/atualizar o graph e acao do USUARIO pela UI; voce nao tem tool de build/update.`;
}

/**
 * (A3, 11.1) Secao CURTA repo-aware anexada ao prompt de cada SUBAGENT cloud
 * por buildAgentDefinitions quando o turno tem repo ativo com graph pronto.
 * O subagent recebe as tools read-only do MCP repo-graph via merge de
 * allowlist (agent-config-resolver); build/update NAO existem no reader.
 */
export function buildRepoGraphSubagentSection(ctx: RepoChatContext): string {
  return `## Repositorio ativo (CodeGraph)
Repo da conversa: ${ctx.canonicalRootPath} (graph ${ctx.status === 'ready' ? 'pronto' : 'pronto, stale'}).
Voce tem as tools READ-ONLY do MCP repo-graph: repo_graph_status, repo_graph_search, repo_graph_minimal_context, repo_graph_impact, repo_graph_node, repo_graph_callers, repo_graph_callees.
Use repo_graph_search/repo_graph_minimal_context ANTES de Glob/Grep/Read em massa neste repositorio. Nao existe tool de build/update do graph.`;
}

/**
 * Secao do TURNO corrente: le o RepoChatContext setado pelo hook F6. Retorna ''
 * quando o turno nao tem repo ativo com graph consultavel (AC-1, zero token).
 */
export function getRepoGraphPromptSection(variant: RepoGraphSectionVariant = 'mcp'): string {
  const ctx = getRepoGraphTurnContext();
  if (!ctx) return '';
  return buildRepoGraphSection(ctx, variant);
}

/**
 * Helper de call-site: anexa a secao condicional ao prompt ja montado.
 * Sem repo ativo retorna o prompt INALTERADO (byte-identico — AC-1).
 * `variant` default 'mcp' (claude/compat/lion inalterados); o codex passa
 * 'codex' (A3 — baseline prefetch do FINDING-1).
 */
export function appendRepoGraphSection(
  prompt: string,
  variant: RepoGraphSectionVariant = 'mcp',
): string {
  const section = getRepoGraphPromptSection(variant);
  if (!section) return prompt;
  return `${prompt}\n\n${section}`;
}
