/**
 * workflow-closer.ts (SPEC-010 S12)
 *
 * Motor do agente CLOSER (SPEC 8.8): o papel conversacional de fechamento,
 * socorro e pos-entrega que hoje um operador experiente faz no chat (entender o
 * problema, mexer no codigo, fazer git) virado agente do produto. FORA do grafo
 * do workflow - nao e node, nao entra no manifest, nao conta para o loop.
 *
 * Este modulo cobre o LIFECYCLE (sem UI/IPC, que chegam na S14):
 *  - `openCloserSession(runId, ctx)` (PUBLICA): spawn sob demanda com contexto
 *    injetado (snapshot do run + eventos recentes + ultimo checkpoint + diff por
 *    node + delivery report + MOTIVO). Grava `closer_session_id` +
 *    `closer_status: 'active'`. Consumida pela S11 no fechamento AUTOMATICO
 *    pos-merge/pos-aceite (8.8 ponto 3 / AC-28 - R4-F2: o GATILHO e do runner; o
 *    spawn sob demanda via botao "Resolver com agente" chega pela IPC na S14);
 *  - `sendCloserMessage(...)`: turno conversacional (mensagem humana -> turno do
 *    closer via adapter S08, role 'closer', guard PROPRIO com git interceptado
 *    ANTES). Mensagens em `dynamic_workflow_messages` (`source: 'closer'`,
 *    `node_id` null); custo SOMADO ao run;
 *  - `finalizeWorkflow(...)`: `delivered` -> `completed` (TERMINAL, somente
 *    leitura), encerra a sessao (`closer_status: 'closed'`, `finalized_at`),
 *    libera locks do run. SEM cleanup de worktree (ela ja morreu no pos-merge).
 *
 * cwd correto por estado (8.8): worktree VIVA em friccao de merge; repo PRINCIPAL
 * em `delivered` no modo worktree (a worktree ja morreu no pos-merge, os bugs
 * residuais vivem no resultado mergeado); repo do projeto no fresh-project.
 *
 * Guard: PROPRIO do dominio (`createCloserPermissionGuard`), nao o guard padrao
 * do app. Runtime do closer precisa ser guard-capable (cloud/zai/minimax-tp,
 * matriz 8.7); o preflight (S04) bloqueia codex/local/external para o papel.
 *
 * Containment: NAO importa db.ts nem better-sqlite3 (ABI trap dos testes). Toda
 * CRUD e efeito (run, mensagens, eventos, custo, lock) entra por INJECAO; o
 * runner (S11) liga as funcoes reais, os testes injetam fakes em memoria.
 *
 * specRefs: 8.8, 8.6.1 (excecao nomeada do git), 10.2 (delivered/completed),
 *           12.1 (campos closer); AC-26 (motor), AC-28 (capacidade
 *           openCloserSession - o gatilho automatico e da S11, R4-F2).
 */

import {
  createCloserPermissionGuard,
  type CloserGitConfirmRequest,
  type CloserGitAuditEvent,
} from './closer-permission-guard';
import { createComposedCanUseTool } from './workflow-agent-adapter';
import { deriveNodeExecutionPolicy } from './workflow-policy';
import { preflightNode } from './workflow-preflight';
import { WorkflowPathGuard } from './workflow-path-guard';
import {
  squashMergePostGate,
  finalizeStagedMerge,
  branchTipSha,
  type GitRunner,
  type MergeOutcome,
} from './workflow-git';
import { cleanupSprintWorktree } from './workflow-worktree';
import type {
  ComposedToolInput,
  ToolDecision,
} from './workflow-agent-adapter';
import type {
  DynamicWorkflowRun,
  DynamicWorkflowRunPatch,
  DynamicWorkflowMessageInsertInput,
  DynamicWorkflowMessage,
  DynamicWorkflowEvent,
  DynamicWorkflowRunCostAggregate,
  DynamicWorkflowSprintMergeStatus,
  DynamicWorkflowSprintPatch,
} from './types';

// ---------------------------------------------------------------------------
// Motivo do spawn do closer (8.8: "o MOTIVO do spawn").
// ---------------------------------------------------------------------------

/**
 * Por que a sessao do closer foi aberta (8.8). Determina o tom do contexto e do
 * walkthrough:
 *  - `delivery`: fechamento AUTOMATICO pos-entrega (gate aprovado + merge no modo
 *    worktree, ou aceite final no fresh-project). Vem com walkthrough da entrega
 *    (AC-28, gatilho do runner S11 - R4-F2);
 *  - `merge-conflict`: friccao de merge pos-gate (8.6.2 passo 4); worktree viva;
 *  - `gate-failed`: checks do gate falhando antes de aceitar;
 *  - `user-request`: usuario quer ajustes antes de aceitar / botao "Resolver com
 *    agente" da tabela 13.8 (socorro universal);
 *  - `broken-state`: estado quebrado generico (socorro).
 */
export type CloserSpawnReason =
  | 'delivery'
  | 'merge-conflict'
  | 'gate-failed'
  | 'user-request'
  | 'broken-state';

// ---------------------------------------------------------------------------
// Contexto injetado no spawn (8.8) - dados que o closer recebe para trabalhar.
// ---------------------------------------------------------------------------

