import { ipcMain } from 'electron';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createLogger } from '../logger';
import {
  listDynamicWorkflowRuns,
  getDynamicWorkflowRun,
  listDynamicWorkflowNodes,
  listDynamicWorkflowEvents,
  listDynamicWorkflowRecentEvents,
  listDynamicWorkflowArtifacts,
  getDynamicWorkflowDefinition,
  createDynamicWorkflowDefinition,
  updateDynamicWorkflowDefinition,
  createDynamicWorkflowRun,
  createDynamicWorkflowNode,
  updateDynamicWorkflowRun,
  insertDynamicWorkflowEvent,
  insertDynamicWorkflowMessage,
  listDynamicWorkflowMessages,
  deleteDynamicWorkflowRun,
  getDynamicWorkflowRunCostAggregate,
  getAllAgents,
} from '../db';
import { emitIPC } from '../pipeline-shared/ipc-emitter';
import { releaseProjectLock } from '../pipeline-shared/lock';
import { broadcastWorkflowStreamChunk } from '../dynamic-workflows/workflow-events';
// SPEC-010 (S16): bridge eventos -> activity_log (bloco kind 'workflow' na barra
// de Atividade do orquestrador). Inicializado uma vez no register abaixo.
import { initWorkflowActivityBridge } from '../dynamic-workflows/workflow-activity';
import {
  openCloserSession,
  sendCloserMessage,
  type CloserEngineDeps,
  type CloserSpawnContext,
  type CloserSpawnReason,
} from '../dynamic-workflows/workflow-closer';
// SM-1: chat do Maestro QUE AGE. Roda o Maestro de verdade (executor dedicado
// lean) quando o humano fala no chat do run, em vez de so enfileirar intervencao.
import {
  runMaestroChat,
  isMaestroChatMessage,
  type RunMaestroChatDeps,
  type RunMaestroChatSnapshot,
} from '../dynamic-workflows/run-maestro-chat';
import { executeMaestro } from '../dynamic-workflows/workflow-maestro-executor';
import { runDirFor } from '../dynamic-workflows/workflow-create';
import type {
  CloserGitAuditEvent,
  CloserGitConfirmRequest,
} from '../dynamic-workflows/closer-permission-guard';
import {
  createDefaultRunnerDeps,
  realCloserAgentTurn,
  makeRealCloserAgentTurn,
  closerGuardToSdkCanUseTool,
  type RealClaudeCompatBackendDeps,
} from '../dynamic-workflows/workflow-runner-deps';
import type { IpcContext } from './context';
import type {
  DynamicWorkflowRun,
  DynamicWorkflowNode,
  DynamicWorkflowEvent,
  DynamicWorkflowArtifact,
  DynamicWorkflowAgentSummary,
  DynamicWorkflowManifest,
  DynamicWorkflowDefinition,
  DynamicWorkflowDefinitionCreateInput,
  DynamicWorkflowMessage,
  DynamicWorkflowStreamChunk,
  DynamicWorkflowCreateFromSpecInput,
  DynamicWorkflowCreateFromWorkflowInput,
  DynamicWorkflowGenerateAndStartInput,
  DynamicWorkflowIntervention,
  DynamicWorkflowReplanRequest,
  DynamicWorkflowGateDecisionInput,
  DynamicWorkflowCreateResult,
  DynamicWorkflowOkResult,
  DynamicWorkflowValidateResult,
  DynamicWorkflowReplanResult,
  DynamicWorkflowSnapshotResult,
  DynamicWorkflowResumeOptions,
} from '../dynamic-workflows/types';
import {
  createWorkflow,
  createFromSpecInput,
  createFromWorkflowInput,
  type CreateWorkflowDeps,
  type CreateWorkflowResult,
} from '../dynamic-workflows/workflow-create';
import { validateWorkflowPackage } from '../dynamic-workflows/workflow-validator';
import {
  WorkflowRunner,
  getWorkflowRunner,
} from '../dynamic-workflows/workflow-runner';
// SPEC-010 (S17/SM-21): wiring REAL do switch-agent (catalogo + preflight 8.7 +
// ampliacao de permissao efetiva) e da nova definition version. A validacao ASYNC
// vive na LOGICA COMPARTILHADA do dominio (switch-agent-validation.ts), reusada
// pelo control-core (Maestro/orquestrador); aqui ligamos a CRUD/catalogo + persist.
import { resolveAgentQueryConfig } from '../agent-config-resolver';
import {
  resolveSwitchAgentVerdict,
  makePersistSwitchedDefinition,
} from '../dynamic-workflows/switch-agent-validation';
import type { DynamicWorkflowManifest as DwManifest } from '../dynamic-workflows/types';

const logger = createLogger('dynamic-workflow-ipc');

/**
 * DEFECT-3: o seam do turno REAL do closer e a fabrica UNICA de deps do runner
 * agora moram em `dynamic-workflows/workflow-runner-deps.ts` (modulo NEUTRO que o
 * control-core E este IPC importam sem ciclo). Re-exportamos
 * `makeRealCloserAgentTurn` / `closerGuardToSdkCanUseTool` / `RealClaudeCompatBackendDeps`
 * aqui para preservar os imports do teste ABI-safe (`dynamic-workflow-replan.test`)
 * que os puxava deste arquivo - compatibilidade de superficie, zero duplicacao.
 */
export {
  makeRealCloserAgentTurn,
  closerGuardToSdkCanUseTool,
  type RealClaudeCompatBackendDeps,
};

/**
 * Runner singleton do dominio (S11). DEFECT-3: delega a `getWorkflowRunner`
 * (workflow-runner.ts), que mantem o UNICO cache do singleton, passando as deps da
 * fabrica unica `createDefaultRunnerDeps()` - a MESMA que `ensureWorkflowRunner`
 * (control-core, caminho do boot/chat) usa. Sem cache local proprio: havia DOIS
 * caches (este `runnerInstance` + o `singleton` do runner) e o boot construia o
 * singleton com deps reduzidas ANTES do IPC, deixando o runner sem closer. Agora
 * quem construir primeiro (boot, IPC/UI ou chat-drive) ja o constroi com closer, e
 * todos compartilham a MESMA instancia. O wire do boot recovery
 * (recoverInterruptedRuns) e da S15 em index.ts.
 */
function getRunner(): WorkflowRunner {
  return getWorkflowRunner(createDefaultRunnerDeps());
}

