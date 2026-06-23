/**
 * dynamic-workflows/workflow-runner.ts (SPEC-010 S11)
 *
 * O MOTOR do Dynamic Workflow Pipe (SPEC 3.1): dono da verdade operacional do
 * run. Carrega definition/manifest/workflow.js, valida (S09), decide o modo de
 * workspace (S04 preflight + S05 worktree), prepara a worktree/repo, sobe o
 * sandbox (S03) plugando a host API (workflow-host-api), conduz a maquina de
 * estados do run (10.2) e persiste tudo via CRUD (S01).
 *
 * Responsabilidades concentradas aqui (e nao na host API):
 *  - LIFECYCLE: start/pause/resume/abort + transicoes de status do run (10.2);
 *  - LOCK por run (espelho fino do lock per-projeto dos pipes; RAM-only, restart
 *    = unlock implicito). NAO edita pipeline-shared/lock.ts (o `kind` daquele
 *    lock e fechado em 'pipeline-engine'); o dominio mantem o seu proprio Map;
 *  - GATE bloqueante: registry de resolvers por (runId, gateId); a IPC
 *    approve-gate/intervene resolve a Promise que a host API esta aguardando;
 *  - COMMIT do host por node writer (8.6.1) + touched-files vs writeSet (AC-5):
 *    o hook `onWriterNodeCompleted` da host API chama de volta o runner, que
 *    commita via S05/workflow-git e devolve o worktreeCommitSha;
 *  - FECHAMENTO AUTOMATICO (R4-F2 / AC-28): gate final aprovado -> merge (worktree)
 *    ou aceite (fresh-project) + cleanup pos-merge -> run `delivered` (+ delivered_at)
 *    -> `openCloserSession` (S12) AUTOMATICO com o walkthrough da entrega;
 *  - BUDGET e METRICA (sec 7 redesign): nunca trava. O run jamais entra em
 *    `blocked` por custo; nao existe gate/override de budget. O `budget` exposto
 *    ao script (total/spent/remaining) e leitura informativa, sempre sem teto;
 *  - BOOT RECOVERY exportado `recoverInterruptedRuns()` (10.3): running ->
 *    interrupted, workspace revalidado. O WIRE da chamada no boot
 *    (electron/main/index.ts) e da S15 (dona desse arquivo); aqui so implementa
 *    e exporta.
 *
 * Containment/ABI: o runner em si NAO importa db.ts no topo do modulo de logica
 * testavel; toda CRUD/efeito entra por `WorkflowRunnerDeps` (injetada). A fabrica
 * `createDefaultRunnerDeps()` (no fim) liga os acessores reais da S01 e e o UNICO
 * ponto que toca db.ts - chamada pelo IPC handler (S11), nunca pelos testes (que
 * injetam fakes: sandbox/adapter/git/closer).
 *
 * specRefs: 3, 3.1, 7.3, 8.6.2, 8.8, 9, 10.1, 10.2, 10.3, 11, 14.1.1; AC-5, AC-8,
 *           AC-9, AC-10, AC-14, AC-16, AC-17, AC-25, AC-28.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createLogger } from '../logger';
import type {
  DynamicWorkflowManifest,
  DynamicWorkflowRun,
  DynamicWorkflowRunStatus,
  DynamicWorkflowRunPatch,
  DynamicWorkflowDefinition,
  DynamicWorkflowNodeRunUpsertInput,
  DynamicWorkflowNodeRunPatch,
  DynamicWorkflowNodeRun,
  DynamicWorkflowEvent,
  DynamicWorkflowEventInsertInput,
  DynamicWorkflowGateDecision,
  DynamicWorkflowGateDecisionInsertInput,
  DynamicWorkflowArtifact,
  DynamicWorkflowArtifactInsertInput,
  DynamicWorkflowMessageInsertInput,
  DynamicWorkflowMessage,
  DynamicWorkflowRunCostAggregate,
  DynamicWorkflowAutonomyMode,
  DynamicWorkflowResumeOptions,
  DynamicWorkflowNodeCreateInput,
  DynamicWorkflowNodeSprintPatch,
  DynamicWorkflowSprintUpsertInput,
  DynamicWorkflowSprintPatch,
  DynamicWorkflowSprintRow,
  DynamicWorkflowDefinitionPatch,
  MaterializeDynamicWorkflowSprintPlanInput,
  DynamicWorkflowPriorMaterialization,
  DynamicWorkflowJournalEntry,
  DynamicWorkflowJournalAppendInput,
} from './types';
import {
  createWorkflowHostApi,
  parseNodeOutput,
  MAX_DEV_ROUNDS_CEILING,
  type HostApiCrud,
  type HostApiDeps,
  type HostApiRunContext,
  type HostRunPatch,
  type GateGate,
  type PendingGateResolution,
} from './workflow-host-api';
import {
  resolveGateChecks,
  type GateCheckResolutionContext,
} from './workflow-gate-resolver';
import { runGateChecks, type GateCheckSpec, type CommandRunner } from './workflow-gates';
import { readNodeCheckpoint } from './workflow-checkpoints';
import type { runNodeAgent, WorkflowAdapterDeps } from './workflow-agent-adapter';
import { buildSnapshot, type SnapshotDeps } from './workflow-snapshot';
import {
  emitWorkflowEvent,
  broadcastWorkflowStreamChunk,
  type WorkflowEventsDeps,
} from './workflow-events';
import { WorkflowNarrator, type WorkflowNarratorDeps } from './workflow-narrator';
import { compileWorkflowJs } from './workflow-js-compiler';
import { validateWorkflowPackage } from './workflow-validator';
import { SCHEMAS_SUBDIR } from './workflow-builder';
import { jsonSchemaToOutputSchema } from './workflow-schema';
import { buildDevSprintNodes } from './sprint-node-factory';
import {
  runWorkflowSandbox,
  createUtilityProcessFactory,
  SANDBOX_CHILD_ENTRY_BASENAME,
  type SandboxProcessFactory,
  type WorkflowSandboxHandlers,
} from './workflow-sandbox';
import {
  probeProjectState,
  prepareWorkspace,
  recreateWorktree,
  cleanupWorktree,
  prepareSprintWorktree,
  cleanupSprintWorktree,
  type WorkspaceHandle,
  type SprintWorktreeHandle,
} from './workflow-worktree';
import {
  commitNode,
  commitWip,
  buildTouchedFilesReport,
  squashMergePostGate,
  finalizeStagedMerge,
  runGit,
  type GitRunner,
} from './workflow-git';
import { applyNonInteractiveGitEnvToProcess } from './workflow-git-env';
import {
  openCloserSession,
  finalizeWorkflow as closerFinalize,
  mergeSprintsOrdered,
  type CloserEngineDeps,
  type CloserSpawnContext,
  type SprintMergeTarget,
  type OrderedMergeReport,
} from './workflow-closer';
import {
  classifyFailureByRuntime,
  decideRetry,
  DEFAULT_RETRY_POLICY,
  type FailureClassificationInput,
  type WorkflowFailureRuntime,
} from './workflow-failure';
import { DYNAMIC_WORKFLOW_FAILURE_CLASSES } from './types';
import type { DynamicWorkflowFailureClass, DynamicWorkflowRetryPolicy } from './types';

const logger = createLogger('dynamic-workflow-runner');

// ---------------------------------------------------------------------------
// S17 (resiliencia): constantes da jornada de recuperacao (10.4 / 13.8).
// ---------------------------------------------------------------------------

/**
 * Watchdog de stall (13.8) - PISO. Sem um sinal de progresso INTRA-node (o
 * host/adapter await o agente como chamada opaca; nenhum evento sai entre
 * node-started e o terminal), "stall" nao pode ser medido como "sem progresso por
 * Xmin" SEM colapsar em "demorou". Por isso o watchdog e um NET DE SEGURANCA
 * derivado do timeout do PROPRIO node (ver `stallDelayFor`): so dispara quando a
 * attempt passou do seu deadline declarado + folga, indicando que o timeout/abort
 * de node-level falhou. Este piso cobre nodes que nao declaram timeout (timeoutMs
 * 0/ausente): 3min e um teto razoavel para um node sem deadline proprio.
 *
 * (Antes do painel-final isto era um TETO FIXO de 3min armado em node-started e so
 * cancelado no terminal; como o template canonico usa timeoutMs=20min, TODO coder
 * legitimo era auto-pausado aos 3min. O fix deriva o limite do timeout do node.)
 */
const STALL_WATCHDOG_FLOOR_MS = 3 * 60 * 1000;

/**
 * Folga somada ao timeout do node antes do watchdog considerar stall. O node tem o
 * SEU proprio timeout/abort (adapter/executor); o watchdog so age se aquele falhar.
 * A folga evita corrida com o abort de node-level no limite exato do deadline.
 */
const STALL_WATCHDOG_GRACE_MS = 60 * 1000;

/**
 * Limite efetivo do watchdog para um node: o MAIOR entre o piso e (timeout do node
 * + folga). Node sem timeout (0/ausente/invalido) cai no piso. Garante que um node
 * legitimo de longa duracao (ex: coder com timeoutMs=20min) NUNCA seja pausado por
 * stall antes de exceder o proprio deadline + folga.
 */
export function stallDelayFor(nodeTimeoutMs: number | undefined): number {
  const t =
    typeof nodeTimeoutMs === 'number' && Number.isFinite(nodeTimeoutMs) && nodeTimeoutMs > 0
      ? nodeTimeoutMs
      : 0;
  return Math.max(STALL_WATCHDOG_FLOOR_MS, t > 0 ? t + STALL_WATCHDOG_GRACE_MS : 0);
}

// ---------------------------------------------------------------------------
// Lock por run (RAM-only, dominio proprio - NAO edita pipeline-shared/lock.ts)
// ---------------------------------------------------------------------------

const activeRunLocks = new Set<string>();

/** Adquire o lock do run (estrito). false se ja lockado. */
function acquireRunLock(runId: string): boolean {
  if (activeRunLocks.has(runId)) return false;
  activeRunLocks.add(runId);
  return true;
}

function releaseRunLock(runId: string): void {
  activeRunLocks.delete(runId);
}

export function isWorkflowRunLocked(runId: string): boolean {
  return activeRunLocks.has(runId);
}

/** FOR TESTING ONLY. Limpa os locks de run em memoria. */
export function _resetRunLocksForTesting(): void {
  if (process.env['NODE_ENV'] !== 'test' && !process.env['VITEST']) {
    throw new Error('_resetRunLocksForTesting so pode ser chamado em ambiente de teste');
  }
  activeRunLocks.clear();
}

// ---------------------------------------------------------------------------
// Dependencias injetadas (CRUD da S01 + servicos + sandbox/git/closer).
// ---------------------------------------------------------------------------

export interface WorkflowRunnerCrud {
  getRun: (runId: string) => DynamicWorkflowRun | null;
  getDefinition: (definitionId: string) => DynamicWorkflowDefinition | null;
  listRunsByStatus: (status: DynamicWorkflowRunStatus) => DynamicWorkflowRun[];
  setRunStatus: (runId: string, status: DynamicWorkflowRunStatus) => void;
  updateRun: (runId: string, patch: DynamicWorkflowRunPatch) => void;
  upsertNodeRun: (input: DynamicWorkflowNodeRunUpsertInput) => DynamicWorkflowNodeRun;
  updateNodeRun: (id: string, patch: DynamicWorkflowNodeRunPatch) => void;
  listNodeRuns: (runId: string) => DynamicWorkflowNodeRun[];
  insertEvent: (input: DynamicWorkflowEventInsertInput) => DynamicWorkflowEvent;
  recentEvents: (runId: string, limit: number) => DynamicWorkflowEvent[];
  insertGateDecision: (
    input: DynamicWorkflowGateDecisionInsertInput,
  ) => DynamicWorkflowGateDecision;
  registerArtifact: (
    input: DynamicWorkflowArtifactInsertInput,
  ) => DynamicWorkflowArtifact;
  insertMessage: (input: DynamicWorkflowMessageInsertInput) => DynamicWorkflowMessage;
  listMessages: (runId: string) => DynamicWorkflowMessage[];
  costAggregate: (runId: string) => DynamicWorkflowRunCostAggregate;
  // --- CRUD de RUNTIME (SPEC-010 redesign sec 5.1, ADITIVO/OPCIONAL) ---------
  // OPCIONAIS por containment aditivo: os fakes de teste do runner pre-redesign
  // nao as fornecem; a fabrica de producao (buildRunnerCrud) liga as 4 reais.
  // Ausentes => materializeSprintPlan falha controlada (host nao configurado).
  /**
   * Cria os nodes de DEV materializados (createDynamicWorkflowNode por node).
   * Idempotente no resume: pula os que ja existem por (definitionId, nodeId).
   */
  createNodes?: (definitionId: string, nodes: DynamicWorkflowNodeCreateInput[]) => void;
  /** Patch da definition (manifest expandido + hash); reusa updateDynamicWorkflowDefinition. */
  updateDefinition?: (definitionId: string, patch: DynamicWorkflowDefinitionPatch) => void;
  /** Upsert das linhas de dynamic_workflow_sprints do plano corrente (sec 10). */
  persistSprints?: (sprints: DynamicWorkflowSprintUpsertInput[]) => void;
  /** Patch ADITIVO da metadata de sprint de um node materializado (sprint_id/round_index). */
  setNodeSprintMeta?: (
    definitionId: string,
    nodeId: string,
    patch: DynamicWorkflowNodeSprintPatch,
  ) => void;
  /**
   * FIX-F1b: materializacao TRANSACIONAL (os 4 passos num unico db.transaction()).
   * Producao liga em `materializeDynamicWorkflowSprintPlan` (db.ts); o host-api a
   * PREFERE sobre as 4 callbacks soltas. Ausente => fallback nao-atomico legado.
   */
  materializeSprintPlan?: (input: MaterializeDynamicWorkflowSprintPlanInput) => void;
  /**
   * FIX-F1a: reconstroi o estado DURAVEL da ultima materializacao (plan_version/
   * plan_hash + sprintNodeIds por sprint_id) para HIDRATAR a idempotencia do
   * resume. Producao liga em `getDynamicWorkflowPriorMaterialization` (db.ts).
   * Ausente => sem hidratacao (start fresco; o Map nasce vazio como antes).
   */
  getPriorMaterialization?: (
    runId: string,
    definitionId: string,
  ) => DynamicWorkflowPriorMaterialization | null;
  // --- Estado de worktree POR SPRINT (F5b, ADITIVO/OPCIONAL) -----------------
  // Producao liga em updateDynamicWorkflowSprint / listDynamicWorkflowSprints
  // (db.ts, F5a). Ausentes => paralelismo por sprint degrada para sequencial
  // (sem worktree dedicada; o run roda na worktree unica como antes).
  /** Patch de worktree/merge de UMA sprint (worktree_path/branch/base_sha/head_sha/merge_status). */
  updateSprintMerge?: (
    runId: string,
    sprintId: string,
    patch: DynamicWorkflowSprintPatch,
  ) => void;
  /** Sprints do run em ordem de index (re-hidrata worktrees no resume / merge ordenado). */
  listSprints?: (runId: string) => DynamicWorkflowSprintRow[];
  // --- Journal ORDENADO de chamadas (SPEC-010 F2 sec 3.2/D-8, ADITIVO/OPCIONAL) -
  // OPCIONAIS por containment aditivo: fakes de teste do runner pre-F2 nao as
  // fornecem; a fabrica de producao (buildRunnerCrud) liga as 3 reais. Ausentes
  // => o resume cai no comportamento sem-journal (cache per-node de output real),
  // sem reuso por prefixo (start do zero, nunca incorreto).
  /** APPEND-ONLY: grava UMA entrada do journal por (runId, callIndex). */
  appendJournalEntry?: (input: DynamicWorkflowJournalAppendInput) => void;
  /** Le o journal ORDENADO de um run (call_index crescente). */
  listJournalEntries?: (runId: string) => DynamicWorkflowJournalEntry[];
  /** Invalida o SUFIXO: remove entradas com call_index >= fromIndex (1o desvio). */
  truncateJournalFrom?: (runId: string, fromIndex: number) => void;
}

export interface WorkflowRunnerDeps {
  crud: WorkflowRunnerCrud;
  /** Factory do processo do sandbox (default: utilityProcess real). Testes injetam fake. */
  sandboxFactory?: SandboxProcessFactory;
  /** GitRunner injetavel (default: runGit real). Testes injetam repo em tmpdir/fake. */
  git?: GitRunner;
  /** Broadcast IPC real (emitIPC). Testes injetam captura. */
  emitIPC?: (channel: string, payload: unknown) => void;
  /** Append do events.jsonl (best-effort). Opcional. */
  appendJsonl?: (runId: string, line: string) => void;
  /** Turno do agente closer (adapter S08, wiring do runner). Injetado no fechamento. */
  closerDeps?: Partial<CloserEngineDeps>;
  /**
   * Adapter de execucao de node (S08). Default: o `runNodeAgent` real (que liga
   * no agent-runtime/SDK). Os testes injetam um fake para nao arrastar db.ts/SDK
   * (ABI trap). Repassado a host API por execucao.
   */
  runNodeAgent?: typeof runNodeAgent;
  /** Deps do adapter (backends/resolver injetaveis). Repassado a host API. */
  adapterDeps?: WorkflowAdapterDeps;
  /**
   * Runner de comando dos checks de gate (typecheck/test) usado na revalidacao
   * mecanica da staging (8.6.2 passo 3). Default: spawnSync real do runGateChecks.
   * Os testes injetam um fake deterministico para nao spawnar processo de verdade.
   */
  runGateCommand?: CommandRunner;
  /** Resolve o caminho do entry do filho do sandbox empacotado. */
  sandboxChildEntry?: () => string;
  /** Relogio ISO injetavel. */
  now?: () => string;
  /** Gera ids de row. */
  generateId?: (prefix: string) => string;
  // --- S17 (resiliencia): deps ADITIVAS injetaveis (defaults reais no IPC) ---
  /**
   * S17/R2-F4: agenda um callback para `delayMs` no futuro e devolve um handle de
   * cancelamento. Default: setTimeout/clearTimeout reais. Os testes injetam um
   * timer FAKE (vi.useFakeTimers ou um agendador manual) para provar o disparo do
   * backoff e da retomada agendada SEM esperar tempo real.
   */
  scheduleTimer?: (delayMs: number, cb: () => void) => WorkflowTimerHandle;
  /**
   * S17/10.1: resolve o `policyHash` EFETIVO que o node TERIA agora (config real
   * do agente + runtime + MCP + sandbox + writeSet + mecanismo da matriz 8.7).
   * Usado para invalidacao de cache por mudanca de policy (cache-invalidated:
   * policy-changed). Default real (no IPC) liga em deriveNodeExecutionPolicy +
   * resolver de agente; null = nao foi possivel resolver (trata como "mudou").
   * Os testes injetam um fake deterministico.
   */
  resolvePolicyHashForNode?: (input: {
    runId: string;
    nodeId: string;
    manifest: DynamicWorkflowManifest;
    definition: DynamicWorkflowDefinition;
  }) => string | null;
  /**
   * S17/14.1.1: valida o agente novo do switch-agent (catalogo + preflight 8.7 +
   * comparacao de permissao efetiva). Default real (no IPC) liga no catalogo de
   * agentes + preflightNode + deriveNodeExecutionPolicy. Os testes injetam o
   * veredito (agente existe? preflight OK? amplia permissao?).
   */
  validateSwitchAgent?: (input: {
    nodeId: string;
    newAgentId: string;
    manifest: DynamicWorkflowManifest;
  }) => SwitchAgentValidation;
  /**
   * S17: persiste a NOVA definition version do switch-agent (parent/supersedes,
   * 12.1/22.7) e devolve o id da nova. Default real (no IPC) liga na CRUD de
   * definition. Os testes injetam um capturador (CRUD fake).
   */
  persistSwitchedDefinition?: (input: {
    prevDefinition: DynamicWorkflowDefinition;
    nodeId: string;
    newAgentId: string;
  }) => { newDefinitionId: string };
  /**
   * Inc2: deps do narrador IA do cockpit (additive). Quando presentes COM
   * `narrate`, o runner narra marcos do run (node iniciou/terminou, fase mudou,
   * gate, falha) como chunk `kind: 'narrator'`. Ausente = sem narracao (o
   * narrador e 100% opcional; producao liga via runner-deps, testes injetam fake
   * ou omitem). NUNCA pode derrubar o run (best-effort no proprio narrador).
   */
  narratorDeps?: WorkflowNarratorDeps;
  /**
   * SPEC-010 redesign sec 5.1: ids dos agentes ATIVOS no catalogo. A
   * materializacao (`materializeSprintPlan`) revalida o grafo expandido como
   * pacote runtime (equivalente do `validateWorkflowPackage`) e precisa do
   * catalogo para checar que os `coderAgentId`/validatorAgentIds dos nodes de DEV
   * existem (risco 10). Default real (no IPC/runner-deps) liga em `getAllAgents`
   * filtrando ativos; os testes injetam um conjunto fixo. Ausente => a checagem de
   * existencia de agente e PULADA na materializacao (warning, nao reprova - igual
   * ao validator quando o catalogo nao e fornecido). O runner em si NAO importa
   * db.ts (containment/ABI), por isso vem por injecao.
   */
  loadActiveAgentIds?: () => string[];
  // --- F4b (edicao-ao-vivo transacional do Maestro): deps ADITIVAS/OPCIONAIS ---
  /**
   * F4b passo 2/5 (SPEC sec 4.3): materializa o pacote EDITADO num run dir NOVO
   * (path fixo `<runDir>/revisions/<revId>/`), gravando workflow.js + manifest +
   * schemas (reusa `materializeBuilderPackage`) e devolvendo os caminhos + o
   * `manifestHash` da nova revisao. Producao liga em `materializeEditedPackageReal`
   * (IPC, que tem fs + builder); os testes injetam um fake que so devolve paths
   * deterministicos sem tocar disco. Ausente => editCoordinator recusa (host nao
   * montado para a edicao transacional).
   */
  materializeEditedPackage?: (input: {
    projectPath: string;
    revisionId: string;
    workflowJsSource: string;
    manifestJson: string;
  }) => {
    workflowJsPath: string;
    manifestPath: string;
    manifestJson: string;
    manifestHash: string;
    schemaPaths: string[];
  };
  /**
   * F4b passo 5 (SPEC sec 4.3): cria a NOVA definition version AUDITAVEL com a
   * cadeia parent/supersedes (22.7), apontando para o pacote ja materializado.
   * Producao liga em `createEditedDefinitionReal` (IPC: createDynamicWorkflowDefinition
   * + updateDynamicWorkflowDefinition); os testes injetam um capturador. Ausente =>
   * editCoordinator recusa.
   */
  createEditedDefinition?: (input: {
    prevDefinition: DynamicWorkflowDefinition;
    revisionId: string;
    workflowJsPath: string;
    manifestPath: string;
    manifestJson: string;
    manifestHash: string;
  }) => { newDefinitionId: string };
  /**
   * F4b passo 5 (SPEC sec 4.3): RE-APONTA o run para a nova definition (o
   * `definition_id` e imutavel pelo patch tipado do run de proposito; ver
   * `repointDynamicWorkflowRunDefinition`). Producao liga na CRUD real; os testes
   * injetam um capturador. Ausente => editCoordinator recusa (sem reapontar = o
   * resume rodaria a topologia ANTIGA, exatamente o bug do request-replan).
   */
  repointRunDefinition?: (runId: string, definitionId: string) => void;
}

