/**
 * src/types/dynamic-workflow.ts
 *
 * Tipos do dominio Dynamic Workflow Pipe (SPEC-010, rev0.7.3). Arquivo NOVO e
 * ADITIVO (S01): contrato compartilhado main/renderer com manifest (6.3),
 * context bundle (5), acesso por node (8.1), policy efetiva (8.3), unions de
 * status (10.2/10.4/11.1), records das tabelas dynamic_workflow_* (12.1),
 * intervencoes (14.1.1), snapshot (13.3.2), shapes de stream e payloads dos 21
 * canais IPC `dynamic-workflow:*` + broadcast `dynamic-workflow:stream` (14).
 *
 * Regra 12.1 da SPEC: todo CHECK da migration V83 e GERADO do MESMO union de
 * tipo que o codigo usa. Por isso os unions de status/decision/source sao
 * derivados de arrays `as const` exportados daqui e importados pela migration
 * (electron/main/db-migrations/v83-dynamic-workflows.ts) e pelos testes.
 * Valor novo no union exige migration que recrie o CHECK.
 *
 * Direcao de import: o main (electron/main/dynamic-workflows/types.ts)
 * re-exporta daqui; este arquivo nunca importa nada de electron/.
 */

// ---------------------------------------------------------------------------
// Unions canonicos (fonte dos CHECKs da migration V83 - regra 12.1)
// ---------------------------------------------------------------------------

/**
 * Estados de node run (SPEC 10.2, union EXATO). Fonte do CHECK de
 * `dynamic_workflow_node_runs.status`. `awaiting-user` NAO existe aqui: e
 * UIStatus derivado (13.3.4), nunca persistido.
 */
export const DYNAMIC_WORKFLOW_NODE_STATUSES = [
  'pending',
  'running',
  'completed',
  'failed',
  'blocked',
  'skipped',
  'interrupted',
  'cancelled',
] as const;

export type DynamicWorkflowNodeStatus =
  (typeof DYNAMIC_WORKFLOW_NODE_STATUSES)[number];

/**
 * Estados de run (SPEC 10.2, union EXATO). Fonte do CHECK de
 * `dynamic_workflow_runs.status`.
 * - created: definition validada, run criado, aguardando start
 * - paused: pause explicito (humano/orquestrador)
 * - blocked: decisao pendente (gate humano, budget, provider, question)
 * - interrupted: boot recovery apos crash; aguarda Retomar
 * - delivered: entrega concluida; fase de fechamento com o closer (8.8)
 * - completed: finalizado pelo botao Finalizar Workflow (TERMINAL, leitura)
 * - aborted: abort explicito (TERMINAL; branch preservada por default)
 */
export const DYNAMIC_WORKFLOW_RUN_STATUSES = [
  'created',
  'running',
  'paused',
  'blocked',
  'interrupted',
  'delivered',
  'completed',
  'failed',
  'aborted',
] as const;

export type DynamicWorkflowRunStatus =
  (typeof DYNAMIC_WORKFLOW_RUN_STATUSES)[number];

/**
 * Estados de sprint (SPEC redesign sec 10, union EXATO). Fonte do CHECK de
 * `dynamic_workflow_sprints.status` (migration V87). Mesma disciplina 12.1 dos
 * demais CHECKs do dominio: o array `as const` e o MESMO union que o codigo usa.
 * Status/rounds por sprint derivam de `node_runs`; este e o status persistido da
 * sprint (default `'pending'`). Valor novo exige migration que recrie o CHECK.
 */
export const DYNAMIC_WORKFLOW_SPRINT_STATUSES = [
  'pending',
  'running',
  'passed',
  'failed',
  'skipped',
] as const;

export type DynamicWorkflowSprintStatus =
  (typeof DYNAMIC_WORKFLOW_SPRINT_STATUSES)[number];

/**
 * Estado de MERGE por sprint (SPEC-010 F5 sec 3.4 / D-3, union EXATO). Fonte do
 * CHECK de `dynamic_workflow_sprints.merge_status` (migration V93). Writers
 * paralelos rodam cada um na sua worktree/branch; o closer faz squash-merge
 * ORDENADO por sprint e atualiza este estado (8.6.2 MergeOutcome):
 *  - `pending`  -> worktree criada, ainda nao mergeada (default);
 *  - `merging`  -> closer em andamento (squash-merge desta sprint);
 *  - `merged`   -> squash-merge concluido (base direto OU staging re-checado);
 *  - `conflict` -> base divergiu com conflito; o closer resolve (nunca auto);
 *  - `skipped`  -> sprint sem branch propria (so validadores/leitores) ou sem
 *                  worktree, nada a mergear.
 * Mesma disciplina 12.1 dos demais CHECKs: o array `as const` e o MESMO union
 * que o codigo usa. Valor novo exige migration que recrie o CHECK.
 */
export const DYNAMIC_WORKFLOW_SPRINT_MERGE_STATUSES = [
  'pending',
  'merging',
  'merged',
  'conflict',
  'skipped',
] as const;

export type DynamicWorkflowSprintMergeStatus =
  (typeof DYNAMIC_WORKFLOW_SPRINT_MERGE_STATUSES)[number];