/**
 * registerDynamicWorkflowHandlers - IPC do Dynamic Workflow Pipe (SPEC-010,
 * secao 14.1). Registra os 21 canais `dynamic-workflow:*` upfront (S01):
 *
 *  - READ-ONLY reais desde a S01 (direto na CRUD do db.ts):
 *    list-runs, get-run, get-nodes, get-events, get-artifacts
 *  - Demais 16 registrados como STUB `{ error: 'not-implemented' }` que as
 *    sprints futuras SUBSTITUEM neste MESMO arquivo (dono por onda:
 *    S01 -> S09 -> S11 -> S14 -> S16 -> S17):
 *    create-from-spec, create-from-workflow, generate-and-start, validate
 *      -> S09 (workflow-create/validator)
 *    start, pause, resume, abort, intervene, approve-gate, get-snapshot
 *      -> S11 (runner core)
 *    send-message, request-replan, resolve-with-closer, closer-message,
 *    finalize -> S14 (interacao + closer UI)
 *
 * Canal de BROADCAST `dynamic-workflow:stream` (22o canal da secao 14.1):
 * NAO e ipcMain.handle - e emitido pelo dominio via emitIPC
 * (pipeline-shared/ipc-emitter.ts) com payload DynamicWorkflowStreamChunk
 * (kind 'node' | 'closer' | 'runner'; so 'closer' e normativo - 14.1/R2-F6);
 * o renderer assina com cleanup via window.lionclaw.dynamicWorkflow.onEvent.
 * Mesmo criterio do drive:state-changed: broadcast NUNCA entra na golden de
 * handles. ATENCAO (ANCHORS secao 6): canais nao-pipeline NAO entram no
 * pipelineEventBus; a correlacao in-process do dominio usa o workflowEventBus
 * proprio (workflow-events.ts, S06).
 *
 * Convencoes: erros em fluxo normal retornam `{ error: string }` (CLAUDE.md
 * secao 9), nunca throw; somente ipcMain.handle (zero ipcMain.on).
 *
 * INVARIANTE: ADITIVO. Nao toca pipeline-engine/** nem agent-runtime/**.
 *
 * S14 substituiu os ultimos 5 stubs (`send-message`, `request-replan`,
 * `resolve-with-closer`, `closer-message`, `finalize`): todos os 21 canais
 * `dynamic-workflow:*` agora tem implementacao real (nenhum `not-implemented`).
 */

/**
 * Mapeia o catalogo de agentes do DB (AgentConfig) para o resumo do bundle
 * (DynamicWorkflowAgentSummary, 5/6.2). So agentes ATIVOS entram (o builder nao
 * deve compor o grafo com agente desativado).
 */
function loadAgentCatalogSnapshot(): DynamicWorkflowAgentSummary[] {
  return getAllAgents()
    .filter((a) => a.isActive)
    .map((a) => ({
      id: a.id,
      name: a.name,
      description: a.description,
      runtime: a.runtime,
      model: a.model,
      skills: a.skills,
      mcpServers: a.mcpServers,
    }));
}