/** Handle de cancelamento de um timer agendado (S17). */
export interface WorkflowTimerHandle {
  cancel: () => void;
}

/**
 * Opcoes do `resume` (S17/DEFECT-4). Alias do tipo compartilhado
 * `DynamicWorkflowResumeOptions` (src/types) - fonte unica para preload/IPC/runner.
 * Todas opcionais; sem nenhuma, `resume` re-executa (comportamento legado).
 * `scheduledAt`/`delayMs` agendam (R2-F4, reusam o canal resume sem golden nova);
 * `acceptPolicyChange` destrava o bloqueio de policy-changed (10.1).
 */
export type ResumeOptions = DynamicWorkflowResumeOptions;

/** Veredito da validacao do switch-agent (S17/14.1.1). */
export interface SwitchAgentValidation {
  /** Agente novo existe no catalogo (risco 10). */
  exists: boolean;
  /** Preflight 8.7 do node com o runtime do agente novo passou. */
  preflightOk: boolean;
  /** O agente novo amplia a permissao efetiva do node -> exige gate humano (14.1.1). */
  expandsPermission: boolean;
  /** Mensagem de bloqueio quando exists=false/preflightOk=false. */
  reason?: string;
}

/**
 * Entrada da edicao-ao-vivo transacional do Maestro (F4b / SPEC sec 4.3).
 * `workflowJsSource` e o JS reescrito (obrigatorio); `manifestJson` e o manifest
 * novo (opcional - quando o Maestro so mexe no JS, defaulta para o manifest da
 * definition corrente, que e o CONTRATO 22.3). `reason` entra na trilha auditavel.
 */
export interface EditCoordinatorInput {
  workflowJsSource: string;
  manifestJson?: string;
  reason: string;
}

/**
 * Resultado da edicao transacional. `ok=true` -> nova revisao auditavel aplicada
 * e run re-apontado (pronto para resume). `ok=false` -> o run NAO foi mutado e
 * `error` traz o motivo REAL (compile/validate/quiescence), nunca uma frase
 * generica.
 */
export type EditCoordinatorResult =
  | {
      ok: true;
      newDefinitionId: string;
      revisionId: string;
      manifestHash: string;
    }
  | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Resultado das operacoes do runner (contrato com o IPC; nunca throw em fluxo).
// ---------------------------------------------------------------------------

export type RunnerResult = { ok: true } | { error: string };

function ok(): RunnerResult {
  return { ok: true };
}
function err(message: string): RunnerResult {
  return { error: message };
}

function defaultNow(): string {
  return new Date().toISOString();
}
function defaultGenerateId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

/** Timer real (setTimeout) com handle de cancelamento (S17). Testes injetam fake. */
function defaultScheduleTimer(delayMs: number, cb: () => void): WorkflowTimerHandle {
  const handle = setTimeout(cb, Math.max(0, delayMs));
  // Nao segura o event loop do processo (best-effort; unref pode nao existir em
  // todo runtime, por isso o guard).
  if (typeof (handle as { unref?: () => void }).unref === 'function') {
    (handle as { unref: () => void }).unref();
  }
  return { cancel: () => clearTimeout(handle) };
}

// ---------------------------------------------------------------------------
// Estado em RAM de um run ativo (abort + gate resolvers + custo agregado).
// ---------------------------------------------------------------------------

interface ActiveRunState {
  runId: string;
  abortController: AbortController;
  /** Resolvers de gate bloqueante por gateId (resolvidos por approveGate/intervene). */
  gateResolvers: Map<string, (resolution: PendingGateResolution) => void>;
  /** Teto de budget: sempre 0 (sem teto). Budget e metrica, nunca trava (sec 7). */
  budgetTotalUsd: number;
  /** Modo de pausa pedido (pause = interrupted; abort = aborted). */
  stopReason: 'pause' | 'abort' | null;
  workspace: WorkspaceHandle | null;
  manifest: DynamicWorkflowManifest;
  definition: DynamicWorkflowDefinition;
  /**
   * Uniao acumulada dos arquivos tocados pelos node writers (relativos ao repo),
   * alimentada por commitWriterNode. Fonte SINCRONA do `touchedFiles` na resolucao
   * dos checks de containment do gate (workflow-gate-resolver): o resolver e sync,
   * git e async, entao o runner acumula a cada commit de node. Persiste so em RAM
   * (resume re-deriva pelos commits ao re-executar do checkpoint).
   */
  touchedFiles: Set<string>;
  /**
   * F5b (SPEC 3.4 / D-3): worktree DEDICADA por sprint paralela, indexada por
   * sprintIndex. Populada por `ensureSprintWorktree` (prepara + persiste via F5a)
   * e consumida pelo seam `resolveSprintCwd` do host (cwd dos writers amarrado por
   * sprint). RAM-only; o estado DURAVEL (worktree_path/branch/base_sha) vive em
   * `dynamic_workflow_sprints` (F5a), entao o resume re-hidrata daqui via DB.
   */
  sprintWorktrees: Map<number, SprintWorktreeHandle>;
}

// ---------------------------------------------------------------------------
// O runner.
// ---------------------------------------------------------------------------

export class WorkflowRunner {
  private readonly deps: WorkflowRunnerDeps;
  private readonly now: () => string;
  private readonly generateId: (prefix: string) => string;
  private readonly active = new Map<string, ActiveRunState>();
  /**
   * #G (gate orfao pos-restart): inbox de decisoes de gate pre-gravadas, keyed por
   * `${runId}::${gateId}`. Um restart esvazia o `active` (RAM), entao o resolver da
   * Promise do gate some e aprovar/rejeitar batia em "run nao esta aguardando gate"
   * (deadlock: resume recusava blocked, boot recovery so cuidava de running). Agora
   * approveGate, ao nao achar o `active` (orfao), GRAVA a decisao convertida aqui e
   * re-roda o coordinator pelo journal (nodes completados = cache, sem re-pagar) ate
   * RE-ALCANCAR o gate; o `gateGate.awaitDecision` consulta este inbox ANTES de
   * bloquear e resolve na hora (race-free: o inbox e populado ANTES do resume). RAM-
   * only: a decisao e aplicada no mesmo processo logo apos gravar.
   */
  private readonly gateInbox = new Map<string, PendingGateResolution>();
  private readonly scheduleTimer: (delayMs: number, cb: () => void) => WorkflowTimerHandle;
  /**
   * S17: timers de backoff de retry e de retomada agendada por run (RAM-only,
   * espelha o lock - restart = re-arme pelo boot recovery). UM timer por run:
   * agendar nova retomada cancela a anterior (idempotente).
   */
  private readonly pendingTimers = new Map<string, WorkflowTimerHandle>();
  /** S17: watchdog de stall por run (13.8). */
  private readonly stallTimers = new Map<string, WorkflowTimerHandle>();
  /**
   * Cache do context bundle por definitionId (protectedPaths + baseline maxErrors)
   * para a resolucao dos checks de gate. null = bundle ausente/ilegivel (degrada).
   * RAM-only; lido uma vez por run.
   */
  private readonly bundleCache = new Map<
    string,
    {
      protectedPaths: string[];
      baselineMaxErrorsByCommand: Record<string, number>;
      agentCatalog: Array<{ id: string; name: string; description?: string }>;
      hasBuildScript: boolean;
    } | null
  >();
  /**
   * Inc2: narrador IA do cockpit (best-effort). null quando nenhuma `narratorDeps`
   * foi injetada (narrador desligado). Instanciado UMA vez no construtor.
   */
  private readonly narrator: WorkflowNarrator | null;
  /**
   * Inc2: ultimo trecho do stream de TEXTO do node por run, para o digest do
   * narrador. RAM-only, sobrescrito a cada chunk de texto; lido no marco. Buffer
   * curto (so o tail interessa). Limpo no fim do run (forgetNarratorState).
   */
  private readonly nodeStreamExcerpt = new Map<string, string>();

  constructor(deps: WorkflowRunnerDeps) {
    this.deps = deps;
    this.now = deps.now ?? defaultNow;
    this.generateId = deps.generateId ?? defaultGenerateId;
    this.scheduleTimer = deps.scheduleTimer ?? defaultScheduleTimer;
    this.narrator = deps.narratorDeps ? new WorkflowNarrator(deps.narratorDeps) : null;
  }

  // --- emissor de eventos do dominio (events.ts) -----------------------

  private eventsDeps(): WorkflowEventsDeps {
    return {
      insertEvent: this.deps.crud.insertEvent,
      emit: this.deps.emitIPC ?? (() => {}),
      appendJsonl: this.deps.appendJsonl,
    };
  }

  private emit(input: {
    runId: string;
    type: string;
    nodeId?: string | null;
    phaseId?: string | null;
    payload?: unknown;
  }): void {
    emitWorkflowEvent(this.eventsDeps(), input);
    // S17/13.8: liga o watchdog de stall ao ciclo de vida do node. O host emite
    // `node-started` quando a attempt entra em `running` (arma o watchdog, com o
    // timeout do node vindo no payload) e `node-completed`/`node-failed`/
    // `node-cache-hit` quando sai (cancela). Assim o watchdog so vive durante uma
    // attempt ativa; passado o limite derivado do timeout do node (net de
    // seguranca) ele avisa (`node-stalled`) e pausa. Idempotente (1 por run).
    this.syncStallWatchdogFromEvent(
      input.runId,
      input.type,
      input.nodeId ?? null,
      input.payload,
    );
    // Inc2: narrador IA do cockpit (best-effort, fire-and-forget). Roda APOS a
    // persistencia/broadcast do evento para nao adiar o fluxo do motor. O proprio
    // narrador filtra marcos + throttle + try/catch; aqui nada pode propagar.
    this.feedNarrator(input.runId, input.type, input.nodeId ?? null, input.payload);
  }

  /**
   * Inc2: alimenta o narrador a partir de um evento do motor (best-effort total).
   * Monta o digest com fase/node/agente do payload + eventos recentes (CRUD) +
   * ultimo trecho de stream do node, e dispara `narrateMark` sem aguardar (o run
   * NUNCA espera o narrador). Erro aqui e engolido: jamais derruba o motor.
   */
  private feedNarrator(
    runId: string,
    eventType: string,
    nodeId: string | null,
    payload: unknown,
  ): void {
    const narrator = this.narrator;
    if (!narrator || !narrator.enabled) return;
    try {
      if (!narrator.shouldNarrate(runId, eventType)) return;
      const state = this.active.get(runId);
      const abortSignal = state?.abortController.signal ?? new AbortController().signal;
      // agentId/phase do payload do node-started (quando presente); senao do run.
      let agentId: string | null = null;
      let phaseId: string | null = null;
      if (payload && typeof payload === 'object') {
        const p = payload as { agentId?: unknown; phaseId?: unknown };
        if (typeof p.agentId === 'string') agentId = p.agentId;
        if (typeof p.phaseId === 'string') phaseId = p.phaseId;
      }
      const run = this.deps.crud.getRun(runId);
      if (!phaseId) phaseId = run?.currentPhaseId ?? null;
      const recentEvents = (() => {
        try {
          return this.deps.crud.recentEvents(runId, 8);
        } catch {
          return [];
        }
      })();
      void narrator.narrateMark(
        {
          runId,
          eventType,
          phaseId,
          nodeId,
          agentId,
          recentEvents,
          nodeStreamExcerpt: this.nodeStreamExcerpt.get(runId) ?? null,
        },
        abortSignal,
      );
    } catch {
      // Best-effort absoluto: nenhum caminho do narrador pode tocar o motor.
    }
  }

  /**
   * Inc2: acumula o TAIL do texto do node para o digest do narrador (RAM-only).
   * So chunks de texto interessam; o buffer fica curto (tail), barato e descartavel.
   * Best-effort: ausente do narrador = digest sem trecho do node, sem mais.
   */
  private captureNodeStreamExcerpt(
    runId: string,
    type: string,
    content: string | undefined,
  ): void {
    if (!this.narrator || type !== 'text' || !content) return;
    const MAX = 1200;
    const prev = this.nodeStreamExcerpt.get(runId) ?? '';
    const next = (prev + content).slice(-MAX);
    this.nodeStreamExcerpt.set(runId, next);
  }

  /** Inc2: limpa o estado RAM do narrador para um run encerrado. Best-effort. */
  private forgetNarratorState(runId: string): void {
    this.nodeStreamExcerpt.delete(runId);
    this.narrator?.forget(runId);
  }

  /**
   * S17/13.8: arma/cancela o watchdog de stall a partir de um evento de node. O
   * `node-started` ARMA (node entrou em `running`) usando o `timeoutMs` do node que
   * vem no payload (limite derivado via `stallDelayFor`); os eventos terminais do
   * node CANCELAM (concluiu, falhou ou cache-hit). Eventos sem nodeId nao mexem.
   * Mantido a parte do `emit` para o teste poder dirigir o watchdog direto
   * (startStallWatchdog) sem depender do roteamento.
   */
  private syncStallWatchdogFromEvent(
    runId: string,
    type: string,
    nodeId: string | null,
    payload?: unknown,
  ): void {
    if (type === 'node-started' && nodeId) {
      // O host poe o timeout do node no payload de node-started; deriva o limite do
      // watchdog dele (net de seguranca acima do deadline do node). Ausente = piso.
      const nodeTimeoutMs =
        payload && typeof payload === 'object' && 'timeoutMs' in payload
          ? (payload as { timeoutMs?: unknown }).timeoutMs
          : undefined;
      this.startStallWatchdog(
        runId,
        nodeId,
        typeof nodeTimeoutMs === 'number' ? nodeTimeoutMs : undefined,
      );
      return;
    }
    if (
      type === 'node-completed' ||
      type === 'node-failed' ||
      type === 'node-cache-hit'
    ) {
      this.cancelStallWatchdog(runId);
    }
  }

  // --- start ------------------------------------------------------------

  /**
   * Inicia (ou retoma) a execucao de um run. Carrega definition/manifest/js,
   * decide o modo de workspace, prepara o terreno, sobe o sandbox plugando a host
   * API e conduz ate concluir/bloquear. Idempotente: start de run ja `running`
   * e no-op com aviso. Em erro, retorna `{ error }` (nunca throw).
   */
  async start(runId: string): Promise<RunnerResult> {
    const run = this.deps.crud.getRun(runId);
    if (!run) return err(`run nao encontrado: ${runId}`);
    if (run.status === 'running') {
      logger.warn({ runId }, 'start de run ja running (no-op idempotente)');
      return ok();
    }
    if (run.status === 'delivered') {
      return err(`run ${runId} ja entregue (fase de fechamento); use finalize/closer, nao start`);
    }
    if (run.status === 'completed' || run.status === 'aborted') {
      return err(`run ${runId} esta em estado terminal (${run.status})`);
    }
    if (!acquireRunLock(runId)) {
      return err(`run ${runId} ja esta em execucao (lock ativo)`);
    }

    // SM-28: semeia o git nao-interativo no process.env do main ANTES de qualquer
    // node rodar. Os agentes de node (validador/coder) rodam git via Bash em
    // subprocessos forkados a partir do main (SDK/sandbox herdam process.env);
    // sem isto, um git que tentasse SSH num host-key desconhecido recebia o prompt
    // interativo ("Are you sure you want to continue connecting (yes/no)?") e o node
    // ficava PENDURADO esperando um stdin que nunca vem. Com o env semeado, o git
    // FALHA RAPIDO. Idempotente (mesmas chaves/valores) - barato reaplicar a cada start.
    applyNonInteractiveGitEnvToProcess();

    const definition = this.deps.crud.getDefinition(run.definitionId);
    if (!definition) {
      releaseRunLock(runId);
      return err(`definition nao encontrada: ${run.definitionId}`);
    }

    let manifest: DynamicWorkflowManifest;
    let transformedSource: string;
    try {
      manifest = JSON.parse(definition.manifestJson) as DynamicWorkflowManifest;
      const source = readFileSync(definition.workflowJsPath, 'utf8');
      const compiled = compileWorkflowJs(source);
      if (!compiled.ok) {
        releaseRunLock(runId);
        const reason = compiled.errors.map((e) => e.message).join('; ');
        this.failRun(runId, `workflow.js invalido na revalidacao: ${reason}`);
        return err(`workflow.js invalido: ${reason}`);
      }
      transformedSource = compiled.transformedSource;
    } catch (e) {
      releaseRunLock(runId);
      const message = e instanceof Error ? e.message : String(e);
      this.failRun(runId, `falha ao carregar/compilar workflow.js: ${message}`);
      return err(message);
    }

    // Prepara o workspace (8.6): decide modo + worktree/repo + base commit.
    let workspace: WorkspaceHandle;
    try {
      const probe = await probeProjectState(definition.projectPath, this.deps.git ?? runGit);
      workspace = await prepareWorkspace(
        { runId, projectPath: definition.projectPath, probe },
        this.deps.git ?? runGit,
      );
    } catch (e) {
      releaseRunLock(runId);
      const message = e instanceof Error ? e.message : String(e);
      this.failRun(runId, `falha ao preparar o workspace: ${message}`);
      return err(message);
    }

    // Persiste o modo/base/worktree no run (composto, D3).
    this.deps.crud.updateRun(runId, {
      status: 'running',
      workspaceMode: workspace.mode,
      baseBranch: workspace.baseBranch,
      baseCommitSha: workspace.baseCommitSha,
      baseWorktreeHash: workspace.baseWorktreeHash,
      worktreePath: workspace.worktreePath,
      worktreeBranch: workspace.worktreeBranch,
      startedAt: run.startedAt ?? this.now(),
    });

    // SPEC-010 redesign sec 7: budget e metrica, nunca teto. O run nasce SEM teto
    // (0); o `budget` exposto ao script reporta total 0 / remaining 0 e nada
    // estoura. Mantido no state so para alimentar o snapshot informativo do ctx.
    const budgetTotalUsd = 0;
    const state: ActiveRunState = {
      runId,
      abortController: new AbortController(),
      gateResolvers: new Map(),
      budgetTotalUsd,
      stopReason: null,
      workspace,
      manifest,
      definition,
      touchedFiles: new Set<string>(),
      sprintWorktrees: new Map<number, SprintWorktreeHandle>(),
    };
    // F5b: re-hidrata as worktrees de sprint JA amarradas (resume) do DURAVEL (F5a),
    // para que `resolveSprintCwd` aponte para a worktree certa sem re-preparar.
    this.hydrateSprintWorktrees(state);
    this.active.set(runId, state);

    this.emit({ runId, type: 'run-started', payload: { mode: workspace.mode } });

    // Executa o sandbox (fora do lock release: o run roda ate concluir/bloquear).
    void this.execute(state, transformedSource).finally(() => {
      // O lock so e liberado quando o sandbox SAI de cena (o child terminou). Dois
      // grupos liberam:
      //  - terminais (completed/delivered/aborted/failed): run encerrado;
      //  - PARADOS-RESUMIVEIS (paused/interrupted): o sandbox ja terminou (foi
      //    abortado pela pausa ou pelo provider-failure); o run esta parado mas
      //    PRESERVADO e RECUPERAVEL. SEM liberar aqui, o resume()->start() bate no
      //    lock ainda preso e NUNCA re-executa (bug do "resume nao re-executa").
      // SO `blocked` mantem o lock: ali o child SEGUE VIVO aguardando a decisao do
      // gate (a Promise de awaitDecision esta pendente no MESMO execute()); aprovar/
      // rejeitar resolve a Promise e o mesmo ciclo continua, sem novo start().
      const current = this.deps.crud.getRun(runId);
      const status = current?.status;
      if (status === 'blocked') return; // gate vivo: mantem lock + active.
      if (
        status === 'completed' ||
        status === 'delivered' ||
        status === 'aborted' ||
        status === 'failed' ||
        status === 'paused' ||
        status === 'interrupted'
      ) {
        this.active.delete(runId);
        releaseRunLock(runId);
        // Inc2: run em estado terminal -> descarta o estado RAM do narrador.
        this.forgetNarratorState(runId);
      }
    });

    return ok();
  }