/**
 * Classificacao de falha por attempt (SPEC 10.4, union EXATO). Persistida em
 * `dynamic_workflow_node_runs.failure_class` (coluna SEM CHECK na 12.1; o
 * array existe para exaustividade de teste e para o classificador da S08).
 */
export const DYNAMIC_WORKFLOW_FAILURE_CLASSES = [
  'provider-limit',
  'provider-auth',
  'provider-error',
  'timeout',
  'schema',
  'logic',
] as const;

export type DynamicWorkflowFailureClass =
  (typeof DYNAMIC_WORKFLOW_FAILURE_CLASSES)[number];

/** Modos de gate (SPEC 11.1, union EXATO). */
export const DYNAMIC_WORKFLOW_GATE_MODES = [
  'auto',
  'orchestrator',
  'human',
] as const;

export type DynamicWorkflowGateMode =
  (typeof DYNAMIC_WORKFLOW_GATE_MODES)[number];

/**
 * Valores persistidos de `dynamic_workflow_gate_decisions.decision` (fonte do
 * CHECK, 12.1). `approved`/`rejected` cobrem os gates de rotina (11.1/AC-17:
 * plan-review humano-estrito e os dois gates de entrega human/orchestrator).
 * `override-approved`/`override-rejected` sao LEGADO do budget-override (removido
 * no redesign sec 7); mantidos no union e no CHECK so para nao quebrar linhas ja
 * persistidas por runs antigos. NENHUM caminho novo emite os valores override.
 */
export const DYNAMIC_WORKFLOW_GATE_DECISIONS = [
  'approved',
  'rejected',
  'override-approved',
  'override-rejected',
] as const;

export type DynamicWorkflowGateDecisionValue =
  (typeof DYNAMIC_WORKFLOW_GATE_DECISIONS)[number];

/**
 * Emissores de `dynamic_workflow_messages.source` (fonte do CHECK, 12.1):
 * os 3 sources de intervencao (14.1.1) mais os emissores internos
 * (`agent` = subagente de node, `runner` = motor, `closer` = agente 8.8).
 */
export const DYNAMIC_WORKFLOW_MESSAGE_SOURCES = [
  'human',
  'orchestrator',
  'workflow-orchestrator-agent',
  'agent',
  'runner',
  'closer',
] as const;

export type DynamicWorkflowMessageSource =
  (typeof DYNAMIC_WORKFLOW_MESSAGE_SOURCES)[number];

/** Origem de uma intervencao (SPEC 14.1.1: toda intervencao registra source). */
export const DYNAMIC_WORKFLOW_INTERVENTION_SOURCES = [
  'human',
  'orchestrator',
  'workflow-orchestrator-agent',
] as const;

export type DynamicWorkflowInterventionSource =
  (typeof DYNAMIC_WORKFLOW_INTERVENTION_SOURCES)[number];

// ---------------------------------------------------------------------------
// Unions auxiliares (sem CHECK proprio na migration)
// ---------------------------------------------------------------------------

/**
 * Tipos de acesso por node (SPEC 8.1, union EXATO). `danger-full-access` e
 * intencionalmente excluido (decisao de seguranca, nao corte de escopo).
 */
export type DynamicWorkflowNodeAccess = 'read-only' | 'workspace-write';

/**
 * Isolamento do node (SPEC 8.1): `run-workspace` = worktree OU repo fresh,
 * conforme o MODO decidido no preflight (8.6); o node nao escolhe.
 */
export type DynamicWorkflowNodeIsolation = 'shared-readonly' | 'run-workspace';

/** Tipos de node do manifest (SPEC 6.3). */
export type DynamicWorkflowNodeType =
  | 'agent'
  | 'parallel'
  | 'gate'
  | 'artifact'
  | 'checkpoint';

/** Modo de workspace do run, decidido no preflight (SPEC 8.6, coluna 12.1). */
export type DynamicWorkflowWorkspaceMode = 'run-worktree' | 'fresh-project';

/** Estado da sessao do closer (SPEC 8.8, coluna `closer_status` da 12.1). */
export type DynamicWorkflowCloserStatus = 'idle' | 'active' | 'closed';

/** Autonomia do drive (SPEC 13.2/22.5: `semi` default; `full` apenas explicito). */
export type DynamicWorkflowAutonomyMode = 'semi' | 'full';

/** Tipos de decisao pendente do snapshot (SPEC 13.3.2; `provider` veio na rev0.6). */
export type DynamicWorkflowPendingDecisionType =
  | 'gate'
  | 'question'
  | 'error'
  | 'budget'
  | 'provider';

// ---------------------------------------------------------------------------
// Manifest (SPEC 6.3 - o CONTRATO; nunca derivado do AST do workflow.js)
// ---------------------------------------------------------------------------

export interface DynamicWorkflowManifestPhase {
  id: string;
  name: string;
  order: number;
}

