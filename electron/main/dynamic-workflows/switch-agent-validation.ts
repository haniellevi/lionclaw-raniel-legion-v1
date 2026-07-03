/**
 * dynamic-workflows/switch-agent-validation.ts (SPEC-010 SM-21 / S17 14.1.1)
 *
 * Logica COMPARTILHADA da validacao ASYNC do switch-agent (catalogo + preflight 8.7
 * + ampliacao de permissao efetiva) + a persistencia da nova definition version
 * (cadeia 22.7). Existe para que DOIS caminhos chamem a MESMA implementacao:
 *
 *  - a UI humana (`ipc/dynamic-workflow.ts:handleSwitchAgentIntervention`);
 *  - o MAESTRO / orquestrador via chat (`workflow-control-core.ts`), que antes do
 *    SM-21 nao conseguia trocar agente (o runner.intervene chamava runner.switchAgent
 *    SEM o validador injetado, recusando com "switch-agent indisponivel").
 *
 * A superficie sincrona do runner (`validateSwitchAgent`) exige resolver a parte
 * ASYNC (resolver de agente, preflight) ANTES e passar um veredito ja pronto. Este
 * modulo encapsula esse "apura async -> chama runner com veredito sincrono" para os
 * dois callers, eliminando a duplicacao.
 *
 * Containment/ABI: vive no dominio dynamic-workflow. Importa apenas modulos do
 * proprio dominio (workflow-preflight/workflow-policy/types) e o
 * `agent-config-resolver` (NAO e a zona protegida agent-runtime/; o IPC do dominio
 * ja o consome). A persistencia (db.ts) entra por INJECAO (`PersistSwitchedDefinition`),
 * de modo que os testes rodem ABI-safe sem tocar SQLite. O `resolveAgent` tambem e
 * injetavel: os testes passam um fake e nunca tocam o resolver real.
 *
 * specRefs: 10.4, 14.1.1, 22.7; SM-21.
 */

import type {
  DynamicWorkflowDefinition,
  DynamicWorkflowDefinitionCreateInput,
  DynamicWorkflowManifest,
  DynamicWorkflowManifestNode,
} from './types';
import type { SwitchAgentValidation } from './workflow-runner';
import {
  preflightNode,
  type WorkflowNodeRuntime,
} from './workflow-preflight';
import {
  deriveNodeExecutionPolicy,
  type NodePolicyGrants,
  type PolicyEnforcementMechanism,
  type ResolvedAgentPolicyConfig,
} from './workflow-policy';

/**
 * Subset do AgentQueryConfig que a validacao do switch-agent consome - exatamente o
 * shape que `deriveNodeExecutionPolicy` espera (allowedTools + mcpServers + runtime).
 * Tipado como `ResolvedAgentPolicyConfig` para alinhar com o resolver real sem casts.
 */
export type SwitchAgentResolvedAgent = ResolvedAgentPolicyConfig;

/**
 * Assinatura da persistencia do switch-agent EXATAMENTE como o runner a chama
 * (`{ prevDefinition, nodeId, newAgentId }` -> `{ newDefinitionId }`). E o tipo do
 * `s17Override.persistSwitchedDefinition` que tanto o IPC quanto o control-core
 * passam ao `runner.switchAgent`.
 */
export type PersistSwitchedDefinition = (input: {
  prevDefinition: DynamicWorkflowDefinition;
  nodeId: string;
  newAgentId: string;
}) => { newDefinitionId: string };

/** CRUD de definition que a persistencia do switch-agent precisa (injetavel). */
export interface SwitchAgentPersistCrud {
  createDefinition: (input: DynamicWorkflowDefinitionCreateInput) => unknown;
  updateDefinition: (id: string, patch: { supersedesDefinitionId: string }) => unknown;
  /** Gera o id da nova definition version (default: ts+rand; teste injeta estavel). */
  generateDefinitionId?: () => string;
}

/** Deps injetaveis (default ligado pelos callers; testes injetam fakes). */
export interface SwitchAgentValidationDeps {
  /** Resolve a config efetiva de um agente (default: resolveAgentQueryConfig real). */
  resolveAgent: (agentId: string) => Promise<SwitchAgentResolvedAgent>;
  /** Ids dos agentes ATIVOS do catalogo (risco 10). */
  loadActiveAgentIds: () => string[];
}

