/**
 * dynamic-workflows/types.ts
 *
 * Tipos do dominio Dynamic Workflow Pipe no main process (SPEC-010).
 *
 * Records compartilhados main/renderer: a FONTE e src/types/dynamic-workflow.ts
 * (direcao de import da casa: main importa de src/types, nunca o contrario).
 * Re-export para os consumidores do main (db.ts, runner, host API, IPC).
 *
 * Alem dos re-exports, este arquivo define os tipos INTERNOS do main:
 * inputs de CRUD (create/insert/upsert/patch) e shapes de agregacao de custo.
 * Contrato anti-coluna-orfa (R3-F2 do plano): o input do create de
 * `dynamic_workflow_nodes` expoe TODAS as colunas de 12.1 - em particular
 * produces/consumes (OBRIGATORIOS no manifest 6.3), gate_config, retry_policy
 * e risk_level (metadata opcional/nullable). Quem MAPEIA manifest -> input e o
 * workflow-create (S09).
 *
 * Nao importa nada de db.ts/electron (ABI trap dos testes): arquivo de tipos puro.
 */

import type {
  DynamicWorkflowNodeStatus,
  DynamicWorkflowRunStatus,
  DynamicWorkflowGateMode,
  DynamicWorkflowGateDecisionValue,
  DynamicWorkflowMessageSource,
  DynamicWorkflowNodeAccess,
  DynamicWorkflowNodeIsolation,
  DynamicWorkflowNodeType,
  DynamicWorkflowWorkspaceMode,
  DynamicWorkflowCloserStatus,
  DynamicWorkflowRetryPolicy,
  DynamicWorkflowSprintStatus,
  DynamicWorkflowSprintMergeStatus,
  PlannedSprint,
} from '../../../src/types/dynamic-workflow';

export type {
  DynamicWorkflowNodeStatus,
  DynamicWorkflowRunStatus,
  DynamicWorkflowFailureClass,
  DynamicWorkflowGateMode,
  DynamicWorkflowGateDecisionValue,
  DynamicWorkflowMessageSource,
  DynamicWorkflowInterventionSource,
  DynamicWorkflowNodeAccess,
  DynamicWorkflowNodeIsolation,
  DynamicWorkflowNodeType,
  DynamicWorkflowWorkspaceMode,
  DynamicWorkflowCloserStatus,
  DynamicWorkflowAutonomyMode,
  DynamicWorkflowPendingDecisionType,
  DynamicWorkflowManifest,
  DynamicWorkflowSprintPlanConfig,
  DynamicWorkflowManifestPhase,
  DynamicWorkflowManifestNode,
  DynamicWorkflowManifestGate,
  DynamicWorkflowContextBundle,
  DynamicWorkflowBaselineCommand,
  DynamicWorkflowBaselineResult,
  DynamicWorkflowGateTemplate,
  DynamicWorkflowAgentSummary,
  WorkflowNodeExecutionPolicy,
  DynamicWorkflowRetryPolicy,
  DynamicWorkflowResumeOptions,
  DynamicWorkflowIntervention,
  DynamicWorkflowSnapshot,
  DynamicWorkflowValidationIssue,
  DynamicWorkflowValidationReport,
  DynamicWorkflowDefinition,
  DynamicWorkflowRun,
  DynamicWorkflowNode,
  DynamicWorkflowNodeRun,
  PlannedSprint,
  PlannedSprintFeature,
  DynamicWorkflowSprintPlan,
  DynamicWorkflowSprintStatus,
  DynamicWorkflowSprintMergeStatus,
  PlanValidationError,
  DynamicWorkflowEvent,
  DynamicWorkflowMessage,
  DynamicWorkflowArtifact,
  DynamicWorkflowGateDecision,
  DynamicWorkflowStreamChunkKind,
  DynamicWorkflowStreamChunk,
  DynamicWorkflowIpcError,
  DynamicWorkflowCreateFromSpecInput,
  DynamicWorkflowCreateFromWorkflowInput,
  DynamicWorkflowGenerateAndStartInput,
  DynamicWorkflowReplanRequest,
  DynamicWorkflowGateDecisionInput,
  DynamicWorkflowCreateResult,
  DynamicWorkflowOkResult,
  DynamicWorkflowValidateResult,
  DynamicWorkflowReplanResult,
  DynamicWorkflowSnapshotResult,
  DynamicWorkflowAPI,
} from '../../../src/types/dynamic-workflow';