/** Diff por node (8.8): o que cada node escreveu, para o closer entender a entrega. */
export interface CloserNodeDiff {
  nodeId: string;
  attempt: number;
  files: string[];
  /** Resumo curto opcional (do touched-files ou do delivery). */
  summary?: string;
}

/**
 * Contexto que o spawn do closer injeta (8.8). Tudo opcional exceto o que o
 * runner sempre tem; o closer trabalha com o que houver. NAO inclui o snapshot
 * do run nem o custo: estes o motor monta a partir da CRUD injetada no spawn.
 */
export interface CloserSpawnContext {
  reason: CloserSpawnReason;
  /** Mensagem humana/runner que descreve o problema ou o walkthrough inicial. */
  motive: string;
  /** Diff por node (8.8). */
  nodeDiffs?: CloserNodeDiff[];
  /** Delivery report renderizado (8.8: "delivery report"). */
  deliveryReport?: string;
  /** Conteudo/resumo do ultimo checkpoint (8.8). */
  lastCheckpointSummary?: string;
  /** Quantos eventos recentes injetar no contexto (default 20). */
  recentEventsLimit?: number;
}

// ---------------------------------------------------------------------------
// Turno do agente closer (adapter S08) - INJETADO.
// ---------------------------------------------------------------------------

/**
 * Resultado de UM turno do closer (subset do NodeRunResult do adapter relevante
 * ao motor da sessao). O custo e somado ao run; o output vira mensagem do closer.
 */
export interface CloserTurnResult {
  ok: boolean;
  output: string;
  /** Custo normalizado do turno (somado ao run). undefined = sem custo reportado. */
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  model?: string;
  /** Mensagem de erro quando ok=false (ex: provider-limit, preflight block). */
  errorMessage?: string;
}

/**
 * Roda UM turno do agente closer (8.8). Recebe o agentId, o prompt do turno
 * (contexto + historico + mensagem nova), o cwd resolvido por estado e o
 * `canUseTool` PROPRIO do closer (git interceptado antes). A impl real (wiring
 * S11) chama o backend Claude-compatible com a policy do closer; os testes
 * injetam um fake que captura o guard e devolve uma resposta.
 *
 * O guard e passado JA composto (closer guard com delegate da policy): a impl
 * deve liga-lo ao canUseTool do executor (nunca bypass, 8.2/8.8).
 */
export type CloserAgentTurnRunner = (input: {
  runId: string;
  agentId: string;
  prompt: string;
  cwd: string;
  canUseTool: (input: ComposedToolInput) => Promise<ToolDecision>;
}) => Promise<CloserTurnResult>;

// ---------------------------------------------------------------------------
// Dependencias injetaveis (CRUD + efeitos). Nenhuma toca DB/electron no tipo.
// ---------------------------------------------------------------------------

export interface CloserEngineDeps {
  /** Run atual (snapshot + estados closer/delivered). CRUD S01. */
  getRun: (runId: string) => DynamicWorkflowRun | null;
  /** Patch COMPOSTO do run (closer fields + custo + status juntos, atomico). */
  updateRun: (runId: string, patch: DynamicWorkflowRunPatch) => void;
  /** Persiste uma mensagem (`source: 'closer'`/'human'). CRUD S01. */
  insertMessage: (
    input: DynamicWorkflowMessageInsertInput,
  ) => DynamicWorkflowMessage;
  /** Historico de mensagens do run (para montar o prompt multi-turno). */
  listMessages: (runId: string) => DynamicWorkflowMessage[];
  /** Eventos recentes do run (contexto do spawn, 8.8). */
  recentEvents: (runId: string, limit: number) => DynamicWorkflowEvent[];
  /** Agregado de custo do run (snapshot de custo, 13.3.2). */
  costAggregate: (runId: string) => DynamicWorkflowRunCostAggregate;
  /**
   * Resolve a config do agente closer para o preflight (runtime + grants). So o
   * runtime e necessario aqui (guard-capable check); a policy efetiva e derivada
   * do que o runner sabe. Default minimo: runtime 'cloud'. Injetavel p/ teste.
   */
  resolveCloserRuntime?: (agentId: string) => string;
  /** Roda um turno do agente closer (adapter S08). INJETADO (real no S11). */
  runAgentTurn: CloserAgentTurnRunner;
  /** Confirmador inline do git de escrita do closer (8.8). Default: fail-closed. */
  confirmGitWrite?: (req: CloserGitConfirmRequest) => Promise<boolean> | boolean;
  /** Audit por comando git do closer (8.8). Best-effort. */
  auditGit?: (event: CloserGitAuditEvent) => void;
  /** Emite um evento de workflow (closer-opened/closed/finalized). Best-effort. */
  emitEvent?: (input: {
    runId: string;
    type: string;
    payload?: unknown;
  }) => void;
  /** Libera o lock do run (finalize). Best-effort; default no-op. */
  releaseRunLock?: (runId: string) => void;
  /** Gera ids de sessao (default: id determinavel por contador interno do caller). */
  newSessionId?: () => string;
  /** Relogio injetavel (timestamps); default Date.now em ISO. */
  now?: () => string;
}

// ---------------------------------------------------------------------------
// Erros tipados do motor.
// ---------------------------------------------------------------------------

