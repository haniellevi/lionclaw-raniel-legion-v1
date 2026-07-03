/**
 * workflow-policy.ts (SPEC-010 S04)
 *
 * Derivacao da policy EFETIVA por node (SPEC 8.3), modulo PURO e testavel:
 * calcula `WorkflowNodeExecutionPolicy` por intersecao sobre a config RESOLVIDA
 * do subagent (nao sobre o registro cru). Aplica deny-by-default, strip
 * INCONDICIONAL das rotas laterais (8.3 / AC-20), intersecao de tools e MCP em
 * dois niveis, e um `policyHash` que INCLUI o mecanismo de enforcement da matriz
 * 8.7 (AC-16/AC-19: mecanismo entra no hash).
 *
 * Nao importa db.ts nem better-sqlite3 (ABI trap dos testes): recebe a config
 * resolvida e os grants do node como dados. O caller (adapter S08 / runner S11)
 * passa o resultado de `resolveAgentQueryConfig` ja resolvido.
 *
 * specRefs: 8.1, 8.2, 8.3, 8.4; AC-16, AC-19, AC-20; riscos 16, 17, 18.
 */

import { createHash } from 'crypto';
import type {
  DynamicWorkflowNodeAccess,
  WorkflowNodeExecutionPolicy,
} from '../../../src/types/dynamic-workflow';

/**
 * Subconjunto da config RESOLVIDA do subagent que a policy consome. Espelha os
 * campos de `AgentQueryConfig` (agent-config-resolver.ts:88) relevantes para a
 * intersecao, mas sem importar o modulo (evita arrastar db.ts/mcp-manager para o
 * grafo do teste). `mcpServers` e `McpServerEntry[]` (objetos
 * `Record<serverId, spec>`): a intersecao extrai os IDs das CHAVES (8.3).
 */
export interface ResolvedAgentPolicyConfig {
  /** allowedTools ja resolvido (builtins + MCP tools auto-injetados). */
  allowedTools: string[];
  /** Cada entry e Record<serverId, spec>; o ID vem da CHAVE. */
  mcpServers: Array<Record<string, unknown>>;
  runtime: string;
}

/**
 * Grants ESTATICOS do node (do manifest 6.3), o teto de disponibilidade.
 * `access` ausente = default da plataforma `read-only` (8.3).
 */
export interface NodePolicyGrants {
  nodeId: string;
  agentId?: string;
  access?: DynamicWorkflowNodeAccess;
  allowedTools?: string[];
  allowedMcpServers?: string[];
  allowedMcpTools?: string[];
  allowedCommands?: string[];
  allowBash?: boolean;
  allowNetwork?: boolean;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  costCeilingUsd?: number;
}

/** Localizacao do node no workspace do run (8.3: workspaceRoot/cwd). */
export interface PolicyWorkspace {
  runId: string;
  /** worktree ou repo fresh p/ writers; checkout p/ read-only (8.6). */
  workspaceRoot: string;
  cwd: string;
}

/**
 * Mecanismo de enforcement por runtime (matriz 8.7 / preflight 8.7.1). Entra no
 * `policyHash` para que mudanca de mecanismo invalide cache de resume (10.1) e
 * para que AC-4 seja testado POR MECANISMO. `read-only:canUseTool` !=
 * `read-only:codex-sandbox` != `read-only:motor-dispatcher`.
 */
export type PolicyEnforcementMechanism =
  | 'canUseTool'
  | 'codex-sandbox'
  | 'motor-dispatcher';

/**
 * Defaults da plataforma para timeouts/ceiling quando o node nao declara (8.3).
 * Valores conservadores; o runner (S11) pode sobrepor por config global.
 */
export const WORKFLOW_POLICY_DEFAULTS = {
  timeoutMs: 30 * 60 * 1000,
  // Idle = "sem progresso por N" mata o no codex (codex-bridge.ts:1645). 5min
  // cortava trabalho legitimo: planner/coder do gpt-5.5 le arquivos grandes, pensa
  // e roda comandos podendo passar >5min sem emitir evento. 15min e generoso e
  // ainda < timeoutMs (30min) como backstop pra um codex genuinamente travado.
  idleTimeoutMs: 15 * 60 * 1000,
  costCeilingUsd: 0,
} as const;