export {
  DYNAMIC_WORKFLOW_NODE_STATUSES,
  DYNAMIC_WORKFLOW_RUN_STATUSES,
  DYNAMIC_WORKFLOW_SPRINT_STATUSES,
  DYNAMIC_WORKFLOW_SPRINT_MERGE_STATUSES,
  DYNAMIC_WORKFLOW_FAILURE_CLASSES,
  DYNAMIC_WORKFLOW_GATE_MODES,
  DYNAMIC_WORKFLOW_GATE_DECISIONS,
  DYNAMIC_WORKFLOW_MESSAGE_SOURCES,
  DYNAMIC_WORKFLOW_INTERVENTION_SOURCES,
} from '../../../src/types/dynamic-workflow';

// ---------------------------------------------------------------------------
// Inputs de CRUD (db.ts) - definitions
// ---------------------------------------------------------------------------

export interface DynamicWorkflowDefinitionCreateInput {
  id: string;
  name: string;
  /** Default 1. */
  definitionVersion?: number;
  /** Cadeia de auditoria do replan/switch-agent (12.1, decisao 22.7). */
  parentDefinitionId?: string | null;
  supersedesDefinitionId?: string | null;
  sourceType: string;
  projectPath: string;
  specPath?: string | null;
  specSha256?: string | null;
  workflowJsPath: string;
  manifestPath: string;
  manifestJson: string;
  manifestHash: string;
  contextBundlePath?: string | null;
  builderAgentId?: string | null;
  builderModel?: string | null;
  status: string;
}

export interface DynamicWorkflowDefinitionPatch {
  name?: string;
  definitionVersion?: number;
  parentDefinitionId?: string | null;
  supersedesDefinitionId?: string | null;
  specPath?: string | null;
  specSha256?: string | null;
  workflowJsPath?: string;
  manifestPath?: string;
  manifestJson?: string;
  manifestHash?: string;
  contextBundlePath?: string | null;
  builderAgentId?: string | null;
  builderModel?: string | null;
  status?: string;
}

// ---------------------------------------------------------------------------
// Inputs de CRUD - runs
// ---------------------------------------------------------------------------

export interface DynamicWorkflowRunCreateInput {
  id: string;
  definitionId: string;
  chatSessionId?: string | null;
  /** Default 'created' (10.2). */
  status?: DynamicWorkflowRunStatus;
  createdBy: string;
  /** Raw JSON; default '{}'. */
  inputJson?: string;
  workspaceMode?: DynamicWorkflowWorkspaceMode | null;
  baseBranch?: string | null;
  baseCommitSha?: string | null;
  baseWorktreeHash?: string | null;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
}

/**
 * Patch composto do run (licao D3 das convencoes: mudanca de status JUNTO com
 * outros campos usa o update composto, nunca o set puro).
 */
export interface DynamicWorkflowRunPatch {
  status?: DynamicWorkflowRunStatus;
  chatSessionId?: string | null;
  currentPhaseId?: string | null;
  currentNodeId?: string | null;
  workspaceMode?: DynamicWorkflowWorkspaceMode | null;
  baseBranch?: string | null;
  baseCommitSha?: string | null;
  baseWorktreeHash?: string | null;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  deliveredAt?: string | null;
  finalizedAt?: string | null;
  closerSessionId?: string | null;
  closerStatus?: DynamicWorkflowCloserStatus | null;
  inputJson?: string;
  outputJson?: string | null;
  checkpointJson?: string;
  error?: string | null;
  totalCostUsd?: number;
  totalDurationMs?: number;
  startedAt?: string | null;
  completedAt?: string | null;
}

// ---------------------------------------------------------------------------
// Inputs de CRUD - nodes (grafo estatico da definition)
// ---------------------------------------------------------------------------

/** Grants de MCP serializados em `allowed_mcp_json` (2 niveis, SPEC 8.3). */
export interface DynamicWorkflowNodeMcpGrants {
  servers: string[];
  tools: string[];
}

/**
 * Input do create de node: expoe TODAS as colunas de 12.1 (contrato
 * anti-coluna-orfa, R3-F2). `produces`/`consumes` sao OBRIGATORIOS (manifest
 * 6.3); `gateConfig` e a config do node de gate; `retryPolicy` e a politica do
 * node ou os defaults da plataforma (10.4); `riskLevel` e metadata
 * OPCIONAL/nullable (6.3 nao define fonte no manifest; persistido quando
 * fornecido - decisao R3-F2).
 */