  /**
   * Conduz UM ciclo do sandbox para um run ativo. A host API e plugada com os
   * hooks de commit-por-node (8.6.1/AC-5), gate bloqueante e fechamento
   * automatico (R4-F2). Resolve quando o sandbox termina (result/fatal/kill).
   */
  private async execute(state: ActiveRunState, transformedSource: string): Promise<void> {
    const { runId, manifest, workspace } = state;
    const runDir = this.runDirOf(state.definition.projectPath, runId);

    const hostCtx: HostApiRunContext = {
      runId,
      manifest,
      // SPEC-010 redesign sec 5.1: contexto do plano de sprints. definitionId +
      // projectPath habilitam materializeSprintPlan a gravar nodes/definition e a
      // checar containment do writeSetHint. catalogAgentIds/schemaFileNames e a
      // fabrica buildSprintNodes vem do template/builder plan-driven (passo 4 da
      // ordem de construcao, sec 14): ate la, materializeSprintPlan falha
      // controlada (sem fabrica = sem expansao) e validateSprintPlan ja roda.
      definitionId: state.definition.id,
      projectPath: state.definition.projectPath,
      sprintPlanConfig: this.readSprintPlanConfig(state),
      // FIX-F1a (BLOCKER): hidrata a idempotencia da materializacao a partir do
      // DURAVEL. Sem isto o Map `materialized` do host-api nasce vazio a cada
      // execute() e o RESUME re-materializa (duplica nodes). Lemos plan_version/
      // plan_hash + sprintNodeIds (reconstruidos de dynamic_workflow_sprints/_nodes)
      // do DB; o host-api semeia o Map + planVersionCounter/lastValidatedHash para o
      // re-validate produzir a MESMA versao+hash e o no-op idempotente acertar.
      priorMaterialized:
        this.deps.crud.getPriorMaterialization?.(runId, state.definition.id) ??
        undefined,
      // SPEC-010 redesign sec 5.1 (FASE 4a-C2): catalogo de agentes ATIVOS + nomes
      // de schema do pacote -> a materializacao revalida o grafo de DEV como pacote
      // runtime (agentIds existem, schemaRefs existem). catalogo via dep injetada
      // (runner nao importa db.ts); schemaFileNames lidos do `schemas/` do pacote.
      catalogAgentIds: this.deps.loadActiveAgentIds?.(),
      schemaFileNames: this.schemaFileNamesForRun(state.definition),
      // Fabrica REAL dos nodes de DEV (FASE 4a-C2): mapeia o plano JA validado nos
      // coder/validadores/fix por sprint+rodada (CONTRATO DE IDS do C1), com
      // sprintId/roundIndex. O host (materializeSprintPlan) valida o grafo expandido
      // como pacote runtime ANTES de inserir (sec 5.1).
      buildSprintNodes: (plan, cfg) =>
        buildDevSprintNodes(plan, cfg, this.generateId),
      // recalcWallTimeout: o wall timer vive no sandbox (armado 1x antes do run).
      // Re-armar mid-run exige um seam no runWorkflowSandbox (ver openConcerns).
      // Por ora emitimos o evento para a UI/diagnostico; o piso de 2h do
      // wallTimeoutMs ja cobre planos pequenos. O recalculo real do timer e do
      // passo de execucao por sprint (sprint posterior).
      recalcWallTimeout: (expanded) =>
        this.emit({
          runId,
          type: 'wall-timeout-recalc',
          payload: { nodes: expanded.nodes.length, wallTimeoutMs: this.wallTimeoutMs(expanded) },
        }),
      // FORCED structured output (SPEC-010 sec 3/5.1, S08): resolve o schemaRef de
      // um node (basename em `schemas/`) para o WorkflowOutputSchema que o adapter
      // valida. Le o JSON Schema do PACOTE (ao lado do workflow.js) e converte. O
      // host so chama isto quando o node declara schemaRef; ref inexistente/ilegivel
      // -> null (node segue com texto cru, sem trava).
      resolveSchemaRef: (schemaRef) =>
        this.resolveSchemaRefForRun(state.definition, schemaRef),
      workspaceRoot: workspace?.workspaceDir ?? state.definition.projectPath,
      // F5b (SPEC 3.4 / D-3): cwd da worktree DEDICADA da sprint paralela. Prepara
      // a worktree na 1a vez que um writer da sprint chega (lazy, idempotente) e
      // persiste worktree_path/branch/base_sha via F5a. Retorno: o path absoluto da
      // worktree da sprint, ou null (sem CRUD de sprint / modo fresh / falha) -> o
      // host cai no workspaceRoot (sequencial). O `.js` so passa o sprintIndex.
      resolveSprintCwd: (sprintIndex) => this.resolveSprintCwd(state, sprintIndex),
      // F5b: prep EAGER das worktrees das sprints que vao paralelizar (do host,
      // apos a particao). Cada uma prepara + persiste via F5a (idempotente).
      prepareSprintWorktrees: async (sprintIndexes) => {
        for (const idx of sprintIndexes) {
          await this.ensureSprintWorktree(state, idx);
        }
      },
      runDir,
      // SPEC-010 F2 (sec 3.2/D-8): leitor REAL do checkpoint para o cache de resume
      // devolver o OUTPUT REAL do node (nao mais o marcador {cached:true}). Le do
      // arquivo `checkpoints/<nodeId>.json` no runDir; null se nao houver checkpoint.
      readNodeCheckpoint: (nodeId) => readNodeCheckpoint(runDir, nodeId),
      // SPEC-010 F2: revisao corrente do workflow (manifest_hash da definition).
      // Entra na chave do journal: editar a topologia/JS ao vivo muda a revisao ->
      // o prefixo do journal invalida a partir do 1o node afetado e re-roda o novo.
      workflowRevision: state.definition.manifestHash,
      protectedPaths: this.loadBundleProtectedPaths(state.definition),
      // F1-S3: build-detection do bundle persistido. O green-check do host so roda
      // `build` quando isto e true E a rodada e candidata a convergencia (final).
      hasBuildScript: this.loadBundle(state.definition)?.hasBuildScript ?? false,
      budgetTotalUsd: state.budgetTotalUsd,
      abortSignal: state.abortController.signal,
      // S11/S06: resolve os checks simbolicos do workflow.js para a forma concreta
      // que runGateChecks consome (command split + cwd, containment protectedPaths +
      // touched-files do run, schema nodeIds -> outputs parseados). Sincrono: os
      // dados dinamicos vem de state.touchedFiles (acumulado) + node_runs (CRUD) +
      // bundle (carregado uma vez). Idempotente sobre checks ja concretos.
      resolveGateChecks: (checks) =>
        resolveGateChecks(checks, this.buildGateResolutionContext(state)),
      onFinalGateApproved: (gateId, approvedBy) =>
        this.handleFinalGateApproved(state, gateId, approvedBy),
      onWriterNodeCompleted: (input) => this.commitWriterNode(state, input),
      // S17/AC-22: falha de attempt -> politica de retry/backoff/bloqueio. O host
      // chama APOS persistir o failure_class; aqui roteamos para
      // handleProviderFailure (10.4): limite de provedor agenda auto-retry ou
      // bloqueia com pendingDecision provider; NUNCA mata o run. Best-effort: o
      // host nao espera retorno (o agent() ja devolveu null ao script).
      onNodeFailed: (input) => this.handleNodeFailed(state, input),
    };

    const gateGate: GateGate = {
      awaitDecision: (gateId, _mode) => {
        // #G: gate orfao re-armado por approveGate gravou a decisao no inbox ANTES
        // deste resume. Quando o coordinator re-alcanca o gate (replay do journal),
        // consumimos a decisao na hora em vez de re-bloquear -> o run segue pro
        // merge/entrega sem nova acao humana. Sem inbox = bloqueio normal (1o run).
        const inboxKey = `${state.runId}::${gateId}`;
        const preRecorded = this.gateInbox.get(inboxKey);
        if (preRecorded) {
          this.gateInbox.delete(inboxKey);
          this.emit({ runId: state.runId, type: 'gate-orphan-resolved', payload: { gateId } });
          return Promise.resolve(preRecorded);
        }
        return new Promise<PendingGateResolution>((resolve) => {
          state.gateResolvers.set(gateId, resolve);
        });
      },
    };

    const hostDeps: HostApiDeps = {
      crud: this.hostCrud(),
      gateGate,
      emit: (input) => this.emit(input),
      // Broadcast do stream ao vivo do node (kind 'node') no canal unico, SEM
      // persistir como evento. Mesmo emitIPC dos eventos do runner. Inc2: de
      // passagem, captura o tail do texto do node para o digest do narrador.
      emitStreamChunk: (chunk) => {
        this.captureNodeStreamExcerpt(chunk.runId, chunk.type, chunk.content);
        broadcastWorkflowStreamChunk({ emit: this.deps.emitIPC ?? (() => {}) }, chunk);
      },
      now: this.now,
      generateId: this.generateId,
    };
    if (this.deps.runNodeAgent) hostDeps.runNodeAgent = this.deps.runNodeAgent;
    if (this.deps.adapterDeps) hostDeps.adapterDeps = this.deps.adapterDeps;
    const hostApi = createWorkflowHostApi(hostCtx, hostDeps);

    const handlers: WorkflowSandboxHandlers = {
      phase: hostApi.phase,
      agent: hostApi.agent,
      parallel: hostApi.parallel,
      pipeline: hostApi.pipeline,
      gate: hostApi.gate,
      artifact: hostApi.artifact,
      checkpoint: hostApi.checkpoint,
      log: hostApi.log,
      budget: hostApi.budget,
      // SPEC-010 redesign sec 5.1: plano de sprints (manifest dinamico).
      validateSprintPlan: hostApi.validateSprintPlan,
      materializeSprintPlan: hostApi.materializeSprintPlan,
      // F1-S3: green-check objetivo por rodada (host, NAO-BLOQUEANTE).
      greenCheck: hostApi.greenCheck,
    };

    // Budget e metrica (sec 7): sem teto, mas o snapshot do ctx ainda reporta o
    // gasto REAL para o `budget.spent()` do script (leitura informativa).
    const spent = this.deps.crud.costAggregate(runId).totalCostUsd;

    // SPEC-010 redesign sec 6 (FASE 4b-D2): autonomia ATUAL + input do run para o
    // ctx do sandbox. Lidos FRESCO do input_json a cada execucao (start/resume/
    // redrive todos passam por aqui), entao o resume re-le o mesmo estado
    // persistido (deterministico o suficiente). O `.js` usa ctx.autonomy para
    // escolher o gate de entrega e ctx.input.pauseAfterPlan para a pausa opcional.
    const ctxState = this.readRunCtxState(state);

    // FIX-F2a: tetos dos loops do plano (FONTE UNICA = manifest.sprintPlan, lida
    // por readSprintPlanConfig: input_json.sprintPlan -> manifest.sprintPlan ->
    // undefined). Expostos como ctx.maxPlanRounds/ctx.maxDevRounds; o `.js` os LE
    // para pre-expansao/loop em vez de constantes BAKED (que divergiriam do
    // manifest pre-expandido). Ausentes => o `.js` cai no fallback 3.
    const sprintPlanCfg = this.readSprintPlanConfig(state);

    // Catalogo de agentes (FONTE = bundle PERSISTIDO via loadBundle, mesmo path no
    // resume = deterministico). Exposto como ctx.agentCatalog para o Sprint Planner
    // escolher o coder especialista por stack. Bundle legado/ilegivel => [].
    const agentCatalog = this.loadBundleAgentCatalog(state.definition);

    let result;
    try {
      result = await runWorkflowSandbox({
        transformedSource,
        budget: { totalUsd: state.budgetTotalUsd, spentUsd: spent },
        autonomy: ctxState.autonomy,
        input: ctxState.input,
        maxPlanRounds: sprintPlanCfg.maxPlanRounds,
        maxDevRounds: sprintPlanCfg.maxDevRounds,
        agentCatalog,
        wallTimeoutMs: this.wallTimeoutMs(manifest),
        idleTimeoutMs: this.idleTimeoutMs(),
        factory: this.deps.sandboxFactory ?? this.defaultFactory(),
        handlers,
        onLifecycle: (ev) => {
          if (ev.type === 'killed') {
            this.emit({ runId, type: 'sandbox-killed', payload: { reason: ev.reason } });
          }
        },
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.failRun(runId, `sandbox lancou inesperadamente: ${message}`);
      return;
    }

    await this.handleSandboxResult(state, result);
  }

  /**
   * Trata o resultado do sandbox. `completed` com sucesso e um run que terminou
   * o `run()` (a transicao para delivered/completed ja foi feita pelo gate final
   * via fechamento automatico; se nao houver gate final, o run vira `done` lógico
   * = mantemos como esta apos o gate). `failed` distingue:
   *  - parada por PAUSA/ABORT do usuario -> interrupted/aborted (com WIP commit);
   *  - bloqueio de gate/provider -> o run ja esta `blocked` (mantem);
   *  - crash/timeout/erro fatal estrutural -> `failed`.
   */
  private async handleSandboxResult(
    state: ActiveRunState,
    result: { status: 'completed'; value: unknown } | { status: 'failed'; reason: string; message: string },
  ): Promise<void> {
    const { runId } = state;
    const current = this.deps.crud.getRun(runId);
    if (!current) return;

    // DEFECT-4: ha uma RETOMADA AGENDADA pendente (retry de provider-limit). O
    // handleProviderFailure ja pos o run em `interrupted` e armou o timer ANTES de o
    // sandbox em voo terminar; quando o coordinator retorna (ou falha) e o controle
    // chega aqui, NAO podemos declarar delivered/completed/failed - isso clobberaria
    // o `interrupted` e mataria o retry (o sandbox que acabou foi o que TOMOU o
    // limite). O dono do destino do run e o resume agendado. Preserva o estado E
    // LIBERA o lock/`active`: este ciclo de execucao terminou; quando o timer vencer,
    // resume()->start() precisa RE-ADQUIRIR o lock e re-executar do checkpoint (o
    // cache por node pula o que completou, 10.1). Sem liberar, start() do retry
    // bateria no lock ainda preso e nao re-executaria.
    if (this.pendingTimers.has(runId)) {
      this.active.delete(runId);
      releaseRunLock(runId);
      this.emit({ runId, type: 'run-retry-pending-snapshot', payload: { status: current.status } });
      return;
    }

    if (result.status === 'completed') {
      // O run() retornou. Se ja esta delivered (fechamento automatico rodou), nada
      // a fazer. Senao, marca completed apenas se nao houver gate final pendente.
      if (current.status === 'delivered' || current.status === 'completed') {
        this.emit({ runId, type: 'run-finished', payload: { value: result.value } });
        return;
      }
      // Pausa/abort do usuario: mesmo que o sandbox tenha concluido (o no corrente
      // terminou apos o sinal de abort), a intencao do usuario prevalece. O
      // stopReason='pause' chega aqui quando handleNodeFailed pos o run em `blocked`
      // via blockProvider antes de handleSandboxResult rodar (corrida async). REGRA
      // MAXIMA: paused e recuperavel, nenhum dado e perdido.
      if (state.stopReason === 'pause') {
        await this.commitInterruptWip(state);
        this.deps.crud.updateRun(runId, { status: 'paused' });
        this.emit({ runId, type: 'run-paused', payload: {} });
        return;
      }
      if (state.stopReason === 'abort') {
        await this.commitInterruptWip(state);
        this.deps.crud.updateRun(runId, { status: 'aborted', completedAt: this.now() });
        this.emit({ runId, type: 'run-aborted', payload: {} });
        return;
      }
      // Bloqueio ativo (gate humano/orquestrador ou provider): mesmo que o run()
      // tenha "retornado", o run esta `blocked` por decisao pendente. NUNCA
      // sobrescrever para delivered - isso perderia o bloqueio silenciosamente e
      // declararia entrega sem a decisao pendente. Mesmo guard do ramo 'failed'.
      if (current.status === 'blocked') {
        this.emit({ runId, type: 'run-blocked-snapshot', payload: {} });
        return;
      }
      // run() concluiu sem gate final humano (ex: so checks auto): conclui o run.
      this.deps.crud.updateRun(runId, {
        status: 'delivered',
        deliveredAt: this.now(),
        outputJson: safeJson(result.value),
        completedAt: null,
      });
      this.emit({ runId, type: 'run-delivered', payload: { value: result.value } });
      await this.autoOpenCloser(state, 'delivery', 'Entrega concluida (checks). Walkthrough da entrega.');
      // SM-48: caminho sem gate final humano (so checks auto) tambem auto-completa
      // apos o walkthrough do closer (delivered -> completed). Idempotente.
      this.autoFinalizeAfterDelivery(runId);
      return;
    }

    // status === 'failed': distingue pausa/abort/bloqueio/crash.
    if (state.stopReason === 'abort') {
      await this.commitInterruptWip(state);
      this.deps.crud.updateRun(runId, { status: 'aborted', completedAt: this.now() });
      this.emit({ runId, type: 'run-aborted', payload: {} });
      return;
    }
    if (state.stopReason === 'pause') {
      await this.commitInterruptWip(state);
      this.deps.crud.updateRun(runId, { status: 'paused' });
      this.emit({ runId, type: 'run-paused', payload: {} });
      return;
    }

    // Bloqueio (gate/provider): o run ja foi posto em `blocked` pela host API; o
    // sandbox terminou porque a Promise do gate ainda estava pendente quando o
    // run() foi cancelado por abort do ctx. Se o run esta `blocked`, mantem.
    const reloaded = this.deps.crud.getRun(runId);
    if (reloaded?.status === 'blocked') {
      this.emit({ runId, type: 'run-blocked-snapshot', payload: { reason: result.reason } });
      return;
    }

    // Crash/timeout/erro fatal estrutural -> failed (com WIP para nao perder nada).
    await this.commitInterruptWip(state);
    this.failRun(runId, `execucao falhou (${result.reason}): ${result.message}`);
  }

  // --- F5b: worktree POR SPRINT + merge ordenado (SPEC 3.4 / D-3) ----------

  /**
   * Seam SINCRONO do host (`resolveSprintCwd`): devolve o cwd da worktree
   * DEDICADA da sprint, ou null (cai no workspaceRoot). So consulta o map em RAM;
   * NAO prepara (prepare e async). O map e populado por `hydrateSprintWorktrees`
   * (resume, do DURAVEL F5a) e por `ensureSprintWorktree` (prep eager antes do
   * batch paralelo). Sem CRUD de sprint / modo fresh => sempre null (sequencial).
   */
  private resolveSprintCwd(state: ActiveRunState, sprintIndex: number): string | null {
    if (!Number.isInteger(sprintIndex) || sprintIndex < 0) return null;
    if (state.workspace?.mode !== 'run-worktree') return null;
    const handle = state.sprintWorktrees.get(sprintIndex);
    return handle?.worktreePath ?? null;
  }

  /**
   * Re-hidrata as worktrees de sprint JA amarradas do DURAVEL (F5a) no RESUME. Le
   * `dynamic_workflow_sprints` (worktree_path/branch/base_sha) e popula o map em
   * RAM, para que `resolveSprintCwd` aponte para a worktree certa sem re-preparar.
   * Best-effort: sem CRUD de sprint, o map fica vazio (modo sequencial).
   */
  private hydrateSprintWorktrees(state: ActiveRunState): void {
    if (state.workspace?.mode !== 'run-worktree') return;
    const list = this.deps.crud.listSprints?.(state.runId);
    if (!list) return;
    for (const row of list) {
      const idx = this.sprintIndexOf(row.sprintId);
      if (idx === null || !row.worktreePath || !row.branch || !row.baseSha) continue;
      state.sprintWorktrees.set(idx, {
        runId: state.runId,
        sprintIndex: idx,
        worktreePath: row.worktreePath,
        branch: row.branch,
        baseSha: row.baseSha,
        fellBackToTemp: false,
      });
    }
  }

  /**
   * Prepara (idempotente) a worktree DEDICADA de uma sprint paralela e PERSISTE o
   * estado via F5a (worktree_path/branch/base_sha + merge_status 'pending'). Liga o
   * map em RAM para o `resolveSprintCwd`. So no modo run-worktree com CRUD de sprint
   * + git disponiveis; senao no-op (sequencial). Idempotente no resume (worktree ja
   * presente = reaproveita; row ja amarrada = re-upsert dos mesmos valores).
   */
  async ensureSprintWorktree(state: ActiveRunState, sprintIndex: number): Promise<SprintWorktreeHandle | null> {
    const workspace = state.workspace;
    if (!workspace || workspace.mode !== 'run-worktree') return null;
    if (!this.deps.crud.updateSprintMerge) return null;
    const existing = state.sprintWorktrees.get(sprintIndex);
    if (existing) return existing;

    const git = this.deps.git ?? runGit;
    try {
      const handle = await prepareSprintWorktree(
        {
          runId: state.runId,
          repoRoot: workspace.repoRoot,
          projectPath: state.definition.projectPath,
          sprintIndex,
          baseCommitSha: workspace.baseCommitSha,
        },
        git,
      );
      state.sprintWorktrees.set(sprintIndex, handle);
      // Persiste o estado DURAVEL via F5a (worktree_path/branch/base_sha; pending).
      this.deps.crud.updateSprintMerge(state.runId, `s${sprintIndex}`, {
        worktreePath: handle.worktreePath,
        branch: handle.branch,
        baseSha: handle.baseSha,
        mergeStatus: 'pending',
      });
      this.emit({
        runId: state.runId,
        type: 'sprint-worktree-ready',
        payload: { sprintIndex, branch: handle.branch, fellBackToTemp: handle.fellBackToTemp },
      });
      return handle;
    } catch (e) {
      logger.warn(
        { err: e, runId: state.runId, sprintIndex },
        'falha ao preparar worktree da sprint (degrada para sequencial)',
      );
      return null;
    }
  }

  /**
   * Squash-merge ORDENADO das branches de sprint na base (F5b), via
   * `mergeSprintsOrdered` do closer. Le as sprints amarradas (F5a) na ordem do
   * index, mergeia uma por uma e atualiza merge_status pelo CRUD de F5a; conflito
   * para a sequencia (closer conversacional assume). Retorna null quando nao ha
   * worktree de sprint (run sequencial: o merge do run unico ja roda em
   * handleFinalGateApproved). So no modo run-worktree com CRUD de sprint.
   */
  async mergeSprintsForRun(
    state: ActiveRunState,
    gateId?: string,
  ): Promise<OrderedMergeReport | null> {
    const workspace = state.workspace;
    if (!workspace || workspace.mode !== 'run-worktree') return null;
    const updateSprintMerge = this.deps.crud.updateSprintMerge;
    const listSprints = this.deps.crud.listSprints;
    if (!updateSprintMerge || !listSprints) return null;

    const rows = listSprints(state.runId).filter((r) => r.branch && r.worktreePath);
    if (rows.length === 0) return null;

    const targets: SprintMergeTarget[] = rows
      .map((r) => {
        const idx = this.sprintIndexOf(r.sprintId);
        if (idx === null) return null;
        return {
          sprintId: r.sprintId,
          index: idx,
          branch: r.branch as string,
          baseSha: (r.baseSha as string | null) ?? workspace.baseCommitSha,
          worktreePath: r.worktreePath,
          deliverySummary: `entrega da sprint ${r.sprintId}`,
        } as SprintMergeTarget;
      })
      .filter((t): t is SprintMergeTarget => t !== null);

    return mergeSprintsOrdered(targets, {
      repoRoot: workspace.repoRoot,
      baseBranch: workspace.baseBranch,
      name: state.definition.name,
      runId: state.runId,
      updateSprintMerge,
      emitEvent: (input) => this.emit({ runId: input.runId, type: input.type, payload: input.payload }),
      // Re-checks da staging quando uma sprint nao squasha direto (a base ja andou
      // por uma sprint anterior). Reusa os MESMOS checks deterministicos do gate
      // final (resolvidos sobre a staging mergeada na base). Sem gateId, cai no
      // verde mecanico (sem checks declarados = aprovacao humana ja cobre).
      runStagedRechecks: gateId ? () => this.runStagedRechecks(state, gateId) : undefined,
      git: this.deps.git ?? runGit,
    });
  }

  /** Extrai o indice 0-based de um sprintId no formato `s<idx>`. null se nao bater. */
  private sprintIndexOf(sprintId: string): number | null {
    const m = /^s(\d+)$/.exec(sprintId);
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isInteger(n) && n >= 0 ? n : null;
  }

  // --- commit por node writer (8.6.1) + touched-files vs writeSet (AC-5) --

  /**
   * Hook chamado pela host API apos um node writer concluir. Commita o trabalho
   * do host (autor proprio), calcula touched-files entre o commit anterior e o
   * novo e valida contra o writeSet. Se houver arquivo fora do writeSet, LANCA
   * (AC-5): a host API marca o node failed e devolve null ao script. Devolve o
   * worktreeCommitSha (amarrado no checkpoint, 8.6.1) ou null se nada mudou.
   */
  private async commitWriterNode(
    state: ActiveRunState,
    input: { nodeId: string; attempt: number; access: string; writeSet: string[] },
  ): Promise<string | null> {
    const cwd = state.workspace?.workspaceDir;
    if (!cwd) return null;
    const git = this.deps.git ?? runGit;

    const prevSha = this.lastNodeCommitSha(state.runId);
    const commit = await commitNode(
      { runId: state.runId, nodeId: input.nodeId, attempt: input.attempt, cwd },
      git,
    );
    if (commit.empty || !commit.sha) {
      // Writer que so leu ou nada mudou: sem commit, sem violacao.
      return null;
    }

    const report = await buildTouchedFilesReport(
      {
        runId: state.runId,
        nodeId: input.nodeId,
        attempt: input.attempt,
        cwd,
        fromSha: prevSha,
        toSha: commit.sha,
        writeSet: input.writeSet,
      },
      git,
    );
    // Acumula os arquivos tocados (uniao) para a resolucao SINCRONA do containment
    // no gate (workflow-gate-resolver): o resolver e sync, o diff e async.
    for (const f of report.files) state.touchedFiles.add(f);
    this.emit({
      runId: state.runId,
      type: 'node-committed',
      nodeId: input.nodeId,
      payload: { sha: commit.sha, files: report.files.length, outside: report.outsideWriteSet.length },
    });
    if (report.outsideWriteSet.length > 0) {
      // ENFORCEMENT DO writeSet DESLIGADO (decisao de produto). O writeSet so existe
      // para isolar sprints PARALELAS (write-sets disjuntos -> rodam juntas sem se
      // atropelar). Como os runs sao SEQUENCIAIS (parallelGroups vem como batches de
      // 1 sprint), nao ha sprint concorrente para proteger: o hard-fail por arquivo
      // "fora do writeSet" so reprovava o coder, rodada apos rodada, SEM beneficio
      // (o proprio agente Claude nao tem writeSet e funciona - o coder so precisa
      // programar). Mantemos a AUDITORIA (este warn + o evento node-committed.outside)
      // mas NAO falhamos mais o node: o coder edita livre e os VALIDADORES conduzem a
      // convergencia. Para reativar so em batch paralelo real (>1 sprint), condicionar
      // este bloco ao tamanho do batch da sprint.
      logger.warn(
        { runId: state.runId, nodeId: input.nodeId, outsideWriteSet: report.outsideWriteSet },
        'node tocou arquivos fora do writeSet (enforcement desligado - apenas auditoria)',
      );
    }
    return commit.sha;
  }

  /** SHA do ultimo commit de node do run (base do diff). null se nenhum ainda. */
  private lastNodeCommitSha(runId: string): string | null {
    try {
      const run = this.deps.crud.getRun(runId);
      if (!run) return null;
      const idx = JSON.parse(run.checkpointJson || '{}') as {
        nodes?: Record<string, { worktreeCommitSha?: string | null; savedAt?: string }>;
      };
      const nodes = idx.nodes ?? {};
      let latestSha: string | null = null;
      let latestAt = '';
      for (const key of Object.keys(nodes)) {
        const n = nodes[key];
        if (n?.worktreeCommitSha && (n.savedAt ?? '') >= latestAt) {
          latestAt = n.savedAt ?? '';
          latestSha = n.worktreeCommitSha;
        }
      }
      return latestSha ?? run.baseCommitSha;
    } catch {
      return null;
    }
  }

  // --- resolucao simbolico->concreto dos checks de gate (S11/S06) --------

  /**
   * Le o context bundle do disco (uma vez por run, cacheado em RAM). Best-effort:
   * sem path/ilegivel devolve null e a resolucao degrada (protectedPaths vazio,
   * baseline sem maxErrors). Usado para protectedPaths e baseline dos checks.
   */
  private loadBundle(definition: DynamicWorkflowDefinition): {
    protectedPaths: string[];
    baselineMaxErrorsByCommand: Record<string, number>;
    agentCatalog: Array<{ id: string; name: string; description?: string }>;
    /** Build-detection (F1-S2): o projeto tem script `build` no package.json. */
    hasBuildScript: boolean;
  } | null {
    const cached = this.bundleCache.get(definition.id);
    if (cached !== undefined) return cached;
    let parsed: {
      protectedPaths: string[];
      baselineMaxErrorsByCommand: Record<string, number>;
      agentCatalog: Array<{ id: string; name: string; description?: string }>;
      hasBuildScript: boolean;
    } | null = null;
    try {
      const path = definition.contextBundlePath;
      if (path && existsSync(path)) {
        const bundle = JSON.parse(readFileSync(path, 'utf8')) as {
          protectedPaths?: string[];
          baselineCommands?: Array<{ id: string; command: string }>;
          baselineResults?: Array<{ commandId: string; errorCount?: number }>;
          agentCatalogSnapshot?: Array<{ id: string; name: string; description?: string }>;
          hasBuildScript?: boolean;
        };
        const byCommandId = new Map<string, number>();
        for (const r of bundle.baselineResults ?? []) {
          if (typeof r.errorCount === 'number') byCommandId.set(r.commandId, r.errorCount);
        }
        const baselineMaxErrorsByCommand: Record<string, number> = {};
        for (const c of bundle.baselineCommands ?? []) {
          const errs = byCommandId.get(c.id);
          if (typeof errs === 'number') baselineMaxErrorsByCommand[c.command] = errs;
        }
        // Catalogo de agentes do snapshot PERSISTIDO (so id/name/description chegam
        // ao prompt do planner; o resto do AgentSummary nao serve). Determinismo: e
        // o snapshot do create, mesmo path no resume => catalogo identico, journal estavel.
        const agentCatalog = Array.isArray(bundle.agentCatalogSnapshot)
          ? bundle.agentCatalogSnapshot.map((a) => ({
              id: a.id,
              name: a.name,
              description: a.description,
            }))
          : [];
        parsed = {
          protectedPaths: Array.isArray(bundle.protectedPaths) ? bundle.protectedPaths : [],
          baselineMaxErrorsByCommand,
          agentCatalog,
          // F1-S2/F1-S3: build-detection do bundle persistido para o green-check
          // do host decidir se roda `build` (apenas na rodada final).
          hasBuildScript: bundle.hasBuildScript === true,
        };
      }
    } catch (e) {
      logger.warn({ err: e, definitionId: definition.id }, 'falha ao ler context bundle (resolucao de gate degrada)');
    }
    this.bundleCache.set(definition.id, parsed);
    return parsed;
  }

  /** protectedPaths reais do bundle para o containment (ctx.protectedPaths). */
  private loadBundleProtectedPaths(definition: DynamicWorkflowDefinition): string[] {
    return this.loadBundle(definition)?.protectedPaths ?? [];
  }

  /**
   * Catalogo de agentes (id+name+description) do bundle PERSISTIDO para o
   * ctx.agentCatalog do sandbox. FONTE = `agentCatalogSnapshot` do create (mesmo
   * `contextBundlePath` no resume = deterministico, journal estavel). Sem bundle
   * (legado/ilegivel) => []: o `.js` cai no fallback e usa o coder generico.
   */
  private loadBundleAgentCatalog(
    definition: DynamicWorkflowDefinition,
  ): Array<{ id: string; name: string; description?: string }> {
    return this.loadBundle(definition)?.agentCatalog ?? [];
  }

  /**
   * Monta o contexto SINCRONO de resolucao dos checks de gate. touched-files vem
   * do acumulado em state.touchedFiles (a cada commit de node); os outputs dos
   * node_runs vem da CRUD (ultimo attempt completed por node, output parseado);
   * protectedPaths/baseline do bundle. cwd dos comandos = repoRoot do workspace.
   */
  private buildGateResolutionContext(state: ActiveRunState): GateCheckResolutionContext {
    const bundle = this.loadBundle(state.definition);
    const repoRoot =
      state.workspace?.repoRoot ?? state.workspace?.workspaceDir ?? state.definition.projectPath;
    return {
      repoRoot,
      protectedPaths: bundle?.protectedPaths ?? [],
      touchedFiles: [...state.touchedFiles],
      nodeOutputs: this.collectNodeOutputs(state.runId),
      baselineMaxErrorsByCommand: bundle?.baselineMaxErrorsByCommand ?? {},
    };
  }

  /**
   * Outputs parseados do ultimo attempt `completed` de cada node (para o check de
   * schema do gate). Le os node_runs da CRUD; ignora o que nao completou.
   */
  private collectNodeOutputs(runId: string): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    try {
      const runs = this.deps.crud.listNodeRuns(runId);
      // Ordena por attempt asc para que o ultimo completed sobrescreva.
      const sorted = [...runs].sort((a, b) => (a.attempt ?? 0) - (b.attempt ?? 0));
      for (const r of sorted) {
        if (r.status !== 'completed' || !r.outputJson) continue;
        try {
          const env = JSON.parse(r.outputJson) as { output?: unknown };
          const raw = typeof env.output === 'string' ? env.output : '';
          out[r.nodeId] = raw ? parseNodeOutput(raw) : env.output ?? {};
        } catch {
          // outputJson ilegivel: ignora este node (resolve para ausente).
        }
      }
    } catch (e) {
      logger.warn({ err: e, runId }, 'falha ao coletar outputs de node para resolucao de gate (degrada)');
    }
    return out;
  }

  /** WIP commit em interrupcao (8.6.1): nada do writer se perde. Best-effort. */
  private async commitInterruptWip(state: ActiveRunState): Promise<void> {
    const cwd = state.workspace?.workspaceDir;
    if (!cwd) return;
    try {
      const node = this.deps.crud.getRun(state.runId)?.currentNodeId ?? 'unknown';
      await commitWip(
        { runId: state.runId, nodeId: node, attempt: 0, cwd },
        this.deps.git ?? runGit,
      );
    } catch (e) {
      logger.warn({ err: e, runId: state.runId }, 'falha no WIP commit de interrupcao (ignorado)');
    }
  }

  // --- gate final aprovado: merge/aceite + delivered + closer (R4-F2) ----

  /**
   * Conduz o fechamento automatico quando o gate FINAL aprova (8.6.2/AC-28):
   *  - modo run-worktree: squash merge host-controlado; base parada -> squash;
   *    base andou + limpo -> staging + re-checks AUTOMATICOS; verde -> conclui o
   *    merge SEM novo aceite humano (8.6.2 passo 3); conflito -> friccao/closer;
   *  - modo fresh-project: sem merge; aceite final = checks + aceite;
   *  - cleanup pos-merge (worktree morre);
   *  - run -> `delivered` (+ delivered_at) + `openCloserSession` AUTOMATICO com o
   *    walkthrough da entrega (R4-F2).
   */
  private async handleFinalGateApproved(
    state: ActiveRunState,
    gateId: string,
    approvedBy: string,
  ): Promise<void> {
    const { runId, workspace } = state;
    if (!workspace) {
      this.failRun(runId, 'gate final aprovado sem workspace preparado');
      return;
    }
    const git = this.deps.git ?? runGit;

    if (workspace.mode === 'fresh-project') {
      // Sem merge: os commits ja estao na branch principal. Aceite = entrega.
      this.emit({ runId, type: 'merge-accepted-fresh', payload: { gateId, approvedBy } });
      await this.markDeliveredAndCloser(state, 'fresh-project aceito (gate final).');
      return;
    }

    // F5b: se houve sprints PARALELAS (branches dedicadas amarradas via F5a), o
    // closer faz o squash-merge ORDENADO de cada uma na base ANTES do merge do run
    // (8.6.2). Conflito numa sprint para a sequencia e abre o closer conversacional
    // (nunca auto-resolve). Sem sprints paralelas, mergeSprintsForRun devolve null e
    // o merge do run unico abaixo cobre tudo (caminho sequencial intacto).
    let sprintMerge: OrderedMergeReport | null = null;
    try {
      sprintMerge = await this.mergeSprintsForRun(state, gateId);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      logger.error({ err: e, runId }, 'falha no merge ordenado de sprints');
      await this.autoOpenCloser(state, 'merge-conflict', `Falha no merge ordenado de sprints: ${message}`);
      return;
    }
    if (sprintMerge && !sprintMerge.allMerged) {
      // Uma sprint conflitou: a branch/worktree dela ficam vivas; closer assume.
      this.emit({
        runId,
        type: 'sprint-merge-blocked',
        payload: { conflictedSprintId: sprintMerge.conflictedSprintId },
      });
      await this.autoOpenCloser(
        state,
        'merge-conflict',
        `Conflito no merge ordenado da sprint ${sprintMerge.conflictedSprintId ?? '?'}. Resolver com agente.`,
      );
      return;
    }

    // run-worktree: squash merge pos-gate (8.6.2).
    const name = state.definition.name;
    const deliverySummary = `entrega do gate ${gateId}`;
    let outcome;
    try {
      outcome = await squashMergePostGate(
        {
          cwd: workspace.repoRoot,
          baseBranch: workspace.baseBranch,
          runBranch: workspace.worktreeBranch ?? `dynworkflow/${runId}`,
          baseCommitSha: workspace.baseCommitSha,
          name,
          deliverySummary,
          runId,
        },
        git,
      );
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      logger.error({ err: e, runId }, 'falha no merge pos-gate');
      await this.autoOpenCloser(state, 'merge-conflict', `Falha no merge pos-gate: ${message}`);
      return;
    }

    if (outcome.kind === 'conflict') {
      // 8.6.2 passo 4: NUNCA auto-resolve. Abre o closer com a worktree viva.
      this.emit({
        runId,
        type: 'merge-conflict',
        payload: { gateId, conflictPaths: outcome.conflictPaths },
      });
      await this.autoOpenCloser(
        state,
        'merge-conflict',
        `Conflito de merge em ${outcome.conflictPaths.length} arquivo(s). Resolver com agente.`,
      );
      return;
    }

    if (outcome.kind === 'staged') {
      // 8.6.2 passo 3: base andou + merge limpo -> staging + re-checks AUTOMATICOS.
      this.emit({ runId, type: 'merge-staged', payload: { stagingSha: outcome.stagingSha } });
      const rechecksGreen = await this.runStagedRechecks(state, gateId);
      if (rechecksGreen) {
        // Verde: conclui o merge SEM novo aceite humano (revalidacao mecanica).
        try {
          const fin = await finalizeStagedMerge(
            { cwd: workspace.repoRoot, baseBranch: workspace.baseBranch, stagingSha: outcome.stagingSha },
            git,
          );
          this.emit({
            runId,
            type: 'merge-revalidated',
            payload: { mergeSha: fin.mergeSha, mechanical: true },
          });
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          await this.autoOpenCloser(state, 'merge-conflict', `Falha ao concluir staging: ${message}`);
          return;
        }
      } else {
        // Vermelho: friccao -> abre o closer (8.6.2 passo 3 ramo vermelho).
        this.emit({ runId, type: 'merge-recheck-failed', payload: {} });
        await this.autoOpenCloser(
          state,
          'merge-conflict',
          'Re-checks da staging falharam apos a base andar. Resolver com agente.',
        );
        return;
      }
    } else {
      // squashed: base parada -> squash direto (8.6.2 passo 2). `empty: true`
      // sinaliza entrega vazia aprovada (merge foi no-op; nada commitado).
      this.emit({
        runId,
        type: 'merge-squashed',
        payload: {
          mergeSha: outcome.mergeSha,
          ...(outcome.empty ? { empty: true } : {}),
        },
      });
    }

    // Cleanup pos-merge (8.6.2 passo 5): worktree morre. Best-effort.
    try {
      await cleanupWorktree(
        { repoRoot: workspace.repoRoot, worktreePath: workspace.worktreePath ?? '', runId },
        git,
      );
    } catch (e) {
      logger.warn({ err: e, runId }, 'cleanup da worktree pos-merge falhou (ignorado)');
    }

    // F5b: cleanup DETERMINISTICO de qualquer worktree de sprint remanescente
    // (sprints ja mergeadas limpam dentro do mergeSprintsOrdered; isto varre orfas
    // / batches de 1 que tenham preparado worktree). Best-effort.
    await this.cleanupAllSprintWorktrees(state);

    await this.markDeliveredAndCloser(state, 'Entrega mergeada na base. Walkthrough da entrega.');
  }

  /**
   * Cleanup DETERMINISTICO de TODAS as worktrees de sprint do run (prune + remove)
   * no fim/abort (SPEC 6.2.3 e). Idempotente: limpa as registradas em RAM e as
   * persistidas (F5a) que ainda tenham worktree_path. Best-effort por sprint.
   */
  async cleanupAllSprintWorktrees(state: ActiveRunState): Promise<void> {
    const workspace = state.workspace;
    if (!workspace || workspace.mode !== 'run-worktree') return;
    const git = this.deps.git ?? runGit;
    // Une as worktrees em RAM com as persistidas (F5a) para nao deixar orfas.
    const byIdx = new Map<number, string>();
    for (const [idx, handle] of state.sprintWorktrees) byIdx.set(idx, handle.worktreePath);
    const rows = this.deps.crud.listSprints?.(state.runId) ?? [];
    for (const row of rows) {
      const idx = this.sprintIndexOf(row.sprintId);
      if (idx !== null && row.worktreePath && !byIdx.has(idx)) byIdx.set(idx, row.worktreePath);
    }
    for (const [idx, worktreePath] of byIdx) {
      try {
        await cleanupSprintWorktree(
          { repoRoot: workspace.repoRoot, worktreePath, runId: state.runId, sprintIndex: idx },
          git,
        );
      } catch (e) {
        logger.debug({ err: e, runId: state.runId, sprintIndex: idx }, 'cleanup de worktree de sprint falhou (ignorado)');
      }
    }
    state.sprintWorktrees.clear();
  }

  /**
   * Re-checks automaticos do gate sobre a staging (8.6.2 passo 3). Re-roda os
   * MESMOS checks deterministicos do gate final do manifest (resolvidos
   * simbolico->concreto, ver workflow-gate-resolver), agora CONTRA a base nova
   * (a staging ja foi mergeada na worktree do repoRoot). Verde conclui o merge
   * sem novo aceite humano; vermelho abre o closer. Isto fecha o no-op do stub
   * anterior: a garantia da spec ("o conteudo aprovado precisa ser validado
   * contra a base nova") so vale se os checks rodam de fato.
   *
   * `recheckOverride` no input_json continua existindo APENAS como hook de teste
   * explicito (precedencia quando presente); NUNCA e o caminho default de
   * producao - sem override, os checks reais decidem.
   */
  private async runStagedRechecks(state: ActiveRunState, gateId: string): Promise<boolean> {
    // Hook de teste explicito (precedencia): so quando o input_json grava a flag.
    try {
      const run = this.deps.crud.getRun(state.runId);
      const parsed = JSON.parse(run?.inputJson || '{}') as { recheckOverride?: 'green' | 'red' };
      if (parsed.recheckOverride === 'red') return false;
      if (parsed.recheckOverride === 'green') return true;
    } catch {
      // input_json ilegivel: ignora o hook e cai nos checks reais.
    }

    // Checks reais do gate final (os do manifest), resolvidos e rodados sobre a
    // staging. cwd dos comandos = repoRoot (onde a staging foi mergeada). mode
    // 'auto' = veredito mecanico estrito (revalidacao nao tem decisao humana).
    const symbolic = this.finalGateChecks(state, gateId);
    if (symbolic.length === 0) {
      // Gate sem checks deterministicos declarados: nada a revalidar
      // mecanicamente. A aprovacao humana ja cobriu o conteudo; verde.
      return true;
    }
    try {
      const rc = this.buildGateResolutionContext(state);
      const resolved = resolveGateChecks(symbolic, rc);
      const runCommand = this.deps.runGateCommand;
      const result = runGateChecks(resolved, 'auto', runCommand ? { runCommand } : {});
      this.emit({
        runId: state.runId,
        type: 'merge-recheck-result',
        payload: { ok: result.ok, failed: result.checks.filter((c) => !c.ok).length },
      });
      return result.ok;
    } catch (e) {
      logger.error({ err: e, runId: state.runId }, 'falha ao re-rodar checks da staging (trata como vermelho)');
      return false;
    }
  }

  /**
   * Checks SIMBOLICOS do gate final do manifest (gateConfig.checks do node de
   * gate). O manifest e a fonte do contrato (8.6.2: "os mesmos checks do
   * manifest"). Cast: gateConfig nao esta no tipo do manifest node mas existe no
   * JSON do template (R3-F2 persiste gate_config_json).
   */
  private finalGateChecks(state: ActiveRunState, gateId: string): GateCheckSpec[] {
    const node = state.manifest.nodes.find((n) => n.id === gateId && n.type === 'gate');
    const gateConfig = (node as { gateConfig?: { checks?: unknown } } | undefined)?.gateConfig;
    const checks = gateConfig?.checks;
    return Array.isArray(checks) ? (checks as GateCheckSpec[]) : [];
  }

  private async markDeliveredAndCloser(state: ActiveRunState, walkthrough: string): Promise<void> {
    this.deps.crud.updateRun(state.runId, {
      status: 'delivered',
      deliveredAt: this.now(),
    });
    this.emit({ runId: state.runId, type: 'run-delivered', payload: {} });
    await this.autoOpenCloser(state, 'delivery', walkthrough);
    // SM-48: aprovar a entrega JA E o "entreguei". Apos o walkthrough do closer
    // (turno rodado dentro de autoOpenCloser), AUTO-transiciona delivered ->
    // completed (TERMINAL) reusando a MESMA transicao do finalize humano, em vez
    // de esperar o IPC dynamic-workflow:finalize. Best-effort + idempotente: nada
    // e perdido (merge ja landou, worktree limpa, artefatos persistidos - REGRA
    // MAXIMA). O IPC finalize continua valido (no-op quando ja completed).
    this.autoFinalizeAfterDelivery(state.runId);
  }

  /**
   * Abre a sessao do closer AUTOMATICAMENTE (R4-F2/AC-28). O runner monta as deps
   * do closer (CRUD + custo + turno do agente) e chama openCloserSession; falha
   * aqui NAO derruba a entrega (a entrega ja esta gravada; o closer e o ultimo
   * quilometro). Em teste, o closerDeps fake captura a chamada.
   */
  private async autoOpenCloser(
    state: ActiveRunState,
    reason: CloserSpawnContext['reason'],
    motive: string,
  ): Promise<void> {
    const closerDeps = this.buildCloserDeps();
    if (!closerDeps) {
      logger.warn({ runId: state.runId }, 'closer nao configurado; pulando fechamento automatico');
      return;
    }
    const repoRoot = state.workspace?.repoRoot ?? state.definition.projectPath;
    try {
      await openCloserSession(state.runId, { reason, motive }, closerDeps, { repoRoot });
      this.emit({ runId: state.runId, type: 'closer-auto-opened', payload: { reason } });
    } catch (e) {
      logger.warn({ err: e, runId: state.runId }, 'fechamento automatico do closer falhou (ignorado)');
    }
  }

  /**
   * SM-48: auto-completa a entrega (delivered -> completed) reusando a MESMA
   * transicao do finalize humano (closer.finalizeWorkflow via buildFinalizeDeps).
   * Chamado ao fim do closer (apos o walkthrough), no ponto que antes deixava o
   * run em `delivered` esperando o IPC humano. IDEMPOTENTE: so transiciona quando
   * o run esta de fato em `delivered`; em qualquer outro status (ja `completed`,
   * ou `blocked`/`failed` por corrida) e no-op. Best-effort: falha aqui NAO
   * derruba a entrega (ela ja esta gravada; finalize humano segue valido).
   * REGRA MAXIMA: completed e terminal, mas nada e perdido (merge landou, worktree
   * limpa, artefatos persistidos).
   */
  private autoFinalizeAfterDelivery(runId: string): void {
    const run = this.deps.crud.getRun(runId);
    if (!run || run.status !== 'delivered') return;
    try {
      closerFinalize(runId, this.buildFinalizeDeps(runId));
      this.active.delete(runId);
    } catch (e) {
      logger.warn(
        { err: e, runId },
        'SM-48: auto-finalize pos-entrega falhou (ignorado; finalize humano segue valido)',
      );
    }
  }

  /** Monta as CloserEngineDeps a partir da CRUD do runner + o turno injetado. */
  private buildCloserDeps(): CloserEngineDeps | null {
    const injected = this.deps.closerDeps;
    if (!injected?.runAgentTurn) return null;
    return {
      getRun: this.deps.crud.getRun,
      updateRun: this.deps.crud.updateRun,
      insertMessage: this.deps.crud.insertMessage,
      listMessages: this.deps.crud.listMessages,
      recentEvents: this.deps.crud.recentEvents,
      costAggregate: this.deps.crud.costAggregate,
      runAgentTurn: injected.runAgentTurn,
      resolveCloserRuntime: injected.resolveCloserRuntime,
      confirmGitWrite: injected.confirmGitWrite,
      auditGit: injected.auditGit,
      emitEvent: (input) => this.emit(input),
      releaseRunLock: (runId) => releaseRunLock(runId),
      now: this.now,
    };
  }

  // --- pause / resume / abort -------------------------------------------

  /**
   * Pause (14.1.1): node `running` -> ABORT da attempt via AbortController;
   * attempt vira `interrupted`, run vira `paused`. resume cria nova attempt do
   * checkpoint. Sem ilusao de "congelar" stream vivo.
   */
  async pause(runId: string): Promise<RunnerResult> {
    const state = this.active.get(runId);
    if (!state) {
      const run = this.deps.crud.getRun(runId);
      if (!run) return err(`run nao encontrado: ${runId}`);
      if (run.status === 'paused' || run.status === 'blocked') return ok();
      return err(`run ${runId} nao esta em execucao`);
    }
    state.stopReason = 'pause';
    this.markRunningAttemptsInterrupted(runId);
    state.abortController.abort();
    this.emit({ runId, type: 'pause-requested', payload: {} });
    return ok();
  }

  /**
   * Resume (10.1/10.3.5): recria a worktree se sumiu (a partir de baseCommitSha),
   * recompila e re-executa o run. O cache por node (input/schema/agent hash)
   * evita re-rodar o que completou; a nova attempt do node interrompido continua
   * do checkpoint (writers continuation-aware, 10.4).
   *
   * DEFECT-4: `opts` opcional (sem ele, comportamento legado). `scheduledAt`/
   * `delayMs` (R2-F4) AGENDAM a retomada (delega a scheduleResume) em vez de rodar
   * agora; `acceptPolicyChange` (10.1) DESTRAVA um bloqueio de policy-changed e
   * prossegue. Caso contrario, ANTES de re-executar, roda
   * `detectPolicyInvalidation` (10.1): se a permissao/config de algum node
   * completado mudou, bloqueia exigindo aceite humano e NAO re-executa.
   */
  async resume(runId: string, opts?: ResumeOptions): Promise<RunnerResult> {
    const run = this.deps.crud.getRun(runId);
    if (!run) return err(`run nao encontrado: ${runId}`);

    // R2-F4 (DEFECT-4): retomada AGENDADA - nao re-executa agora, arma o timer.
    // Vale mesmo a partir de `blocked` (ex: provider-limit aguardando a janela do
    // provedor renovar): o usuario escolhe "Agendar retomada".
    if (opts?.scheduledAt !== undefined || opts?.delayMs !== undefined) {
      const atIso =
        opts.scheduledAt ?? this.isoAfter(Math.max(0, opts.delayMs ?? 0));
      return this.scheduleResume(runId, atIso);
    }

    if (run.status === 'running') return ok();
    // `completed` (Finalizar Workflow) e `delivered` (entrega/fechamento) NAO sao
    // re-executaveis: ali o run cumpriu seu ciclo (recuperacao e via finalize/closer).
    if (run.status === 'completed') {
      return err(`run ${runId} ja finalizado (terminal de leitura); nao ha o que re-executar`);
    }
    if (run.status === 'delivered') {
      return err(`run ${runId} ja entregue (fase de fechamento); use finalize/closer, nao resume`);
    }

    // REGRA MAXIMA (recuperabilidade): abort/falha NUNCA sao beco-sem-saida. O run
    // preserva TUDO (branch dynworkflow/<runId> + WIP commit + checkpoints/journal);
    // retomar re-executa do checkpoint via o cache por node (10.1) sem re-rodar o que
    // ja completou. Transiciona para `interrupted` (estado resumivel auditavel) ANTES
    // do start, que recusa terminais por contrato - assim a recuperacao e explicita e
    // o start segue com o guard de terminal intacto. So o delete explicito apaga dados.
    if (run.status === 'aborted' || run.status === 'failed') {
      this.markRunningAttemptsInterrupted(runId);
      this.deps.crud.updateRun(runId, { status: 'interrupted', completedAt: null, error: null });
      this.emit({
        runId,
        type: 'run-recovered-from-terminal',
        payload: { from: run.status },
      });
    }

    // 10.1 (DEFECT-4): aceite humano de mudanca de policy. O resume vindo do
    // banner policy-changed CARREGA acceptPolicyChange: limpa o pendingDecision,
    // volta o run para `interrupted` e prossegue (reusa os resultados antigos por
    // decisao explicita do humano). SEM a flag, um run `blocked` por policy-changed
    // continua exigindo decisao (cai no guard de blocked abaixo).
    if (run.status === 'blocked') {
      if (opts?.acceptPolicyChange && this.isPolicyChangedBlock(run)) {
        this.acceptPolicyChange(runId);
      } else {
        return err(`run ${runId} esta bloqueado aguardando decisao (use approve-gate/intervene)`);
      }
    } else {
      // 10.1 (DEFECT-4): detecta invalidacao de cache por mudanca de policy ANTES
      // de re-executar. Se algum node completado teria policy diferente agora,
      // detectPolicyInvalidation poe o run em `blocked` (pendingDecision
      // policy-changed) e retornamos sem re-executar - mudanca silenciosa de
      // permissao nunca herda resultado antigo. No-op quando o resolver de policy
      // nao esta injetado (degrada para o comportamento legado).
      const { invalidated } = this.detectPolicyInvalidation(runId);
      if (invalidated.length > 0) {
        return err(
          `run ${runId}: a permissao/config de ${invalidated.length} node(s) mudou; aceite reusar ou reexecute antes de retomar (10.1)`,
        );
      }
    }

    // Recria a worktree se necessario antes de re-executar (10.3.5).
    if (run.workspaceMode === 'run-worktree' && run.worktreePath && run.baseCommitSha) {
      const definition = this.deps.crud.getDefinition(run.definitionId);
      if (definition && !existsSync(run.worktreePath)) {
        try {
          await recreateWorktree(
            {
              repoRoot: definition.projectPath,
              worktreePath: run.worktreePath,
              runId,
              baseCommitSha: run.baseCommitSha,
            },
            this.deps.git ?? runGit,
          );
          this.emit({ runId, type: 'worktree-recreated', payload: {} });
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          return err(`falha ao recriar worktree no resume: ${message}`);
        }
      }
    }

    this.emit({ runId, type: 'resume-requested', payload: {} });
    return this.start(runId);
  }

  /**
   * Abort explicito (13.8): cancela a execucao, marca o run `aborted`, preserva a
   * branch `dynworkflow/<runId>` por default (autopsia). WIP commit garante que
   * nada se perde.
   */
  async abort(runId: string): Promise<RunnerResult> {
    const state = this.active.get(runId);
    if (state) {
      state.stopReason = 'abort';
      // 14.1.1: pause persiste a attempt como `interrupted`; abort como
      // `cancelled` (estado de node 10.2 reservado para o abort). NUNCA
      // `interrupted` aqui - isso confundiria abort com pause/boot-recovery.
      this.markRunningAttempts(runId, 'cancelled');
      // Resolve gates pendentes como rejeicao implicita para destravar o run().
      this.rejectPendingGates(state);
      state.abortController.abort();
      this.emit({ runId, type: 'abort-requested', payload: {} });
      return ok();
    }
    // Run nao ativo (parado/bloqueado): aborta direto preservando a branch.
    const run = this.deps.crud.getRun(runId);
    if (!run) return err(`run nao encontrado: ${runId}`);
    if (run.status === 'aborted' || run.status === 'completed') return ok();
    this.deps.crud.updateRun(runId, { status: 'aborted', completedAt: this.now() });
    this.emit({ runId, type: 'run-aborted', payload: { preservedBranch: run.worktreeBranch } });
    releaseRunLock(runId);
    return ok();
  }

  /**
   * SM-37: Reabrir um run ABORTADO (REGRA MAXIMA - recuperabilidade).
   *
   * `aborted` NAO e beco-sem-saida: branch + checkpoints + journal estao intactos
   * (o abort comita o WIP antes de sair). Este metodo transiciona `aborted` ->
   * `interrupted` (estado resumivel auditavel) e entao delega para `resume()`,
   * que re-executa do checkpoint via o cache por node sem re-rodar o que ja
   * completou. So o delete explicito apaga dados.
   *
   * O lock de `aborted` ja foi liberado no abort (ou pelo boot-recovery); reopen
   * nao bate em lock preso.
   *
   * Idempotente sobre runs ja resumiveis (interrupted/paused) - delega direto
   * para resume.
   */
  async reopen(runId: string): Promise<RunnerResult> {
    const run = this.deps.crud.getRun(runId);
    if (!run) return err(`run nao encontrado: ${runId}`);
    if (run.status !== 'aborted') {
      // Ja resumivel ou em outro estado: delega para resume (idempotente).
      return this.resume(runId);
    }
    // Transicao auditavel: aborted -> interrupted (resumivel).
    this.markRunningAttemptsInterrupted(runId);
    this.deps.crud.updateRun(runId, { status: 'interrupted', completedAt: null, error: null });
    this.emit({ runId, type: 'run-recovered-from-terminal', payload: { from: 'aborted' } });
    return this.resume(runId);
  }

  // --- approve-gate / intervene -----------------------------------------

  /**
   * Aprova/rejeita um gate humano/orquestrador bloqueante (AC-9). Resolve a
   * Promise que a host API esta aguardando; o fechamento automatico (R4-F2) e
   * disparado pela host API quando for o gate final aprovado.
   */
  async approveGate(
    runId: string,
    gateId: string,
    decision: { decision: 'approve' | 'reject'; reason?: string; payload?: Record<string, unknown> },
    decidedBy = 'human',
  ): Promise<RunnerResult> {
    const state = this.active.get(runId);
    if (!state) {
      // #G: gate ORFAO (restart esvaziou o `active`/RAM). Em vez de devolver "run
      // nao esta aguardando gate" (o deadlock: resume recusa blocked, boot recovery
      // so cuida de running), self-heal -> re-arma o gate pelo journal e aplica a
      // decisao. O DURAVEL tem TUDO (status blocked + pendingDecision no DB, journal,
      // worktree, checkpoints); so o ponteiro RAM da Promise se perdeu.
      return this.resolveOrphanedGate(runId, gateId, decision, decidedBy);
    }
    const resolver = state.gateResolvers.get(gateId);
    if (!resolver) return err(`gate ${gateId} nao esta pendente no run ${runId}`);

    const gateKind = this.resolveGateKind(state, gateId);
    state.gateResolvers.delete(gateId);
    resolver(this.buildGateResolution(runId, gateId, gateKind, decision, decidedBy));
    return ok();
  }

  /**
   * #G/SM-20/SM-49: converte a decisao crua (approve/reject + payload) na
   * PendingGateResolution que o host-api consome, aplicando os carve-outs de
   * recuperabilidade e emitindo o evento auditavel. Compartilhado pelo caminho VIVO
   * (resolver direto) e pelo ORFAO (inbox). NUNCA deixa um reject virar beco-sem-
   * saida (REGRA MAXIMA):
   *  - plan-review + reject/replan -> approve#action:replan (o `.js` re-planeja);
   *  - delivery   + reject/redev   -> approve#action:redev  (o `.js` volta pro dev,
   *    host-api pula merge/closer, worktree fica viva);
   *  - resto                       -> a decisao crua (approve real -> merge; etc).
   * A decisao humana REAL e preservada em `payload.originalDecision`.
   */
  private buildGateResolution(
    runId: string,
    gateId: string,
    gateKind: 'plan-review' | 'delivery' | undefined,
    decision: { decision: 'approve' | 'reject'; reason?: string; payload?: Record<string, unknown> },
    decidedBy: string,
  ): PendingGateResolution {
    const wantsReplan =
      decision.decision === 'reject' || decision.payload?.['action'] === 'replan';
    const replanOnPlanReview = gateKind === 'plan-review' && wantsReplan;
    const wantsRedev =
      decision.decision === 'reject' ||
      decision.payload?.['action'] === 'redev' ||
      decision.payload?.['action'] === 'replan';
    const redevOnDelivery = gateKind === 'delivery' && wantsRedev;

    if (replanOnPlanReview) {
      this.emit({
        runId,
        type: 'gate-replan-requested',
        payload: { gateId, originalDecision: decision.decision, decidedBy },
      });
      return {
        decision: 'approve',
        approvedBy: decidedBy,
        reason: decision.reason,
        payload: { ...(decision.payload ?? {}), action: 'replan', originalDecision: decision.decision },
      };
    }

    if (redevOnDelivery) {
      this.emit({
        runId,
        type: 'gate-redev-requested',
        payload: { gateId, originalDecision: decision.decision, decidedBy },
      });
      return {
        decision: 'approve',
        approvedBy: decidedBy,
        reason: decision.reason,
        payload: { ...(decision.payload ?? {}), action: 'redev', originalDecision: decision.decision },
      };
    }

    this.emit({
      runId,
      type: 'gate-decision-received',
      payload: { gateId, decision: decision.decision, decidedBy },
    });
    return {
      decision: decision.decision,
      approvedBy: decidedBy,
      reason: decision.reason,
      payload: decision.payload,
    };
  }

  /**
   * #G: aprova/rejeita um gate cujo estado RAM (`active`) sumiu num restart. O
   * DURAVEL tem tudo (status `blocked` + pendingDecision gate no input_json, journal,
   * worktree, checkpoints); so o resolver da Promise se perdeu. Validamos que o run
   * esta de fato `blocked` NESTE gate, gravamos a decisao convertida no inbox e re-
   * rodamos o coordinator (blocked -> interrupted -> resume -> start): o replay do
   * journal re-alcanca o gate SEM re-pagar os nodes completados (cache por node) e o
   * `gateGate.awaitDecision` consome o inbox, seguindo pro merge/entrega. Idempotente:
   * um 2o approve (run ja running/delivered/completed) cai no guard de status.
   */
  private async resolveOrphanedGate(
    runId: string,
    gateId: string,
    decision: { decision: 'approve' | 'reject'; reason?: string; payload?: Record<string, unknown> },
    decidedBy: string,
  ): Promise<RunnerResult> {
    const run = this.deps.crud.getRun(runId);
    if (!run) return err(`run nao encontrado: ${runId}`);
    if (run.status !== 'blocked') {
      return err(`run ${runId} nao esta aguardando gate (status ${run.status})`);
    }
    const pending = this.parsePendingGate(run);
    if (!pending || pending.id !== gateId) {
      return err(`gate ${gateId} nao esta pendente no run ${runId}`);
    }

    const gateKind = this.resolveGateKindFromManifest(run, gateId);
    const resolution = this.buildGateResolution(runId, gateId, gateKind, decision, decidedBy);
    const inboxKey = `${runId}::${gateId}`;
    this.gateInbox.set(inboxKey, resolution);

    // blocked -> interrupted: resume() recusa `blocked` por contrato (exige approve-
    // gate), mas re-roda `interrupted` normalmente (recreateWorktree + start). NAO
    // limpamos o pendingDecision aqui: o coordinator o limpa ao passar o gate (via
    // inbox); se o re-run nao engatar, o run fica `interrupted` recuperavel e o gate
    // segue marcado, sem perda.
    this.markRunningAttemptsInterrupted(runId);
    this.deps.crud.updateRun(runId, { status: 'interrupted', completedAt: null, error: null });
    this.emit({
      runId,
      type: 'gate-orphan-rearm',
      payload: { gateId, decision: decision.decision, decidedBy },
    });

    const resumed = await this.resume(runId);
    if ('error' in resumed) {
      // O re-run nao engatou (lock/worktree): descarta o inbox para nao aplicar a
      // decisao fora de hora numa retomada futura.
      this.gateInbox.delete(inboxKey);
    }
    return resumed;
  }

  /**
   * #G: le a pendingDecision de gate do run (input_json.pendingDecision, mesmo lugar
   * onde o host-api a grava via patchRun). Devolve o gateId pendente ou null quando
   * o run nao esta bloqueado por um gate (ex.: provider-limit/policy-changed).
   */
  private parsePendingGate(run: DynamicWorkflowRun): { id: string } | null {
    try {
      const input = JSON.parse(run.inputJson || '{}') as {
        pendingDecision?: { type?: string; id?: string };
      };
      const pd = input.pendingDecision;
      if (pd && pd.type === 'gate' && typeof pd.id === 'string' && pd.id.length > 0) {
        return { id: pd.id };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * #G: resolve o `kind` de um gate a partir do manifest da DEFINITION do run (sem
   * depender do `active`/RAM, que o restart apagou). Mesma fonte de verdade do
   * resolveGateKind (manifest.gates), so que carregada do DURAVEL.
   */
  private resolveGateKindFromManifest(
    run: DynamicWorkflowRun,
    gateId: string,
  ): 'plan-review' | 'delivery' | undefined {
    try {
      const definition = this.deps.crud.getDefinition(run.definitionId);
      if (!definition) return undefined;
      const manifest = JSON.parse(definition.manifestJson) as DynamicWorkflowManifest;
      const gates = Array.isArray(manifest.gates) ? manifest.gates : [];
      return gates.find((g) => g.id === gateId)?.kind;
    } catch {
      return undefined;
    }
  }

  /**
   * Resolve o `kind` de um gate do manifest do run ativo (fonte de verdade = manifest,
   * 12.1/22.3; nunca por label/aproximacao). Usado pelo carve-out de reject-com-replan
   * (SM-20). `undefined` quando o gate nao existe / nao tem kind (gates legados).
   */
  private resolveGateKind(
    state: ActiveRunState,
    gateId: string,
  ): 'plan-review' | 'delivery' | undefined {
    const gates = Array.isArray(state.manifest.gates) ? state.manifest.gates : [];
    return gates.find((g) => g.id === gateId)?.kind;
  }

  /**
   * Intervencao (14.1.1 + set-autonomy R2-F3). Cobre reply/pause/resume/
   * approve-gate/adjust-next-node/set-autonomy/switch-agent. Budget e metrica
   * (sec 7): nao ha intervencao de budget-override.
   */
  async intervene(
    runId: string,
    intervention: import('./types').DynamicWorkflowIntervention,
    source: 'human' | 'orchestrator' | 'workflow-orchestrator-agent' = 'human',
  ): Promise<RunnerResult> {
    const run = this.deps.crud.getRun(runId);
    if (!run) return err(`run nao encontrado: ${runId}`);

    switch (intervention.type) {
      case 'pause':
        await this.recordIntervention(runId, intervention, source);
        return this.pause(runId);
      case 'resume':
        await this.recordIntervention(runId, intervention, source);
        return this.resume(runId);
      case 'approve-gate':
        await this.recordIntervention(runId, intervention, source);
        return this.approveGate(
          runId,
          intervention.gateId,
          {
            decision: intervention.decision,
            reason: intervention.reason,
            // SM-2: repassa o payload (ex.: `{ action: 'replan' }`) ao resolver do
            // gate; o host-api o devolve ao `.js` como decisionPayload.
            ...(intervention.payload ? { payload: intervention.payload } : {}),
          },
          source,
        );
      case 'reply':
        await this.recordIntervention(runId, intervention, source);
        this.deps.crud.insertMessage({
          runId,
          nodeId: intervention.targetNodeId ?? null,
          role: 'user',
          source,
          kind: 'text',
          content: intervention.message,
        });
        return ok();
      case 'adjust-next-node':
        // Ajuste de proximo node: cria novo input hash via mensagem auditavel
        // (AC-14). A aplicacao real no proximo node usa a mensagem no prompt
        // (consumida pelo script/builder); aqui registramos evento + mensagem.
        await this.recordIntervention(runId, intervention, source);
        this.deps.crud.insertMessage({
          runId,
          nodeId: intervention.nodeId,
          role: 'user',
          source,
          kind: 'adjustment',
          content: intervention.instruction,
        });
        return ok();
      case 'set-autonomy':
        return this.setAutonomy(runId, intervention.mode, source, intervention.reason);
      case 'switch-agent':
        // S17 (10.4/14.1.1): troca de agente de node pendente/interrompido com
        // nova definition version + linkagem parent/supersedes. Auditavel.
        await this.recordIntervention(runId, intervention, source);
        return this.switchAgent(
          runId,
          intervention.nodeId,
          intervention.newAgentId,
          intervention.reason,
          source,
        );
      case 'request-replan':
        return err('request-replan e tratado pela IPC request-replan (S14), nao por intervene');
      default:
        return err('intervencao desconhecida');
    }
  }

  /**
   * set-autonomy (R2-F3): persiste o modo em input_json.autonomy + evento/mensagem
   * auditaveis. `source: 'orchestrator'` NUNCA eleva para `full` (13.2/22.5: full
   * e opt-in humano; o orquestrador no maximo rebaixa para `semi`).
   */
  private async setAutonomy(
    runId: string,
    mode: DynamicWorkflowAutonomyMode,
    source: 'human' | 'orchestrator' | 'workflow-orchestrator-agent',
    reason?: string,
  ): Promise<RunnerResult> {
    if (mode === 'full' && source !== 'human') {
      return err('apenas o humano pode elevar a autonomia para full (13.2/22.5)');
    }
    const run = this.deps.crud.getRun(runId);
    if (!run) return err(`run nao encontrado: ${runId}`);
    let input: Record<string, unknown> = {};
    try {
      input = JSON.parse(run.inputJson || '{}');
    } catch {
      input = {};
    }
    input.autonomy = mode;
    this.deps.crud.updateRun(runId, { inputJson: JSON.stringify(input) });
    this.emit({ runId, type: 'autonomy-changed', payload: { mode, source, reason } });
    this.deps.crud.insertMessage({
      runId,
      nodeId: null,
      role: 'user',
      source,
      kind: 'autonomy',
      content: `autonomia ${mode}${reason ? `: ${reason}` : ''}`,
    });
    return ok();
  }

  // =====================================================================
  // S17 (RESILIENCIA): retry/backoff por failure_class, pendingDecision
  // provider, retomada agendada, invalidacao por policy, stall watchdog,
  // switch-agent. Tabela 13.8 + 10.1/10.3/10.4 + 14.1.1 (switch-agent).
  // =====================================================================

  /**
   * S17/10.4: trata a falha de UMA attempt de node aplicando a politica de retry.
   * Este e o ponto de decisao "o limite estourou no meio": classifica (fino, por
   * runtime), decide retry com backoff, agenda a proxima tentativa, ou - se
   * esgotou / e auth - poe o run em `blocked` com `pendingDecision: 'provider'`.
   * NUNCA marca o run `failed` por limite de provedor (AC-22).
   *
   * Fluxo (10.4):
   *  1. a attempt ja foi marcada `interrupted` + failure_class pelo chamador (ou
   *     aqui, defensivamente, via markNodeAttemptInterrupted);
   *  2. provider-auth (ou blockOn): NUNCA auto-retry -> `blocked`/provider com
   *     instrucao de reconexao (provider-auth nunca espera, exige humano);
   *  3. retryavel com tentativas restantes: emite evento "nova tentativa em Xms" e
   *     AGENDA o retry com backoff (timer); ao vencer, dispara nova attempt
   *     (resume - o cache por node nao re-roda o que completou);
   *  4. esgotou: `blocked` + `pendingDecision: 'provider'` (aguarda o humano:
   *     Retomar agora / Agendar / Trocar agente / Abortar - 13.8).
   *
   * `attemptsMade` = quantas tentativas DESTE node ja falharam (>=1). Puro de
   * efeito colateral exceto a persistencia/agenda; devolve a decisao para o teste.
   */
  /**
   * S17/AC-22: ponte ENTRE o hook `onNodeFailed` da host API e a politica de retry
   * (`handleProviderFailure`). O host chama no caminho de falha de attempt APOS
   * persistir o failure_class e ANTES de devolver `null` ao script; aqui remontamos
   * o `FailureClassificationInput` (10.4) a partir do sinal cru (runtime + error)
   * que o host passou e disparamos a politica. Fire-and-forget: o host nao espera
   * (o `agent()` ja devolveu null); um erro aqui NUNCA derruba o run (best-effort).
   *
   * `attemptsMade` (DEFECT-4): NAO usamos `input.attempt` do host. Esse contador
   * (`attemptByNode`) e POR-EXECUCAO: cada retry de provider-limit re-entra por um
   * ciclo resume->start->execute->host-api NOVO, entao `attemptByNode` zera e
   * `input.attempt` volta a 1 SEMPRE no 1o node-failed de cada ciclo. Derivar a
   * decisao dele faria `decideRetry(provider-limit, 1)` retornar shouldRetry=true
   * para sempre - o run nunca escalaria para blocked (viola AC-22 e maxAutoRetries).
   * Em vez disso contamos a trilha DURAVEL (node_runs): quantas attempts deste node
   * ja terminaram em falha (failed/interrupted) + 1 (a que ACABOU de falhar, ainda
   * em `running` aqui - o host so a marca `interrupted` dentro de
   * handleProviderFailure, APOS decideRetry). Isso da o `attemptsMade` 1-based real
   * que cresce 1->2->3 atraves dos ciclos e bloqueia ao esgotar maxAutoRetries.
   */
  private handleNodeFailed(
    state: ActiveRunState,
    input: {
      nodeId: string;
      attempt: number;
      // F3 (SPEC 1.3/3.3): a classe CANONICA ja foi computada UMA vez pelo host
      // (workflow-host-api computeCanonicalFailureClass, via classifyFailureByRuntime)
      // ANTES de disparar onNodeFailed: e a MESMA classe que foi persistida no
      // node_run e emitida no evento node-failed. O runner NAO reclassifica; ele
      // PROPAGA este valor para o run-block e o banner (run-blocked-provider),
      // garantindo que a mesma falha mostre a mesma classe em todo lugar.
      failureClass: string | null;
      runtime: string;
      error: unknown;
      errorMessage?: string | null;
      recoverable: boolean;
    },
  ): void {
    const failureInput: FailureClassificationInput = {
      runtime: coerceFailureRuntime(input.runtime),
      error: input.error ?? input.errorMessage ?? input.failureClass ?? 'falha de node',
    };
    const attemptsMade = this.durableAttemptsMade(state.runId, input.nodeId);
    // F3: propaga a classe canonica do host SEM reclassificar. So cai no
    // classificador (dentro de handleProviderFailure) se o host nao tiver enviado
    // classe alguma (defesa; na pratica o host sempre envia no caminho recuperavel).
    const canonicalClass = this.coerceCanonicalFailureClass(input.failureClass);
    void this.handleProviderFailure(
      state.runId,
      input.nodeId,
      failureInput,
      attemptsMade,
      DEFAULT_RETRY_POLICY,
      canonicalClass,
    ).catch((e) =>
      logger.warn({ err: e, runId: state.runId, nodeId: input.nodeId }, 'handleProviderFailure falhou (ignorado)'),
    );
  }

  /**
   * F3: valida que a classe vinda do hook pertence ao enum de failure class
   * (`DYNAMIC_WORKFLOW_FAILURE_CLASSES`). `cancelled` NAO e failure class (e status
   * de node em `DYNAMIC_WORKFLOW_NODE_STATUSES`), entao nunca chega aqui como
   * classe; qualquer valor desconhecido vira null -> handleProviderFailure cai no
   * classificador por runtime como fallback. NAO altera o enum.
   */
  private coerceCanonicalFailureClass(
    value: string | null,
  ): DynamicWorkflowFailureClass | null {
    if (value && FAILURE_CLASSES.has(value as DynamicWorkflowFailureClass)) {
      return value as DynamicWorkflowFailureClass;
    }
    return null;
  }

  /**
   * DEFECT-4: `attemptsMade` 1-based DURAVEL de um node, derivado de node_runs (a
   * verdade que sobrevive a recriacao do host-api por ciclo de retry/resume).
   *
   * Conta as attempts deste node ja terminadas em falha (failed/interrupted),
   * INCLUINDO a que acabou de falhar: a host API ja marcou a node_run corrente como
   * `failed` no caminho de falha recuperavel (workflow-host-api setNodeRun
   * status='failed') ANTES de disparar `onNodeFailed`, entao a contagem ja a inclui.
   * Por isso NAO somamos 1 (somar duplicaria a tentativa atual e bloquearia cedo).
   * Cresce 1->2->3 atraves dos ciclos de resume; ao atingir maxAutoRetries, escala.
   * Minimo 1 por seguranca (defesa contra ordens de persistencia inesperadas).
   */
  private durableAttemptsMade(runId: string, nodeId: string): number {
    const failedAttempts = this.deps.crud
      .listNodeRuns(runId)
      .filter(
        (nr) => nr.nodeId === nodeId && (nr.status === 'failed' || nr.status === 'interrupted'),
      ).length;
    return Math.max(1, failedAttempts);
  }

  async handleProviderFailure(
    runId: string,
    nodeId: string,
    failureInput: FailureClassificationInput,
    attemptsMade: number,
    policy: DynamicWorkflowRetryPolicy = DEFAULT_RETRY_POLICY,
    // F3 (SPEC 1.3/3.3): classe CANONICA ja computada pelo host no node-failed.
    // Quando presente (caminho de producao host -> onNodeFailed -> runner), o
    // runner PROPAGA este valor SEM reclassificar -> a mesma falha mostra a mesma
    // classe no node-failed, no run-block e no banner. Ausente (chamada direta de
    // teste unitario da politica de retry) -> classifica por runtime aqui, como
    // antes. NUNCA remapeia a classe ao virar run-block/banner.
    precomputedClass?: DynamicWorkflowFailureClass | null,
  ): Promise<{ outcome: 'retry-scheduled' | 'blocked-provider'; backoffMs: number; failureClass: DynamicWorkflowFailureClass }> {
    const failureClass = precomputedClass ?? classifyFailureByRuntime(failureInput);
    this.markNodeAttemptInterrupted(runId, nodeId, failureClass, failureInput.error);

    const decision = decideRetry(failureClass, attemptsMade, policy);

    // provider-auth (ou qualquer blockOn): nunca auto-retry. Bloqueia com
    // instrucao clara (10.4: "reconecte o Codex em Settings"). pendingDecision
    // provider carrega a instrucao de reconexao; sem retomada automatica.
    if (decision.blockImmediately) {
      this.blockProvider(runId, nodeId, failureClass, {
        instruction: this.reconnectInstruction(failureInput.runtime),
        retriesExhausted: false,
        attemptsMade,
      });
      return { outcome: 'blocked-provider', backoffMs: 0, failureClass };
    }

    // Retryavel com tentativas restantes: agenda nova tentativa com backoff.
    if (decision.shouldRetry) {
      this.emit({
        runId,
        type: 'node-retry-scheduled',
        nodeId,
        payload: {
          failureClass,
          attempt: attemptsMade,
          backoffMs: decision.backoffMs,
          nextAttemptAt: this.isoAfter(decision.backoffMs),
        },
      });
      // DEFECT-4: o run estava `running` (o agent() devolveu null ao script, mas o
      // run nao mudou de estado). Sem transicionar, o timer agendado dispara
      // resume() e este corta cedo no guard `if status==='running' return ok()` -
      // o retry NUNCA re-executaria. Pomos o run em `interrupted` (estado
      // nao-running, resumavel: resume() passa o guard, roda
      // detectPolicyInvalidation e re-executa via start(), com o cache por node
      // pulando o que completou - 10.1). A attempt que falhou vira `interrupted` no
      // markNodeAttemptInterrupted ja chamado acima.
      this.deps.crud.setRunStatus(runId, 'interrupted');
      // O timer dispara uma nova attempt do MESMO node (10.4: "nova attempt do
      // mesmo node"). Usamos resume(): o cache por node garante que so o node que
      // falhou roda; nada completado re-roda (10.1). Persistimos o alvo no
      // checkpoint para o boot recovery re-armar se o app cair antes (R2-F4).
      this.armScheduledResume(runId, decision.backoffMs, 'retry-backoff');
      return { outcome: 'retry-scheduled', backoffMs: decision.backoffMs, failureClass };
    }

    // Esgotou as tentativas (escalate): bloqueia aguardando o humano (13.8).
    this.blockProvider(runId, nodeId, failureClass, {
      instruction:
        'Limite do provedor persistiu apos as tentativas automaticas. Retomar agora, Agendar retomada, Trocar agente ou Abortar.',
      retriesExhausted: true,
      attemptsMade,
    });
    return { outcome: 'blocked-provider', backoffMs: 0, failureClass };
  }

  /**
   * S17: poe o run em `blocked` com `pendingDecision: 'provider'` (10.4 passo 3).
   * Grava o pendingDecision no input_json (lido pelo snapshot 13.3.2 e pela UI) +
   * emite evento. Nenhuma morte silenciosa: estado NOMEADO com motivo legivel.
   */
  private blockProvider(
    runId: string,
    nodeId: string,
    failureClass: DynamicWorkflowFailureClass,
    detail: { instruction: string; retriesExhausted: boolean; attemptsMade: number },
  ): void {
    const run = this.deps.crud.getRun(runId);
    if (!run) return;
    let input: Record<string, unknown> = {};
    try {
      input = JSON.parse(run.inputJson || '{}');
    } catch {
      input = {};
    }
    input.pendingDecision = {
      type: 'provider',
      id: `provider:${nodeId}`,
      prompt: detail.instruction,
      nodeId,
      failureClass,
      retriesExhausted: detail.retriesExhausted,
    };
    this.deps.crud.updateRun(runId, { status: 'blocked', inputJson: JSON.stringify(input) });
    this.emit({
      runId,
      type: 'run-blocked-provider',
      nodeId,
      payload: { failureClass, retriesExhausted: detail.retriesExhausted, attemptsMade: detail.attemptsMade },
    });
  }

  /** Instrucao de reconexao por runtime (10.4 provider-auth). */
  private reconnectInstruction(runtime: WorkflowFailureRuntime): string {
    if (runtime === 'codex') return 'Reconecte o Codex em Settings > Provedores e clique em Retomar.';
    return 'A credencial do provedor expirou. Reconecte em Settings > Provedores e clique em Retomar.';
  }

  /** Marca a attempt `running` mais recente do node como interrupted + failure_class. */
  private markNodeAttemptInterrupted(
    runId: string,
    nodeId: string,
    failureClass: DynamicWorkflowFailureClass,
    error: unknown,
  ): void {
    const message = error instanceof Error ? error.message : (typeof error === 'string' ? error : null);
    const runs = this.deps.crud
      .listNodeRuns(runId)
      .filter((nr) => nr.nodeId === nodeId && nr.status === 'running')
      .sort((a, b) => b.attempt - a.attempt);
    const target = runs[0];
    if (!target) return;
    this.deps.crud.updateNodeRun(target.id, {
      status: 'interrupted',
      failureClass,
      error: message,
      completedAt: this.now(),
    });
  }

  /**
   * S17/R2-F4: Agendar retomada. Persiste o timestamp-alvo em
   * `checkpoint_json.scheduledResumeAt` do run (campo dentro do JSON ja existente
   * em 12.1 - SEM coluna nova, SEM tocar scheduler.ts) e arma um timer em memoria
   * que dispara uma nova attempt (resume) ao vencer. Re-armado pelo boot recovery
   * (10.3) quando o app reinicia antes do horario. UM timer por run (cancela o
   * anterior). `reason` = origem ('retry-backoff' | 'user-scheduled').
   */
  scheduleResume(runId: string, atIso: string): RunnerResult {
    const run = this.deps.crud.getRun(runId);
    if (!run) return err(`run nao encontrado: ${runId}`);
    const at = Date.parse(atIso);
    if (Number.isNaN(at)) return err(`timestamp invalido para retomada agendada: ${atIso}`);
    const delayMs = Math.max(0, at - Date.parse(this.now()));
    this.persistScheduledResumeAt(runId, atIso);
    this.armResumeTimer(runId, delayMs);
    this.emit({ runId, type: 'resume-scheduled', payload: { scheduledResumeAt: atIso } });
    return ok();
  }

  /** Arma um timer de retomada com `delayMs` (uso interno: retry-backoff). */
  private armScheduledResume(runId: string, delayMs: number, reason: string): void {
    const atIso = this.isoAfter(delayMs);
    this.persistScheduledResumeAt(runId, atIso);
    this.armResumeTimer(runId, delayMs);
    this.emit({ runId, type: 'resume-scheduled', payload: { scheduledResumeAt: atIso, reason } });
  }

  /** Persiste `scheduledResumeAt` no checkpoint_json (read-merge-write; preserva nodes). */
  private persistScheduledResumeAt(runId: string, atIso: string): void {
    const run = this.deps.crud.getRun(runId);
    if (!run) return;
    let cp: Record<string, unknown> = {};
    try {
      cp = JSON.parse(run.checkpointJson || '{}');
    } catch {
      cp = {};
    }
    cp.scheduledResumeAt = atIso;
    this.deps.crud.updateRun(runId, { checkpointJson: JSON.stringify(cp) });
  }

  /** Remove `scheduledResumeAt` do checkpoint_json (apos disparar/cancelar). */
  private clearScheduledResumeAt(runId: string): void {
    const run = this.deps.crud.getRun(runId);
    if (!run) return;
    let cp: Record<string, unknown> = {};
    try {
      cp = JSON.parse(run.checkpointJson || '{}');
    } catch {
      cp = {};
    }
    if ('scheduledResumeAt' in cp) {
      delete cp.scheduledResumeAt;
      this.deps.crud.updateRun(runId, { checkpointJson: JSON.stringify(cp) });
    }
  }

  /**
   * Arma (ou re-arma) o timer de retomada de um run. Cancela o anterior (UM por
   * run). Ao vencer: limpa o scheduledResumeAt persistido e dispara `resume()`.
   * O timer NAO segura o processo (unref no default real).
   */
  private armResumeTimer(runId: string, delayMs: number): void {
    this.cancelPendingTimer(runId);
    const handle = this.scheduleTimer(delayMs, () => {
      this.pendingTimers.delete(runId);
      this.clearScheduledResumeAt(runId);
      this.emit({ runId, type: 'scheduled-resume-fired', payload: {} });
      void this.resume(runId).catch((e) =>
        logger.warn({ err: e, runId }, 'retomada agendada falhou (ignorado)'),
      );
    });
    this.pendingTimers.set(runId, handle);
  }

  /** Cancela o timer de retomada pendente de um run (se houver). */
  private cancelPendingTimer(runId: string): void {
    const existing = this.pendingTimers.get(runId);
    if (existing) {
      existing.cancel();
      this.pendingTimers.delete(runId);
    }
  }

  /** ISO de `delayMs` no futuro a partir do relogio injetado. */
  private isoAfter(delayMs: number): string {
    return new Date(Date.parse(this.now()) + Math.max(0, delayMs)).toISOString();
  }

  /**
   * 10.1 (DEFECT-4): true quando o run esta bloqueado por mudanca de policy
   * (pendingDecision.policyChanged). Distingue o bloqueio de policy-changed dos
   * demais (gate/provider-limit) para o resume so aceitar via
   * acceptPolicyChange o que de fato e policy-changed.
   */
  private isPolicyChangedBlock(run: DynamicWorkflowRun): boolean {
    try {
      const input = JSON.parse(run.inputJson || '{}') as {
        pendingDecision?: { policyChanged?: boolean };
      };
      return input.pendingDecision?.policyChanged === true;
    } catch {
      return false;
    }
  }

  /**
   * 10.1 (DEFECT-4): aceite humano da mudanca de policy. Limpa o pendingDecision
   * policy-changed do input_json e devolve o run a `interrupted` (pronto para
   * re-executar reusando os resultados antigos por decisao explicita). Emite
   * evento auditavel. Read-merge-write (preserva o resto do input_json).
   */
  private acceptPolicyChange(runId: string): void {
    const run = this.deps.crud.getRun(runId);
    if (!run) return;
    let input: Record<string, unknown> = {};
    try {
      input = JSON.parse(run.inputJson || '{}');
    } catch {
      input = {};
    }
    delete input.pendingDecision;
    this.deps.crud.updateRun(runId, { status: 'interrupted', inputJson: JSON.stringify(input) });
    this.emit({ runId, type: 'policy-change-accepted', payload: {} });
  }

  /**
   * S17/10.1: detecta invalidacao de cache por mudanca de POLICY antes de um
   * resume. Para cada node COMPLETADO com `policyHash` registrado (AC-16), compara
   * com o `policyHash` que o node TERIA agora (resolvePolicyHashForNode injetado).
   * Se mudou (config do agente, runtime, MCP, sandbox, writeSet, mecanismo da
   * matriz 8.7), o node NAO e reutilizado automaticamente: emite
   * `cache-invalidated:policy-changed` e marca o run aguardando ACEITE HUMANO
   * (pendingDecision provider/policy) - mudanca silenciosa de permissao nunca
   * herda resultado antigo. Devolve os nodeIds invalidados.
   */
  detectPolicyInvalidation(
    runId: string,
    resolveOverride?: WorkflowRunnerDeps['resolvePolicyHashForNode'],
  ): { invalidated: string[] } {
    const run = this.deps.crud.getRun(runId);
    if (!run) return { invalidated: [] };
    const resolve = resolveOverride ?? this.deps.resolvePolicyHashForNode;
    if (!resolve) return { invalidated: [] };
    const definition = this.deps.crud.getDefinition(run.definitionId);
    if (!definition) return { invalidated: [] };
    let manifest: DynamicWorkflowManifest;
    try {
      manifest = JSON.parse(definition.manifestJson) as DynamicWorkflowManifest;
    } catch {
      return { invalidated: [] };
    }

    // Ultima attempt COMPLETADA por node (a que tem o policyHash de referencia).
    const completedByNode = new Map<string, DynamicWorkflowNodeRun>();
    for (const nr of this.deps.crud.listNodeRuns(runId)) {
      if (nr.status !== 'completed' || !nr.policyHash) continue;
      const prev = completedByNode.get(nr.nodeId);
      if (!prev || nr.attempt > prev.attempt) completedByNode.set(nr.nodeId, nr);
    }

    const invalidated: string[] = [];
    for (const [nodeId, nr] of completedByNode.entries()) {
      const current = resolve({ runId, nodeId, manifest, definition });
      // null (nao resolveu) e tratado como "mudou" (regra dura 10.1: na duvida,
      // nao herda permissao antiga). policyHash diferente = invalidado.
      if (current === null || current !== nr.policyHash) {
        invalidated.push(nodeId);
        this.emit({
          runId,
          type: 'cache-invalidated:policy-changed',
          nodeId,
          payload: { previousPolicyHash: nr.policyHash, currentPolicyHash: current },
        });
      }
    }

    if (invalidated.length > 0) {
      // Exige aceite humano explicito (10.1): marca pendingDecision provider/policy
      // com a lista de nodes afetados. O resume normal nao reusa automaticamente.
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(run.inputJson || '{}');
      } catch {
        input = {};
      }
      input.pendingDecision = {
        type: 'provider',
        id: 'policy-changed',
        prompt:
          'A permissao/config de um ou mais nodes mudou desde a ultima execucao. Aceite reusar os resultados antigos ou reexecute os nodes afetados.',
        policyChanged: true,
        invalidatedNodeIds: invalidated,
      };
      this.deps.crud.updateRun(runId, { status: 'blocked', inputJson: JSON.stringify(input) });
    }
    return { invalidated };
  }

  /**
   * S17/13.8: watchdog de stall (NET DE SEGURANCA). O limite e DERIVADO do timeout
   * do PROPRIO node (`stallDelayFor(nodeTimeoutMs)`): para um node com deadline
   * declarado (ex: coder com timeoutMs=20min) o watchdog so dispara em ~21min (node
   * timeout + folga), NUNCA antes; para um node sem timeout cai no piso de 3min.
   * Quando dispara, sinaliza `node-stalled` e pausa a attempt (vira interrupted +
   * WIP). UM watchdog por run; re-arme cancela o anterior.
   *
   * Por que derivado e nao fixo: sem evento intra-node (o adapter await o agente
   * como chamada opaca), "stall" nao e distinguivel de "ainda rodando dentro do seu
   * tempo". Atrelar ao deadline do node evita pausar nodes legitimos de longa
   * duracao - o defeito que o painel-final pegou (3min fixo < 20min do template).
   * `nodeTimeoutMs` opcional para o teste poder dirigir o watchdog direto.
   */
  startStallWatchdog(runId: string, nodeId: string, nodeTimeoutMs?: number): void {
    this.cancelStallWatchdog(runId);
    const delayMs = stallDelayFor(nodeTimeoutMs);
    const handle = this.scheduleTimer(delayMs, () => {
      this.stallTimers.delete(runId);
      const minutes = Math.round(delayMs / 60000);
      // SM-6/SM-7: log ESTRUTURADO quando o watchdog de stall DISPARA. E o ponto
      // exato do sintoma do hang do coder ("watchdog matou em 3min"). Loga o limite
      // derivado vs o timeout do node, para o run live evidenciar se o writer
      // recebeu o deadline correto (20min -> delay ~21min) ou caiu no piso de 3min
      // (timeout ausente). Se o coder ainda morrer aqui com nodeTimeoutMs=20min e o
      // node sem progresso, a causa esta no executor/SDK (ver NOTES-SM7.md).
      logger.warn(
        {
          phase: 'stall-watchdog-fired',
          runId,
          nodeId,
          derivedDelayMs: delayMs,
          derivedDelayMinutes: minutes,
          nodeTimeoutMs: nodeTimeoutMs ?? null,
          floorApplied: !(typeof nodeTimeoutMs === 'number' && nodeTimeoutMs > 0),
        },
        `watchdog de stall disparou para ${nodeId} apos ${minutes}min (net de seguranca)`,
      );
      this.emit({
        runId,
        type: 'node-stalled',
        nodeId,
        payload: { stalledForMs: delayMs, message: `sem progresso ha ${minutes}min` },
      });
      // Pausa a attempt (13.8): vira interrupted + WIP via o caminho de pause.
      void this.pause(runId).catch((e) =>
        logger.warn({ err: e, runId }, 'pause por stall falhou (ignorado)'),
      );
    });
    this.stallTimers.set(runId, handle);
  }

  /**
   * Re-arma o watchdog de stall (houve progresso INTRA-node). Hoje nao ha fonte de
   * progresso intra-node no host/adapter (o agente e awaited como chamada opaca),
   * entao isto fica disponivel para quando um sinal de progresso (ex: chunk de
   * stream do executeAgent roteado por emit) for ligado: cada poke re-arma o
   * watchdog mantendo o mesmo limite derivado. Sem essa fonte, o limite derivado do
   * timeout do node (startStallWatchdog) e o que evita pausa espuria.
   */
  pokeStallWatchdog(runId: string, nodeId: string, nodeTimeoutMs?: number): void {
    if (this.stallTimers.has(runId)) this.startStallWatchdog(runId, nodeId, nodeTimeoutMs);
  }

  /** Cancela o watchdog de stall de um run. */
  cancelStallWatchdog(runId: string): void {
    const existing = this.stallTimers.get(runId);
    if (existing) {
      existing.cancel();
      this.stallTimers.delete(runId);
    }
  }

  /**
   * S17/10.4/14.1.1: switch-agent. Troca o agente de um node PENDENTE ou
   * INTERROMPIDO por outro, gerando uma NOVA definition version automaticamente
   * (atalho assistido do replan estrutural) com linkagem parent/supersedes
   * (12.1/22.7). Regras (validadas via deps injetada):
   *  - node concluido NAO troca (so pendente/interrompido) - 14.1.1;
   *  - agente novo deve existir no catalogo (risco 10);
   *  - preflight 8.7 do node com o runtime novo deve passar;
   *  - se o agente novo AMPLIA a permissao efetiva, exige gate humano (14.1.1):
   *    aqui marcamos pendingDecision/gate e NAO aplicamos a troca ate o gate;
   *  - nodes COMPLETADOS sao preservados (cache por input/policy hash, 10.1).
   *
   * Devolve `{ ok }` (a UI/IPC relê a definition). A re-execucao a partir da nova
   * versao e start/resume (separado, como o replan da S14).
   */
  async switchAgent(
    runId: string,
    nodeId: string,
    newAgentId: string,
    reason: string,
    source: 'human' | 'orchestrator' | 'workflow-orchestrator-agent' = 'human',
    s17Override?: {
      validateSwitchAgent?: WorkflowRunnerDeps['validateSwitchAgent'];
      persistSwitchedDefinition?: WorkflowRunnerDeps['persistSwitchedDefinition'];
    },
  ): Promise<RunnerResult> {
    const run = this.deps.crud.getRun(runId);
    if (!run) return err(`run nao encontrado: ${runId}`);
    const definition = this.deps.crud.getDefinition(run.definitionId);
    if (!definition) return err(`definition nao encontrada: ${run.definitionId}`);

    let manifest: DynamicWorkflowManifest;
    try {
      manifest = JSON.parse(definition.manifestJson) as DynamicWorkflowManifest;
    } catch (e) {
      return err(`manifest invalido: ${e instanceof Error ? e.message : String(e)}`);
    }
    const manifestNode = manifest.nodes.find((n) => n.id === nodeId);
    if (!manifestNode) return err(`node ${nodeId} nao existe no manifest`);

    // 14.1.1: node concluido nao troca. Se a ultima attempt do node esta
    // `completed`, recusa (a troca so vale para pendente/interrompido).
    const nodeRuns = this.deps.crud
      .listNodeRuns(runId)
      .filter((nr) => nr.nodeId === nodeId)
      .sort((a, b) => b.attempt - a.attempt);
    const last = nodeRuns[0];
    if (last && last.status === 'completed') {
      return err(`node ${nodeId} ja concluido; switch-agent so vale para node pendente/interrompido (14.1.1)`);
    }

    // Validacao (catalogo + preflight 8.7 + ampliacao de permissao). Sem o
    // validador injetado (caminho real ligado no IPC, ou via s17Override), nao da
    // para garantir as invariantes: recusa por seguranca.
    const validate = s17Override?.validateSwitchAgent ?? this.deps.validateSwitchAgent;
    if (!validate) return err('switch-agent indisponivel: validador de catalogo/preflight nao configurado');
    const verdict = validate({ nodeId, newAgentId, manifest });
    if (!verdict.exists) {
      return err(verdict.reason ?? `agente ${newAgentId} nao existe no catalogo`);
    }
    if (!verdict.preflightOk) {
      return err(verdict.reason ?? `agente ${newAgentId} nao passa no preflight 8.7 para o node ${nodeId}`);
    }

    // Ampliacao de permissao efetiva -> exige gate humano (14.1.1: "amplia
    // permissao efetiva -> gate humano"; 10.4: "Se o agente novo ampliar
    // permissao efetiva, exige gate humano; trocar para agente
    // equivalente-ou-mais-restrito nao"). O gate e exigido pela ampliacao em SI,
    // INDEPENDENTE da origem (humano ou orquestrador): a spec nao condiciona o
    // gate ao source. Como S15 nao expoe switch-agent ao orquestrador, na pratica
    // o source alcancavel e o humano, e o gate vira a confirmacao explicita que
    // protege o operador contra escalada acidental de permissao (deny-by-default
    // 8.2/10.1). Marca o run aguardando aprovacao e NAO aplica a troca ate o gate
    // ser aprovado. Persiste o pedido para a auditoria; o gate handler
    // (approve-gate) destrava.
    if (verdict.expandsPermission) {
      this.emit({
        runId,
        type: 'switch-agent-needs-gate',
        nodeId,
        payload: { newAgentId, reason },
      });
      this.deps.crud.insertGateDecision({
        id: this.generateId('dwfg'),
        runId,
        gateId: `switch-agent:${nodeId}`,
        mode: 'human',
        decision: 'rejected',
        decidedBy: source,
        reason: `switch-agent para ${newAgentId} amplia permissao efetiva: exige gate humano`,
        payloadJson: JSON.stringify({ nodeId, newAgentId, expandsPermission: true }),
      });
      return err(`troca para ${newAgentId} amplia permissao efetiva do node ${nodeId}: requer aprovacao humana (gate)`);
    }

    // Aplica a troca: nova definition version com linkagem parent/supersedes
    // (12.1/22.7). A persistencia real e injetada (CRUD de definition no IPC, ou
    // via s17Override).
    const persist = s17Override?.persistSwitchedDefinition ?? this.deps.persistSwitchedDefinition;
    if (!persist) return err('switch-agent indisponivel: persistencia de definition nao configurada');
    const { newDefinitionId } = persist({ prevDefinition: definition, nodeId, newAgentId });

    this.emit({
      runId,
      type: 'switch-agent-applied',
      nodeId,
      payload: {
        newAgentId,
        fromDefinitionId: definition.id,
        toDefinitionId: newDefinitionId,
        newVersion: definition.definitionVersion + 1,
        expandsPermission: verdict.expandsPermission,
      },
    });
    this.deps.crud.insertMessage({
      runId,
      nodeId,
      role: 'user',
      source,
      kind: 'switch-agent',
      content: `switch-agent ${nodeId} -> ${newAgentId}: ${reason}`,
    });
    return ok();
  }

  // --- F4b: edicao-ao-vivo TRANSACIONAL do coordenador (Maestro) ---------

  /**
   * Edita o workflow.js/topologia AO VIVO de forma TRANSACIONAL (SPEC sec 4.3 /
   * D-6/D-9). Diferente do `request-replan` legado (que cria a versao mas NAO
   * reaponta o run, `ipc/dynamic-workflow.ts:1043`): aqui o run e RE-APONTADO para
   * a nova revisao, entao o resume seguinte roda a topologia NOVA reusando o
   * prefixo do journal (F2). Sequencia:
   *
   *  1. QUIESCENCE confirmada: run pausado (paused/interrupted/blocked, nunca
   *     running), NENHUM writer/attempt em voo (sem ActiveRunState + sem node_run
   *     `running`), NENHUM merge em andamento. Se ainda houver attempt rodando,
   *     RECUSA (o caller pausa antes; partial output de node interrompido NUNCA
   *     entra no journal reutilizavel - so node `completed` e reusavel pelo prefixo).
   *  2. materializa o JS novo num run dir NOVO (path fixo `<runDir>/revisions/<id>/`),
   *     via `materializeEditedPackage` (passo "arquivo temporario -> caminho novo").
   *  3. recompila (compileWorkflowJs) - falha -> run intacto, motivo REAL retornado.
   *  4. revalida (validateWorkflowPackage, com a regra writer-sem-schemaRef de F1) -
   *     reprova -> run intacto, issues REAIS retornadas.
   *  5. so em sucesso: cria a nova definition version AUDITAVEL (parent/supersedes
   *     22.7) e RE-APONTA o run (repointRunDefinition) + invalida o SUFIXO do journal
   *     a partir do 1o desvio.
   *  6. o resume (separado, via journal F2) re-roda do ponto de divergencia: a nova
   *     `workflowRevision` (= novo manifestHash) entra na chave do journal, entao o
   *     prefixo reusa os nodes concluidos cuja revisao bate e re-roda o resto.
   *
   * Em QUALQUER falha (quiescence/compile/validate/host-nao-montado) o run NAO e
   * mutado: nem definition, nem journal, nem ponteiro. O arquivo temporario fica
   * confinado ao runDir (containment) e NUNCA corrompe o pacote ativo (caminho novo).
   */
  async editCoordinator(
    runId: string,
    input: EditCoordinatorInput,
    source: 'human' | 'orchestrator' | 'workflow-orchestrator-agent' = 'orchestrator',
  ): Promise<EditCoordinatorResult> {
    const run = this.deps.crud.getRun(runId);
    if (!run) return { ok: false, error: `run nao encontrado: ${runId}` };
    const definition = this.deps.crud.getDefinition(run.definitionId);
    if (!definition) {
      return { ok: false, error: `definition nao encontrada: ${run.definitionId}` };
    }

    if (typeof input?.workflowJsSource !== 'string' || input.workflowJsSource.length === 0) {
      return { ok: false, error: 'workflowJsSource obrigatorio (o JS reescrito do coordenador)' };
    }

    // 1. QUIESCENCE (SPEC sec 4.3 passo 1). Run terminal/entregue nao edita.
    if (
      run.status === 'completed' ||
      run.status === 'aborted' ||
      run.status === 'failed' ||
      run.status === 'delivered'
    ) {
      return {
        ok: false,
        error: `editar o coordenador exige o run pausado; o run "${runId}" esta "${run.status}" (encerrado/entregue). Nao ha o que reapontar.`,
      };
    }
    // Run em execucao: NAO edita ao vivo. O caller pausa primeiro (dynamic_workflow_intervene
    // { type: 'pause' }) e ESPERA o encerramento real do attempt antes de editar.
    if (run.status === 'running' || this.active.has(runId)) {
      return {
        ok: false,
        error:
          `quiescence: o run "${runId}" ainda esta em execucao. Pause-o (intervene pause) e aguarde o ` +
          'attempt encerrar de fato ANTES de editar o coordenador. Partial output de node interrompido ' +
          'nao entra no journal reutilizavel.',
      };
    }
    // Nenhum attempt `running` no DB (writer/validador em voo): o encerramento real
    // ja aconteceu. Se ainda houver, recusa - editar agora deixaria o journal com
    // um node em voo que nunca conclui, e o partial output nunca e reusavel.
    const inFlightAttempts = this.deps.crud
      .listNodeRuns(runId)
      .filter((nr) => nr.status === 'running');
    if (inFlightAttempts.length > 0) {
      const ids = inFlightAttempts.map((nr) => nr.nodeId).join(', ');
      return {
        ok: false,
        error:
          `quiescence: ${inFlightAttempts.length} node(s) ainda em voo (${ids}). ` +
          'Aguarde o encerramento real (pause -> attempt interrompido) antes de editar.',
      };
    }

    // Host da edicao precisa estar montado (producao liga no IPC; sem ele, recusa
    // por seguranca em vez de mutar parcialmente).
    const materialize = this.deps.materializeEditedPackage;
    const createDef = this.deps.createEditedDefinition;
    const repoint = this.deps.repointRunDefinition;
    if (!materialize || !createDef || !repoint) {
      return {
        ok: false,
        error: 'edicao transacional indisponivel: host de materializacao/definition/reaponte nao configurado',
      };
    }

    // Manifest novo (opcional). JS-only -> reusa o manifest da definition corrente
    // (CONTRATO 22.3); o validator checa o JS NOVO contra ele.
    const manifestJsonRaw =
      typeof input.manifestJson === 'string' && input.manifestJson.length > 0
        ? input.manifestJson
        : definition.manifestJson;
    let manifest: unknown;
    try {
      manifest = JSON.parse(manifestJsonRaw);
    } catch (e) {
      return {
        ok: false,
        error: `manifest invalido (JSON): ${e instanceof Error ? e.message : String(e)}`,
      };
    }

    // 3. RECOMPILA o JS novo (subset/meta/run/API proibida/determinismo). Falha ->
    // run intacto, motivo REAL.
    const compiled = compileWorkflowJs(input.workflowJsSource);
    if (!compiled.ok) {
      const reasons = compiled.errors.map((er) => er.message).join('; ');
      return { ok: false, error: `compilacao do workflow.js editado falhou: ${reasons}` };
    }

    // 4. REVALIDA o pacote (secao 15, INCLUI a regra writer-sem-schemaRef de F1).
    // Reprova -> run intacto, issues REAIS (writer com schemaRef e barrado aqui).
    const schemaFileNames = this.schemaFileNamesForRun(definition);
    const report = validateWorkflowPackage(
      {
        workflowJsSource: input.workflowJsSource,
        manifest,
        catalogAgentIds: this.deps.loadActiveAgentIds?.(),
        schemaFileNames,
      },
      this.now,
    );
    if (!report.ok) {
      const reasons = report.issues
        .filter((i) => i.severity === 'error')
        .map((i) => i.message)
        .join('; ');
      return {
        ok: false,
        error: `pacote editado invalido (secao 15): ${reasons}`,
      };
    }

    // 5. SUCESSO: materializa o pacote novo (caminho NOVO, path fixo no runDir),
    // cria a nova definition AUDITAVEL e RE-APONTA o run. So aqui o run e mutado.
    const revisionId = this.generateId('rev');
    let materialized: ReturnType<NonNullable<WorkflowRunnerDeps['materializeEditedPackage']>>;
    try {
      materialized = materialize({
        projectPath: definition.projectPath,
        revisionId,
        workflowJsSource: input.workflowJsSource,
        manifestJson: manifestJsonRaw,
      });
    } catch (e) {
      return {
        ok: false,
        error: `falha ao materializar o pacote editado: ${e instanceof Error ? e.message : String(e)}`,
      };
    }

    let created: { newDefinitionId: string };
    try {
      created = createDef({
        prevDefinition: definition,
        revisionId,
        workflowJsPath: materialized.workflowJsPath,
        manifestPath: materialized.manifestPath,
        manifestJson: materialized.manifestJson,
        manifestHash: materialized.manifestHash,
      });
    } catch (e) {
      return {
        ok: false,
        error: `falha ao criar a nova definition version: ${e instanceof Error ? e.message : String(e)}`,
      };
    }

    // RE-APONTA o run (caminho NOVO vs request-replan). A partir daqui o resume
    // carrega a nova definition + manifestHash.
    repoint(runId, created.newDefinitionId);

    // Invalida o SUFIXO do journal a partir do 1o desvio. Conservador: como o JS/
    // topologia mudou, descartamos a partir da posicao do node CORRENTE (o primeiro
    // que pode divergir). Os concluidos antes dele cuja revisao bate sao reusados
    // pelo prefixo no resume (host-api compara workflowRevision por entrada). Sem
    // currentNodeId conhecido, nao truncamos (o proprio replay por revisao decide).
    this.truncateJournalAtCurrentNode(runId);

    // Trilha AUDITAVEL: evento + mensagem com o motivo/escopo (espelha switch-agent).
    this.emit({
      runId,
      type: 'coordinator-edited',
      payload: {
        revisionId,
        fromDefinitionId: definition.id,
        toDefinitionId: created.newDefinitionId,
        newVersion: definition.definitionVersion + 1,
        manifestHash: materialized.manifestHash,
        reason: input.reason,
      },
    });
    this.deps.crud.insertMessage({
      runId,
      role: 'user',
      source,
      kind: 'coordinator-edit',
      content: `edit-coordinator (rev ${revisionId}): ${input.reason}`,
    });

    logger.info(
      {
        runId,
        revisionId,
        fromDefinitionId: definition.id,
        toDefinitionId: created.newDefinitionId,
        manifestHash: materialized.manifestHash,
      },
      'coordenador editado ao vivo (nova revisao auditavel + run re-apontado)',
    );

    return {
      ok: true,
      newDefinitionId: created.newDefinitionId,
      revisionId,
      manifestHash: materialized.manifestHash,
    };
  }

  /**
   * F4b: invalida o sufixo do journal a partir do `call_index` do node CORRENTE do
   * run (o 1o que pode divergir apos a edicao). Lê o journal ORDENADO e acha a
   * 1a entrada do node corrente; trunca dali. Sem currentNodeId ou sem entrada
   * correspondente, NAO trunca (o replay por `workflowRevision` no host-api ainda
   * descarta o que diverge). Best-effort: ausencia das deps do journal = no-op.
   */
  private truncateJournalAtCurrentNode(runId: string): void {
    const listJournal = this.deps.crud.listJournalEntries;
    const truncate = this.deps.crud.truncateJournalFrom;
    if (!listJournal || !truncate) return;
    const run = this.deps.crud.getRun(runId);
    const currentNodeId = run?.currentNodeId ?? null;
    if (!currentNodeId) return;
    try {
      const entries = listJournal(runId);
      const first = entries.find((e) => e.nodeId === currentNodeId);
      if (first) truncate(runId, first.callIndex);
    } catch (e) {
      logger.warn(
        { err: e, runId, currentNodeId },
        'editCoordinator: falha ao truncar o sufixo do journal (resume cai no replay por revisao)',
      );
    }
  }

  // --- finalize (delivered -> completed) --------------------------------

  /**
   * Finaliza o workflow (delivered -> completed). Delega ao closer
   * (finalizeWorkflow); valido APENAS em `delivered`. Human-only (caller gate na
   * IPC).
   */
  finalize(runId: string): RunnerResult {
    // SM-48: IDEMPOTENTE. A aprovacao da entrega ja AUTO-completa (delivered ->
    // completed) ao fim do closer. Se o IPC humano chegar depois, o run ja esta em
    // `completed`: trata como no-op (ok), em vez de devolver erro
    // 'finalize-not-delivered'. So delega ao closer quando ainda esta `delivered`.
    const run = this.deps.crud.getRun(runId);
    if (run?.status === 'completed') {
      this.active.delete(runId);
      return ok();
    }
    const closerDeps = this.buildFinalizeDeps(runId);
    try {
      closerFinalize(runId, closerDeps);
      this.active.delete(runId);
      return ok();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return err(message);
    }
  }

  /** Deps minimas para finalize (nao precisa de turno de agente). */
  private buildFinalizeDeps(_runId: string): CloserEngineDeps {
    return {
      getRun: this.deps.crud.getRun,
      updateRun: this.deps.crud.updateRun,
      insertMessage: this.deps.crud.insertMessage,
      listMessages: this.deps.crud.listMessages,
      recentEvents: this.deps.crud.recentEvents,
      costAggregate: this.deps.crud.costAggregate,
      // finalize nao roda turno; runAgentTurn nunca e chamado neste caminho.
      runAgentTurn: async () => ({ ok: true, output: '' }),
      emitEvent: (input) => this.emit(input),
      releaseRunLock: (id) => releaseRunLock(id),
      now: this.now,
    };
  }

  // --- snapshot ---------------------------------------------------------

  /** Snapshot (13.3.2) do run para o orquestrador / get-snapshot. */
  getSnapshot(runId: string): import('./types').DynamicWorkflowSnapshot | null {
    const run = this.deps.crud.getRun(runId);
    if (!run) return null;
    const definition = this.deps.crud.getDefinition(run.definitionId);
    const repoPath = definition?.projectPath ?? '';
    const snapDeps: SnapshotDeps = {
      getRun: this.deps.crud.getRun,
      recentEvents: this.deps.crud.recentEvents,
      costAggregate: this.deps.crud.costAggregate,
    };
    return buildSnapshot(runId, repoPath, snapDeps);
  }

  // --- boot recovery (10.3) ---------------------------------------------

  /**
   * Boot recovery (10.3/AC-25): runs que estavam `running` quando o app caiu viram
   * `interrupted` (aguardam Retomar). O workspace e revalidado preguicosamente no
   * resume (recreateWorktree). NAO re-executa nada automaticamente: a tabela 13.8
   * exige acao explicita do usuario (Retomar). Idempotente. Nodes `running`
   * tambem viram `interrupted` (10.3 passo 4).
   *
   * Esta funcao e exportada e chamada UMA vez no boot (electron/main/index.ts,
   * wire da S15), apos registerIPCHandlers, em try/catch proprio.
   */
  recoverInterrupted(): { recovered: number; rearmed: number } {
    const running = this.deps.crud.listRunsByStatus('running');
    let recovered = 0;
    for (const run of running) {
      try {
        this.markRunningAttemptsInterrupted(run.id);
        this.deps.crud.setRunStatus(run.id, 'interrupted');
        this.emit({ runId: run.id, type: 'run-interrupted-recovery', payload: {} });
        recovered += 1;
      } catch (e) {
        logger.warn({ err: e, runId: run.id }, 'falha ao recuperar run no boot (ignorado)');
      }
    }
    // S17/R2-F4: re-arma as retomadas AGENDADAS que ficaram pendentes no crash.
    // Qualquer run com `checkpoint_json.scheduledResumeAt` no futuro (ou ja
    // vencido) tem o timer re-armado: vencido dispara imediato (delay 0), futuro
    // espera o restante. Cobre runs `blocked`/`interrupted`/`paused` que estavam
    // aguardando a janela renovar quando o app caiu.
    const rearmed = this.rearmScheduledResumes();
    if (recovered > 0 || rearmed > 0) {
      logger.info({ recovered, rearmed }, 'boot recovery: running -> interrupted + retomadas agendadas re-armadas');
    }
    return { recovered, rearmed };
  }

  /**
   * S17/R2-F4: varre os runs e re-arma o timer de retomada de cada um que tem
   * `scheduledResumeAt` persistido no checkpoint_json (estados nao-terminais).
   * Vencido = dispara imediato (delay clampado a 0). Devolve quantos re-armou.
   */
  private rearmScheduledResumes(): number {
    let rearmed = 0;
    const candidateStatuses: DynamicWorkflowRunStatus[] = ['blocked', 'interrupted', 'paused'];
    const seen = new Set<string>();
    for (const status of candidateStatuses) {
      for (const run of this.deps.crud.listRunsByStatus(status)) {
        if (seen.has(run.id)) continue;
        seen.add(run.id);
        let cp: { scheduledResumeAt?: unknown };
        try {
          cp = JSON.parse(run.checkpointJson || '{}');
        } catch {
          continue;
        }
        const at = typeof cp.scheduledResumeAt === 'string' ? Date.parse(cp.scheduledResumeAt) : NaN;
        if (Number.isNaN(at)) continue;
        const delayMs = Math.max(0, at - Date.parse(this.now()));
        this.armResumeTimer(run.id, delayMs);
        this.emit({ runId: run.id, type: 'resume-rearmed', payload: { scheduledResumeAt: cp.scheduledResumeAt, delayMs } });
        rearmed += 1;
      }
    }
    return rearmed;
  }

  // --- helpers ----------------------------------------------------------

  /**
   * Marca todas as attempts `running` de um run com o status terminal de parada
   * informado. 14.1.1/10.2: `interrupted` para pause e boot-recovery (10.3 passo
   * 4); `cancelled` para abort explicito.
   */
  private markRunningAttempts(runId: string, status: 'interrupted' | 'cancelled'): void {
    for (const nr of this.deps.crud.listNodeRuns(runId)) {
      if (nr.status === 'running') {
        this.deps.crud.updateNodeRun(nr.id, { status, completedAt: this.now() });
      }
    }
  }

  /** Attempts `running` -> `interrupted` (pause / boot-recovery 10.3 passo 4). */
  private markRunningAttemptsInterrupted(runId: string): void {
    this.markRunningAttempts(runId, 'interrupted');
  }

  /** Resolve gates pendentes como rejeicao (abort do run): destrava o run(). */
  private rejectPendingGates(state: ActiveRunState): void {
    for (const [gateId, resolver] of state.gateResolvers.entries()) {
      resolver({ decision: 'reject', approvedBy: 'abort', reason: 'run abortado' });
      state.gateResolvers.delete(gateId);
    }
  }

  private async recordIntervention(
    runId: string,
    intervention: import('./types').DynamicWorkflowIntervention,
    source: string,
  ): Promise<void> {
    this.emit({
      runId,
      type: 'intervention',
      payload: { type: intervention.type, source },
    });
  }

  private failRun(runId: string, message: string): void {
    try {
      this.deps.crud.updateRun(runId, {
        status: 'failed',
        error: message,
        completedAt: this.now(),
      });
      this.emit({ runId, type: 'run-failed', payload: { error: message } });
    } catch (e) {
      logger.error({ err: e, runId, message }, 'falha ao marcar run como failed');
    }
    this.active.delete(runId);
    releaseRunLock(runId);
  }

  /** HostApiCrud ligada a CRUD do runner (acessores da S01 por delegacao). */
  private hostCrud(): HostApiCrud {
    return {
      upsertNodeRun: this.deps.crud.upsertNodeRun,
      updateNodeRun: this.deps.crud.updateNodeRun,
      insertEvent: this.deps.crud.insertEvent,
      insertGateDecision: this.deps.crud.insertGateDecision,
      registerArtifact: this.deps.crud.registerArtifact,
      getRunCheckpoint: (runId) => this.deps.crud.getRun(runId)?.checkpointJson ?? null,
      persistRunCheckpoint: (runId, checkpointJson) =>
        this.deps.crud.updateRun(runId, { checkpointJson }),
      runSpentUsd: (runId) => this.deps.crud.costAggregate(runId).totalCostUsd,
      addRunCost: (runId, addUsd, addDurationMs) => {
        const run = this.deps.crud.getRun(runId);
        if (!run) return;
        this.deps.crud.updateRun(runId, {
          totalCostUsd: run.totalCostUsd + addUsd,
          totalDurationMs: run.totalDurationMs + addDurationMs,
        });
      },
      patchRun: (runId, patch: HostRunPatch) => {
        const runPatch: DynamicWorkflowRunPatch = {};
        if (patch.status !== undefined) runPatch.status = patch.status;
        if (patch.currentPhaseId !== undefined) runPatch.currentPhaseId = patch.currentPhaseId;
        if (patch.currentNodeId !== undefined) runPatch.currentNodeId = patch.currentNodeId;
        if (patch.error !== undefined) runPatch.error = patch.error;
        if (patch.pendingDecisionJson !== undefined) {
          // Funde pendingDecision no input_json (lido pelo snapshot 13.3.2).
          const run = this.deps.crud.getRun(runId);
          let input: Record<string, unknown> = {};
          try {
            input = JSON.parse(run?.inputJson || '{}');
          } catch {
            input = {};
          }
          const pd = JSON.parse(patch.pendingDecisionJson) as { pendingDecision?: unknown };
          if (pd.pendingDecision) input.pendingDecision = pd.pendingDecision;
          else delete input.pendingDecision;
          runPatch.inputJson = JSON.stringify(input);
        }
        this.deps.crud.updateRun(runId, runPatch);
      },
      // SPEC-010 redesign sec 5.1: CRUD de runtime (delega a S01 do dominio).
      // FIX-F1b: a combinada TRANSACIONAL e a preferida pelo host-api; as 4 soltas
      // ficam como fallback do contrato.
      materializeSprintPlan: this.deps.crud.materializeSprintPlan,
      createNodes: this.deps.crud.createNodes,
      updateDefinition: this.deps.crud.updateDefinition,
      persistSprints: this.deps.crud.persistSprints,
      setNodeSprintMeta: this.deps.crud.setNodeSprintMeta,
      // SPEC-010 F2 (sec 3.2/D-8): journal ORDENADO de chamadas (append-only). O
      // host-api numera cada chamada de primitiva e reusa o output real enquanto o
      // prefixo bate; no 1o desvio invalida o sufixo via truncate.
      appendJournalEntry: this.deps.crud.appendJournalEntry,
      listJournalEntries: this.deps.crud.listJournalEntries,
      truncateJournalFrom: this.deps.crud.truncateJournalFrom,
    };
  }

  /**
   * SPEC-010 redesign sec 6: config do plano de sprints. Origem dos limites:
   * `maxPlanRounds`/`maxDevRounds` sao constantes do MANIFEST (o template define o
   * default; o builder ajusta pela complexidade; override opcional via config do
   * run em input_json.sprintPlan). Le primeiro do input_json do run, depois do
   * manifest, senao deixa undefined (o host aplica o piso). Best-effort.
   */
  private readSprintPlanConfig(state: ActiveRunState): {
    maxDevRounds?: number;
    maxPlanRounds?: number;
  } {
    let fromInput: { maxDevRounds?: number; maxPlanRounds?: number } = {};
    try {
      const run = this.deps.crud.getRun(state.runId);
      const input = JSON.parse(run?.inputJson || '{}') as {
        sprintPlan?: { maxDevRounds?: number; maxPlanRounds?: number };
      };
      if (input.sprintPlan && typeof input.sprintPlan === 'object') {
        fromInput = input.sprintPlan;
      }
    } catch {
      fromInput = {};
    }
    const manifestCfg = state.manifest.sprintPlan;
    // Clampa ao MESMO teto que a fabrica/host aplicam (effectiveMaxDevRounds), pra
    // o .js nunca iterar mais rodadas do que o manifest/fabrica pre-expandiram
    // (senao agent({id:'...-r{R}'}) bate em node-not-in-manifest e o run morre).
    const clampCeil = (n: number): number => Math.min(n, MAX_DEV_ROUNDS_CEILING);
    const pick = (key: 'maxDevRounds' | 'maxPlanRounds'): number | undefined => {
      const fromIn = fromInput[key];
      if (typeof fromIn === 'number' && Number.isFinite(fromIn) && fromIn >= 1) return clampCeil(fromIn);
      const fromManifest = manifestCfg?.[key];
      if (typeof fromManifest === 'number' && Number.isFinite(fromManifest) && fromManifest >= 1) {
        return clampCeil(fromManifest);
      }
      return undefined;
    };
    const result: { maxDevRounds?: number; maxPlanRounds?: number } = {};
    const dev = pick('maxDevRounds');
    const plan = pick('maxPlanRounds');
    if (dev !== undefined) result.maxDevRounds = dev;
    if (plan !== undefined) result.maxPlanRounds = plan;
    return result;
  }

  /**
   * SPEC-010 redesign sec 6 (FASE 4b-D2): le a autonomia CORRENTE + o input do
   * run do `input_json` para expor no ctx do sandbox (ctx.autonomy / ctx.input).
   * A autonomia e ESTADO do run (set-autonomy persiste em input_json.autonomy; o
   * default e `semi` quando ausente, NUNCA `full` - full e opt-in humano, 13.2/
   * 22.5). O `.js` escolhe o gate de entrega por isso: `full` -> orchestrator;
   * qualquer outra -> human (fallback humano-estrito). O `input` e o snapshot
   * read-only do proprio input_json (carrega `pauseAfterPlan` etc); o `.js` so o
   * LE. Defensivo: input_json ilegivel -> autonomia `semi` + input `{}`.
   */
  private readRunCtxState(state: ActiveRunState): {
    autonomy: DynamicWorkflowAutonomyMode;
    input: Record<string, unknown>;
  } {
    let input: Record<string, unknown> = {};
    try {
      const run = this.deps.crud.getRun(state.runId);
      const parsed = JSON.parse(run?.inputJson || '{}') as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        input = parsed as Record<string, unknown>;
      }
    } catch {
      input = {};
    }
    // Autonomia: so `full` e `semi` sao valores validos. Qualquer outra coisa
    // (ausente/lixo) cai em `semi` - o orquestrador nunca herda `full` por engano
    // (full e elevacao humana explicita, set-autonomy guarda isso).
    const rawAutonomy = input.autonomy;
    const autonomy: DynamicWorkflowAutonomyMode = rawAutonomy === 'full' ? 'full' : 'semi';
    return { autonomy, input };
  }

  private runDirOf(projectPath: string, runId: string): string {
    // Cross-platform (SPEC 6.2.1): NUNCA concatenar segmentos com '/' a mao.
    // path.join normaliza o separador por-OS e colapsa segmentos, entao o runDir
    // fica correto em Mac/Windows/Linux (incluindo drive-letter no Windows).
    return join(projectPath, '.lionclaw', 'workflows', runId);
  }

  /**
   * FORCED structured output (SPEC-010 sec 3/5.1, S08): le o JSON Schema do PACOTE
   * (`<pkgDir>/schemas/<basename>`, ao lado do workflow.js) e converte para o
   * WorkflowOutputSchema que o adapter valida. Aceita `schemas/x.json` e `x.json`
   * (normaliza para basename, mesmo criterio do validator). Ref inexistente,
   * arquivo ilegivel ou JSON invalido -> null (best-effort, sem trava: o node segue
   * com texto cru). Nunca lanca: structured output e melhoria, nao deve derrubar
   * um node que so queria texto.
   */
  private resolveSchemaRefForRun(
    definition: DynamicWorkflowDefinition,
    schemaRef: string,
  ): ReturnType<typeof jsonSchemaToOutputSchema> {
    if (!schemaRef) return null;
    const slash = schemaRef.lastIndexOf('/');
    const basename = slash >= 0 ? schemaRef.slice(slash + 1) : schemaRef;
    if (!basename || basename.includes('..')) return null;
    const schemaPath = join(dirname(definition.workflowJsPath), SCHEMAS_SUBDIR, basename);
    try {
      const raw = JSON.parse(readFileSync(schemaPath, 'utf8')) as unknown;
      return jsonSchemaToOutputSchema(raw, basename);
    } catch (err) {
      logger.warn(
        { err, schemaRef, schemaPath },
        'resolveSchemaRef: schema ilegivel/inexistente; node segue com texto cru',
      );
      return null;
    }
  }

  /**
   * SPEC-010 redesign sec 5.1 (FASE 4a-C2): nomes de arquivo dos schemas do
   * pacote (`<pkgDir>/schemas/*.json`, ao lado do workflow.js). A materializacao
   * passa esta lista ao `validateWorkflowPackage` para checar que os schemaRefs dos
   * nodes de DEV (impl/validator) existem (regra `schema-missing`, 15). Best-effort:
   * dir ausente/ilegivel -> []. Mesmo criterio de basename do validator/resolver.
   */
  private schemaFileNamesForRun(definition: DynamicWorkflowDefinition): string[] {
    const schemasDir = join(dirname(definition.workflowJsPath), SCHEMAS_SUBDIR);
    try {
      return readdirSync(schemasDir).filter((f) => f.endsWith('.json'));
    } catch (err) {
      logger.warn(
        { err, schemasDir },
        'schemaFileNamesForRun: dir de schemas ilegivel; materializacao sem nomes de schema',
      );
      return [];
    }
  }

  private wallTimeoutMs(manifest: DynamicWorkflowManifest): number {
    // Teto do coordinator inteiro: soma generosa dos timeouts dos nodes + folga,
    // com piso e teto razoaveis. O coordinator e leve; quem demora sao os agentes
    // (com timeout proprio por node). 2h de piso, 12h de teto.
    const nodeTimeouts = manifest.nodes.reduce((acc, n) => acc + (n.timeoutMs ?? 0), 0);
    const base = Math.max(2 * 60 * 60 * 1000, nodeTimeouts + 30 * 60 * 1000);
    return Math.min(base, 12 * 60 * 60 * 1000);
  }

  private idleTimeoutMs(): number {
    // Sem heartbeat por 30min = coordinator travado. Generoso porque uma chamada
    // de agente pode demorar; o heartbeat do filho corre em paralelo a chamada.
    return 30 * 60 * 1000;
  }

  private defaultFactory(): SandboxProcessFactory {
    const entry = this.deps.sandboxChildEntry?.() ?? this.defaultChildEntry();
    return createUtilityProcessFactory(entry);
  }

  private defaultChildEntry(): string {
    // Em producao o bundle do main emite o filho ao lado deste modulo
    // (dist/main/workflow-sandbox-child.js, ver electron.vite.config.ts). A
    // resolucao e cross-platform (SPEC 6.2.1) e asar-aware: passamos o
    // app.getAppPath() (quando ha runtime Electron) para o resolver puro derivar
    // o candidato asar-unpacked sem depender so de __dirname. O require lazy de
    // 'electron' fica em try/catch porque este modulo tambem carrega sob Node
    // puro (testes ABI-safe), onde 'electron' nao existe.
    let appPath: string | undefined;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const electron = require('electron') as { app?: { getAppPath?: () => string } };
      appPath = electron.app?.getAppPath?.();
    } catch {
      appPath = undefined;
    }
    return resolveSandboxChildEntry(__dirname, appPath);
  }
}

