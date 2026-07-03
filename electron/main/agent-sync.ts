// Motor de sincronizacao de subagents com o orquestrador.
//
// Implementa a Feature 2 (SPEC-AGENTS-FILTERS-SYNC.md). Dado o estado atual
// do orquestrador (resolvido via `resolveOrchestratorSelection`), reescreve
// o `runtime`, `model` e os 3 configs (`localConfig`, `externalConfig`,
// `codexConfig`) de cada agent alvo conforme a tabela 2.3.
//
// Invariants respeitados:
//   - I1: sync inicial one-shot dos seeds (caller decide via `req.agentIds`).
//   - I3: botao manual e a unica outra via apos onboarding (caller decide).
//   - 2.4 (regra unica): NUNCA zera `allowedTools`, `mcpServers` ou `skills`
//     no patch base. Esses 3 campos so sao tocados pelo restore-from-seed
//     condicional ou pelo helper "target=local com allowedTools vazio".
//   - 2.F: bloqueio quando ha pipeline em planning/reviewing/running/paused,
//     project locks ou enrich session ativa.
//
// O caller injeta `getHarnessEngine` (mesmo padrao usado em ipc-handlers.ts
// para acessar o singleton `HarnessEngine`).

import {
  getAllAgents,
  getAgent,
  getSetting,
  listHarnessProjects,
  updateAgent,
  type AgentUpdatePatch,
} from './db';
import {
  resolveOrchestratorSelection,
  type OrchestratorSelection,
} from './orchestrator-selection';
import { getSeedAgentById } from './seed-agents';
import { isProjectLocked } from './pipeline-shared/lock';
import { createLogger } from './logger';
import type { HarnessEngine } from './harness-engine';
import type {
  AgentConfig,
  AgentSyncBlockedResponse,
  AgentSyncPatchSnapshot,
  AgentSyncResult,
  AgentSyncSuccessResponse,
  HarnessProject,
  HarnessProjectStatus,
  OrchestratorSelectionSnapshot,
  SyncAgentsToOrchestratorRequest,
  SyncAgentsToOrchestratorResponse,
} from '../../src/types';

const logger = createLogger('agent-sync');

/**
 * Lancado quando a combinacao runtime/provider do orquestrador resolvido nao
 * casa com nenhum dos 8 mapeamentos canonicos da tabela 2.3.
 */
export class InvalidOrchestratorMappingError extends Error {
  public readonly runtime: string;
  public readonly provider: string;

  constructor(runtime: string, provider: string) {
    super(
      `Unsupported orchestrator runtime/provider combination: ${runtime}/${provider}`,
    );
    this.name = 'InvalidOrchestratorMappingError';
    this.runtime = runtime;
    this.provider = provider;
  }
}

/**
 * Subset de tools default quando o agent alvo passa a usar runtime `local`
 * e estava com `allowedTools=[]`. Mantido em sincronia com a constante
 * homonima em `src/components/agents/AgentFormModal.tsx`.
 */
export const LOCAL_ALLOWED_TOOLS: readonly string[] = [
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'Bash',
  'WebSearch',
  'WebFetch',
] as const;

/**
 * Status persistidos que indicam pipeline em execucao (Decisao-2.F). Cobre
 * `planning` e `reviewing` para fechar a janela de race condition durante
 * planner / sprint validator.
 */
const BLOCKING_STATUSES: ReadonlyArray<HarnessProjectStatus> = [
  'planning',
  'reviewing',
  'running',
  'paused',
];

interface SyncAgentsToOrchestratorDeps {
  getHarnessEngine: () => HarnessEngine | null;
}

// ---- Helpers internos ----

function toOrchestratorSnapshot(
  sel: OrchestratorSelection,
): OrchestratorSelectionSnapshot {
  // Strip explicito de `apiKey` (secret resolvido do vault) e demais campos
  // main-only (`vertexLocation`, `vertexProjectId`, `vertexAuthMode`, `source`).
  const snapshot: OrchestratorSelectionSnapshot = {
    runtime: sel.runtime,
    provider: sel.provider,
    model: sel.model,
  };
  if (sel.baseUrl !== undefined) {
    snapshot.baseUrl = sel.baseUrl;
  }
  return snapshot;
}