export interface DynamicWorkflowNodeCreateInput {
  id: string;
  definitionId: string;
  nodeId: string;
  phaseId: string;
  type: DynamicWorkflowNodeType;
  agentId?: string | null;
  label?: string | null;
  access?: DynamicWorkflowNodeAccess | null;
  readSet?: string[];
  writeSet?: string[];
  isolation?: DynamicWorkflowNodeIsolation | null;
  allowedTools?: string[];
  allowedMcp?: DynamicWorkflowNodeMcpGrants;
  /** Hash dos GRANTS estaticos do manifest (12.1). */
  policyHash?: string | null;
  timeoutMs?: number | null;
  costCeilingUsd?: number | null;
  dependencies?: string[];
  retryPolicy?: DynamicWorkflowRetryPolicy | Record<string, unknown>;
  gateConfig?: Record<string, unknown>;
  riskLevel?: string | null;
  schemaRef?: string | null;
  produces: string[];
  consumes: string[];
}

/**
 * Patch ADITIVO de metadata de sprint num node ja persistido
 * (`dynamic_workflow_nodes`). Usado por `materializeSprintPlan` (SPEC sec 5.1):
 * nodes de DEV materializados recebem o `PlannedSprint.id` e a rodada do fix
 * loop. So as chaves presentes mudam; NULL volta a metadata a "sem sprint"
 * (nodes de planejamento). Colunas adicionadas pela migration V87.
 */
export interface DynamicWorkflowNodeSprintPatch {
  sprintId?: string | null;
  roundIndex?: number | null;
}

// ---------------------------------------------------------------------------
// Inputs de CRUD - sprints (SPEC-010 redesign, tabela dynamic_workflow_sprints V87)
// ---------------------------------------------------------------------------

/**
 * Upsert de UMA linha de sprint (PK composta run_id+sprint_id). Espelha o
 * `PlannedSprint` NORMALIZADO + `planVersion`/`planHash` denormalizados por
 * linha (idempotencia da materializacao, SPEC sec 5.1). No conflito (resume com
 * a mesma versao) atualiza os campos derivados do plano; `status` so e setado no
 * insert (default 'pending'), preservado no update para nao reverter progresso.
 */
export interface DynamicWorkflowSprintUpsertInput {
  runId: string;
  /** `PlannedSprint.id` (`'s0'`, `'s1'`...). */
  sprintId: string;
  planVersion: number;
  planHash: string;
  sprintIndex: number;
  name: string;
  coderAgentId?: string | null;
  validatorAgentIds: string[];
  features: PlannedSprint['features'];
  writeSetHint: string[];
  dependencies: string[];
  maxRounds: number;
  /**
   * Estado de WORKTREE por sprint (SPEC-010 F5 sec 3.4 / D-3, V93). OPCIONAIS no
   * upsert do plano: o planner materializa a sprint SEM worktree ainda; a
   * worktree e amarrada quando a sprint comeca a paralelizar (writer paralelo) e
   * gravada via `updateDynamicWorkflowSprint`. Quando ausentes no insert, ficam
   * NULL (worktree_path/branch/base_sha/head_sha) / 'pending' (merge_status);
   * quando ausentes no UPDATE, o campo NAO e tocado (preserva o que ja existe).
   */
  worktreePath?: string | null;
  branch?: string | null;
  baseSha?: string | null;
  headSha?: string | null;
  mergeStatus?: DynamicWorkflowSprintMergeStatus;
}

/**
 * Patch parcial de uma sprint (status persistido; rounds derivam de node_runs).
 * Estende-se ao estado de worktree (V93): o writer paralelo amarra
 * worktree_path/branch/base_sha ao iniciar; o closer atualiza head_sha/merge_status
 * no squash-merge ordenado (8.6.2). So os campos presentes sao escritos.
 */
export interface DynamicWorkflowSprintPatch {
  status?: DynamicWorkflowSprintStatus;
  worktreePath?: string | null;
  branch?: string | null;
  baseSha?: string | null;
  headSha?: string | null;
  mergeStatus?: DynamicWorkflowSprintMergeStatus;
}

/**
 * Input COMBINADO da materializacao TRANSACIONAL (SPEC-010 redesign sec 5.1,
 * FIX-F1b). Junta os 4 passos que `materializeSprintPlan` antes rodava soltos
 * (createNodes -> updateDefinition -> setNodeSprintMeta -> persistSprints) num
 * unico payload, para o helper de db.ts rodar TODOS dentro de `db.transaction()`
 * (tudo-ou-nada: uma falha parcial nao deixa o DB meio-gravado). Idempotente no
 * resume: cada node so e inserido quando ainda nao existe por (definitionId,
 * nodeId); o upsert das sprints preserva o `status` (so o insert seta 'pending').
 */