/**
 * Resolve o caminho do entry do filho do sandbox de forma CROSS-PLATFORM e
 * ASAR-AWARE (SPEC 6.2.1). Funcao PURA (sem fs/electron) para ser testavel sob
 * Node puro. Monta uma lista ordenada de candidatos via `path.join`/`resolve`
 * (nunca template string com '/') e devolve o primeiro:
 *
 *  1. `<dirName>/<basename>` - dev e packaged "comum": o bundle do main emite o
 *     filho ao lado de index.js (electron.vite.config.ts), entao __dirname ja
 *     aponta para o lugar certo. E o caminho normal.
 *  2. `<appPath>/<dist-main>/<basename>` - reforco baseado no app.getAppPath():
 *     cobre o caso em que __dirname resolveu para um wrapper.
 *  3. Variante ASAR-UNPACKED: se o appPath contem `app.asar`, troca por
 *     `app.asar.unpacked` (utilityProcess.fork nao executa de dentro do asar;
 *     o build empacotado deve deixar o child em asar.unpacked). Mesma troca
 *     aplicada ao candidato derivado de __dirname.
 *
 * `existsCheck` injetavel (default = sempre existe) permite o teste exercitar a
 * derivacao sem tocar disco; em producao o defaultChildEntry usa o default e o
 * primeiro candidato (dev/packaged comum) vence.
 */