/** Mapeia o runtime (8.7) para o mecanismo de enforcement do policyHash. */
export function runtimeMechanism(runtime: string): PolicyEnforcementMechanism {
  // codex e kimi sao CLI-owned: enforcement pela propria sandbox/CLI, NAO pelo
  // canUseTool do Lion nem pelo dispatcher do motor (mesmo mecanismo do codex).
  if (runtime === 'codex' || runtime === 'kimi') return 'codex-sandbox';
  if (runtime === 'cloud' || runtime === 'zai' || runtime === 'minimax-tp') {
    return 'canUseTool';
  }
  // local/external/google-genai: dispatcher do motor (8.7.3).
  return 'motor-dispatcher';
}

/** Grants estaticos do node do manifest (6.3) com o agente trocado. */
export function grantsFromManifestNode(
  node: DynamicWorkflowManifestNode,
  agentId: string,
): NodePolicyGrants {
  return {
    nodeId: node.id,
    agentId,
    access: node.access,
    allowedTools: node.allowedTools,
    allowedMcpServers: node.allowedMcpServers,
    allowedMcpTools: node.allowedMcpTools,
    allowedCommands: node.allowedCommands,
    allowBash: node.allowBash,
    allowNetwork: node.allowNetwork,
    timeoutMs: node.timeoutMs,
    costCeilingUsd: node.costCeilingUsd,
  };
}

/**
 * Compara a permissao EFETIVA do node sob o agente NOVO contra o ATUAL (14.1.1:
 * ampliar permissao efetiva exige gate humano). Amplia se o conjunto efetivo de
 * tools/MCP do novo NAO e subconjunto do atual, ou se passa a permitir Bash/
 * network/escrita que antes nao permitia.
 */
export async function switchAgentExpandsPermission(
  node: DynamicWorkflowManifestNode,
  currentAgentId: string,
  newAgentId: string,
  resolveAgent: SwitchAgentValidationDeps['resolveAgent'],
): Promise<{ expands: boolean; newRuntime: string }> {
  const [cur, next] = await Promise.all([
    resolveAgent(currentAgentId),
    resolveAgent(newAgentId),
  ]);
  const workspace = { runId: 'preflight', workspaceRoot: '/preflight', cwd: '/preflight' };
  const curPolicy = deriveNodeExecutionPolicy(
    cur,
    grantsFromManifestNode(node, currentAgentId),
    workspace,
    runtimeMechanism(cur.runtime),
  );
  const nextPolicy = deriveNodeExecutionPolicy(
    next,
    grantsFromManifestNode(node, newAgentId),
    workspace,
    runtimeMechanism(next.runtime),
  );

  const curTools = new Set(curPolicy.effectiveTools);
  const curMcp = new Set(curPolicy.effectiveMcpServers);
  const toolsExpand = nextPolicy.effectiveTools.some((t) => !curTools.has(t));
  const mcpExpand = nextPolicy.effectiveMcpServers.some((m) => !curMcp.has(m));
  const bashExpand = nextPolicy.allowBash && !curPolicy.allowBash;
  const netExpand = nextPolicy.allowNetwork && !curPolicy.allowNetwork;
  const writeExpand =
    nextPolicy.access === 'workspace-write' && curPolicy.access !== 'workspace-write';

  return {
    expands: toolsExpand || mcpExpand || bashExpand || netExpand || writeExpand,
    newRuntime: next.runtime,
  };
}

/**
 * Apura o veredito ASYNC do switch-agent (catalogo + preflight 8.7 + ampliacao de
 * permissao efetiva) para UM node de UM manifest. Espelha 1:1 o que o handler do
 * IPC fazia inline, agora compartilhado com o control-core (Maestro/orquestrador).
 *
 * NUNCA lanca: erro ao resolver/validar o agente novo vira `preflightOk:false` com
 * o motivo REAL no `reason` (o runner devolve a falha como erro claro, nunca
 * silencio).
 */