export interface MaterializeDynamicWorkflowSprintPlanInput {
  definitionId: string;
  /** Nodes de DEV a inserir (createDynamicWorkflowNode por node, idempotente). */
  nodes: DynamicWorkflowNodeCreateInput[];
  /** Patch da definition (manifest expandido + hash). */
  definitionPatch: DynamicWorkflowDefinitionPatch;
  /** Metadata de sprint a gravar nos nodes (sprint_id/round_index da V87). */
  nodeSprintMeta: Array<{
    nodeId: string;
    patch: DynamicWorkflowNodeSprintPatch;
  }>;
  /** Linhas de `dynamic_workflow_sprints` do plano corrente (upsert). */
  sprints: DynamicWorkflowSprintUpsertInput[];
}

/**
 * Estado DURAVEL de uma materializacao ja efetivada, reconstruido do DB para
 * hidratar a idempotencia do `materializeSprintPlan` no RESUME (SPEC-010 redesign
 * sec 5.1, FIX-F1a). O Map `materialized` do host-api nasce VAZIO a cada
 * `execute()`; sem hidratar este estado, o resume re-roda o `.js` do topo,
 * re-materializa e duplica nodes (ou escolhe o ramo de hash-diferente errado).
 * Carregado de `dynamic_workflow_sprints` (plan_version/plan_hash) +
 * `dynamic_workflow_nodes` (sprintNodeIds por sprint_id). Quando o run nunca
 * materializou, e ausente/undefined.
 */
export interface DynamicWorkflowPriorMaterialization {
  planVersion: number;
  planHash: string;
  /** Reconstruido dos nodes ja gravados, agrupado por sprint_id (ordem de index). */
  sprintNodeIds: Array<{ sprintId: string; nodeIds: string[] }>;
}

// ---------------------------------------------------------------------------
// Journal ordenado de chamadas de primitiva (SPEC-010 F2, sec 3.2 / D-8)
// ---------------------------------------------------------------------------

/** Primitivas que cruzam o canal do sandbox como `call` e entram no journal. */
export type DynamicWorkflowJournalPrimitive =
  | 'agent'
  | 'gate'
  | 'artifact'
  | 'checkpoint'
  | 'materializeSprintPlan';

/**
 * CHAVE de uma chamada de primitiva no journal ordenado (SPEC-010 F2 sec 3.2). O
 * replay reusa enquanto o PREFIXO desta chave bate (na ordem do `callIndex`); no
 * 1o desvio o SUFIXO e invalidado. `model`/`runtime` so ficam conhecidos POS-exec
 * de um agent() - sao gravados na entrada e usados para detectar drift de runtime
 * (10.1: troca de runtime invalida o node).
 */
export interface DynamicWorkflowJournalCallKey {
  /** Identidade ESTRUTURAL da chamada (nodeId/gateId + primitive); estavel entre runs. */
  callPath: string;
  primitive: DynamicWorkflowJournalPrimitive;
  /** nodeId quando aplicavel (agent/checkpoint); gateId/artifactId senao; null em materialize. */
  nodeId: string | null;
  /** Hash canonico do arg/input da chamada (computeNodeInputHash para agent). */
  argHash: string;
  /** schemaRef canonico (do manifest); null pros writers. */
  schemaRef: string | null;
  /** Hash dos grants clampados (computeNodeGrantsHash); null em primitivas sem grants. */
  policyHash: string | null;
  /** agentId que executa (identidade); null em primitivas sem agente. */
  agentId: string | null;
  /** Modelo resolvido (gravado pos-exec; drift invalida o node). */
  model: string | null;
  /** Runtime resolvido (gravado pos-exec; drift invalida o node). */
  runtime: string | null;
  /** planHash corrente do run (materializacao); null fora do fluxo de plano. */
  planHash: string | null;
  /** Revisao do workflow (manifest_hash da definition); edicao ao vivo invalida o prefixo. */
  workflowRevision: string | null;
}

/** Linha de `dynamic_workflow_journal` (espelho camelCase da DDL V91). */
export interface DynamicWorkflowJournalEntry extends DynamicWorkflowJournalCallKey {
  runId: string;
  /** Ordem monotonica da chamada (1-based). */
  callIndex: number;
  /** Referencia do output REAL (nodeId+attempt -> arquivo de checkpoint). null quando nao ha output reusavel. */
  outputRef: string | null;
  /** Chave de idempotencia do efeito lateral (materialize/gate/artifact); no-op no replay se ja aplicada. */
  sideEffectKey: string | null;
  createdAt: string;
}

/** Input de APPEND de uma entrada no journal (append-only; nunca UPDATE). */
export interface DynamicWorkflowJournalAppendInput extends DynamicWorkflowJournalCallKey {
  runId: string;
  callIndex: number;
  outputRef?: string | null;
  sideEffectKey?: string | null;
}