export function resolveSandboxChildEntry(
  dirName: string,
  appPath?: string,
  existsCheck: (p: string) => boolean = () => true,
): string {
  const candidates: string[] = [];
  const pushUnpackedVariant = (p: string): void => {
    candidates.push(p);
    // ASAR -> ASAR.UNPACKED (so quando o caminho realmente passa pelo segmento
    // app.asar - cobre os dois separadores e o sufixo). utilityProcess.fork nao
    // executa de dentro do .asar; o build deixa o child em asar.unpacked.
    if (
      p.includes(ASAR_SEGMENT_POSIX) ||
      p.includes(ASAR_SEGMENT_WIN) ||
      p.endsWith(ASAR_SEGMENT)
    ) {
      candidates.push(p.replace(ASAR_SEGMENT, ASAR_UNPACKED_SEGMENT));
    }
  };

  // 1/3a. Ao lado deste modulo (caminho normal dev/packaged) + variante unpacked.
  pushUnpackedVariant(join(dirName, SANDBOX_CHILD_ENTRY_BASENAME));

  // 2/3b. Derivado do app.getAppPath() (packaged), apontando para dist/main.
  if (typeof appPath === 'string' && appPath.length > 0) {
    pushUnpackedVariant(resolve(appPath, DIST_MAIN_SUBDIR, SANDBOX_CHILD_ENTRY_BASENAME));
  }

  for (const candidate of candidates) {
    if (existsCheck(candidate)) return candidate;
  }
  // Fallback determinístico: o primeiro candidato (ao lado do modulo). Mantem o
  // comportamento historico se nenhum existsCheck passar.
  return candidates[0];
}