export class CloserError extends Error {
  constructor(
    message: string,
    readonly code: CloserErrorCode,
  ) {
    super(message);
    this.name = 'CloserError';
  }
}

export type CloserErrorCode =
  | 'run-not-found'
  | 'closer-not-guard-capable'
  | 'finalize-not-delivered'
  | 'session-not-active';

// ---------------------------------------------------------------------------
// Agente closer fixo do dominio (seed S02). O id e estavel; o runtime e
// verificado por preflight no spawn (guard-capable, 8.8).
// ---------------------------------------------------------------------------

export const DYNAMIC_WORKFLOW_CLOSER_AGENT_ID = 'dynamic-workflow-closer';

function defaultNow(): string {
  return new Date().toISOString();
}

let sessionCounter = 0;
function defaultSessionId(): string {
  sessionCounter += 1;
  return `closer-${Date.now().toString(36)}-${sessionCounter.toString(36)}`;
}

// ---------------------------------------------------------------------------
// Construcao do guard do closer ligado a policy workspace-write (8.8).
// ---------------------------------------------------------------------------

/**
 * Monta o `canUseTool` PROPRIO do closer (8.8): git interceptado PRIMEIRO pela
 * allowlist do closer; tools NAO-git caem no guard composto da policy
 * workspace-write (Write/Edit via path guard 8.5; reads livres). O delegate e o
 * `createComposedCanUseTool` do adapter (S08), construido com uma policy de
 * acesso workspace-write enraizada no cwd do closer.
 *
 * Exportada para o teste do guard verificar a composicao real (git-first +
 * delegate) sem reconstruir a fiacao.
 */
export function buildCloserCanUseTool(params: {
  runId: string;
  workspaceCwd: string;
  confirmGitWrite?: (req: CloserGitConfirmRequest) => Promise<boolean> | boolean;
  auditGit?: (event: CloserGitAuditEvent) => void;
}): (input: ComposedToolInput) => Promise<ToolDecision> {
  // Policy workspace-write do closer: enraizada no cwd; sem allowlist de Bash
  // (o git e tratado pelo closer guard, e Bash NAO-git generico fica negado pela
  // ausencia de allowBash/allowedCommands - o closer e maos + git + conversa,
  // nao shell aberto). Write/Edit validados pelo path guard contra o cwd.
  const policy = deriveNodeExecutionPolicy(
    { allowedTools: ['Read', 'Grep', 'Glob', 'Write', 'Edit'], mcpServers: [], runtime: 'cloud' },
    {
      nodeId: `closer:${params.runId}`,
      agentId: DYNAMIC_WORKFLOW_CLOSER_AGENT_ID,
      access: 'workspace-write',
      allowedTools: ['Read', 'Grep', 'Glob', 'Write', 'Edit'],
    },
    { runId: params.runId, workspaceRoot: params.workspaceCwd, cwd: params.workspaceCwd },
    'canUseTool',
  );
  const pathGuard = new WorkflowPathGuard({ workspaceRoot: params.workspaceCwd });
  const composedDelegate = createComposedCanUseTool(policy, pathGuard);

  return createCloserPermissionGuard({
    runId: params.runId,
    workspaceCwd: params.workspaceCwd,
    confirmGitWrite: params.confirmGitWrite,
    auditGit: params.auditGit,
    // Delegate sincrono do adapter envolvido em Promise para o tipo async do closer.
    delegate: (input) => composedDelegate(input),
  });
}

// ---------------------------------------------------------------------------
// cwd correto por estado (8.8).
// ---------------------------------------------------------------------------

/**
 * Resolve o cwd onde o closer trabalha conforme o estado do run (8.8):
 *  - friccao de merge (`merge-conflict`/`gate-failed`) no modo worktree: a
 *    WORKTREE viva (worktreePath), porque o conflito/estado quebrado mora la;
 *  - `delivered` no modo worktree: o repo PRINCIPAL (a worktree morreu no
 *    pos-merge; os bugs residuais vivem no resultado mergeado);
 *  - fresh-project (qualquer motivo): o repo do PROJETO (workspace = repoRoot).
 *
 * Fonte: o run (workspaceMode/worktreePath) + o motivo do spawn. O run carrega
 * `projectPath`? Nao diretamente (12.1 nao tem coluna projectPath no run; vem da
 * definition). Para nao depender da definition aqui, o caller passa o
 * `repoRoot` (o runner sempre o tem); o motor decide ENTRE worktree e repoRoot.
 */
export function resolveCloserCwd(params: {
  run: DynamicWorkflowRun;
  reason: CloserSpawnReason;
  /** Repo principal / repo do projeto (cwd da branch base). Sempre conhecido pelo runner. */
  repoRoot: string;
}): string {
  const { run, reason, repoRoot } = params;
  if (run.workspaceMode === 'fresh-project') {
    // fresh-project: nao ha worktree; trabalha no repo do projeto.
    return repoRoot;
  }
  // run-worktree:
  const mergeFriction = reason === 'merge-conflict' || reason === 'gate-failed';
  if (mergeFriction && run.worktreePath) {
    // Worktree VIVA: o estado quebrado mora la.
    return run.worktreePath;
  }
  // delivered / user-request pos-entrega / broken-state pos-merge: repo principal.
  return repoRoot;
}