export interface DynamicWorkflowManifestNode {
  id: string;
  type: DynamicWorkflowNodeType;
  phaseId: string;
  agentId?: string;
  label?: string;
  /**
   * Sprint a que este node pertence (SPEC redesign sec 5.1/10). OPCIONAL: nodes de
   * planejamento (planner + validadores de plano) NAO tem sprint; nodes de
   * DESENVOLVIMENTO materializados de `materializeSprintPlan` carregam o
   * `PlannedSprint.id`. UI agrupa por sprint via este campo (sem regex, sec 9.5).
   */
  sprintId?: string;
  /**
   * Rodada do fix loop (0-based) deste node dentro da sprint (SPEC redesign sec 5.1/9.5).
   * OPCIONAL: explicito no manifest para a UI agrupar por sprint depois rodada sem o
   * regex `-rN` fragil (WorkflowProgressBar.tsx:52 colapsa com `s0-r0`/`s1-r0`).
   */
  roundIndex?: number;
  access?: DynamicWorkflowNodeAccess;
  readSet?: string[];
  /** Contencao estatica do writer unico (SPEC 7.4). */
  writeSet?: string[];
  isolation?: DynamicWorkflowNodeIsolation;
  /** Grants de DISPONIBILIDADE, nao auto-approval (SPEC 8.3). */
  allowedTools?: string[];
  /** Grant de SERVIDOR; vazio/ausente = nenhum MCP (deny-by-default, 8.3). */
  allowedMcpServers?: string[];
  /** Refinamento opcional; vazio/ausente = todas as tools dos servidores concedidos. */
  allowedMcpTools?: string[];
  /** Comandos Bash permitidos quando allowBash=true. */
  allowedCommands?: string[];
  allowBash?: boolean;
  allowNetwork?: boolean;
  schemaRef?: string;
  timeoutMs?: number;
  costCeilingUsd?: number;
  interruptible?: 'before-start' | 'gate-only' | 'never';
  replanPolicy?: 'input-only' | 'definition-version';
  canResume: boolean;
  produces: string[];
  consumes: string[];
}

export interface DynamicWorkflowManifestGate {
  id: string;
  mode: DynamicWorkflowGateMode;
  blocks: string[];
  /**
   * Natureza do gate (SPEC redesign sec 4). OPCIONAL e aditivo: nao existia no
   * contrato antigo. `plan-review` = pausa humano-estrita opcional apos o plano
   * (NUNCA elegivel a auto-aprovacao do orquestrador, mesmo em autonomia full);
   * `delivery` = gate de entrega final. `isFinalGate` passa a olhar
   * `kind:'delivery'` em vez de posicao; `plan-review` nunca conta como gate final.
   */
  kind?: 'plan-review' | 'delivery';
}

export interface DynamicWorkflowManifest {
  version: 1;
  name: string;
  description?: string;
  phases: DynamicWorkflowManifestPhase[];
  nodes: DynamicWorkflowManifestNode[];
  parallelism: {
    /** Teto por chamada parallel(). */
    maxConcurrentAgents: number;
    /** Fixo em false no primeiro template (paralelismo de escrita = Apendice A). */
    parallelWritersAllowed: false;
  };
  gates: DynamicWorkflowManifestGate[];
  estimate: { minUsd: number; maxUsd: number; unknownCostNodes: string[] };
  /**
   * Config do plano de sprints (SPEC-010 redesign FIX-F2a). FONTE UNICA dos tetos
   * dos loops: alimenta (1) `ctx.maxPlanRounds`/`ctx.maxDevRounds` lidos pelo `.js`,
   * (2) a PRE-EXPANSAO dos nodes de planejamento (`planner-r0..rN`) no manifest do
   * build e (3) a fabrica `buildDevSprintNodes` (via `effectiveMaxDevRounds`). O
   * builder ajusta ESTE campo pela complexidade da SPEC; o `.js` NUNCA mais carrega
   * constantes BAKED (que divergiriam do manifest pre-expandido). Opcional para
   * compat retro: ausente => o host aplica o piso conservador (3).
   */
  sprintPlan?: DynamicWorkflowSprintPlanConfig;
}

/** Tetos dos loops do plano de sprints (FONTE UNICA, FIX-F2a). */
export interface DynamicWorkflowSprintPlanConfig {
  /** Teto de RE-PLAN (sec 4/6). Numero de planner-rN pre-expandidos no manifest. */
  maxPlanRounds?: number;
  /** Default/teto do fix loop POR SPRINT (sec 6). */
  maxDevRounds?: number;
}

// ---------------------------------------------------------------------------
// Sprint Plan (SPEC redesign sec 3.1 - schema canonico do plano)
//
// O plano e gerado EM RUNTIME pelo node `dynamic-workflow-sprint-planner` (forced
// structured output) e flui in-memory pro `.js`. O Planner (LLM) retorna SO
// `{ sprints }` cru; o HOST normaliza (aplica defaults), atribui `planVersion`
// (1-based, incrementa a cada re-plan) e calcula o `planHash` canonico sobre o
// plano normalizado EXCLUINDO o proprio `planHash` (nao auto-referencial). Por
// isso `planVersion`/`planHash` sao HOST-computed, nao produzidos pelo modelo.
// A sec 10 mapeia cada campo -> coluna de `dynamic_workflow_sprints` (V87).
// ---------------------------------------------------------------------------

export interface PlannedSprintFeature {
  id: string;
  name: string;
  /** Nao-vazio; verificavel por maquina/codigo (SPEC sec 3.1). */
  acceptanceCriteria: string[];
}