// Constantes do resolver de child-entry (cross-platform). DIST_MAIN_SUBDIR e o
// diretorio do bundle do main empacotado (onde index.js + child ficam). Os
// segmentos abaixo sao literais de DETECCAO/SUBSTITUICAO (nao construcao manual
// de path): path.join/resolve normalizam o separador real por-OS.
const DIST_MAIN_SUBDIR = join('dist', 'main');
const ASAR_SEGMENT = 'app.asar';
const ASAR_UNPACKED_SEGMENT = 'app.asar.unpacked';
const ASAR_SEGMENT_POSIX = 'app.asar/';
const ASAR_SEGMENT_WIN = 'app.asar\\';

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return 'null';
  }
}

/** Runtimes reconhecidos pelo classificador de falha (10.4). */
const FAILURE_RUNTIMES: ReadonlySet<WorkflowFailureRuntime> = new Set([
  'cloud',
  'local',
  'external',
  'codex',
  'kimi',
  'zai',
  'minimax-tp',
]);

/**
 * F3: failure classes validas (`DYNAMIC_WORKFLOW_FAILURE_CLASSES`). Usado por
 * `coerceCanonicalFailureClass` para validar a classe que o host enviou no hook
 * antes de propaga-la. `cancelled` NAO esta aqui (e status de node, nao failure
 * class). Derivado do enum canonico - NAO o duplica nem o altera.
 */