/**
 * Rotas laterais (8.3): SEMPRE removidas da policy efetiva de qualquer node,
 * mesmo que o agente as tenha na config e mesmo que o manifest peca. Orquestracao
 * e papel do workflow.js, nunca do subagente (AC-20).
 *
 * - `Task`/`Agent`: spawn de subagente pelo proprio subagente;
 * - `mcp__lionclaw-agents__*`: `call_agent` spawna agente com config propria;
 * - `dynamic_workflow_*` e `pipeline_*`: tools de orquestracao de pipe.
 */
const SIDE_ROUTE_EXACT = new Set<string>(['Task', 'Agent']);
const SIDE_ROUTE_PREFIXES: readonly string[] = [
  'mcp__lionclaw-agents__',
  'dynamic_workflow_',
  'pipeline_',
];

/** Tools guard-gated (permission-guard.ts:112): nunca entram no allowedTools do SDK (8.3). */
export const GUARD_GATED_TOOL_NAMES: readonly string[] = ['Bash', 'Write', 'Edit'];

/**
 * true se a tool e rota lateral estrutural (deny SEMPRE, nunca grantavel).
 * Exportada para os testes do adapter (S08) e do preflight reusarem o mesmo
 * criterio sem duplicar a lista.
 */
export function isSideRouteTool(toolName: string): boolean {
  if (SIDE_ROUTE_EXACT.has(toolName)) return true;
  return SIDE_ROUTE_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

/**
 * Extrai os IDs de servidor MCP das CHAVES de cada `McpServerEntry`
 * (Record<serverId, spec>). Um entry pode em tese ter mais de uma chave; todas
 * contam. Dedup por Set, ordem estavel de primeira aparicao.
 */
function extractMcpServerIds(
  entries: Array<Record<string, unknown>>,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    for (const key of Object.keys(entry)) {
      if (!seen.has(key)) {
        seen.add(key);
        ids.push(key);
      }
    }
  }
  return ids;
}

/**
 * Intersecao ordenada e deduplicada de A com B: mantem apenas itens de A
 * presentes em B (ordem de A). Base da regra `effectiveTools =
 * intersection(configResolvida.allowedTools, node.allowedTools)` (8.3).
 */