/**
 * Projeta um `AgentUpdatePatch` (ou `AgentConfig`) no DTO publico
 * `AgentSyncPatchSnapshot`. Converte `null` (semantica main-only de "limpar
 * coluna") em `undefined`.
 */
function toSnapshot(
  source: AgentUpdatePatch | AgentConfig,
): AgentSyncPatchSnapshot {
  const snapshot: AgentSyncPatchSnapshot = {
    runtime: (source.runtime ?? 'cloud') as AgentConfig['runtime'],
    model: source.model ?? '',
  };
  if (source.localConfig !== undefined && source.localConfig !== null) {
    snapshot.localConfig = source.localConfig;
  }
  if (source.externalConfig !== undefined && source.externalConfig !== null) {
    snapshot.externalConfig = source.externalConfig;
  }
  if (source.codexConfig !== undefined && source.codexConfig !== null) {
    snapshot.codexConfig = source.codexConfig;
  }
  if (source.localMode !== undefined) {
    snapshot.localMode = source.localMode;
  }
  if (source.allowedTools !== undefined) {
    snapshot.allowedTools = source.allowedTools;
  }
  if (source.mcpServers !== undefined) {
    snapshot.mcpServers = source.mcpServers;
  }
  if (source.skills !== undefined) {
    snapshot.skills = source.skills;
  }
  return snapshot;
}

/**
 * Tabela 2.3 da SPEC: mapeia (runtime, provider) do orquestrador para o patch
 * base que sera aplicado a cada agent. NAO toca em `allowedTools/mcpServers/
 * skills` (regra unica 2.4).
 *
 * Throws `InvalidOrchestratorMappingError` quando a combinacao nao e suportada.
 */
export function mapOrchestratorToAgentPatch(
  sel: OrchestratorSelection,
): AgentUpdatePatch {
  const key = `${sel.runtime}|${sel.provider}`;

  switch (key) {
    case 'claude-sdk|anthropic':
      return {
        runtime: 'cloud',
        model: sel.model,
        localConfig: null,
        externalConfig: null,
        codexConfig: null,
      };

    case 'codex-sdk|codex':
      return {
        runtime: 'codex',
        model: sel.model,
        localConfig: null,
        externalConfig: null,
        codexConfig: {
          model: sel.model,
          sandbox: 'workspace-write',
          reasoningEffort: 'medium',
        },
      };

    case 'lion-sdk|ollama':
      return {
        runtime: 'local',
        model: sel.model,
        localConfig: {
          provider: 'ollama',
          baseUrl: getSetting('orchestrator_ollama_base_url') || '',
          model: sel.model,
        },
        localMode: 'smart',
        externalConfig: null,
        codexConfig: null,
      };

    case 'lion-sdk|lmstudio':
      return {
        runtime: 'local',
        model: sel.model,
        localConfig: {
          provider: 'lmstudio',
          baseUrl: getSetting('orchestrator_lmstudio_base_url') || '',
          model: sel.model,
        },
        localMode: 'smart',
        externalConfig: null,
        codexConfig: null,
      };

    case 'lion-sdk|openai-compatible':
      return {
        runtime: 'external',
        model: sel.model,
        externalConfig: {
          provider: 'openai-compatible',
          protocol: 'openai-compatible',
          model: sel.model,
          baseUrl: getSetting('orchestrator_openai_compat_base_url') || '',
          apiKeyRef: getSetting('orchestrator_openai_compat_api_key_ref') || '',
        },
        localConfig: null,
        codexConfig: null,
      };

    case 'lion-sdk|vertex-ai':
      return {
        runtime: 'external',
        model: sel.model,
        externalConfig: {
          provider: 'gemini-agent-platform',
          protocol: 'google-genai',
          model: sel.model,
          apiKeyRef: getSetting('orchestrator_vertex_api_key_ref') || '',
        },
        localConfig: null,
        codexConfig: null,
      };

    case 'claude-compat-sdk|zai':
      return {
        runtime: 'zai',
        model: sel.model,
        localConfig: null,
        externalConfig: null,
        codexConfig: null,
      };

    case 'claude-compat-sdk|minimax':
      return {
        runtime: 'minimax-tp',
        model: sel.model,
        localConfig: null,
        externalConfig: null,
        codexConfig: null,
      };

    // SPEC-011 §4.3: the orchestrator->agent bridge. Orchestrator runtime
    // 'kimi-sdk' maps to agent runtime 'kimi'. The lynchpin: without this case
    // the default throws InvalidOrchestratorMappingError when syncing agents to
    // a Kimi orchestrator.
    case 'kimi-sdk|kimi':
      return {
        runtime: 'kimi',
        model: sel.model,
        localConfig: null,
        externalConfig: null,
        codexConfig: null,
      };

    default:
      throw new InvalidOrchestratorMappingError(sel.runtime, sel.provider);
  }
}