const FAILURE_CLASSES: ReadonlySet<DynamicWorkflowFailureClass> = new Set(
  DYNAMIC_WORKFLOW_FAILURE_CLASSES,
);

/**
 * Coage o `runtime` cru (string que o adapter/host expoe) para o union do
 * classificador de falha (10.4). Valor conhecido passa intacto; desconhecido cai
 * em `'cloud'` (a refinacao por runtime so trata `codex` de forma especial - os
 * hints de janela/overloaded valem para qualquer runtime; o default nao perde
 * sinal). NUNCA lanca.
 */
function coerceFailureRuntime(runtime: string): WorkflowFailureRuntime {
  return FAILURE_RUNTIMES.has(runtime as WorkflowFailureRuntime)
    ? (runtime as WorkflowFailureRuntime)
    : 'cloud';
}

// ---------------------------------------------------------------------------
// Singleton + boot recovery exportado (wire na S15).
// ---------------------------------------------------------------------------

let singleton: WorkflowRunner | null = null;

/**
 * Runner singleton ligado a CRUD/sandbox/git/closer reais. Construido sob demanda
 * pelo IPC handler (S11). A fabrica de deps reais vive em
 * `createDefaultRunnerDeps()` no wiring do IPC (que importa db.ts); aqui so
 * guardamos a instancia.
 */