function orderedIntersection(a: string[], b: string[]): string[] {
  const allow = new Set(b);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of a) {
    if (allow.has(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * Hash estavel dos campos que definem a policy efetiva + o MECANISMO de
 * enforcement (AC-16/AC-19). Serializa um objeto canonico (arrays ordenados,
 * chaves fixas) e tira sha256. Mudanca em qualquer campo relevante muda o hash;
 * em particular, trocar o mecanismo (canUseTool -> codex-sandbox) muda o hash
 * mesmo com tools/MCP identicos (invalidacao de cache 10.1).
 */
function computePolicyHash(input: {
  nodeId: string;
  agentId?: string;
  access: DynamicWorkflowNodeAccess;
  effectiveTools: string[];
  effectiveMcpServers: string[];
  allowedMcpTools: string[];
  allowedCommands: string[];
  allowBash: boolean;
  allowNetwork: boolean;
  mechanism: PolicyEnforcementMechanism;
  workspaceRoot: string;
}): string {
  const canonical = {
    nodeId: input.nodeId,
    agentId: input.agentId ?? null,
    access: input.access,
    effectiveTools: [...input.effectiveTools].sort(),
    effectiveMcpServers: [...input.effectiveMcpServers].sort(),
    allowedMcpTools: [...input.allowedMcpTools].sort(),
    allowedCommands: [...input.allowedCommands].sort(),
    allowBash: input.allowBash,
    allowNetwork: input.allowNetwork,
    mechanism: input.mechanism,
    workspaceRoot: input.workspaceRoot,
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical))
    .digest('hex');
}

/**
 * Calcula a `WorkflowNodeExecutionPolicy` EFETIVA de um node (8.3).
 *
 * Passos:
 * 1. defaults deny-by-default (access read-only; allowBash/Network false; listas vazias);
 * 2. strip INCONDICIONAL das rotas laterais da config RESOLVIDA e dos grants do node
 *    (mesmo que o manifest peca - AC-20), ANTES da intersecao;
 * 3. `effectiveTools = intersection(configResolvida.allowedTools, node.allowedTools)`,
 *    sempre tirando as guard-gated do conjunto auto-aprovado (elas existem na
 *    disponibilidade mas sao roteadas ao canUseTool pelo adapter S08);
 * 4. MCP em 2 niveis: `effectiveMcpServers = intersection(IDs das CHAVES de
 *    configResolvida.mcpServers, node.allowedMcpServers)`; `allowedMcpTools`
 *    ausente/vazio = todas as tools dos servidores concedidos;
 * 5. allowBash so se o node pediu E o runtime suporta allowlist (mechanism =
 *    canUseTool); demais mecanismos forcam allowBash=false (8.7: codex/local/external
 *    nao tem allowlist de comando confiavel);
 * 6. `policyHash` incluindo o mecanismo.
 *
 * O parametro `mechanism` vem do preflight (8.7.1): o runner ja decidiu qual
 * garantia o runtime do agente cumpre. A policy nao re-deriva o mecanismo; ela
 * o INCORPORA no hash e ajusta allowBash conforme ele.
 */
export function deriveNodeExecutionPolicy(
  resolved: ResolvedAgentPolicyConfig,
  grants: NodePolicyGrants,
  workspace: PolicyWorkspace,
  mechanism: PolicyEnforcementMechanism,
): WorkflowNodeExecutionPolicy {
  const access: DynamicWorkflowNodeAccess = grants.access ?? 'read-only';

  // (2) strip rotas laterais ANTES de qualquer intersecao, dos dois lados.
  const resolvedTools = resolved.allowedTools.filter((t) => !isSideRouteTool(t));
  const nodeAllowedTools = (grants.allowedTools ?? []).filter(
    (t) => !isSideRouteTool(t),
  );

  // (3) intersecao tool: disponibilidade do node ∩ config resolvida.
  const intersectedTools = orderedIntersection(resolvedTools, nodeAllowedTools);

  // effectiveTools (snapshot do que o node pode usar). As guard-gated continuam
  // aqui como DISPONIVEIS; e o adapter S08 que decide quais vao para o
  // allowedTools auto-aprovado do SDK e quais sao roteadas ao canUseTool.
  const effectiveTools = intersectedTools;

  // (4) MCP nivel servidor: intersecao por ID de chave.
  const resolvedMcpIds = extractMcpServerIds(resolved.mcpServers).filter(
    (id) => !isSideRouteTool(`mcp__${id}__x`),
  );
  const nodeMcpServers = grants.allowedMcpServers ?? [];
  const effectiveMcpServers = orderedIntersection(
    resolvedMcpIds,
    nodeMcpServers,
  );

  // allowedMcpTools: refinamento opcional por tool. Mantido como veio do node
  // (vazio/ausente = todas as tools dos servidores concedidos, 8.3); filtrado
  // para so referenciar servidores efetivamente concedidos.
  const rawMcpTools = grants.allowedMcpTools ?? [];
  const allowedMcpTools = rawMcpTools.filter((toolName) => {
    if (isSideRouteTool(toolName)) return false;
    // formato mcp__<server>__<tool>: so mantem se o server esta concedido.
    const match = /^mcp__([^_]+(?:_[^_]+)*)__/.exec(toolName);
    if (!match) return false;
    return effectiveMcpServers.includes(match[1]);
  });

  // (5) allowBash: so quando o node pediu E o mecanismo e canUseTool. Em
  // codex (shell intrinseco) e local/external (sem hook), allowBash e negado
  // como controle de comando (8.7); a protecao desses runtimes vem de
  // sandbox/dispatcher, nao de allowlist.
  const wantsBash = grants.allowBash === true && access === 'workspace-write';
  const allowBash = wantsBash && mechanism === 'canUseTool';

  // allowedCommands so faz sentido com allowBash via canUseTool; zera caso contrario.
  const allowedCommands = allowBash ? grants.allowedCommands ?? [] : [];

  const allowNetwork = grants.allowNetwork === true;

  // deniedTools: snapshot DECLARATIVO do que e REALMENTE negado para este node
  // (auditoria/AC-20). Rotas laterais (Task/Agent) sao SEMPRE negadas. As
  // guard-gated (Bash/Write/Edit) so entram aqui quando NAO fazem parte do que o
  // node pode usar:
  //  - read-only: nega Write/Edit/Bash (o canUseTool composto as recusa);
  //  - writer: Write/Edit (e Bash quando allowBash) SAO permitidas (via path guard /
  //    allowlist no canUseTool), entao NAO sao "denied". Lista-las em ambos os lados
  //    (effectiveTools E deniedTools) produzia um snapshot CONTRADITORIO (SM-7): a
  //    mesma tool aparecia como disponivel e negada ao mesmo tempo. Agora deniedTools
  //    reflete so o que o node NAO pode usar de fato.
  // O enforcement real continua sendo do adapter/canUseTool composto; isto e o
  // registro declarativo (policy_snapshot_json, 12.1).
  const guardGatedDenied = GUARD_GATED_TOOL_NAMES.filter((tool) => {
    if (access === 'read-only') return true; // read-only nega todas as guard-gated.
    // Writer: Write/Edit sempre permitidas (path guard); Bash so se allowBash.
    if (tool === 'Bash') return !allowBash;
    return false;
  });
  const deniedTools = [...guardGatedDenied, 'Task', 'Agent'];

  const policyHash = computePolicyHash({
    nodeId: grants.nodeId,
    agentId: grants.agentId,
    access,
    effectiveTools,
    effectiveMcpServers,
    allowedMcpTools,
    allowedCommands,
    allowBash,
    allowNetwork,
    mechanism,
    workspaceRoot: workspace.workspaceRoot,
  });

  return {
    runId: workspace.runId,
    nodeId: grants.nodeId,
    agentId: grants.agentId,
    workspaceRoot: workspace.workspaceRoot,
    cwd: workspace.cwd,
    access,
    allowedTools: nodeAllowedTools,
    deniedTools,
    allowedMcpServers: nodeMcpServers,
    allowedMcpTools,
    allowedCommands,
    effectiveTools,
    effectiveMcpServers,
    policyHash,
    allowBash,
    allowNetwork,
    timeoutMs: grants.timeoutMs ?? WORKFLOW_POLICY_DEFAULTS.timeoutMs,
    idleTimeoutMs: grants.idleTimeoutMs ?? WORKFLOW_POLICY_DEFAULTS.idleTimeoutMs,
    costCeilingUsd: grants.costCeilingUsd ?? WORKFLOW_POLICY_DEFAULTS.costCeilingUsd,
  };
}

/**
 * Hash dos GRANTS ESTATICOS do manifest (12.1: `dynamic_workflow_nodes.policy_hash`).
 * Diferente do policyHash EFETIVO por attempt (8.3): este so cobre o que o
 * manifest declarou, sem config resolvida nem mecanismo. Usado na criacao da
 * definition (S09) para detectar drift do manifest entre versoes.
 */
export function computeNodeGrantsHash(grants: NodePolicyGrants): string {
  const canonical = {
    nodeId: grants.nodeId,
    agentId: grants.agentId ?? null,
    access: grants.access ?? 'read-only',
    allowedTools: [...(grants.allowedTools ?? [])].sort(),
    allowedMcpServers: [...(grants.allowedMcpServers ?? [])].sort(),
    allowedMcpTools: [...(grants.allowedMcpTools ?? [])].sort(),
    allowedCommands: [...(grants.allowedCommands ?? [])].sort(),
    allowBash: grants.allowBash === true,
    allowNetwork: grants.allowNetwork === true,
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical))
    .digest('hex');
}