// ---- Comparacao de patches (diff) ----

function stableStringify(value: unknown): string {
  // JSON.stringify e suficiente: os 3 configs tem schemas estaveis e os
  // arrays (allowedTools/mcpServers/skills) sao ordenados pelo caller.
  return JSON.stringify(value ?? null);
}

interface DiffInput {
  patch: AgentUpdatePatch;
  agent: AgentConfig;
  touchedExtras: ReadonlyArray<'allowedTools' | 'mcpServers' | 'skills'>;
}

function diffAgentVsPatch({ patch, agent, touchedExtras }: DiffInput): boolean {
  if (patch.runtime !== undefined && patch.runtime !== agent.runtime) {
    return true;
  }
  if (patch.model !== undefined && patch.model !== agent.model) {
    return true;
  }
  if (patch.localMode !== undefined && patch.localMode !== agent.localMode) {
    return true;
  }
  if (patch.localConfig !== undefined) {
    const patchValue = patch.localConfig === null ? undefined : patch.localConfig;
    if (stableStringify(patchValue) !== stableStringify(agent.localConfig)) {
      return true;
    }
  }
  if (patch.externalConfig !== undefined) {
    const patchValue =
      patch.externalConfig === null ? undefined : patch.externalConfig;
    if (stableStringify(patchValue) !== stableStringify(agent.externalConfig)) {
      return true;
    }
  }
  if (patch.codexConfig !== undefined) {
    const patchValue =
      patch.codexConfig === null ? undefined : patch.codexConfig;
    if (stableStringify(patchValue) !== stableStringify(agent.codexConfig)) {
      return true;
    }
  }
  for (const field of touchedExtras) {
    if (stableStringify(patch[field]) !== stableStringify(agent[field])) {
      return true;
    }
  }
  return false;
}

// ---- Funcao principal ----

/**
 * Aplica a tabela 2.3 + regras de restore-from-seed (2.4) sobre cada agent
 * alvo. Retorna uma resposta discriminada: `blocked: true` quando ha pipeline
 * ativa / lock / enrich, ou `blocked: false` com o diff por agent.
 *
 * Falha do `updateAgent` em um agente NAO interrompe os demais (Decisao-2.E).
 */