/** Lista os nomes de arquivo de schema presentes em `<runDir>/schemas/`. */
function listSchemaFiles(runDir: string): string[] {
  const schemasDir = join(runDir, 'schemas');
  if (!existsSync(schemasDir)) return [];
  try {
    return readdirSync(schemasDir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
}

/**
 * Monta as dependencias de CRUD reais (S01) para o servico de criacao. O
 * servico em si e ABI-safe (nao importa db.ts); a ponte para o DB vive aqui.
 */
function buildCreateDeps(): CreateWorkflowDeps {
  return {
    createDefinition: createDynamicWorkflowDefinition,
    createRun: createDynamicWorkflowRun,
    createNode: createDynamicWorkflowNode,
    loadAgentCatalog: loadAgentCatalogSnapshot,
    // Atividade ao vivo do builder (kind 'builder') no canal de stream unico,
    // p/ o modal mostrar a geracao acontecendo em vez de spinner cego.
    emitBuilderChunk: (chunk) =>
      broadcastWorkflowStreamChunk({ emit: emitIPC }, chunk),
  };
}

/** Converte o resultado tipado do create no contrato IPC (secao 14). */
function toCreateResult(result: CreateWorkflowResult): DynamicWorkflowCreateResult {
  if (result.ok)
    return {
      runId: result.runId,
      ...(result.fallback
        ? { fallback: true, fallbackReason: result.fallbackReason }
        : {}),
    };
  return { error: result.error };
}

// ---------------------------------------------------------------------------
// S14: closer (resolve-with-closer / closer-message) - 8.8 / 13.3 / 14.1
// ---------------------------------------------------------------------------

/**
 * Monta as CloserEngineDeps reais (S12) a partir da CRUD da S01 + o turno REAL do
 * closer (adapter S08) + o broadcast `dynamic-workflow:stream` (kind 'closer').
 *
 * Mesma fonte de verdade do motor do closer; aqui ligamos os efeitos reais (DB,
 * eventos, custo, lock). O guard PROPRIO do closer (git-first) e construido
 * DENTRO do motor (`buildCloserCanUseTool`) e chega ao `runAgentTurn` via
 * `input.canUseTool`; `realCloserAgentTurn` o liga ao `canUseTool` do executor
 * com `PERM_DEFAULT_WITH_GUARD` (sem bypass, 8.2/8.8) - e por isso que o closer
 * consegue commit/merge/rebase sob confirmacao (AC-26). emitEvent persiste evento
 * + faz broadcast `kind: 'runner'` (via o mesmo insertEvent do runner); aqui
 * usamos a CRUD direta de evento para nao acoplar ao runner.
 */
function buildCloserDeps(): CloserEngineDeps {
  return {
    getRun: getDynamicWorkflowRun,
    updateRun: updateDynamicWorkflowRun,
    insertMessage: insertDynamicWorkflowMessage,
    listMessages: listDynamicWorkflowMessages,
    recentEvents: listDynamicWorkflowRecentEvents,
    costAggregate: getDynamicWorkflowRunCostAggregate,
    runAgentTurn: realCloserAgentTurn,
    // 8.8: git de escrita do closer = confirmacao inline no chat + audit por
    // comando. O `confirmGitWrite` torna o pedido VISIVEL (broadcast no stream do
    // run) e o registra; sem um canal de RESPOSTA humana sincrono dentro do turno
    // (seam futura), o default permanece fail-closed (deny) - exatamente a
    // semantica da spec ("AUSENTE => git de escrita NEGADO"), mas agora
    // OBSERVAVEL e auditada em vez de silenciosamente indefinida. push continua
    // negado ESTRUTURALMENTE pela allowlist do guard, independente disto.
    confirmGitWrite: (req) => confirmCloserGitWrite(req),
    auditGit: (event) => auditCloserGit(event),
    emitEvent: ({ runId, type, payload }) => {
      try {
        insertDynamicWorkflowEvent({
          runId,
          type,
          payloadJson: JSON.stringify(payload ?? {}),
        });
      } catch (err) {
        logger.warn({ err, runId, type }, 'closer emitEvent falhou (ignorado)');
      }
    },
    releaseRunLock: (runId) => releaseProjectLock(runId),
  };
}

/**
 * Audit por comando git do closer (8.8): persiste um evento auditavel
 * (`closer-git-approved`/`closer-git-denied`) E faz broadcast no stream do run
 * (kind 'runner') para o trail aparecer na timeline. Best-effort (nunca derruba
 * o turno do closer).
 */
function auditCloserGit(event: CloserGitAuditEvent): void {
  try {
    insertDynamicWorkflowEvent({
      runId: event.runId,
      type: `closer-git-${event.decision}`,
      payloadJson: JSON.stringify(event),
    });
  } catch (err) {
    logger.warn({ err, runId: event.runId }, 'closer auditGit (persist) falhou (ignorado)');
  }
  try {
    broadcastWorkflowStreamChunk(
      { emit: emitIPC },
      {
        runId: event.runId,
        kind: 'runner',
        type: 'text',
        content: `git ${event.subcommand}: ${event.decision === 'approved' ? 'aprovado' : 'negado'} (${event.reason})`,
      },
    );
  } catch (err) {
    logger.warn({ err, runId: event.runId }, 'closer auditGit (broadcast) falhou (ignorado)');
  }
}

/**
 * Confirmador inline do git de escrita local do closer (8.8). Emite o pedido no
 * stream do run (visivel ao humano presente) e o registra como evento auditavel.
 * Retorna `false` (fail-closed) enquanto nao houver um canal de RESPOSTA humana
 * sincrono dentro do turno do closer: aprovar sem o round-trip violaria 8.8
 * ("confirmacao inline no chat"); negar mantem a invariante de seguranca. push
 * permanece negado estruturalmente pela allowlist. A habilitacao do round-trip
 * (pending-confirm + resposta via intervene) e uma seam aditiva futura.
 */
function confirmCloserGitWrite(req: CloserGitConfirmRequest): boolean {
  try {
    insertDynamicWorkflowEvent({
      runId: req.runId,
      type: 'closer-git-confirm-requested',
      payloadJson: JSON.stringify(req),
    });
    broadcastWorkflowStreamChunk(
      { emit: emitIPC },
      {
        runId: req.runId,
        kind: 'runner',
        type: 'text',
        content: `git ${req.subcommand} pediu confirmacao inline (em ${req.cwd}); aguardando habilitacao do round-trip de aprovacao.`,
      },
    );
  } catch (err) {
    logger.warn({ err, runId: req.runId }, 'closer confirmGitWrite (emit) falhou (ignorado)');
  }
  return false;
}

/**
 * Resolve o `repoRoot` que o closer usa por estado (8.8). O run nao carrega
 * projectPath (12.1 nao tem a coluna); vem da definition. Em friccao de merge
 * (worktree viva) o motor decide entre worktree e repoRoot; aqui so entregamos o
 * repo principal/projeto (`definition.projectPath`).
 */
function resolveRepoRootForRun(run: DynamicWorkflowRun): string {
  const def = getDynamicWorkflowDefinition(run.definitionId);
  return def?.projectPath ?? '';
}

/** Eventos do runner que sinalizam friccao de merge pos-gate (8.6.2 passos 3/4). */
const MERGE_FRICTION_EVENT_TYPES = new Set<string>([
  'merge-conflict',
  'merge-recheck-failed',
]);

/**
 * Deriva o MOTIVO do spawn do closer a partir do ESTADO REAL do run (8.8), nao de
 * um hardcode (R0/P2). Importa porque `resolveCloserCwd` (workflow-closer.ts) so
 * aponta o closer para a WORKTREE VIVA quando o motivo e `merge-conflict`/
 * `gate-failed`; com `user-request` ele cai no repo principal. Logo, quando o
 * usuario clica "Resolver com agente" durante friccao de merge, precisamos do
 * motivo de merge para o cwd cair na worktree onde o conflito mora (8.8: "cwd
 * correto por estado: worktree viva em friccao de merge").
 *
 * Regras:
 *  - `delivered` -> `delivery` (walkthrough da entrega; cwd = repo principal);
 *  - run com WORKTREE VIVA (modo run-worktree + worktreePath) em estado de
 *    friccao (`blocked`/`failed`/`interrupted`) E com sinal de conflito nos
 *    eventos recentes do runner (`merge-conflict`/`merge-recheck-failed`) ->
 *    `merge-conflict` (cwd = worktree viva);
 *  - qualquer outro -> `user-request` (socorro universal da tabela 13.8; cwd =
 *    repo principal/projeto).
 *
 * PURA (eventos injetados) para o teste ABI-safe cobrir o mapeamento reason->cwd
 * do caminho de friccao de merge.
 */
export function closerReasonFromState(
  run: DynamicWorkflowRun,
  recentEvents: DynamicWorkflowEvent[],
): CloserSpawnReason {
  if (run.status === 'delivered') return 'delivery';

  const inFriction =
    run.status === 'blocked' ||
    run.status === 'failed' ||
    run.status === 'interrupted';
  const liveWorktree =
    run.workspaceMode === 'run-worktree' && !!run.worktreePath;
  const hasMergeConflictSignal = recentEvents.some((ev) =>
    MERGE_FRICTION_EVENT_TYPES.has(ev.type),
  );

  if (inFriction && liveWorktree && hasMergeConflictSignal) {
    return 'merge-conflict';
  }
  return 'user-request';
}

/**
 * Resolve o motivo do spawn do closer lendo os eventos recentes do run (CRUD
 * S01) e delegando a `closerReasonFromState`. Best-effort: erro de leitura de
 * evento degrada para `user-request` (nunca quebra o spawn).
 */
function closerReasonForRun(run: DynamicWorkflowRun): CloserSpawnReason {
  if (run.status === 'delivered') return 'delivery';
  let recentEvents: DynamicWorkflowEvent[] = [];
  try {
    recentEvents = listDynamicWorkflowRecentEvents(run.id, 20);
  } catch (err) {
    logger.warn({ err, runId: run.id }, 'closerReasonForRun: leitura de eventos falhou (degrada para user-request)');
  }
  return closerReasonFromState(run, recentEvents);
}

/**
 * Faz broadcast de UMA mensagem do closer no canal unico `dynamic-workflow:stream`
 * com `kind: 'closer'` (14.1). E assim que o CloserChatView (S14) recebe o
 * walkthrough/resposta: nao ha canal get-messages dedicado (os 21 canais sao
 * fechados); a thread do closer e alimentada pelo stream. Best-effort.
 */
function broadcastCloserMessage(runId: string, message: DynamicWorkflowMessage): void {
  const chunk: DynamicWorkflowStreamChunk = {
    kind: 'closer',
    runId,
    type: 'text',
    content: message.content,
  };
  broadcastWorkflowStreamChunk({ emit: emitIPC }, chunk);
}

// ---------------------------------------------------------------------------
// SM-1: deps reais do chat do Maestro QUE AGE (run-maestro-chat.ts)
// ---------------------------------------------------------------------------

/**
 * cwd que confina o Read/Glob/Grep do Maestro: prefere a worktree viva do run e
 * cai no run dir do projeto (definition.projectPath + runId). Fallback inofensivo
 * `process.cwd()` quando o run/definition nao resolvem (a resposta do Maestro nao
 * depende de ler arquivos). Espelha o `resolveRunCwd` do narrador (runner-deps),
 * sem importar o privado dele.
 */
function resolveMaestroCwd(runId: string): string {
  try {
    const run = getDynamicWorkflowRun(runId);
    if (!run) return process.cwd();
    if (run.worktreePath) return run.worktreePath;
    const def = getDynamicWorkflowDefinition(run.definitionId);
    if (!def?.projectPath) return process.cwd();
    return runDirFor(def.projectPath, runId);
  } catch {
    return process.cwd();
  }
}

/**
 * Monta o snapshot CURTO do run para o prompt do Maestro reusando o snapshot do
 * runner (13.3.2) e mapeando para o subset que o modulo do chat consome. Degrada
 * para undefined quando o snapshot nao resolve (o modulo trata).
 */
function buildMaestroChatSnapshot(runId: string): RunMaestroChatSnapshot | undefined {
  const snap = getRunner().getSnapshot(runId);
  if (!snap) return undefined;
  const out: RunMaestroChatSnapshot = {
    status: snap.status,
    recentEvents: snap.recentEvents,
    costActualUsd: snap.cost.actualUsd,
  };
  if (snap.currentPhaseId) out.currentPhaseId = snap.currentPhaseId;
  if (snap.currentNodeId) out.currentNodeId = snap.currentNodeId;
  if (snap.pendingDecision) {
    out.pendingDecision = {
      type: snap.pendingDecision.type,
      id: snap.pendingDecision.id,
      prompt: snap.pendingDecision.prompt,
    };
  }
  return out;
}

/**
 * Liga o modulo do chat do Maestro aos efeitos REAIS: CRUD do dominio (persistir
 * eco + resposta, listar historico, ler run), snapshot via runner, broadcast no
 * canal unico (`kind: 'narrator'`) e a execucao do Maestro pelo executor dedicado
 * lean (`executeMaestro`, mesmo caminho do narrador, sem injetor global). NUNCA
 * toca agent-runtime/SDK/permission-guard.
 */
function buildMaestroChatDeps(): RunMaestroChatDeps {
  return {
    getRun: getDynamicWorkflowRun,
    insertMessage: insertDynamicWorkflowMessage,
    listMessages: listDynamicWorkflowMessages,
    broadcast: (chunk) => broadcastWorkflowStreamChunk({ emit: emitIPC }, chunk),
    runMaestro: (mInput) => executeMaestro(mInput),
    // SM-16: soma o custo/duracao da narracao do Maestro ao total do run. Mesmo
    // efeito do `addRunCost` do runner (getRun + updateRun somando os totais);
    // sem custo CRUD novo (totalCostUsd/totalDurationMs ja sao colunas do run).
    addRunCost: (runId, addUsd, addDurationMs) => {
      const run = getDynamicWorkflowRun(runId);
      if (!run) return;
      updateDynamicWorkflowRun(runId, {
        totalCostUsd: run.totalCostUsd + addUsd,
        totalDurationMs: run.totalDurationMs + addDurationMs,
      });
    },
    buildSnapshot: buildMaestroChatSnapshot,
    resolveCwd: resolveMaestroCwd,
  };
}

// ---------------------------------------------------------------------------
// S14: replan (request-replan) - nova definition version + linkagem 22.7
// ---------------------------------------------------------------------------

/**
 * Resultado puro da linkagem de replan (22.7): o input da nova definition
 * (parent = anterior, versao +1) e o patch da definition anterior (supersedes =
 * nova). Funcao PURA, exportada para o teste ABI-safe (`dynamic-workflow-replan`)
 * verificar a linkagem com CRUD fake, sem instanciar DB.
 *
 * A nova definition herda o pacote (workflow.js/manifest/schemas) da anterior: o
 * replan da S14 e o atalho estrutural (nova VERSAO da definition com a cadeia de
 * auditoria); a re-geracao do pacote pelo builder e fluxo separado. O `reason`/
 * `instruction`/`scope` do request entram no contexto auditavel (evento +
 * mensagem), nao alteram o pacote aqui.
 */
export function buildReplanLinkage(
  prevDef: DynamicWorkflowDefinition,
  newDefinitionId: string,
): {
  newDefInput: DynamicWorkflowDefinitionCreateInput;
  prevDefPatch: { supersedesDefinitionId: string };
} {
  const newDefInput: DynamicWorkflowDefinitionCreateInput = {
    id: newDefinitionId,
    name: prevDef.name,
    definitionVersion: prevDef.definitionVersion + 1,
    // Cadeia de auditoria (22.7): a nova aponta para a anterior como pai.
    parentDefinitionId: prevDef.id,
    supersedesDefinitionId: null,
    sourceType: prevDef.sourceType,
    projectPath: prevDef.projectPath,
    specPath: prevDef.specPath,
    specSha256: prevDef.specSha256,
    workflowJsPath: prevDef.workflowJsPath,
    manifestPath: prevDef.manifestPath,
    manifestJson: prevDef.manifestJson,
    manifestHash: prevDef.manifestHash,
    contextBundlePath: prevDef.contextBundlePath,
    builderAgentId: prevDef.builderAgentId,
    builderModel: prevDef.builderModel,
    status: prevDef.status,
  };
  // A anterior recebe supersedes = nova (22.7): sem isso o replan some da cadeia.
  return { newDefInput, prevDefPatch: { supersedesDefinitionId: newDefinitionId } };
}

// ---------------------------------------------------------------------------
// S17: switch-agent (10.4/14.1.1) - wiring REAL (catalogo + preflight + policy).
// O runner expoe `switchAgent` com a logica/auditoria; aqui ligamos os tres
// efeitos reais que ele recebe por injecao: validar (existe? preflight? amplia
// permissao?) e persistir a nova definition version (parent/supersedes, 22.7).
// ---------------------------------------------------------------------------

/**
 * Persiste a nova definition version do switch-agent com o node trocado (22.7).
 * Delega a LOGICA COMPARTILHADA (makePersistSwitchedDefinition), a mesma que o
 * control-core (Maestro/orquestrador) usa, com a CRUD real injetada.
 */
const persistSwitchedDefinitionReal = makePersistSwitchedDefinition({
  createDefinition: createDynamicWorkflowDefinition,
  updateDefinition: updateDynamicWorkflowDefinition,
});

/**
 * Handler do switch-agent (S17): apura a validacao ASYNC (catalogo + preflight
 * 8.7 + ampliacao de permissao efetiva) e delega ao runner com os efeitos reais
 * por injecao (veredito + persistencia da nova definition). O runner cuida da
 * auditoria, da regra "node concluido nao troca" e do gate de ampliacao (14.1.1).
 */
async function handleSwitchAgentIntervention(
  runId: string,
  intervention: Extract<DynamicWorkflowIntervention, { type: 'switch-agent' }>,
): Promise<DynamicWorkflowOkResult> {
  const { nodeId, newAgentId, reason } = intervention;
  const run = getDynamicWorkflowRun(runId);
  if (!run) return { error: `run nao encontrado: ${runId}` };
  const definition = getDynamicWorkflowDefinition(run.definitionId);
  if (!definition) return { error: `definition nao encontrada: ${run.definitionId}` };

  let manifest: DwManifest;
  try {
    manifest = JSON.parse(definition.manifestJson) as DwManifest;
  } catch (err) {
    return { error: `manifest invalido: ${(err as Error).message}` };
  }
  const node = (manifest.nodes ?? []).find((n) => n.id === nodeId);
  if (!node) return { error: `node ${nodeId} nao existe no manifest` };

  // Validacao ASYNC (catalogo + preflight 8.7 + ampliacao de permissao efetiva)
  // pela LOGICA COMPARTILHADA (switch-agent-validation.ts), a MESMA que o
  // control-core (Maestro/orquestrador) usa. So muda o `source` (humano aqui).
  const validation = await resolveSwitchAgentVerdict(node, newAgentId, {
    resolveAgent: resolveAgentQueryConfig,
    loadActiveAgentIds: () => loadAgentCatalogSnapshot().map((a) => a.id),
  });

  return getRunner().switchAgent(runId, nodeId, newAgentId, reason, 'human', {
    validateSwitchAgent: () => validation,
    persistSwitchedDefinition: persistSwitchedDefinitionReal,
  });
}

export function registerDynamicWorkflowHandlers(ctx: IpcContext): void {
  // SPEC-010 (S16): liga o bridge eventos -> activity_log (bloco kind 'workflow'
  // na barra de Atividade do orquestrador, 13.3.3). Idempotente; usa a janela do
  // ctx para o stream `chat:stream` ao vivo. Assina o workflowEventBus (S06).
  initWorkflowActivityBridge(ctx.getMainWindow);

  // ---- READ-ONLY (reais desde a S01) ----

  // dynamic-workflow:list-runs - lista da pagina (13.1). Em erro degrada para
  // lista vazia (retorno da secao 14 e DynamicWorkflowRun[]).
  ipcMain.handle('dynamic-workflow:list-runs', (): DynamicWorkflowRun[] => {
    try {
      return listDynamicWorkflowRuns();
    } catch (err) {
      logger.error({ err }, 'dynamic-workflow:list-runs failed');
      return [];
    }
  });

  // dynamic-workflow:get-run - run por id; null quando ausente (secao 14).
  // SPEC-010 (S16/AC-13): o run retornado JA inclui `chatSessionId` (mapeado de
  // chat_session_id por mapDynamicWorkflowRun no db.ts); o vinculo chat-bound e
  // ESCRITO na criacao pela S09 (com repasse da S15). Aqui e SOMENTE leitura.
  // (D8) O retorno ganha `projectPath: string | null` resolvido server-side via
  // getDynamicWorkflowDefinition(run.definitionId)?.projectPath DIRETO (NUNCA via
  // resolveRepoRootForRun, que coerce ausencia a ''). String vazia/whitespace e
  // definition ausente normalizam para null; '' NUNCA e valor valido aqui.
  ipcMain.handle(
    'dynamic-workflow:get-run',
    (_event, runId: string): DynamicWorkflowRun | null => {
      try {
        const run = getDynamicWorkflowRun(runId);
        if (!run) return null;
        const def = getDynamicWorkflowDefinition(run.definitionId);
        const p = def?.projectPath;
        const projectPath = p && p.trim() ? p : null;
        return { ...run, projectPath };
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:get-run failed');
        return null;
      }
    },
  );

  // dynamic-workflow:get-nodes - grafo ESTATICO da definition do run (grants
  // do manifest, 8.3/12.1). Run inexistente = lista vazia.
  ipcMain.handle(
    'dynamic-workflow:get-nodes',
    (_event, runId: string): DynamicWorkflowNode[] => {
      try {
        const run = getDynamicWorkflowRun(runId);
        if (!run) return [];
        return listDynamicWorkflowNodes(run.definitionId);
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:get-nodes failed');
        return [];
      }
    },
  );

  // dynamic-workflow:get-events - trilha de eventos (seq monotonico por run).
  ipcMain.handle(
    'dynamic-workflow:get-events',
    (_event, runId: string): DynamicWorkflowEvent[] => {
      try {
        return listDynamicWorkflowEvents(runId);
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:get-events failed');
        return [];
      }
    },
  );

  // dynamic-workflow:get-artifacts - artefatos auditaveis do run (AC-11).
  ipcMain.handle(
    'dynamic-workflow:get-artifacts',
    (_event, runId: string): DynamicWorkflowArtifact[] => {
      try {
        return listDynamicWorkflowArtifacts(runId);
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:get-artifacts failed');
        return [];
      }
    },
  );

  // dynamic-workflow:get-messages - P0-RECOVERY (SM-22 / SM-10): trilha de
  // mensagens persistidas do run (dynamic_workflow_messages), em ordem cronologica.
  // E a fonte de RE-HIDRATACAO do chat do Maestro e do chat do closer: ao reabrir/
  // revisitar um run (ou apos restart), a RunView nao pode aparecer vazia - le daqui
  // o thread ja gravado (ecos humanos + respostas do Maestro/closer). Read-only.
  ipcMain.handle(
    'dynamic-workflow:get-messages',
    (_event, runId: string): DynamicWorkflowMessage[] => {
      try {
        return listDynamicWorkflowMessages(runId);
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:get-messages failed');
        return [];
      }
    },
  );

  // ---- S09: servico unico de criacao (14.2) + validacao do pacote (15) ----

  // dynamic-workflow:create-from-spec - SPEC -> bundle -> builder -> valida ->
  // definition+run+nodes. Origin 'menu' (criacao pela UI; chat usa as tools da
  // S15 que passam chatSessionId). Em erro retorna { error } (nunca throw).
  ipcMain.handle(
    'dynamic-workflow:create-from-spec',
    async (
      _event,
      data: DynamicWorkflowCreateFromSpecInput,
    ): Promise<DynamicWorkflowCreateResult> => {
      try {
        const origin = data.chatSessionId ? 'orchestrator' : 'menu';
        const result = await createWorkflow(
          createFromSpecInput(data, origin),
          buildCreateDeps(),
        );
        return toCreateResult(result);
      } catch (err) {
        logger.error({ err }, 'dynamic-workflow:create-from-spec failed');
        return { error: (err as Error).message };
      }
    },
  );

  // dynamic-workflow:create-from-workflow - carrega workflow.js existente
  // (4.2 passo 4), pula o builder, valida e cria definition+run+nodes.
  ipcMain.handle(
    'dynamic-workflow:create-from-workflow',
    async (
      _event,
      data: DynamicWorkflowCreateFromWorkflowInput,
    ): Promise<DynamicWorkflowCreateResult> => {
      try {
        const origin = data.chatSessionId ? 'orchestrator' : 'menu';
        const result = await createWorkflow(
          createFromWorkflowInput(data, origin),
          buildCreateDeps(),
        );
        return toCreateResult(result);
      } catch (err) {
        logger.error({ err }, 'dynamic-workflow:create-from-workflow failed');
        return { error: (err as Error).message };
      }
    },
  );

  // dynamic-workflow:generate-and-start - cria o pacote E inicia o run (S11).
  // Gera (builder), valida, cria definition+run+nodes e chama runner.start. Em
  // erro de criacao retorna { error }; erro de start vira evento do runner (o run
  // ja existe e fica visivel na lista, com o motivo do erro).
  ipcMain.handle(
    'dynamic-workflow:generate-and-start',
    async (
      _event,
      data: DynamicWorkflowGenerateAndStartInput,
    ): Promise<DynamicWorkflowCreateResult> => {
      try {
        const origin = data.chatSessionId ? 'orchestrator' : 'menu';
        const result = await createWorkflow(
          createFromSpecInput(data, origin, true),
          buildCreateDeps(),
        );
        if (result.ok) {
          // Inicia o run recem-criado (S11). Nao bloqueia o retorno do runId.
          void getRunner()
            .start(result.runId)
            .catch((err) =>
              logger.error({ err, runId: result.runId }, 'generate-and-start: start falhou'),
            );
        }
        return toCreateResult(result);
      } catch (err) {
        logger.error({ err }, 'dynamic-workflow:generate-and-start failed');
        return { error: (err as Error).message };
      }
    },
  );

  // dynamic-workflow:validate - revalida o PACOTE de um run existente (15):
  // rele o workflow.js + manifest da definition em disco e roda o validador.
  ipcMain.handle(
    'dynamic-workflow:validate',
    (_event, runId: string): DynamicWorkflowValidateResult => {
      try {
        const run = getDynamicWorkflowRun(runId);
        if (!run) return { error: `run nao encontrado: ${runId}` };
        const def = getDynamicWorkflowDefinition(run.definitionId);
        if (!def) {
          return { error: `definition nao encontrada: ${run.definitionId}` };
        }
        const workflowJsSource = readFileSync(def.workflowJsPath, 'utf8');
        const manifest = JSON.parse(def.manifestJson) as DynamicWorkflowManifest;
        const catalogAgentIds = loadAgentCatalogSnapshot().map((a) => a.id);
        // schemaRef do manifest e validado contra os schemas REAIS em disco
        // (`<runDir>/schemas/`), nao contra os proprios refs (senao a checagem
        // de existencia passaria sempre). runDir = pasta do workflow.js.
        const runDir = dirname(def.workflowJsPath);
        const schemaFileNames = listSchemaFiles(runDir);
        const report = validateWorkflowPackage({
          workflowJsSource,
          manifest,
          catalogAgentIds,
          schemaFileNames,
        });
        return { ok: true, report };
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:validate failed');
        return { error: (err as Error).message };
      }
    },
  );

  // S11: runner core (maquina de estados 10.2, lock por run). Erros viram
  // { error } (convencao IPC); o runner nunca throwa em fluxo normal.
  ipcMain.handle(
    'dynamic-workflow:start',
    async (_event, runId: string): Promise<DynamicWorkflowOkResult> => {
      try {
        return await getRunner().start(runId);
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:start failed');
        return { error: (err as Error).message };
      }
    },
  );

  // S11: pause de node running = abort da attempt (14.1.1); run -> paused.
  ipcMain.handle(
    'dynamic-workflow:pause',
    async (_event, runId: string): Promise<DynamicWorkflowOkResult> => {
      try {
        return await getRunner().pause(runId);
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:pause failed');
        return { error: (err as Error).message };
      }
    },
  );

  // S11: resume recria worktree se sumiu + re-executa; cache por node evita
  // re-rodar o que completou (10.1/10.3.5). DEFECT-4: aceita um PARAM OPCIONAL de
  // agendamento/aceite (ResumeOptions) para NAO criar canal IPC novo (a golden de
  // canais e fixa): `scheduledAt`/`delayMs` AGENDAM a retomada (R2-F4, botao
  // "Agendar retomada"); `acceptPolicyChange` DESTRAVA o bloqueio de policy-changed
  // (10.1). Sem o param, comportamento legado (re-executa agora). O runner valida.
  ipcMain.handle(
    'dynamic-workflow:resume',
    async (
      _event,
      runId: string,
      opts?: DynamicWorkflowResumeOptions,
    ): Promise<DynamicWorkflowOkResult> => {
      try {
        return await getRunner().resume(runId, opts);
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:resume failed');
        return { error: (err as Error).message };
      }
    },
  );

  // S11: abort explicito preservando branch (13.8).
  ipcMain.handle(
    'dynamic-workflow:abort',
    async (_event, runId: string): Promise<DynamicWorkflowOkResult> => {
      try {
        return await getRunner().abort(runId);
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:abort failed');
        return { error: (err as Error).message };
      }
    },
  );

  // SM-37: reabrir um run ABORTADO, tornando-o recuperavel (REGRA MAXIMA).
  // Transiciona aborted -> interrupted e re-executa do checkpoint (mesma logica
  // do resume). Alias compativel (R2): `dynamic-workflow:resume` com o status
  // aborted JA funcionava via runner.resume(), mas este canal dedicado torna a
  // intencao explicita, visivel para o Maestro e para a UI. O runner.reopen()
  // e idempotente (delega a resume se ja resumivel).
  ipcMain.handle(
    'dynamic-workflow:reopen',
    async (_event, runId: string): Promise<DynamicWorkflowOkResult> => {
      try {
        return await getRunner().reopen(runId);
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:reopen failed');
        return { error: (err as Error).message };
      }
    },
  );

  // dynamic-workflow:delete - P0-RECOVERY (REGRA MAXIMA): a UNICA porta de saida
  // destrutiva do dominio. So o botao explicito "Deletar workflow" da lista
  // principal chega aqui (com confirmacao no renderer). Abort/reject/interrupt/
  // restart NUNCA apagam nada - apenas PARAM e PRESERVAM. Aqui:
  //  1. PARA a execucao primeiro (abort idempotente: aborta o run ativo, ou e no-op
  //     se ja parado/terminal) para nao deixar processo/worktree orfao em voo;
  //  2. SO ENTAO apaga o run e tudo por-run via FK CASCADE (db.deleteDynamicWorkflowRun).
  // A definition (catalogo, compartilhada pela cadeia de versoes) NAO e tocada.
  ipcMain.handle(
    'dynamic-workflow:delete',
    async (_event, runId: string): Promise<DynamicWorkflowOkResult> => {
      try {
        const run = getDynamicWorkflowRun(runId);
        if (!run) return { error: `run nao encontrado: ${runId}` };
        // PARA antes de apagar (idempotente). Falha de abort NAO bloqueia o delete
        // explicito do dono: registramos e seguimos para a remocao do DB.
        try {
          await getRunner().abort(runId);
        } catch (abortErr) {
          logger.warn(
            { err: abortErr, runId },
            'dynamic-workflow:delete: abort previo falhou (segue para remocao)',
          );
        }
        // Libera o lock do run antes de remover (o abort de um run ja-parado pode
        // nao chegar no release; delete e ponto final, nunca deve deixar lock preso).
        try {
          releaseProjectLock(runId);
        } catch {
          // best-effort: lock inexistente nao e erro.
        }
        const removed = deleteDynamicWorkflowRun(runId);
        if (!removed) return { error: `run nao encontrado: ${runId}` };
        logger.info({ runId }, 'dynamic-workflow:delete: run removido (acao explicita do dono)');
        return { ok: true };
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:delete failed');
        return { error: (err as Error).message };
      }
    },
  );

  // S14: composer de intervencoes (13.3.4.1). O envio do composer NUNCA edita
  // estado por fora: vira uma DynamicWorkflowIntervention auditavel roteada pelo
  // runner.intervene (source 'human'). Semantica por estado do run:
  //  - run em execucao (running/blocked/awaiting): node em voo nao aceita
  //    mudanca de prompt; o texto vira `adjust-next-node` ENFILEIRADA para o node
  //    atual/proximo (a UI mostra "agendada para <nodeId>"). Pausar/Abortar a
  //    attempt e botao separado do composer (canais pause/abort);
  //  - run pausado/interrompido: o texto vira `reply` para o node alvo (default:
  //    proximo pendente; aqui sem alvo explicito = reply geral, targetNodeId do
  //    currentNodeId quando houver).
  // attachments e reservado (13.2 nao define anexo de composer ainda); ignorado.
  ipcMain.handle(
    'dynamic-workflow:send-message',
    async (
      _event,
      runId: string,
      message: string,
      attachments?: string[],
    ): Promise<DynamicWorkflowOkResult> => {
      try {
        const run = getDynamicWorkflowRun(runId);
        if (!run) return { error: `run nao encontrado: ${runId}` };
        const text = (message ?? '').trim();
        if (text.length === 0) return { error: 'mensagem vazia' };

        // SM-1: CHAT DO MAESTRO QUE AGE. Quando a fala carrega o marcador do chat
        // do Maestro (canal DEDICADO, separado do composer S14 de intervencao), o
        // Maestro e RODADO DE VERDADE (executor dedicado lean) com o estado do run
        // + a mensagem: ele responde E age pelas tools do dominio. O turno SEMPRE
        // fecha (timeout + fallback dentro de runMaestroChat), entao o
        // "respondendo" do renderer SEMPRE limpa. O composer (sem o marcador)
        // segue o caminho de ENFILEIRAR ajuste/reply abaixo.
        if (isMaestroChatMessage(attachments)) {
          const result = await runMaestroChat(
            { runId, message: text },
            buildMaestroChatDeps(),
          );
          if ('error' in result) return { error: result.error };
          return { ok: true };
        }

        const targetNodeId = run.currentNodeId ?? undefined;
        // Node em voo: `running` (executando) ou `blocked` (vivo, parado num gate/
        // pergunta). Nesses estados o prompt do node nao muda no ar: o texto vira
        // ajuste ENFILEIRADO. Pausado/interrompido aceita reply ao node alvo.
        const active = run.status === 'running' || run.status === 'blocked';

        const intervention: DynamicWorkflowIntervention = active
          ? {
              // Node em voo: ajuste ENFILEIRADO para o proximo node/attempt.
              type: 'adjust-next-node',
              nodeId: targetNodeId ?? '',
              instruction: text,
            }
          : {
              // Pausado/aguardando: resposta para o node alvo (proximo pendente).
              type: 'reply',
              message: text,
              targetNodeId,
            };

        return await getRunner().intervene(runId, intervention, 'human');
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:send-message failed');
        return { error: (err as Error).message };
      }
    },
  );

  // S11: intervencoes 14.1.1 + set-autonomy (R2-F3). S17: switch-agent agora
  // delega ao runner com o wiring REAL (catalogo + preflight 8.7 + ampliacao de
  // permissao + nova definition version com linkagem parent/supersedes 22.7).
  // Origem = UI humana (source 'human').
  ipcMain.handle(
    'dynamic-workflow:intervene',
    async (
      _event,
      runId: string,
      intervention: DynamicWorkflowIntervention,
    ): Promise<DynamicWorkflowOkResult> => {
      try {
        // S17: switch-agent precisa de validacao ASYNC (resolver de agente +
        // preflight + comparacao de policy efetiva) antes de chamar o runner. O
        // runner.switchAgent recebe o veredito + a persistencia por injecao
        // (s17Override), mantendo a logica/auditoria no runner (10.4/14.1.1).
        if (intervention.type === 'switch-agent') {
          return await handleSwitchAgentIntervention(runId, intervention);
        }
        return await getRunner().intervene(runId, intervention, 'human');
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:intervene failed');
        return { error: (err as Error).message };
      }
    },
  );

  // S14: replan cria nova definition version com linkagem parent/supersedes (22.7).
  // A nova definition DEVE gravar parent_definition_id = id da anterior E a
  // anterior DEVE receber supersedes_definition_id = id da nova (12.1; sem isso o
  // replan e invisivel na cadeia de auditoria e nenhum gate o detecta). O run e
  // re-apontado para a nova definition; o motivo/escopo do request entra como
  // evento + mensagem auditavel. Re-execucao a partir da nova versao e acao
  // separada (start/resume); aqui so a transicao estrutural.
  ipcMain.handle(
    'dynamic-workflow:request-replan',
    (
      _event,
      runId: string,
      request: DynamicWorkflowReplanRequest,
    ): DynamicWorkflowReplanResult => {
      try {
        const run = getDynamicWorkflowRun(runId);
        if (!run) return { error: `run nao encontrado: ${runId}` };
        const prevDef = getDynamicWorkflowDefinition(run.definitionId);
        if (!prevDef) {
          return { error: `definition nao encontrada: ${run.definitionId}` };
        }

        // Linkagem pura (22.7): input da nova + patch da anterior.
        const newDefinitionId = `dwfd_${Date.now().toString(36)}_${Math.random()
          .toString(36)
          .slice(2, 10)}`;
        const { newDefInput, prevDefPatch } = buildReplanLinkage(
          prevDef,
          newDefinitionId,
        );

        // 1. cria a nova definition (parent = anterior).
        createDynamicWorkflowDefinition(newDefInput);
        // 2. marca a anterior como superseded pela nova (fecha a cadeia 22.7).
        updateDynamicWorkflowDefinition(prevDef.id, prevDefPatch);
        // Nota: o vinculo run->definition fica no INSERT do run (definitionId nao
        // e editavel pelo patch tipado do run, 12.1); a cadeia de auditoria do
        // replan vive nas colunas parent/supersedes da definition + nos eventos
        // abaixo. Re-executar a partir da nova versao e start/resume (separado).

        // 3. trilha auditavel: evento + mensagem com o motivo/escopo (14.1.1).
        insertDynamicWorkflowEvent({
          runId,
          type: 'replan-requested',
          payloadJson: JSON.stringify({
            scope: request.scope,
            reason: request.reason,
            nodeId: request.nodeId ?? null,
            fromDefinitionId: prevDef.id,
            toDefinitionId: newDefinitionId,
            newVersion: newDefInput.definitionVersion,
          }),
        });
        insertDynamicWorkflowMessage({
          runId,
          nodeId: request.nodeId ?? null,
          role: 'user',
          source: 'human',
          kind: 'replan',
          content: `replan (${request.scope}): ${request.reason}`,
        });

        return { ok: true, definitionId: newDefinitionId };
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:request-replan failed');
        return { error: (err as Error).message };
      }
    },
  );

  // S11: gate humano bloqueante + merge pos-gate (8.6.2/AC-9/AC-17). Aprovacao
  // resolve a Promise que a host API aguarda; o fechamento automatico (delivered
  // + closer, R4-F2) e disparado pela host API quando for o gate final.
  ipcMain.handle(
    'dynamic-workflow:approve-gate',
    async (
      _event,
      runId: string,
      gateId: string,
      decision: DynamicWorkflowGateDecisionInput,
    ): Promise<DynamicWorkflowOkResult> => {
      try {
        return await getRunner().approveGate(runId, gateId, decision, 'human');
      } catch (err) {
        logger.error({ err, runId, gateId }, 'dynamic-workflow:approve-gate failed');
        return { error: (err as Error).message };
      }
    },
  );

  // S14: spawna a sessao do closer com motivo/contexto (8.8) - botao "Resolver com
  // agente" da tabela 13.8 (socorro universal). Abre a sessao via openCloserSession
  // (S12), grava closer_session_id + closer_status 'active', roda o primeiro turno
  // (walkthrough/socorro) e faz broadcast da resposta no stream (kind 'closer').
  // Em `delivered`, o gatilho AUTOMATICO ja abriu o closer (R4-F2); aqui e o spawn
  // SOB DEMANDA via botao para os estados de friccao (blocked/failed/interrupted).
  ipcMain.handle(
    'dynamic-workflow:resolve-with-closer',
    async (_event, runId: string, reason: string): Promise<DynamicWorkflowOkResult> => {
      try {
        const run = getDynamicWorkflowRun(runId);
        if (!run) return { error: `run nao encontrado: ${runId}` };
        const context: CloserSpawnContext = {
          reason: closerReasonForRun(run),
          motive:
            (reason ?? '').trim() ||
            'Usuario pediu ajuda do agente de fechamento (Resolver com agente).',
        };
        const result = await openCloserSession(
          runId,
          context,
          buildCloserDeps(),
          { repoRoot: resolveRepoRootForRun(run) },
        );
        broadcastCloserMessage(runId, result.message);
        return { ok: true };
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:resolve-with-closer failed');
        return { error: (err as Error).message };
      }
    },
  );

  // S14: canal DEDICADO de conversa do closer (NAO reusa send-message - 14.1: o
  // send-message e o composer de intervencoes; o closer e conversa de fechamento).
  // Continua a sessao do closer com a mensagem do usuario; broadcast da resposta
  // no stream (kind 'closer'). Exige a sessao `active` (o motor valida).
  ipcMain.handle(
    'dynamic-workflow:closer-message',
    async (_event, runId: string, message: string): Promise<DynamicWorkflowOkResult> => {
      try {
        const run = getDynamicWorkflowRun(runId);
        if (!run) return { error: `run nao encontrado: ${runId}` };
        const text = (message ?? '').trim();
        if (text.length === 0) return { error: 'mensagem vazia' };
        const context: CloserSpawnContext = {
          reason: closerReasonForRun(run),
          motive: 'Conversa de fechamento (closer).',
        };
        const result = await sendCloserMessage(
          runId,
          text,
          context,
          buildCloserDeps(),
          { repoRoot: resolveRepoRootForRun(run) },
        );
        broadcastCloserMessage(runId, result.message);
        return { ok: true };
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:closer-message failed');
        return { error: (err as Error).message };
      }
    },
  );

  // S14: human-only, valido apenas em `delivered` (14.1/AC-28). Delega ao runner
  // (finalize -> closer.finalizeWorkflow): delivered -> completed (TERMINAL,
  // somente leitura), encerra a sessao do closer, libera o lock. SEM cleanup de
  // worktree (ja morreu no pos-merge). Caller gate: so a UI humana chama (nao ha
  // tool dynamic_workflow_finalize para o orquestrador - 14.1). O runner valida o
  // estado e devolve { error } quando o run nao esta em `delivered`.
  ipcMain.handle(
    'dynamic-workflow:finalize',
    (_event, runId: string): DynamicWorkflowOkResult => {
      try {
        return getRunner().finalize(runId);
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:finalize failed');
        return { error: (err as Error).message };
      }
    },
  );

  // S11: DynamicWorkflowSnapshot (13.3.2) derivado da CRUD (via runner).
  ipcMain.handle(
    'dynamic-workflow:get-snapshot',
    (_event, runId: string): DynamicWorkflowSnapshotResult => {
      try {
        const snapshot = getRunner().getSnapshot(runId);
        if (!snapshot) return { error: `run nao encontrado: ${runId}` };
        return snapshot;
      } catch (err) {
        logger.error({ err, runId }, 'dynamic-workflow:get-snapshot failed');
        return { error: (err as Error).message };
      }
    },
  );
}