/** Linha de `dynamic_workflow_sprints` (espelho camelCase da DDL V87 + V93). */
export interface DynamicWorkflowSprintRow {
  runId: string;
  sprintId: string;
  planVersion: number;
  planHash: string;
  sprintIndex: number;
  name: string;
  coderAgentId: string | null;
  /** Crus (raw JSON) como nas demais colunas *_json do dominio. */
  validatorAgentIdsJson: string;
  featuresJson: string;
  writeSetHintJson: string;
  dependenciesJson: string;
  maxRounds: number | null;
  status: DynamicWorkflowSprintStatus;
  /**
   * Estado de WORKTREE por sprint (SPEC-010 F5 sec 3.4 / D-3, colunas V93). O
   * `cwd` de cada writer da sprint deriva de `worktreePath`; NULL ate a sprint
   * paralelizar. `mergeStatus` rastreia o squash-merge ordenado do closer (8.6.2).
   */
  worktreePath: string | null;
  branch: string | null;
  baseSha: string | null;
  headSha: string | null;
  mergeStatus: DynamicWorkflowSprintMergeStatus;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Inputs de CRUD - node runs (attempt)
// ---------------------------------------------------------------------------

/** Upsert keyed por (run_id, node_id, attempt) - UNIQUE da 12.1. */
export interface DynamicWorkflowNodeRunUpsertInput {
  id: string;
  runId: string;
  nodeId: string;
  phaseId: string;
  type: DynamicWorkflowNodeType;
  agentId?: string | null;
  status: DynamicWorkflowNodeStatus;
  attempt: number;
  inputHash?: string | null;
  /** Hash da policy EFETIVA desta attempt (AC-16). */
  policyHash?: string | null;
  /** WorkflowNodeExecutionPolicy serializada; default '{}'. */
  policySnapshotJson?: string;
  /** Raw JSON; default '{}'. */
  inputJson?: string;
  startedAt?: string | null;
}

export interface DynamicWorkflowNodeRunPatch {
  status?: DynamicWorkflowNodeStatus;
  inputHash?: string | null;
  policyHash?: string | null;
  policySnapshotJson?: string;
  inputJson?: string;
  outputHash?: string | null;
  outputJson?: string | null;
  error?: string | null;
  failureClass?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsd?: number;
  costStatus?: string | null;
  tokenStatus?: string | null;
  costUnknownReason?: string | null;
  metricsMetadataJson?: string;
  model?: string | null;
  runtime?: string | null;
  provider?: string | null;
  toolUses?: number;
  apiRequests?: number;
  durationMs?: number;
  startedAt?: string | null;
  completedAt?: string | null;
}

// ---------------------------------------------------------------------------
// Inputs de CRUD - events / messages / artifacts / gate decisions
// ---------------------------------------------------------------------------

export interface DynamicWorkflowEventInsertInput {
  runId: string;
  nodeId?: string | null;
  phaseId?: string | null;
  type: string;
  /** Raw JSON; default '{}'. */
  payloadJson?: string;
}

export interface DynamicWorkflowMessageInsertInput {
  runId: string;
  nodeId?: string | null;
  role: string;
  source: DynamicWorkflowMessageSource;
  kind: string;
  content: string;
  toolCallsJson?: string | null;
  agentId?: string | null;
}

export interface DynamicWorkflowArtifactInsertInput {
  id: string;
  runId: string;
  nodeId?: string | null;
  kind: string;
  path: string;
  sha256: string;
  /** Raw JSON; default '{}'. */
  metadataJson?: string;
}

export interface DynamicWorkflowGateDecisionInsertInput {
  id: string;
  runId: string;
  gateId: string;
  nodeId?: string | null;
  mode: DynamicWorkflowGateMode;
  decision: DynamicWorkflowGateDecisionValue;
  decidedBy: string;
  reason?: string | null;
  /** Raw JSON; default '{}'. */
  payloadJson?: string;
}

// ---------------------------------------------------------------------------
// Agregadores de custo (derivados de node_runs; chaves de auditoria 12.3:
// definitionId -> runId -> nodeId -> attempt, nunca projectId + phase_number)
// ---------------------------------------------------------------------------

export interface DynamicWorkflowRunCostAggregate {
  runId: string;
  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalDurationMs: number;
  nodeRunCount: number;
  /** Attempts com cost_status = 'unknown' (normalizacao da secao 9). */
  unknownCostNodeRuns: number;
}

export interface DynamicWorkflowPhaseCostAggregate {
  phaseId: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  nodeRunCount: number;
}