export async function resolveSwitchAgentVerdict(
  node: DynamicWorkflowManifestNode,
  newAgentId: string,
  deps: SwitchAgentValidationDeps,
): Promise<SwitchAgentValidation> {
  // Catalogo (risco 10): agente novo precisa existir e estar ativo.
  const exists = deps.loadActiveAgentIds().includes(newAgentId);
  if (!exists) {
    return {
      exists: false,
      preflightOk: false,
      expandsPermission: false,
      reason: `agente ${newAgentId} nao existe no catalogo (ou esta inativo)`,
    };
  }

  // Preflight 8.7 + ampliacao de permissao efetiva.
  try {
    const { expands, newRuntime } = await switchAgentExpandsPermission(
      node,
      node.agentId ?? '',
      newAgentId,
      deps.resolveAgent,
    );
    const pf = preflightNode({
      grants: grantsFromManifestNode(node, newAgentId),
      runtime: newRuntime as WorkflowNodeRuntime,
      grantsUserQuestion: (node.allowedMcpServers ?? []).includes('lionclaw-user-question'),
      role: 'node',
    });
    return {
      exists: true,
      preflightOk: pf.ok,
      expandsPermission: expands,
      ...(pf.ok ? {} : { reason: pf.message }),
    };
  } catch (err) {
    return {
      exists: true,
      preflightOk: false,
      expandsPermission: false,
      reason: `falha ao resolver/validar o agente novo: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Constroi a funcao de persistencia da nova definition version do switch-agent
 * (cadeia parent/supersedes 22.7) com a CRUD injetada. Espelha o
 * `persistSwitchedDefinitionReal` do IPC, agora COMPARTILHADO: o manifest da nova
 * versao = o anterior com o agentId do node trocado; o resto do pacote (workflow.js/
 * schemas) e herdado. A anterior recebe `supersedes = nova`.
 */
export function makePersistSwitchedDefinition(
  crud: SwitchAgentPersistCrud,
): PersistSwitchedDefinition {
  const genId =
    crud.generateDefinitionId ??
    (() => `dwfd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`);
  return ({ prevDefinition, nodeId, newAgentId }) => {
    let manifest: DynamicWorkflowManifest;
    try {
      manifest = JSON.parse(prevDefinition.manifestJson) as DynamicWorkflowManifest;
    } catch {
      manifest = JSON.parse(prevDefinition.manifestJson || '{}') as DynamicWorkflowManifest;
    }
    const nextManifest: DynamicWorkflowManifest = {
      ...manifest,
      nodes: (manifest.nodes ?? []).map((n) =>
        n.id === nodeId ? { ...n, agentId: newAgentId } : n,
      ),
    };

    const newDefinitionId = genId();
    const newDefInput: DynamicWorkflowDefinitionCreateInput = {
      id: newDefinitionId,
      name: prevDefinition.name,
      definitionVersion: prevDefinition.definitionVersion + 1,
      // Cadeia de auditoria (22.7): a nova aponta para a anterior como pai.
      parentDefinitionId: prevDefinition.id,
      supersedesDefinitionId: null,
      sourceType: prevDefinition.sourceType,
      projectPath: prevDefinition.projectPath,
      specPath: prevDefinition.specPath,
      specSha256: prevDefinition.specSha256,
      workflowJsPath: prevDefinition.workflowJsPath,
      manifestPath: prevDefinition.manifestPath,
      // Manifest NOVO: so o agentId do node trocado muda (o resto e identico).
      manifestJson: JSON.stringify(nextManifest),
      manifestHash: prevDefinition.manifestHash,
      contextBundlePath: prevDefinition.contextBundlePath,
      builderAgentId: prevDefinition.builderAgentId,
      builderModel: prevDefinition.builderModel,
      status: prevDefinition.status,
    };
    crud.createDefinition(newDefInput);
    // A anterior recebe supersedes = nova (22.7): sem isso a troca some da cadeia.
    crud.updateDefinition(prevDefinition.id, { supersedesDefinitionId: newDefinitionId });
    return { newDefinitionId };
  };
}

/** Reexporta o tipo do runner para os callers tiparem o argumento s17Override. */
export type { SwitchAgentValidation };
export type { NodePolicyGrants, PolicyEnforcementMechanism };