export interface PlannedSprint {
  /** `'s0'`,`'s1'`... unico no plano -> coluna `sprint_id`. */
  id: string;
  /** 0-based -> coluna `sprint_index`. */
  index: number;
  name: string;
  /** O QUE entregar, nunca COMO. */
  description: string;
  stack: string[];
  /** Especialista, ATIVO no catalogo -> coluna `coder_agent_id`. */
  coderAgentId: string;
  /** Agentes Lion; default = os 3 validadores de codigo -> `validator_agent_ids_json`. */
  validatorAgentIds: string[];
  features: PlannedSprintFeature[];
  /** Opcional; default `[]` (aplicado pelo host em validateSprintPlan). */
  writeSetHint: string[];
  /** Ids de sprints; default `[]` (aplicado pelo host). */
  dependencies: string[];
  /** Opcional; default = `maxDevRounds` (aplicado pelo host). */
  maxRounds: number;
}

export interface DynamicWorkflowSprintPlan {
  /** HOST-computed: 1-based, incrementa a cada re-plan (SPEC sec 3.1). */
  planVersion: number;
  /**
   * HOST-computed: hash canonico sobre o plano NORMALIZADO, EXCLUINDO o proprio
   * `planHash` (nao auto-referencial). O Planner NAO gera isto (SPEC sec 3.1).
   */
  planHash: string;
  sprints: PlannedSprint[];
}

/** Erro de validacao do plano (SPEC sec 5.1; `validateSprintPlan` NUNCA throw). */
export type PlanValidationError = {
  sprintId?: string;
  code: string;
  message: string;
};

// ---------------------------------------------------------------------------
// Context Bundle (SPEC 5)
// ---------------------------------------------------------------------------

/** Comando de baseline registrado no bundle (shape de implementacao; a SPEC 5 nao fixa). */
export interface DynamicWorkflowBaselineCommand {
  id: string;
  command: string;
  cwd?: string;
  description?: string;
}

/** Resultado de baseline para comparacao em gates `command` (SPEC 5/11.1). */
export interface DynamicWorkflowBaselineResult {
  commandId: string;
  ok: boolean;
  exitCode: number | null;
  /** Contagem de erros pre-existentes (ex: 123 do typecheck) p/ maxErrors do gate. */
  errorCount?: number;
  summary?: string;
  capturedAt: string;
}

/** Gate conhecido do projeto, sugerido ao builder (SPEC 5). */
export interface DynamicWorkflowGateTemplate {
  id: string;
  mode: DynamicWorkflowGateMode;
  checks: string[];
  description?: string;
}

/** Resumo de agente do catalogo no momento da criacao do bundle (SPEC 5/6.2). */
export interface DynamicWorkflowAgentSummary {
  id: string;
  name: string;
  description?: string;
  runtime: string;
  model?: string;
  skills?: string[];
  mcpServers?: string[];
}