export function getWorkflowRunner(deps?: WorkflowRunnerDeps): WorkflowRunner {
  if (!singleton) {
    if (!deps) {
      throw new Error('WorkflowRunner ainda nao inicializado: forneca deps na primeira chamada');
    }
    singleton = new WorkflowRunner(deps);
  }
  return singleton;
}

/** FOR TESTING ONLY. Reseta o singleton. */
export function _resetWorkflowRunnerForTesting(): void {
  if (process.env['NODE_ENV'] !== 'test' && !process.env['VITEST']) {
    throw new Error('_resetWorkflowRunnerForTesting so pode ser chamado em ambiente de teste');
  }
  singleton = null;
}

/**
 * Boot recovery (10.3/AC-25): chamado UMA vez no boot de electron/main/index.ts
 * (wire da S15), apos registerIPCHandlers, em try/catch proprio. Recupera os runs
 * que ficaram `running` apos um crash, marcando-os `interrupted` (aguardam
 * Retomar; nenhuma morte silenciosa - 13.8). Falha de recovery NUNCA derruba o
 * boot. Recebe um runner ja construido (com deps reais) ou usa o singleton.
 */
export function recoverInterruptedRuns(runner?: WorkflowRunner): { recovered: number; rearmed: number } {
  const r = runner ?? singleton;
  if (!r) {
    logger.warn('recoverInterruptedRuns chamado antes do runner ser inicializado (no-op)');
    return { recovered: 0, rearmed: 0 };
  }
  return r.recoverInterrupted();
}

/** Broadcast helper exportado para o IPC multiplexar chunks de stream se preciso. */
export { broadcastWorkflowStreamChunk };