// ---------------------------------------------------------------------------
// Prompt do turno (contexto + historico + mensagem nova).
// ---------------------------------------------------------------------------

/** Tradutor do source da mensagem para um rotulo de papel no transcript. */
function roleLabel(message: DynamicWorkflowMessage): string {
  if (message.source === 'human') return 'Usuario';
  if (message.source === 'closer') return 'Closer';
  if (message.source === 'runner') return 'Sistema';
  return message.source;
}

/**
 * Monta o prompt de UM turno do closer: bloco de contexto (snapshot + custo +
 * eventos recentes + diffs + checkpoint + motivo) seguido do historico da
 * conversa em ordem. O closer e multi-turno mas o adapter e single-shot por
 * chamada; reconstruimos o estado no prompt a cada turno (determinismo + resume
 * trivial - a fonte da verdade e o DB).
 */
export function buildCloserTurnPrompt(params: {
  run: DynamicWorkflowRun;
  cost: DynamicWorkflowRunCostAggregate;
  recentEvents: DynamicWorkflowEvent[];
  context: CloserSpawnContext;
  history: DynamicWorkflowMessage[];
}): string {
  const { run, cost, recentEvents, context, history } = params;
  const lines: string[] = [];

  lines.push('## Contexto da entrega');
  lines.push(`Run: ${run.id}`);
  lines.push(`Status: ${run.status}`);
  lines.push(`Modo de workspace: ${run.workspaceMode ?? 'desconhecido'}`);
  lines.push(`Motivo do fechamento: ${context.reason}`);
  lines.push(`Custo acumulado do run: USD ${cost.totalCostUsd.toFixed(4)}`);
  lines.push('');
  lines.push('### Motivo / walkthrough');
  lines.push(context.motive);

  if (context.deliveryReport) {
    lines.push('');
    lines.push('### Delivery report');
    lines.push(context.deliveryReport);
  }

  if (context.lastCheckpointSummary) {
    lines.push('');
    lines.push('### Ultimo checkpoint');
    lines.push(context.lastCheckpointSummary);
  }

  if (context.nodeDiffs && context.nodeDiffs.length > 0) {
    lines.push('');
    lines.push('### Diff por node');
    for (const d of context.nodeDiffs) {
      const files = d.files.length > 0 ? d.files.join(', ') : '(nenhum arquivo)';
      lines.push(`- ${d.nodeId} (attempt ${d.attempt}): ${files}`);
      if (d.summary) lines.push(`  ${d.summary}`);
    }
  }

  if (recentEvents.length > 0) {
    lines.push('');
    lines.push('### Eventos recentes');
    for (const ev of recentEvents) {
      lines.push(`- [${ev.seq}] ${ev.type}`);
    }
  }

  if (history.length > 0) {
    lines.push('');
    lines.push('## Conversa');
    for (const m of history) {
      lines.push(`${roleLabel(m)}: ${m.content}`);
    }
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Soma de custo do turno no run (8.8: "custo soma no run").
// ---------------------------------------------------------------------------

/** Soma o custo de UM turno do closer ao total do run (atomico via updateRun). */
function sumTurnCostToRun(
  deps: CloserEngineDeps,
  run: DynamicWorkflowRun,
  turn: CloserTurnResult,
): void {
  const addUsd = turn.costUsd ?? 0;
  if (addUsd <= 0) return;
  deps.updateRun(run.id, {
    totalCostUsd: run.totalCostUsd + addUsd,
  });
}

// ---------------------------------------------------------------------------
// Preflight do papel closer (8.8: runtime guard-capable obrigatorio).
// ---------------------------------------------------------------------------

/**
 * Verifica que o runtime do agente closer e guard-capable (8.8 via preflight
 * S04). Sem canal canUseTool nao ha como honrar o guard PROPRIO do closer; o
 * preflight bloqueia codex/local/external para esse papel.
 */
function assertCloserGuardCapable(
  deps: CloserEngineDeps,
  agentId: string,
): void {
  const runtime = deps.resolveCloserRuntime
    ? deps.resolveCloserRuntime(agentId)
    : 'cloud';
  const pre = preflightNode({
    grants: { nodeId: `closer:${agentId}`, agentId, access: 'workspace-write' },
    runtime,
    role: 'closer',
  });
  if (!pre.ok) {
    throw new CloserError(pre.message, 'closer-not-guard-capable');
  }
}

// ---------------------------------------------------------------------------
// API publica do motor.
// ---------------------------------------------------------------------------

/** Resultado de abrir/continuar a sessao do closer. */
export interface CloserSessionResult {
  sessionId: string;
  /** A mensagem do closer persistida neste passo (o walkthrough/resposta). */
  message: DynamicWorkflowMessage;
  /** Custo somado ao run neste passo (USD). */
  addedCostUsd: number;
}

/**
 * Abre a sessao do closer sob demanda (8.8) - ENTRADA PUBLICA, consumida pela
 * S11 no fechamento AUTOMATICO pos-merge/pos-aceite com o walkthrough da entrega
 * (8.8 ponto 3 / AC-28 - R4-F2) e pela IPC `resolve-with-closer` na S14 (botao
 * "Resolver com agente").
 *
 * Efeitos (8.8):
 *  1. valida que o run existe e que o closer e guard-capable (preflight S04);
 *  2. grava `closer_session_id` + `closer_status: 'active'` (12.1);
 *  3. monta o contexto (snapshot + custo + eventos recentes + diffs + checkpoint
 *     + MOTIVO) e roda o PRIMEIRO turno do closer (walkthrough/socorro);
 *  4. persiste a mensagem do closer (`source: 'closer'`, `node_id` null) e soma o
 *     custo ao run;
 *  5. emite evento `closer-opened` (best-effort).
 *
 * cwd correto por estado (8.8): o caller passa `repoRoot`; o motor decide entre a
 * worktree viva (friccao de merge) e o repo principal/projeto.
 */
export async function openCloserSession(
  runId: string,
  context: CloserSpawnContext,
  deps: CloserEngineDeps,
  options: { repoRoot: string; agentId?: string },
): Promise<CloserSessionResult> {
  const newSessionId = deps.newSessionId ?? defaultSessionId;
  const agentId = options.agentId ?? DYNAMIC_WORKFLOW_CLOSER_AGENT_ID;

  const run = deps.getRun(runId);
  if (!run) {
    throw new CloserError(`run ${runId} nao encontrado`, 'run-not-found');
  }

  // Guard-capable obrigatorio (8.8).
  assertCloserGuardCapable(deps, agentId);

  const sessionId = run.closerSessionId ?? newSessionId();
  const cwd = resolveCloserCwd({ run, reason: context.reason, repoRoot: options.repoRoot });

  // (2) marca a sessao ativa ANTES do turno: se o turno falhar, a sessao ja
  // existe e o estado e auditavel (AC-28: o gatilho do runner deixa o run em
  // `delivered` com a sessao aberta).
  deps.updateRun(runId, {
    closerSessionId: sessionId,
    closerStatus: 'active',
  });

  deps.emitEvent?.({
    runId,
    type: 'closer-opened',
    payload: { sessionId, reason: context.reason, cwd },
  });

  // (3) primeiro turno: o motive ja entra como mensagem inicial do runner/humano
  // para o transcript, e o closer responde com o walkthrough/socorro.
  const result = await runCloserTurnInternal({
    runId,
    agentId,
    cwd,
    context,
    incomingMessage: null, // o motive ja esta no contexto; nao duplica como msg.
    deps,
  });

  return { sessionId, message: result.message, addedCostUsd: result.addedCostUsd };
}

/**
 * Continua a sessao do closer com uma nova mensagem do usuario (8.8, multi-turno).
 * Persiste a mensagem humana (`source: 'human'`), roda um turno do closer e
 * persiste a resposta (`source: 'closer'`), somando o custo ao run.
 *
 * Exige a sessao `active` (a S14 so chama isso na fase de fechamento). cwd e
 * recalculado pelo estado atual do run.
 */
export async function sendCloserMessage(
  runId: string,
  message: string,
  context: CloserSpawnContext,
  deps: CloserEngineDeps,
  options: { repoRoot: string; agentId?: string },
): Promise<CloserSessionResult> {
  const agentId = options.agentId ?? DYNAMIC_WORKFLOW_CLOSER_AGENT_ID;
  const run = deps.getRun(runId);
  if (!run) {
    throw new CloserError(`run ${runId} nao encontrado`, 'run-not-found');
  }
  if (run.closerStatus !== 'active') {
    throw new CloserError(
      `sessao do closer do run ${runId} nao esta ativa (closer_status=${run.closerStatus ?? 'null'})`,
      'session-not-active',
    );
  }
  assertCloserGuardCapable(deps, agentId);

  const cwd = resolveCloserCwd({ run, reason: context.reason, repoRoot: options.repoRoot });

  const result = await runCloserTurnInternal({
    runId,
    agentId,
    cwd,
    context,
    incomingMessage: message,
    deps,
  });

  return {
    sessionId: run.closerSessionId ?? '',
    message: result.message,
    addedCostUsd: result.addedCostUsd,
  };
}

/**
 * Finaliza o workflow (8.8: botao "Finalizar Workflow"). Valido APENAS em
 * `delivered`. Encerra a sessao do closer (`closer_status: 'closed'`), grava
 * `finalized_at` + `completed_at`, transiciona o run para `completed` (TERMINAL,
 * somente leitura), libera o lock do run. SEM cleanup de worktree: ela ja morreu
 * no pos-merge (8.6.2 passo 5). Bug descoberto depois = trabalho novo, nao
 * reabre o run.
 */
export function finalizeWorkflow(runId: string, deps: CloserEngineDeps): void {
  const now = deps.now ?? defaultNow;
  const run = deps.getRun(runId);
  if (!run) {
    throw new CloserError(`run ${runId} nao encontrado`, 'run-not-found');
  }
  if (run.status !== 'delivered') {
    throw new CloserError(
      `finalize so e valido com o run em 'delivered' (status atual: ${run.status})`,
      'finalize-not-delivered',
    );
  }

  const ts = now();
  deps.updateRun(runId, {
    status: 'completed',
    closerStatus: 'closed',
    finalizedAt: ts,
    completedAt: ts,
  });

  deps.emitEvent?.({
    runId,
    type: 'workflow-finalized',
    payload: { finalizedAt: ts },
  });

  // Libera o lock do run (best-effort). SEM cleanup de worktree.
  deps.releaseRunLock?.(runId);
}

// ---------------------------------------------------------------------------
// Implementacao interna de um turno (compartilhada por open/send).
// ---------------------------------------------------------------------------

interface RunCloserTurnInternalInput {
  runId: string;
  agentId: string;
  cwd: string;
  context: CloserSpawnContext;
  /** Mensagem humana nova (send) ou null (open: o motive ja esta no contexto). */
  incomingMessage: string | null;
  deps: CloserEngineDeps;
}

interface RunCloserTurnInternalResult {
  message: DynamicWorkflowMessage;
  addedCostUsd: number;
}

async function runCloserTurnInternal(
  input: RunCloserTurnInternalInput,
): Promise<RunCloserTurnInternalResult> {
  const { runId, agentId, cwd, context, incomingMessage, deps } = input;

  // Persiste a mensagem humana ANTES do turno (entra no historico do prompt).
  if (incomingMessage !== null) {
    deps.insertMessage({
      runId,
      nodeId: null,
      role: 'user',
      source: 'human',
      kind: 'text',
      content: incomingMessage,
    });
  }

  // Re-le o run (custo pode ter mudado) + monta contexto fresco.
  const run = deps.getRun(runId);
  if (!run) {
    throw new CloserError(`run ${runId} sumiu durante o turno do closer`, 'run-not-found');
  }
  const cost = deps.costAggregate(runId);
  const recentEvents = deps.recentEvents(runId, context.recentEventsLimit ?? 20);
  const history = deps.listMessages(runId);

  const prompt = buildCloserTurnPrompt({ run, cost, recentEvents, context, history });

  // Guard PROPRIO do closer (git-first + delegate workspace-write).
  const canUseTool = buildCloserCanUseTool({
    runId,
    workspaceCwd: cwd,
    confirmGitWrite: deps.confirmGitWrite,
    auditGit: deps.auditGit,
  });

  const turn = await deps.runAgentTurn({
    runId,
    agentId,
    prompt,
    cwd,
    canUseTool,
  });

  // Soma custo ao run (8.8). Re-le o run para somar sobre o valor mais recente
  // (a mensagem humana acima nao mexe em custo; mas open() marcou closer_status).
  const runForCost = deps.getRun(runId) ?? run;
  sumTurnCostToRun(deps, runForCost, turn);

  // Persiste a resposta do closer (source 'closer', node_id null - 8.8).
  const content = turn.ok
    ? turn.output
    : `[closer indisponivel: ${turn.errorMessage ?? 'erro desconhecido'}]`;
  const message = deps.insertMessage({
    runId,
    nodeId: null,
    role: 'assistant',
    source: 'closer',
    kind: 'text',
    content,
    agentId,
  });

  deps.emitEvent?.({
    runId,
    type: 'closer-turn',
    payload: { ok: turn.ok, addedCostUsd: turn.costUsd ?? 0 },
  });

  return { message, addedCostUsd: turn.costUsd ?? 0 };
}

// ---------------------------------------------------------------------------
// F5b: squash-merge ORDENADO por sprint (SPEC-010 sec 3.4 / 8.6.2 / D-3)
//
// Quando sprints rodam em worktrees/branches paralelas, o fechamento (o "closer"
// do run) precisa trazer cada branch de sprint para a base UMA POR VEZ, na ORDEM
// do plano (index). Cada sprint vira um squash-merge host-controlado
// (`squashMergePostGate` reutilizado), o `merge_status` e atualizado via o CRUD
// de F5a, e a worktree da sprint e limpa DETERMINISTICAMENTE pos-merge. O PRIMEIRO
// conflito PARA a sequencia (NUNCA auto-resolve, 8.6.2 passo 4): a sprint fica em
// `conflict`, a branch/worktree vivas, e o agente closer conversacional assume.
// ---------------------------------------------------------------------------

/** Uma sprint a mergear, na ordem do plano (index). */
export interface SprintMergeTarget {
  sprintId: string;
  /** 0-based; define a ORDEM do merge (ascendente). */
  index: number;
  /** Branch sanitizada da sprint (`dynworkflow/<runId>/s<idx>`). */
  branch: string;
  /** SHA base da sprint no `worktree add` (entrada do squash, 8.6). */
  baseSha: string;
  /** Worktree da sprint (limpa pos-merge). null = sem worktree (skip). */
  worktreePath: string | null;
  /** Resumo curto para a mensagem do squash. */
  deliverySummary?: string;
}

/** Resultado por sprint do merge ordenado. */
export interface SprintMergeResult {
  sprintId: string;
  index: number;
  mergeStatus: DynamicWorkflowSprintMergeStatus;
  /** Outcome do git quando houve merge (ausente em skip). */
  outcome?: MergeOutcome;
  /** Paths em conflito quando mergeStatus = 'conflict'. */
  conflictPaths?: string[];
}

/** Estado geral do merge ordenado. */
export interface OrderedMergeReport {
  /** Resultados por sprint na ordem processada. */
  sprints: SprintMergeResult[];
  /** True quando TODAS as sprints chegaram a um estado terminal sem conflito. */
  allMerged: boolean;
  /** sprintId que conflitou e parou a sequencia, se houver. */
  conflictedSprintId?: string;
}

/** Dependencias do merge ordenado (CRUD de sprint de F5a + git/worktree injetaveis). */
export interface OrderedMergeDeps {
  /** Repo principal (cwd da branch base). */
  repoRoot: string;
  /** Branch base que recebe as entregas (ex: 'main'). */
  baseBranch: string;
  /** Nome do workflow (mensagem do squash). */
  name: string;
  runId: string;
  /** Atualiza merge_status/head_sha da sprint (F5a `updateDynamicWorkflowSprint`). */
  updateSprintMerge: (
    runId: string,
    sprintId: string,
    patch: DynamicWorkflowSprintPatch,
  ) => void;
  /** Emite evento de progresso (best-effort). */
  emitEvent?: (input: { runId: string; type: string; payload?: unknown }) => void;
  /**
   * Re-checks AUTOMATICOS da staging quando uma sprint nao pode squashar direto
   * (a base ja andou por uma sprint anterior). Recebe o sprintId; retorna `true`
   * (verde) -> o merge da staging conclui na base via `finalizeStagedMerge`;
   * `false` (vermelho) -> trata como conflito (PARA a sequencia, branch/worktree
   * vivas pro closer). Ausente -> sem checks deterministicos = verde mecanico
   * (a aprovacao humana do gate ja cobriu o conteudo, mesma regra do runner).
   */
  runStagedRechecks?: (sprintId: string) => Promise<boolean>;
  /** GitRunner injetavel (testes). Default: real. */
  git?: GitRunner;
  /** Cleanup da worktree da sprint pos-merge (injetavel). Default: o real. */
  cleanupSprint?: (input: {
    repoRoot: string;
    worktreePath: string;
    runId: string;
    sprintIndex: number;
  }) => Promise<void>;
}

/**
 * Squash-merge ORDENADO das branches de sprint na base (SPEC 3.4 / 8.6.2 / D-3).
 * Itera as sprints por `index` ascendente; para cada uma:
 *  1. marca `merge_status: 'merging'`;
 *  2. `squashMergePostGate` da branch da sprint -> base (reaproveita a logica de
 *     divergencia/staging/conflito host-controlada do 8.6.2);
 *  3. atualiza `merge_status` + `head_sha` pelo outcome (`merged`/`conflict`);
 *  4. em `merged`, limpa a worktree da sprint DETERMINISTICAMENTE; em `conflict`,
 *     PARA a sequencia (branch/worktree vivas para o closer conversacional).
 * Sprints sem branch/worktree (so leitores) viram `skipped`. DETERMINISTICO na
 * ordem; git e cleanup injetaveis para teste em tmpdir (ou fakes).
 */
export async function mergeSprintsOrdered(
  targets: readonly SprintMergeTarget[],
  deps: OrderedMergeDeps,
): Promise<OrderedMergeReport> {
  const git = deps.git;
  const cleanup =
    deps.cleanupSprint ??
    ((input) =>
      cleanupSprintWorktree(
        {
          repoRoot: input.repoRoot,
          worktreePath: input.worktreePath,
          runId: input.runId,
          sprintIndex: input.sprintIndex,
        },
        git,
      ));
  const ordered = [...targets].sort((a, b) => a.index - b.index);
  const results: SprintMergeResult[] = [];
  let conflictedSprintId: string | undefined;

  for (const sprint of ordered) {
    // Sprint sem branch propria (so leitores/validadores) ou sem worktree: skip.
    if (!sprint.branch || !sprint.worktreePath) {
      deps.updateSprintMerge(deps.runId, sprint.sprintId, { mergeStatus: 'skipped' });
      results.push({ sprintId: sprint.sprintId, index: sprint.index, mergeStatus: 'skipped' });
      continue;
    }

    deps.updateSprintMerge(deps.runId, sprint.sprintId, { mergeStatus: 'merging' });
    deps.emitEvent?.({
      runId: deps.runId,
      type: 'sprint-merge-start',
      payload: { sprintId: sprint.sprintId, branch: sprint.branch },
    });

    let outcome: MergeOutcome;
    try {
      outcome = await squashMergePostGate(
        {
          cwd: deps.repoRoot,
          baseBranch: deps.baseBranch,
          runBranch: sprint.branch,
          baseCommitSha: sprint.baseSha,
          name: deps.name,
          deliverySummary: sprint.deliverySummary ?? `entrega da sprint ${sprint.sprintId}`,
          runId: deps.runId,
          // Staging UNICA por sprint: sem o sufixo s<idx>, a staging de uma sprint
          // sobrescreveria a da anterior (git branch -f) e o codigo staged sumiria.
          stagingBranch: `dynworkflow-staging/${deps.runId}/s${sprint.index}`,
        },
        git,
      );
    } catch (err) {
      // Erro estrutural no merge da sprint: trata como conflito (nunca auto-resolve);
      // a branch/worktree ficam vivas para o closer conversacional.
      deps.updateSprintMerge(deps.runId, sprint.sprintId, { mergeStatus: 'conflict' });
      results.push({
        sprintId: sprint.sprintId,
        index: sprint.index,
        mergeStatus: 'conflict',
        conflictPaths: [],
      });
      conflictedSprintId = sprint.sprintId;
      deps.emitEvent?.({
        runId: deps.runId,
        type: 'sprint-merge-conflict',
        payload: { sprintId: sprint.sprintId, error: err instanceof Error ? err.message : String(err) },
      });
      break;
    }

    if (outcome.kind === 'conflict') {
      deps.updateSprintMerge(deps.runId, sprint.sprintId, { mergeStatus: 'conflict' });
      results.push({
        sprintId: sprint.sprintId,
        index: sprint.index,
        mergeStatus: 'conflict',
        outcome,
        conflictPaths: outcome.conflictPaths,
      });
      conflictedSprintId = sprint.sprintId;
      deps.emitEvent?.({
        runId: deps.runId,
        type: 'sprint-merge-conflict',
        payload: { sprintId: sprint.sprintId, conflictPaths: outcome.conflictPaths },
      });
      // PARA a sequencia: as proximas dependem da base que ficou suja.
      break;
    }

    // staged: a base JA andou (ex: uma sprint anterior squashou direto), entao
    // `squashMergePostGate` deixou o conteudo desta sprint numa staging branch
    // SEM tocar a base. Diferente do squashed, NAO esta na base ainda: o codigo
    // staged precisa ser CONCLUIDO aqui (re-checks + finalizeStagedMerge), senao
    // a worktree da sprint e limpa logo abaixo e o trabalho dela some (data loss,
    // regra de ouro 8.6 "dinheiro gasto nunca evapora").
    if (outcome.kind === 'staged') {
      deps.emitEvent?.({
        runId: deps.runId,
        type: 'sprint-merge-staged',
        payload: { sprintId: sprint.sprintId, stagingSha: outcome.stagingSha },
      });
      // Re-checks automaticos sobre a staging (8.6.2 passo 3). Sem hook = verde
      // mecanico (a aprovacao humana do gate ja cobriu o conteudo).
      const rechecksGreen = deps.runStagedRechecks
        ? await deps.runStagedRechecks(sprint.sprintId)
        : true;
      if (!rechecksGreen) {
        // Vermelho: trata como conflito - PARA a sequencia, branch/worktree vivas
        // pro closer conversacional. NUNCA limpa a worktree (perderia o trabalho).
        deps.updateSprintMerge(deps.runId, sprint.sprintId, { mergeStatus: 'conflict' });
        results.push({
          sprintId: sprint.sprintId,
          index: sprint.index,
          mergeStatus: 'conflict',
          outcome,
        });
        conflictedSprintId = sprint.sprintId;
        deps.emitEvent?.({
          runId: deps.runId,
          type: 'sprint-merge-recheck-failed',
          payload: { sprintId: sprint.sprintId },
        });
        break;
      }
      // Verde: conclui o merge da staging na base (fast-forward mecanico, sem novo
      // aceite). A base avanca para o tip da staging, entao a PROXIMA sprint volta
      // a squashar direto (ou stagear de novo se ainda divergir).
      try {
        await finalizeStagedMerge(
          { cwd: deps.repoRoot, baseBranch: deps.baseBranch, stagingSha: outcome.stagingSha },
          git,
        );
      } catch (err) {
        // Falha ao concluir a staging na base: trata como conflito (nunca
        // auto-resolve), branch/worktree vivas pro closer. Worktree NAO e limpa.
        deps.updateSprintMerge(deps.runId, sprint.sprintId, { mergeStatus: 'conflict' });
        results.push({
          sprintId: sprint.sprintId,
          index: sprint.index,
          mergeStatus: 'conflict',
          outcome,
        });
        conflictedSprintId = sprint.sprintId;
        deps.emitEvent?.({
          runId: deps.runId,
          type: 'sprint-merge-conflict',
          payload: {
            sprintId: sprint.sprintId,
            error: err instanceof Error ? err.message : String(err),
          },
        });
        break;
      }
    }

    // Aqui o conteudo da sprint ESTA na base: squashed (squash direto, passo 2) ou
    // staged ja finalizado acima (passo 3 concluido). Captura o head atual da base
    // como head_sha e marca merged.
    const headSha = await branchTipSha(deps.repoRoot, deps.baseBranch, git);
    deps.updateSprintMerge(deps.runId, sprint.sprintId, {
      mergeStatus: 'merged',
      headSha: headSha ?? sprint.baseSha,
    });
    results.push({
      sprintId: sprint.sprintId,
      index: sprint.index,
      mergeStatus: 'merged',
      outcome,
    });
    deps.emitEvent?.({
      runId: deps.runId,
      type: 'sprint-merged',
      payload: { sprintId: sprint.sprintId, kind: outcome.kind },
    });

    // Cleanup DETERMINISTICO da worktree da sprint pos-merge (8.6.2 passo 5). So
    // chega aqui depois do conteudo estar de fato na base.
    try {
      await cleanup({
        repoRoot: deps.repoRoot,
        worktreePath: sprint.worktreePath,
        runId: deps.runId,
        sprintIndex: sprint.index,
      });
    } catch {
      // best-effort: cleanup nao deve estourar o fechamento.
    }
  }

  const allMerged =
    conflictedSprintId === undefined &&
    results.every((r) => r.mergeStatus === 'merged' || r.mergeStatus === 'skipped');

  return { sprints: results, allMerged, conflictedSprintId };
}