export interface DynamicWorkflowContextBundle {
  id: string;
  projectPath: string;
  gitRoot?: string | null;
  commitSha?: string | null;
  worktreeHash?: string | null;
  specPath?: string | null;
  specSha256: string;
  repoGraphRunId?: string | null;
  repoGraphPath?: string | null;
  repoScanId?: string | null;
  relevantFiles: Array<{ path: string; reason: string; confidence: number }>;
  protectedPaths: string[];
  baselineCommands: DynamicWorkflowBaselineCommand[];
  baselineResults: DynamicWorkflowBaselineResult[];
  knownGates: DynamicWorkflowGateTemplate[];
  agentCatalogSnapshot: DynamicWorkflowAgentSummary[];
  createdBy: 'orchestrator' | 'menu' | 'manual';
  /**
   * Scripts do package.json do projeto (campo `scripts`), lidos na montagem do
   * bundle (SPEC 4.1, build-detection). `{}` quando o package.json esta ausente
   * ou ilegivel. Usado pelo green-check do host para decidir se roda `build`.
   */
  packageScripts?: Record<string, string>;
  /**
   * True quando `packageScripts.build` existe (SPEC 4.1). O green-check roda
   * `typecheck`+`test` sempre; `build` apenas quando isto e `true` (ou houver um
   * baselineCommand de build). Nunca crava `npm run build`.
   *
   * Opcional (simetrico com `packageScripts?`): o produtor `buildContextBundle`
   * sempre seta, mas bundles legados persistidos em disco (context-bundle.json,
   * lidos via JSON.parse) anteriores a este campo nao o tem. Consumidores tratam
   * ausente como `false`.
   */
  hasBuildScript?: boolean;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Policy efetiva por node (SPEC 8.3 - shape EXATO)
// ---------------------------------------------------------------------------

export interface WorkflowNodeExecutionPolicy {
  runId: string;
  nodeId: string;
  agentId?: string;
  /** Workspace do run (worktree ou repo fresh, conforme o modo 8.6) p/ writers; checkout p/ read-only. */
  workspaceRoot: string;
  cwd: string;
  access: DynamicWorkflowNodeAccess;
  allowedTools: string[];
  deniedTools: string[];
  allowedMcpServers: string[];
  allowedMcpTools: string[];
  allowedCommands: string[];
  effectiveTools: string[];
  effectiveMcpServers: string[];
  policyHash: string;
  allowBash: boolean;
  allowNetwork: boolean;
  timeoutMs: number;
  idleTimeoutMs: number;
  costCeilingUsd: number;
}

// ---------------------------------------------------------------------------
// Politica de retry (SPEC 10.4 - shape do retry_policy_json com defaults)
// ---------------------------------------------------------------------------

export interface DynamicWorkflowRetryPolicy {
  /** Por attempt-cadeia, nao global. */
  maxAutoRetries: number;
  /** 30s, 2min, 8min. */
  backoff: 'exponential-jitter';
  retryOn: DynamicWorkflowFailureClass[];
  /** Nunca auto-retry: exige humano (re-login). */
  blockOn: DynamicWorkflowFailureClass[];
  /** Esgotou -> run 'blocked' aguardando decisao. */
  escalateAfterRetries: boolean;
}

// ---------------------------------------------------------------------------
// Intervencoes (SPEC 14.1.1 + membro extra de decisao R2-F3)
// ---------------------------------------------------------------------------

export type DynamicWorkflowIntervention =
  | { type: 'reply'; message: string; targetNodeId?: string }
  | { type: 'pause'; reason?: string }
  | { type: 'resume'; reason?: string }
  | {
      type: 'approve-gate';
      gateId: string;
      decision: 'approve' | 'reject';
      reason?: string;
      /**
       * SM-2 (gate humano leve): payload livre da decisao. Carrega
       * `{ action: 'replan' }` para pedir "voltar pro planner" num gate de plano
       * (kind 'plan-review'). Aditivo/opcional: ausente = decisao as-is.
       */
      payload?: Record<string, unknown>;
    }
  | { type: 'switch-agent'; nodeId: string; newAgentId: string; reason: string }
  | { type: 'adjust-next-node'; nodeId: string; instruction: string }
  | { type: 'request-replan'; scope: 'remaining' | 'phase' | 'node'; reason: string }
  /**
   * Membro EXTRA fora da lista normativa de 14.1.1 - DECISAO R2-F3 do plano:
   * mecanismo do seletor de autonomia semi/full exigido por 13.3.3/13.6,
   * espelhando o precedente `drive:set-mode` dos pipes via intervencao
   * auditavel (evento + mensagem + source de graca). Persistido em
   * `input_json.autonomy` do run (handler na S11). Elevar para `full` e acao
   * HUMANA (13.2/22.5): `source: 'orchestrator'` nunca eleva para full; o
   * orquestrador pode no maximo rebaixar para `semi`.
   */
  | { type: 'set-autonomy'; mode: DynamicWorkflowAutonomyMode; reason?: string };

// ---------------------------------------------------------------------------
// Snapshot para o orquestrador (SPEC 13.3.2 - shape EXATO)
// ---------------------------------------------------------------------------

export interface DynamicWorkflowSnapshot {
  runId: string;
  repoPath: string;
  status: string;
  currentPhaseId?: string;
  currentNodeId?: string;
  lastCheckpointAt?: string;
  recentEvents: Array<{ type: string; summary: string; at: string }>;
  pendingDecision?: {
    type: DynamicWorkflowPendingDecisionType;
    id: string;
    prompt: string;
  };
  cost: { actualUsd: number; estimatedRemainingUsd?: number };
}

// ---------------------------------------------------------------------------
// Relatorio de validacao do pacote (SPEC 14/15; produzido pela S09)
// ---------------------------------------------------------------------------

export interface DynamicWorkflowValidationIssue {
  /** Codigo estavel da regra violada (secao 15), ex: 'subset-esm', 'agent-missing'. */
  code: string;
  message: string;
  nodeId?: string;
  severity: 'error' | 'warning';
}

export interface DynamicWorkflowValidationReport {
  ok: boolean;
  issues: DynamicWorkflowValidationIssue[];
  manifestHash?: string;
  checkedAt: string;
}

// ---------------------------------------------------------------------------
// Records das tabelas dynamic_workflow_* (espelho camelCase da 12.1).
// Colunas *_json ficam como STRING crua (raw JSON), padrao dos records V82.
// ---------------------------------------------------------------------------

export interface DynamicWorkflowDefinition {
  id: string;
  name: string;
  definitionVersion: number;
  /** Cadeia de auditoria do replan/switch-agent (12.1, decisao 22.7). */
  parentDefinitionId: string | null;
  supersedesDefinitionId: string | null;
  sourceType: string;
  projectPath: string;
  specPath: string | null;
  specSha256: string | null;
  workflowJsPath: string;
  manifestPath: string;
  manifestJson: string;
  manifestHash: string;
  contextBundlePath: string | null;
  builderAgentId: string | null;
  builderModel: string | null;
  /** A SPEC 12.1 nao fixa union p/ status de definition (sem CHECK). */
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface DynamicWorkflowRun {
  id: string;
  definitionId: string;
  /** Vinculo chat-bound (AC-13); null quando criado pelo menu. */
  chatSessionId: string | null;
  status: DynamicWorkflowRunStatus;
  currentPhaseId: string | null;
  currentNodeId: string | null;
  /** Decidido no preflight (8.6); null antes do preflight. */
  workspaceMode: DynamicWorkflowWorkspaceMode | null;
  baseBranch: string | null;
  baseCommitSha: string | null;
  baseWorktreeHash: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  deliveredAt: string | null;
  finalizedAt: string | null;
  closerSessionId: string | null;
  closerStatus: DynamicWorkflowCloserStatus | null;
  inputJson: string;
  outputJson: string | null;
  checkpointJson: string;
  error: string | null;
  totalCostUsd: number;
  totalDurationMs: number;
  createdBy: string;
  startedAt: string | null;
  updatedAt: string;
  completedAt: string | null;
  /**
   * Pasta do projeto do run (D8). OPCIONAL para NAO quebrar as ~13 factories de
   * teste existentes (compilam sem mudanca). Populado SO pelo handler
   * `dynamic-workflow:get-run`, via `getDynamicWorkflowDefinition(definitionId).projectPath`
   * normalizado (`''`/whitespace -> null); undefined em listRuns / snapshot. Lido pelo
   * RunView para o handoff (repo-bind + branch via baseBranch).
   */
  projectPath?: string | null;
  /**
   * Agregados de PROGRESSO para o card da LISTA (paridade visual com o card do
   * pipeline). Populados SO por `listDynamicWorkflowRuns` (undefined em getRun /
   * snapshot). Derivados das sprints do run:
   *  - `sprintsTotal`  -> total de sprints materializadas (0 antes do plano);
   *  - `sprintsDone`   -> sprints concluidas (run terminal-sucesso = todas; senao
   *                       as ja mergeadas/puladas pelo closer - o `status` da
   *                       sprint nao e gravado em runtime, so `merge_status`);
   *  - `featuresTotal` -> soma das features (features_json) de todas as sprints.
   */
  sprintsTotal?: number;
  sprintsDone?: number;
  featuresTotal?: number;
}

/**
 * Node ESTATICO da definition: guarda apenas os GRANTS do manifest (8.3).
 * A policy EFETIVA fica por attempt em DynamicWorkflowNodeRun.
 */
export interface DynamicWorkflowNode {
  id: string;
  definitionId: string;
  nodeId: string;
  phaseId: string;
  /**
   * Sprint a que este node pertence (SPEC redesign sec 5.1/9.5/10). NULL para
   * nodes de planejamento (planner + validadores de plano); preenchido para nodes
   * de DESENVOLVIMENTO materializados por `materializeSprintPlan`. Coluna
   * `sprint_id` da V87. A UI agrupa por sprint via este campo EXPLICITO (sem o
   * regex `-rN` fragil que colapsa com `s0-r0`/`s1-r0`).
   */
  sprintId: string | null;
  /**
   * Rodada do fix loop (0-based) deste node dentro da sprint (SPEC redesign sec
   * 5.1/9.5). NULL para nodes sem rodada. Coluna `round_index` da V87. Explicito
   * para a UI agrupar por sprint depois rodada sem heuristica de nome.
   */
  roundIndex: number | null;
  type: DynamicWorkflowNodeType;
  agentId: string | null;
  label: string | null;
  access: DynamicWorkflowNodeAccess | null;
  readSetJson: string;
  writeSetJson: string;
  isolation: DynamicWorkflowNodeIsolation | null;
  allowedToolsJson: string;
  allowedMcpJson: string;
  /** Hash dos GRANTS estaticos do manifest (12.1). */
  policyHash: string | null;
  timeoutMs: number | null;
  costCeilingUsd: number | null;
  dependenciesJson: string;
  retryPolicyJson: string;
  gateConfigJson: string;
  /** Metadata OPCIONAL/nullable (decisao R3-F2: 6.3 nao define fonte no manifest). */
  riskLevel: string | null;
  schemaRef: string | null;
  producesJson: string;
  consumesJson: string;
}

export interface DynamicWorkflowNodeRun {
  id: string;
  runId: string;
  nodeId: string;
  phaseId: string;
  type: DynamicWorkflowNodeType;
  agentId: string | null;
  status: DynamicWorkflowNodeStatus;
  attempt: number;
  inputHash: string | null;
  /** Hash da policy EFETIVA aplicada NESTA attempt (AC-16). */
  policyHash: string | null;
  /** WorkflowNodeExecutionPolicy completa serializada (AC-16). */
  policySnapshotJson: string;
  inputJson: string;
  outputHash: string | null;
  outputJson: string | null;
  error: string | null;
  failureClass: DynamicWorkflowFailureClass | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  costStatus: string | null;
  tokenStatus: string | null;
  costUnknownReason: string | null;
  metricsMetadataJson: string;
  model: string | null;
  runtime: string | null;
  provider: string | null;
  toolUses: number;
  apiRequests: number;
  durationMs: number;
  startedAt: string | null;
  completedAt: string | null;
}

export interface DynamicWorkflowEvent {
  id: number;
  runId: string;
  nodeId: string | null;
  phaseId: string | null;
  /** Monotonico por run (UNIQUE(run_id, seq), 12.1). */
  seq: number;
  type: string;
  payloadJson: string;
  createdAt: string;
}

export interface DynamicWorkflowMessage {
  id: number;
  runId: string;
  nodeId: string | null;
  role: string;
  source: DynamicWorkflowMessageSource;
  kind: string;
  content: string;
  toolCallsJson: string | null;
  agentId: string | null;
  createdAt: string;
}

export interface DynamicWorkflowArtifact {
  id: string;
  runId: string;
  nodeId: string | null;
  kind: string;
  path: string;
  sha256: string;
  metadataJson: string;
  createdAt: string;
}

export interface DynamicWorkflowGateDecision {
  id: string;
  runId: string;
  gateId: string;
  nodeId: string | null;
  mode: DynamicWorkflowGateMode;
  decision: DynamicWorkflowGateDecisionValue;
  decidedBy: string;
  reason: string | null;
  payloadJson: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Stream (broadcast `dynamic-workflow:stream`)
// ---------------------------------------------------------------------------

/**
 * Discriminador do broadcast UNICO `dynamic-workflow:stream`.
 *
 * NORMATIVO pela SPEC 14.1: apenas `'closer'` (stream do closer multiplexado).
 * `'node'` (chunks de agente de node) e `'runner'` (eventos do motor
 * espelhados ao renderer para `onEvent`) sao DECISAO DE IMPLEMENTACAO R2-F6
 * do plano (opcao a do finding): o dominio tem UM broadcast e precisa de
 * discriminador explicito; esconder eventos do motor num nodeId null foi
 * rejeitado por esconder semantica no nullable.
 */
export type DynamicWorkflowStreamChunkKind =
  | 'node'
  | 'closer'
  | 'runner'
  | 'builder'
  | 'narrator';

export interface DynamicWorkflowStreamChunk {
  kind: DynamicWorkflowStreamChunkKind;
  runId: string;
  /** Presente em chunks `kind: 'node'`. */
  nodeId?: string;
  attempt?: number;
  /** Formato basico do app: text | tool_call | done (+ event/error do motor). */
  type: 'text' | 'tool_call' | 'event' | 'done' | 'error';
  content?: string;
  toolName?: string;
  /** Tipo do evento do motor quando `type: 'event'` (espelha dynamic_workflow_events.type). */
  eventType?: string;
  payload?: unknown;
  /**
   * SM-23: marca um chunk `kind: 'narrator'` como uma ENTRADA COMPLETA e autonoma de
   * marco (a "voz do Maestro" narrando um marco do run), em oposicao a um DELTA de
   * streaming da resposta do CHAT do Maestro (que cresce a mesma bolha, SM-18).
   *
   * O mesmo `kind: 'narrator'` carrega DOIS produtores: (1) a narracao de MARCO
   * (`WorkflowNarrator.narrateMark`), que emite UM chunk completo por marco; e (2) o
   * streaming do chat do Maestro (`run-maestro-chat onText`), que emite muitos chunks
   * por turno. Sem distinguir, marcos consecutivos concatenavam num unico "muro" no
   * chat. Com `final: true`, o renderer SELA cada narracao de marco na PROPRIA bolha
   * (uma entrada por marco); ausente/`false` = delta de streaming (cresce a bolha).
   */
  final?: boolean;
}

// ---------------------------------------------------------------------------
// Payloads dos 21 canais `dynamic-workflow:*` (SPEC 14/14.1)
// ---------------------------------------------------------------------------

export interface DynamicWorkflowIpcError {
  error: string;
}

/** Campos do modal/tool de criacao (SPEC 13.2 / 4.1 / 4.2). */
export interface DynamicWorkflowCreateFromSpecInput {
  projectPath: string;
  specPath?: string;
  specText?: string;
  name?: string;
  defaultGateMode?: DynamicWorkflowGateMode;
  builderAgentId?: string;
  /** `semi` default; `full` apenas explicito (13.2/22.5). */
  autonomy?: DynamicWorkflowAutonomyMode;
  /** Vinculo chat-bound quando criado pelo chat (AC-13). */
  chatSessionId?: string;
}

export interface DynamicWorkflowCreateFromWorkflowInput {
  projectPath: string;
  /** Pacote workflow.js ja existente (4.2 passo 4). */
  workflowPath: string;
  specPath?: string;
  specText?: string;
  name?: string;
  autonomy?: DynamicWorkflowAutonomyMode;
  chatSessionId?: string;
}

export type DynamicWorkflowGenerateAndStartInput =
  DynamicWorkflowCreateFromSpecInput;

export interface DynamicWorkflowReplanRequest {
  scope: 'remaining' | 'phase' | 'node';
  reason: string;
  nodeId?: string;
  instruction?: string;
}

export interface DynamicWorkflowGateDecisionInput {
  decision: 'approve' | 'reject';
  reason?: string;
  /** Payload extra auditavel persistido em gate_decisions.payload_json. */
  payload?: Record<string, unknown>;
}

export type DynamicWorkflowCreateResult =
  | { runId: string; fallback?: boolean; fallbackReason?: string }
  | DynamicWorkflowIpcError;

export type DynamicWorkflowOkResult = { ok: true } | DynamicWorkflowIpcError;

export type DynamicWorkflowValidateResult =
  | { ok: true; report: DynamicWorkflowValidationReport }
  | DynamicWorkflowIpcError;

export type DynamicWorkflowReplanResult =
  | { ok: true; definitionId?: string }
  | DynamicWorkflowIpcError;

export type DynamicWorkflowSnapshotResult =
  | DynamicWorkflowSnapshot
  | DynamicWorkflowIpcError;

// ---------------------------------------------------------------------------
// Superficie do preload (window.lionclaw.dynamicWorkflow) - SPEC 14, as 22
// assinaturas (21 invokes + onEvent do broadcast `dynamic-workflow:stream`).
// ---------------------------------------------------------------------------

/**
 * Opcoes do `resume` (DEFECT-4). Todas opcionais; sem nenhuma, `resume` re-executa
 * (comportamento legado). Reaproveita o canal `dynamic-workflow:resume` em vez de
 * criar canal novo (a golden de canais e fixa): `scheduledAt`/`delayMs` AGENDAM a
 * retomada (R2-F4); `acceptPolicyChange` aceita reusar resultados de nodes cuja
 * policy mudou (10.1).
 */
export interface DynamicWorkflowResumeOptions {
  /** Instante-alvo (ISO) da retomada agendada. */
  scheduledAt?: string;
  /** Atraso relativo em ms (alternativa a scheduledAt). */
  delayMs?: number;
  /** Aceite humano de mudanca de policy: destrava o bloqueio e reusa (10.1). */
  acceptPolicyChange?: boolean;
}

export interface DynamicWorkflowAPI {
  createFromSpec(
    data: DynamicWorkflowCreateFromSpecInput,
  ): Promise<DynamicWorkflowCreateResult>;
  createFromWorkflow(
    data: DynamicWorkflowCreateFromWorkflowInput,
  ): Promise<DynamicWorkflowCreateResult>;
  generateAndStart(
    data: DynamicWorkflowGenerateAndStartInput,
  ): Promise<DynamicWorkflowCreateResult>;
  validate(runId: string): Promise<DynamicWorkflowValidateResult>;
  start(runId: string): Promise<DynamicWorkflowOkResult>;
  pause(runId: string): Promise<DynamicWorkflowOkResult>;
  resume(
    runId: string,
    opts?: DynamicWorkflowResumeOptions,
  ): Promise<DynamicWorkflowOkResult>;
  abort(runId: string): Promise<DynamicWorkflowOkResult>;
  /**
   * SM-37 (REGRA MAXIMA): reabre um run abortado, transicionando-o para
   * `interrupted` e re-executando do checkpoint. Preserva branch/checkpoints/
   * journal; so o delete explicito apaga dados. Idempotente se ja resumivel.
   */
  reopen(runId: string): Promise<DynamicWorkflowOkResult>;
  /**
   * P0-RECOVERY (REGRA MAXIMA): apaga um run e TUDO por-run (cascade). UNICA porta
   * destrutiva; so o botao "Deletar workflow" da lista (com confirmacao) a chama.
   * Para a execucao antes de remover (idempotente). A definition NAO e tocada.
   */
  deleteRun(runId: string): Promise<DynamicWorkflowOkResult>;
  sendMessage(
    runId: string,
    message: string,
    attachments?: string[],
  ): Promise<DynamicWorkflowOkResult>;
  intervene(
    runId: string,
    intervention: DynamicWorkflowIntervention,
  ): Promise<DynamicWorkflowOkResult>;
  requestReplan(
    runId: string,
    request: DynamicWorkflowReplanRequest,
  ): Promise<DynamicWorkflowReplanResult>;
  approveGate(
    runId: string,
    gateId: string,
    decision: DynamicWorkflowGateDecisionInput,
  ): Promise<DynamicWorkflowOkResult>;
  resolveWithCloser(
    runId: string,
    reason: string,
  ): Promise<DynamicWorkflowOkResult>;
  sendCloserMessage(
    runId: string,
    message: string,
  ): Promise<DynamicWorkflowOkResult>;
  /** Human-only (caller gate da UI); valido apenas com o run em `delivered` (14.1). */
  finalizeWorkflow(runId: string): Promise<DynamicWorkflowOkResult>;
  getRun(runId: string): Promise<DynamicWorkflowRun | null>;
  getSnapshot(runId: string): Promise<DynamicWorkflowSnapshotResult>;
  listRuns(): Promise<DynamicWorkflowRun[]>;
  getNodes(runId: string): Promise<DynamicWorkflowNode[]>;
  getEvents(runId: string): Promise<DynamicWorkflowEvent[]>;
  getArtifacts(runId: string): Promise<DynamicWorkflowArtifact[]>;
  /**
   * P0-RECOVERY (SM-10/SM-22): trilha de mensagens persistidas do run, usada para
   * RE-HIDRATAR o chat do Maestro e do closer ao revisitar/reabrir um run.
   */
  getMessages(runId: string): Promise<DynamicWorkflowMessage[]>;
  /** Listener do broadcast `dynamic-workflow:stream`; retorna cleanup (convencao IPC). */
  onEvent(cb: (chunk: DynamicWorkflowStreamChunk) => void): () => void;
}