export async function syncAgentsToOrchestrator(
  req: SyncAgentsToOrchestratorRequest,
  deps: SyncAgentsToOrchestratorDeps,
): Promise<SyncAgentsToOrchestratorResponse> {
  logger.info(
    {
      mode: req.mode ?? 'unspecified',
      dryRun: req.dryRun === true,
      targetsRequested: req.agentIds?.length ?? 'all',
    },
    'syncAgentsToOrchestrator: starting',
  );

  // 1. Checagem de bloqueio (2.F).
  const allProjects: HarnessProject[] = listHarnessProjects();
  const projectsBlocking = allProjects.filter((p) =>
    BLOCKING_STATUSES.includes(p.status),
  );
  const lockedProjects = allProjects.filter((p) => isProjectLocked(p.id));

  const engine = deps.getHarnessEngine();
  const enrichActive = engine?.hasActiveEnrichSession() ?? false;

  if (
    projectsBlocking.length > 0 ||
    lockedProjects.length > 0 ||
    enrichActive
  ) {
    // Uniao sem duplicatas (Map por id preserva o primeiro objeto encontrado).
    const blockingById = new Map<
      string,
      { id: string; name: string; status: HarnessProjectStatus }
    >();
    for (const p of projectsBlocking) {
      blockingById.set(p.id, { id: p.id, name: p.name, status: p.status });
    }
    for (const p of lockedProjects) {
      if (!blockingById.has(p.id)) {
        blockingById.set(p.id, { id: p.id, name: p.name, status: p.status });
      }
    }

    let reason: AgentSyncBlockedResponse['reason'];
    if (projectsBlocking.length > 0) {
      reason = 'pipeline-running';
    } else if (lockedProjects.length > 0) {
      reason = 'project-locked';
    } else {
      reason = 'enrich-active';
    }

    const blocked: AgentSyncBlockedResponse = {
      blocked: true,
      reason,
      active: {
        projects: Array.from(blockingById.values()),
        enrich: enrichActive,
      },
    };

    logger.warn(
      {
        reason,
        projectsBlockingCount: projectsBlocking.length,
        lockedProjectsCount: lockedProjects.length,
        enrichActive,
      },
      'syncAgentsToOrchestrator: blocked',
    );
    return blocked;
  }

  // 2. Resolve o orquestrador atual. Surface 'main-chat' e literal por design.
  const selection = await resolveOrchestratorSelection({
    surface: 'main-chat',
  });

  // 3. Patch base canonico para a combinacao runtime/provider.
  const basePatch = mapOrchestratorToAgentPatch(selection);

  // 4. Resolve a lista de agents alvo. Contrato:
  //    - `agentIds` omitido (undefined) -> aplica a todos.
  //    - `agentIds` array vazio []      -> zero alvos (intencionalmente nada).
  //    - `agentIds` com ids            -> usa subset; ids invalidos sao filtrados silenciosamente.
  //    Fix P2: array vazio NUNCA cai em getAllAgents() — isso era um foot-gun que
  //    fazia `agentIds: []` significar "todos", contrariando a expectativa do caller.
  let targets: AgentConfig[];
  if (req.agentIds === undefined) {
    targets = getAllAgents();
  } else if (req.agentIds.length === 0) {
    logger.info(
      { mode: req.mode },
      'sync called with empty agentIds array — zero targets, returning empty result',
    );
    targets = [];
  } else {
    targets = req.agentIds
      .map((id) => getAgent(id))
      .filter((a): a is AgentConfig => a !== undefined);
  }

  const results: AgentSyncResult[] = [];

  // 5. Loop principal — independente por agent (Decisao-2.E).
  for (const agent of targets) {
    // Copia mutavel do patch base. NUNCA mutar `basePatch` (compartilhado).
    const patch: AgentUpdatePatch = { ...basePatch };
    const touchedExtras: Array<'allowedTools' | 'mcpServers' | 'skills'> = [];
    let restoredFromSeed: Array<'allowedTools' | 'mcpServers' | 'skills'> | undefined;
    let warning: string | undefined;

    // 5a. Restore from seed condicional (2.4). So restaura quando o agent
    //     ANTES estava em runtime que zera tools (`codex`/`local`) E o target
    //     consome tools (qualquer outro), e algum dos 3 campos esta vazio.
    const fromToolStrippingRuntime =
      agent.runtime === 'codex' || agent.runtime === 'local';
    const targetConsumesTools =
      basePatch.runtime !== 'codex' && basePatch.runtime !== 'local';
    const hasEmptyToolField =
      agent.allowedTools.length === 0 ||
      agent.mcpServers.length === 0 ||
      agent.skills.length === 0;

    if (fromToolStrippingRuntime && targetConsumesTools && hasEmptyToolField) {
      const seed = getSeedAgentById(agent.id);
      if (seed) {
        const restored: Array<'allowedTools' | 'mcpServers' | 'skills'> = [];
        if (agent.allowedTools.length === 0 && seed.allowedTools.length > 0) {
          patch.allowedTools = seed.allowedTools;
          touchedExtras.push('allowedTools');
          restored.push('allowedTools');
        }
        if (agent.mcpServers.length === 0 && seed.mcpServers.length > 0) {
          patch.mcpServers = seed.mcpServers;
          touchedExtras.push('mcpServers');
          restored.push('mcpServers');
        }
        if (agent.skills.length === 0 && seed.skills.length > 0) {
          patch.skills = seed.skills;
          touchedExtras.push('skills');
          restored.push('skills');
        }
        if (restored.length > 0) {
          restoredFromSeed = restored;
        }
      } else {
        warning =
          'Agente custom sem allowedTools/mcpServers/skills. Ajuste manualmente.';
      }
    }

    // 5b. Target=local com allowedTools vazio: preenche com LOCAL_ALLOWED_TOOLS.
    if (
      basePatch.runtime === 'local' &&
      agent.runtime !== 'local' &&
      agent.allowedTools.length === 0
    ) {
      patch.allowedTools = [...LOCAL_ALLOWED_TOOLS];
      if (!touchedExtras.includes('allowedTools')) {
        touchedExtras.push('allowedTools');
      }
    }

    // 5c. Warning de MCP cloud em runtime local/external (Decisao-2.C).
    // Fix P3: tools com prefixo `mcp__claude_ai_*` vivem em `agent.allowedTools`,
    // NAO em `agent.mcpServers` (conferido em agent-config-resolver.ts:83 que
    // filtra `agent.allowedTools.filter(t => t.startsWith('mcp__claude_ai_'))`).
    // `mcpServers` armazena NOMES de servers MCP locais (ex: 'memory-search'),
    // nao identificadores de tools com prefixo. Checagem corrigida.
    if (
      (basePatch.runtime === 'local' || basePatch.runtime === 'external') &&
      agent.allowedTools.some((t) => t.startsWith('mcp__claude_ai_'))
    ) {
      const mcpWarning = `Tools MCP cloud-only (mcp__claude_ai_*) detectadas em runtime ${basePatch.runtime} — podem nao funcionar`;
      warning = warning ? `${warning}; ${mcpWarning}` : mcpWarning;
    }

    // 5d. Diff: o patch realmente muda algo?
    const changed = diffAgentVsPatch({ patch, agent, touchedExtras });

    let error: string | undefined;
    if (req.dryRun !== true && changed) {
      try {
        updateAgent(agent.id, patch);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        logger.error(
          { agentId: agent.id, err: error },
          'syncAgentsToOrchestrator: updateAgent failed for agent',
        );
      }
    }

    const result: AgentSyncResult = {
      agentId: agent.id,
      before: toSnapshot(agent),
      after: toSnapshot(patch),
      changed,
    };
    if (restoredFromSeed) result.restoredFromSeed = restoredFromSeed;
    if (warning) result.warning = warning;
    if (error) result.error = error;
    results.push(result);
  }

  // 6. Summary agregado.
  const summary = {
    updated: results.filter((r) => r.changed && !r.error).length,
    skipped: results.filter((r) => !r.changed).length,
    failed: results.filter((r) => r.error !== undefined).length,
  };

  const response: AgentSyncSuccessResponse = {
    blocked: false,
    orchestrator: toOrchestratorSnapshot(selection),
    results,
    summary,
  };

  logger.info(
    {
      mode: req.mode ?? 'unspecified',
      dryRun: req.dryRun === true,
      orchestrator: {
        runtime: selection.runtime,
        provider: selection.provider,
        model: selection.model,
      },
      summary,
      targets: targets.length,
    },
    'syncAgentsToOrchestrator: done',
  );

  return response;
}
