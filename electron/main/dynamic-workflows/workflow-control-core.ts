/**
 * dynamic-workflows/workflow-control-core.ts
 *
 * Logica COMPARTILHADA das tools `dynamic_workflow_*` do orquestrador (SPEC-010,
 * secao 14.1/14.2). Espelho fino de `pipeline-control-core.ts`, construido NO
 * dominio do dynamic-workflow para que os runtimes (Claude/compat via MCP
 * subprocess, Codex/Lion via bridge JSON-RPC) reusem a MESMA implementacao sem
 * tocar pipeline-engine/** nem agent-runtime/**.
 *
 * 8 cores (14.1): generate / start / generateAndStart / inspect / reply /
 * approve / intervene / abort. NAO ha pause/resume aqui: o orquestrador pausa/
 * retoma via `intervene({ type: 'pause' | 'resume' })` (14.1.1), que ja carrega
 * source/razao/auditoria; os canais IPC pause/resume sao a via da UI humana.
 *
 * Os 6 gates drive-style (14.1) sao construidos do lado do dynamic-workflow:
 *  1. caller gate: SO o orquestrador (sessao de chat ativa) invoca; subagentes de
 *     node nunca (rota lateral). Aplicado no dispatch (jsonrpc-methods.ts via
 *     assertOrchestratorCaller) e reforcado aqui pela ausencia de sessao ativa.
 *  2. confirmacao em write no modo semi: as WRITE actions passam pelo gate de
 *     permissao (`gateDynamicWorkflowWrite` no dispatch, mesmo padrao do
 *     gatePipelineWrite); aqui exportamos a allowlist `isDynamicWorkflowWriteAction`.
 *  3. idempotencia: start de run ja iniciado = no-op com aviso.
 *  4. anti-runaway: limite de chamadas de conducao por run; estourou, recusa e
 *     instrui a escalar para o humano.
 *  5. one-in-flight: uma acao de conducao em voo por run; segunda concorrente e
 *     rejeitada.
 *  6. descarte de comando defasado: acao referindo fase/node antigo e recusada com
 *     o snapshot ATUAL, nunca aplicada por aproximacao.
 *
 * Vinculo chat-bound (R4-F1/AC-13): generate/generateAndStart resolvem a sessao de
 * chat ativa via `getActiveChatSession()?.id` (MESMO padrao do
 * `engageOrchestratorDrive`, pipeline-control-core.ts:390) e repassam
 * `chatSessionId` ao `workflow-create` (S09), que persiste `chat_session_id` no run.
 *
 * Correlacao por `workflowEventBus` (S06), NUNCA pipelineEventBus (canais
 * dynamic-workflow:* nao entram nele - ANCHORS secao 6).
 *
 * Drive NUNCA aprova gate `human` (11.1/14.1): approve recusa qualquer gate cujo
 * `mode` no manifest seja `human` (merge/destrutivo/alto risco; no primeiro
 * template o gate final e `human` - 11.1), instruindo a escalar (so o humano
 * aprova esses na UI). O `mode` do gate alvo e resolvido do manifest da
 * definition (`getDynamicWorkflowDefinition(run.definitionId).manifestJson.gates`),
 * que e o contrato (12.1/22.3) - nao se confia em label nem em aproximacao.
 *
 * ABI: este modulo importa db.ts (CRUD do dominio + getActiveChatSession) e o
 * runner por import DINAMICO (defere o grafo pesado do runner/host-api/adapter;
 * os testes mockam `../db`, `./workflow-create`, `./workflow-runner` e
 * `./workflow-snapshot`).
 */

import {
  getActiveChatSession,
  getDynamicWorkflowRun,
  listDynamicWorkflowRuns,
  getDynamicWorkflowDefinition,
  createDynamicWorkflowDefinition,
  updateDynamicWorkflowDefinition,
  createDynamicWorkflowRun,
  createDynamicWorkflowNode,
  getAllAgents,
} from '../db';
import {
  createWorkflow,
  type CreateWorkflowDeps,
  type CreateWorkflowResult,
} from './workflow-create';
import type {
  DynamicWorkflowAgentSummary,
  DynamicWorkflowCreateFromSpecInput,
  DynamicWorkflowDefinition,
  DynamicWorkflowGateDecisionInput,
  DynamicWorkflowIntervention,
  DynamicWorkflowManifest,
  DynamicWorkflowManifestGate,
  DynamicWorkflowManifestNode,
  DynamicWorkflowRun,
  DynamicWorkflowSnapshot,
} from './types';
import {
  resolveSwitchAgentVerdict,
  makePersistSwitchedDefinition,
  type SwitchAgentValidation,
} from './switch-agent-validation';
import { createLogger } from '../logger';
import { DYNAMIC_WORKFLOW_MAESTRO_ID } from '../seed-agents/dynamic-workflow-builder';

const logger = createLogger('dynamic-workflow-control-core');

/**
 * Id canonico do Maestro (SPEC-010 sec 4.1/D-4/D-5): o agente autor+controlador do
 * run, rodado pelo executor DEDICADO do dominio (`workflow-maestro-executor.ts`),
 * lean (sem injetor global). Re-exportado aqui para o dominio ter UMA referencia.
 */
export const MAESTRO_AGENT_ID = DYNAMIC_WORKFLOW_MAESTRO_ID;

// ---------------------------------------------------------------------------
// Resultado uniforme (espelho do ControlResult do pipeline-control-core).
// ---------------------------------------------------------------------------

export type WorkflowControlResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

function fail(error: string): WorkflowControlResult {
  return { ok: false, error };
}

function done(value: unknown): WorkflowControlResult {
  return { ok: true, value };
}

// ---------------------------------------------------------------------------
// Allowlist de WRITE (mesmo papel do PIPELINE_WRITE_ACTIONS). Usada pelo gate de
// permissao do dispatch (`gateDynamicWorkflowWrite`). READ = inspect.
// ---------------------------------------------------------------------------

export const DYNAMIC_WORKFLOW_WRITE_ACTIONS = new Set<string>([
  'dynamic_workflow_generate',
  'dynamic_workflow_start',
  'dynamic_workflow_generate_and_start',
  'dynamic_workflow_reply',
  'dynamic_workflow_approve',
  'dynamic_workflow_intervene',
  'dynamic_workflow_abort',
  // F4b: edicao-ao-vivo transacional do coordenador (reescreve o JS/topologia +
  // reaponta o run). WRITE de alto impacto - passa pelo mesmo gate de permissao.
  'dynamic_workflow_edit_coordinator',
]);

export function isDynamicWorkflowWriteAction(action: string): boolean {
  return DYNAMIC_WORKFLOW_WRITE_ACTIONS.has(action);
}

// ---------------------------------------------------------------------------
// Estados terminais e nao-conduziveis do run (10.2).
// ---------------------------------------------------------------------------

/** Run encerrado: nenhuma acao de conducao se aplica (apenas inspecao). */
const TERMINAL_STATUSES = new Set<string>(['completed', 'aborted', 'failed']);

/** Run ja em execucao: start vira no-op idempotente (gate 3). */
const ALREADY_RUNNING_STATUSES = new Set<string>(['running']);

// ---------------------------------------------------------------------------
// Gate 5 (one-in-flight) + Gate 4 (anti-runaway): estado em RAM por run.
// ---------------------------------------------------------------------------

/** Acoes de conducao em voo por runId (one-in-flight). */
const inFlight = new Set<string>();

/**
 * Contador de chamadas de conducao por run (anti-runaway). Resetado quando o run
 * sai de cena (terminal) ou via reset de teste. Espelha o limite do drive de
 * pipeline sobre o mesmo run.
 */
const conductCount = new Map<string, number>();

/**
 * Teto de chamadas de conducao por run antes de escalar para o humano
 * (anti-runaway). Generoso: cobre um fluxo conversacional longo, mas corta o loop
 * infinito de um orquestrador desgovernado.
 */
export const MAX_CONDUCT_CALLS_PER_RUN = 200;

/** FOR TESTING ONLY. Limpa o estado em RAM dos gates. */
export function _resetWorkflowControlStateForTesting(): void {
  if (process.env['NODE_ENV'] !== 'test' && !process.env['VITEST']) {
    throw new Error(
      '_resetWorkflowControlStateForTesting so pode ser chamado em ambiente de teste',
    );
  }
  inFlight.clear();
  conductCount.clear();
}

/**
 * Gate 4 (anti-runaway): incrementa o contador de conducao do run e recusa quando
 * estoura o teto. Retorna mensagem de erro (escalar para humano) ou null (segue).
 */
function bumpConductOrEscalate(runId: string): string | null {
  const next = (conductCount.get(runId) ?? 0) + 1;
  conductCount.set(runId, next);
  if (next > MAX_CONDUCT_CALLS_PER_RUN) {
    return (
      `anti-runaway: o run "${runId}" ja recebeu ${MAX_CONDUCT_CALLS_PER_RUN} acoes de conducao ` +
      'sem encerrar. Pausando a conducao automatica - peca orientacao ao humano no chat antes de continuar.'
    );
  }
  return null;
}

/**
 * Gate 5 (one-in-flight): executa `work` com lock por run. Segunda chamada
 * concorrente para o MESMO run e rejeitada na hora (nunca enfileira). Libera o
 * lock no fim (sucesso ou erro).
 */
async function withInFlight(
  runId: string,
  work: () => Promise<WorkflowControlResult>,
): Promise<WorkflowControlResult> {
  if (inFlight.has(runId)) {
    return fail(
      `one-in-flight: ja ha uma acao de conducao em voo para o run "${runId}". ` +
        'Aguarde ela concluir e reavalie com dynamic_workflow_inspect.',
    );
  }
  inFlight.add(runId);
  try {
    return await work();
  } finally {
    inFlight.delete(runId);
  }
}

// ---------------------------------------------------------------------------
// Runner: bootstrap do singleton com as deps reais da fabrica UNICA
// `createDefaultRunnerDeps()` (workflow-runner-deps.ts) - a MESMA que o IPC handler
// (ipc/dynamic-workflow.ts) usa. Exposto AQUI para que (a) o boot recovery da S15
// tenha o runner construido e (b) as cores deste modulo conduzam o run. O singleton
// e compartilhado: quem chamar PRIMEIRO vence; a 2a chamada recebe a MESMA instancia.
//
// DEFECT-3: a fabrica unica e o pulo do gato. Antes este caminho montava deps
// REDUZIDAS (sem closer) e, como o boot constroi o singleton ANTES do IPC, o runner
// nascia sem closer (fechamento automatico R4-F2/AC-28 morto). Com a fabrica unica,
// o singleton SEMPRE nasce com `closerDeps.runAgentTurn`, independentemente da ordem.
//
// Import DINAMICO do runner + runner-deps: defere o grafo pesado (host-api/adapter/
// SDK) para fora do load deste modulo, mantendo os testes das cores leves (mockam
// `./workflow-runner`). Espelha o dynamic import de `../db` no jsonrpc-methods.
// ---------------------------------------------------------------------------

type RunnerLike = {
  start(runId: string): Promise<{ ok: true } | { error: string }>;
  abort(runId: string): Promise<{ ok: true } | { error: string }>;
  intervene(
    runId: string,
    intervention: DynamicWorkflowIntervention,
    source: 'human' | 'orchestrator' | 'workflow-orchestrator-agent',
  ): Promise<{ ok: true } | { error: string }>;
  approveGate(
    runId: string,
    gateId: string,
    decision: DynamicWorkflowGateDecisionInput,
    decidedBy: string,
  ): Promise<{ ok: true } | { error: string }>;
  getSnapshot(runId: string): DynamicWorkflowSnapshot | null;
  resume(runId: string): Promise<{ ok: true } | { error: string }>;
  editCoordinator(
    runId: string,
    input: { workflowJsSource: string; manifestJson?: string; reason: string },
    source: 'human' | 'orchestrator' | 'workflow-orchestrator-agent',
  ): Promise<
    | { ok: true; newDefinitionId: string; revisionId: string; manifestHash: string }
    | { ok: false; error: string }
  >;
  /**
   * SM-21/S17/14.1.1: troca o agente de um node pendente/interrompido. A validacao
   * ASYNC (catalogo + preflight + ampliacao de permissao) e a persistencia da nova
   * definition version sao passadas por s17Override (a superficie do runner e
   * sincrona; resolvemos o async ANTES). Mesmo contrato do handler do IPC humano.
   */
  switchAgent(
    runId: string,
    nodeId: string,
    newAgentId: string,
    reason: string,
    source: 'human' | 'orchestrator' | 'workflow-orchestrator-agent',
    s17Override: {
      validateSwitchAgent: () => SwitchAgentValidation;
      persistSwitchedDefinition: (input: {
        prevDefinition: DynamicWorkflowDefinition;
        nodeId: string;
        newAgentId: string;
      }) => { newDefinitionId: string };
    },
  ): Promise<{ ok: true } | { error: string }>;
  /**
   * SM-37: Reabrir um run abortado, transicionando-o para `interrupted` e
   * re-executando do checkpoint. Preserva tudo; so o delete explicito apaga.
   */
  reopen(runId: string): Promise<{ ok: true } | { error: string }>;
};

/** Snapshot do catalogo de agentes ATIVOS (mesma fonte do IPC handler, 5/6.2). */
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

/** Deps de CRUD do servico de criacao (S09), ligadas aos acessores reais. */
function buildCreateDeps(): CreateWorkflowDeps {
  return {
    createDefinition: createDynamicWorkflowDefinition,
    createRun: createDynamicWorkflowRun,
    createNode: createDynamicWorkflowNode,
    loadAgentCatalog: loadAgentCatalogSnapshot,
  };
}

/**
 * Garante e retorna o runner singleton do dominio (S11) com deps reais. Idempotente:
 * adota o singleton existente (construido pelo IPC handler ou por chamada anterior).
 * O wire do boot recovery (S15, index.ts) chama isto antes de recoverInterruptedRuns.
 *
 * DEFECT-3: as deps vem da fabrica UNICA `createDefaultRunnerDeps()`
 * (workflow-runner-deps.ts), a MESMA que o `getRunner()` do IPC usa. Antes este
 * caminho montava deps REDUZIDAS `{ crud, emitIPC }` (sem `closerDeps.runAgentTurn`);
 * como o boot constroi o singleton ANTES do IPC e o singleton e first-caller-wins,
 * o runner nascia SEM closer e o fechamento automatico (R4-F2/AC-28) caia no ramo
 * "closer nao configurado". Com a fabrica unica, o singleton SEMPRE nasce com o
 * turno do closer, independentemente da ordem boot-vs-IPC.
 *
 * Import DINAMICO (espelha o de `../db`): defere o grafo pesado do runner +
 * runner-deps (host-api/adapter/SDK) para fora do load deste modulo. Os testes das
 * cores mockam `./workflow-runner`; a fabrica nao e exercida por eles.
 */
export async function ensureWorkflowRunner(): Promise<RunnerLike> {
  const [{ getWorkflowRunner }, { createDefaultRunnerDeps }] = await Promise.all([
    import('./workflow-runner'),
    import('./workflow-runner-deps'),
  ]);
  return getWorkflowRunner(createDefaultRunnerDeps()) as unknown as RunnerLike;
}

/**
 * Wire do boot recovery (10.3/AC-25): garante o runner construido e roda o
 * recovery de runs interrompidos. Chamado UMA vez no boot (index.ts), apos
 * registerIPCHandlers, em try/catch proprio (falha NUNCA derruba o boot). Centraliza
 * o bootstrap aqui para que o index.ts so importe um seam do dominio.
 */
export async function recoverWorkflowRunsOnBoot(): Promise<{ recovered: number }> {
  // Garante o singleton construido com deps reais ANTES do recovery.
  await ensureWorkflowRunner();
  const { recoverInterruptedRuns } = await import('./workflow-runner');
  // Sem arg: recoverInterruptedRuns adota o singleton ja construido acima.
  return recoverInterruptedRuns();
}

// ---------------------------------------------------------------------------
// Snapshot resumido para reports do orquestrador (13.3.2/AC-15). Deriva do
// runner (CRUD); shape EXATO de DynamicWorkflowSnapshot.
// ---------------------------------------------------------------------------

async function snapshotOf(runId: string): Promise<DynamicWorkflowSnapshot | null> {
  try {
    const runner = await ensureWorkflowRunner();
    return runner.getSnapshot(runId);
  } catch (err) {
    logger.warn({ runId, error: (err as Error).message }, 'snapshotOf falhou');
    return null;
  }
}

// ---------------------------------------------------------------------------
// Cores.
// ---------------------------------------------------------------------------

export interface DynamicWorkflowGenerateInput {
  projectPath: string;
  specPath?: string;
  specText?: string;
  name?: string;
  defaultGateMode?: string;
  builderAgentId?: string;
}

/** Resolve a sessao de chat ativa (R4-F1). Sem sessao ativa = null (criacao via menu). */
function resolveChatSessionId(): string | undefined {
  return getActiveChatSession()?.id;
}

/**
 * Constroi o input do `workflow-create` a partir do pedido do orquestrador,
 * injetando `chatSessionId` da sessao ativa (vinculo chat-bound R4-F1). `origin`
 * sempre 'orchestrator' (veio do chat). `pendingStart` true no generate_and_start.
 */
function toCreateFromSpec(
  input: DynamicWorkflowGenerateInput,
  chatSessionId: string | undefined,
): DynamicWorkflowCreateFromSpecInput {
  return {
    projectPath: input.projectPath,
    specPath: input.specPath,
    specText: input.specText,
    name: input.name,
    defaultGateMode: input.defaultGateMode as DynamicWorkflowCreateFromSpecInput['defaultGateMode'],
    builderAgentId: input.builderAgentId,
    chatSessionId,
  };
}

function toGenerateResult(result: CreateWorkflowResult): WorkflowControlResult {
  if (!result.ok) {
    return fail(`Erro ao gerar o workflow: ${result.error}`);
  }
  return done({
    runId: result.runId,
    definitionId: result.definitionId,
    generated: true,
    started: false,
    note:
      'workflow gerado e validado (pacote em .lionclaw/workflows/<runId>/). ' +
      'Mostre o resumo ao humano (agentes, permissoes, nodes que escrevem, custo estimado) ' +
      'e use dynamic_workflow_start para iniciar, ou dynamic_workflow_inspect para revisar.',
  });
}

/**
 * `dynamic_workflow_generate`: gera o pacote a partir da SPEC e cria definition+
 * run (sem iniciar). Vinculo chat-bound (R4-F1): repassa o `chatSessionId` da
 * sessao ativa ao create. Preview obrigatorio antes de iniciar (AC-12): o run
 * nasce `created`; o start e um passo separado.
 */
export async function dynamicWorkflowGenerateCore(
  input: DynamicWorkflowGenerateInput,
): Promise<WorkflowControlResult> {
  try {
    if (!input || !input.projectPath) {
      return fail('Erro: projectPath obrigatorio');
    }
    if (!input.specPath && !input.specText) {
      return fail('Erro: forneca specPath ou specText (a SPEC e obrigatoria - secao 5)');
    }
    const chatSessionId = resolveChatSessionId();
    const result = await createWorkflow(
      { ...toCreateFromSpec(input, chatSessionId), origin: 'orchestrator' },
      buildCreateDeps(),
    );
    return toGenerateResult(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ error: msg }, 'dynamic_workflow_generate failed');
    return fail(`Erro ao gerar o workflow: ${msg}`);
  }
}

/**
 * `dynamic_workflow_generate_and_start`: gera o pacote (chat-bound R4-F1) E inicia
 * o run num passo. Mesmo gate de preview do generate aplica ao output, mas aqui o
 * humano ja autorizou (modo gerar-e-iniciar). O start roda em background (nao
 * segura o retorno do runId).
 */
export async function dynamicWorkflowGenerateAndStartCore(
  input: DynamicWorkflowGenerateInput,
): Promise<WorkflowControlResult> {
  try {
    if (!input || !input.projectPath) {
      return fail('Erro: projectPath obrigatorio');
    }
    if (!input.specPath && !input.specText) {
      return fail('Erro: forneca specPath ou specText (a SPEC e obrigatoria - secao 5)');
    }
    const chatSessionId = resolveChatSessionId();
    const result = await createWorkflow(
      {
        ...toCreateFromSpec(input, chatSessionId),
        origin: 'orchestrator',
        pendingStart: true,
      },
      buildCreateDeps(),
    );
    if (!result.ok) {
      return fail(`Erro ao gerar o workflow: ${result.error}`);
    }
    // Inicia em background (o create ja persistiu definition+run+nodes). Falha de
    // start NAO derruba o retorno: o run ja existe e aparece na lista com o erro.
    const runId = result.runId;
    void (async () => {
      try {
        const runner = await ensureWorkflowRunner();
        const startRes = await runner.start(runId);
        if ('error' in startRes) {
          logger.error({ runId, error: startRes.error }, 'generate_and_start: start falhou');
        }
      } catch (err) {
        logger.error(
          { runId, error: err instanceof Error ? err.message : String(err) },
          'generate_and_start: start lancou apos early-ack',
        );
      }
    })();
    return done({
      runId,
      definitionId: result.definitionId,
      generated: true,
      started: true,
      note:
        'workflow gerado e iniciando em background. Reporte etapa por etapa ' +
        '(use dynamic_workflow_inspect antes de responder) e escale gate/permissao/custo de risco ao humano.',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ error: msg }, 'dynamic_workflow_generate_and_start failed');
    return fail(`Erro no generate_and_start: ${msg}`);
  }
}

/**
 * `dynamic_workflow_start`: inicia um run JA criado (gerado pelo generate ou pela
 * UI). Gates: one-in-flight, anti-runaway, idempotencia (run ja running = no-op
 * com aviso; run terminal = recusa).
 */
export async function dynamicWorkflowStartCore(runId: string): Promise<WorkflowControlResult> {
  if (!runId) return fail('Erro: runId obrigatorio');
  const run = getDynamicWorkflowRun(runId);
  if (!run) return fail(`Erro: run "${runId}" nao encontrado`);

  if (TERMINAL_STATUSES.has(run.status)) {
    return fail(
      `dynamic_workflow_start: o run "${runId}" esta "${run.status}" (encerrado) - nao ha o que iniciar. ` +
        'Crie um novo workflow se precisar repetir.',
    );
  }
  // Gate 3 (idempotencia): start de run ja em execucao = no-op com aviso.
  if (ALREADY_RUNNING_STATUSES.has(run.status)) {
    return done({
      runId,
      started: false,
      alreadyRunning: true,
      note: 'o run ja esta em execucao (start e no-op). Use dynamic_workflow_inspect para o estado atual.',
    });
  }
  const escalate = bumpConductOrEscalate(runId);
  if (escalate) return fail(escalate);

  return withInFlight(runId, async () => {
    try {
      const runner = await ensureWorkflowRunner();
      const res = await runner.start(runId);
      if ('error' in res) return fail(`dynamic_workflow_start falhou: ${res.error}`);
      return done({ runId, started: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ runId, error: msg }, 'dynamic_workflow_start failed');
      return fail(`Erro ao iniciar o run "${runId}": ${msg}`);
    }
  });
}

/**
 * `dynamic_workflow_inspect`: snapshot resumido do run para reportar ao humano
 * (13.3.2/AC-15). READ (sem gate de conducao). Inclui status/fase/node/custo e a
 * decisao pendente (gate/question/error/budget/provider).
 */
export async function dynamicWorkflowInspectCore(runId: string): Promise<WorkflowControlResult> {
  try {
    if (!runId) return fail('Erro: runId obrigatorio');
    const run = getDynamicWorkflowRun(runId);
    if (!run) return fail(`Erro: run "${runId}" nao encontrado`);
    const snapshot = await snapshotOf(runId);
    if (!snapshot) {
      // Fallback minimo direto do row quando o snapshot do runner nao resolve.
      return done(summarizeRun(run));
    }
    return done(snapshot);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ runId, error: msg }, 'dynamic_workflow_inspect failed');
    return fail(`Erro ao inspecionar o run "${runId}": ${msg}`);
  }
}

/** Resumo minimo de um run a partir do row (fallback do inspect). */
function summarizeRun(run: DynamicWorkflowRun): Record<string, unknown> {
  return {
    runId: run.id,
    status: run.status,
    currentPhaseId: run.currentPhaseId,
    currentNodeId: run.currentNodeId,
    cost: { actualUsd: run.totalCostUsd },
  };
}

/**
 * `dynamic_workflow_reply`: responde a uma pergunta de node conversacional ou
 * envia conteudo para o proximo node, via intervencao `reply` (14.1.1). Gates:
 * one-in-flight, anti-runaway, descarte de comando defasado (targetNodeId que nao
 * bate com o node atual e recusado com snapshot).
 */
export async function dynamicWorkflowReplyCore(
  runId: string,
  message: string,
  targetNodeId?: string,
): Promise<WorkflowControlResult> {
  if (!runId || typeof message !== 'string') {
    return fail('Erro: runId e message sao obrigatorios');
  }
  const run = getDynamicWorkflowRun(runId);
  if (!run) return fail(`Erro: run "${runId}" nao encontrado`);
  if (TERMINAL_STATUSES.has(run.status)) {
    return fail(
      `dynamic_workflow_reply: o run "${runId}" esta "${run.status}" (encerrado) - nada para responder.`,
    );
  }
  const escalate = bumpConductOrEscalate(runId);
  if (escalate) return fail(escalate);

  // Gate 6 (descarte de comando defasado): se o orquestrador mira um node
  // especifico que ja nao e o corrente, recusa com o snapshot atual.
  if (targetNodeId) {
    const stale = await assertNotStaleNode(runId, targetNodeId);
    if (stale) return stale;
  }

  return withInFlight(runId, async () => {
    const intervention: DynamicWorkflowIntervention = targetNodeId
      ? { type: 'reply', message, targetNodeId }
      : { type: 'reply', message };
    return interveneViaRunner(runId, intervention);
  });
}

/**
 * `dynamic_workflow_approve`: aplica a decisao de um gate do run pelo orquestrador/
 * Maestro EM NOME do humano. Gates de protecao mantidos: one-in-flight, anti-runaway,
 * descarte de defasado. SM-31: a palavra do humano no chat E a decisao do gate, entao
 * o orquestrador executa approve/reject de QUALQUER gate (incl. ENTREGA/merge), sem
 * mandar o humano apertar botao (SM-21, "identico ao Claude Code"). O invariante 11.1/
 * 14.1 (o drive nunca mergeia SOZINHO) e preservado por CONSTRUCAO: autonomia full =>
 * gate de entrega `orchestrator` (auto, opt-in humano explicito); autonomia semi
 * (default) => gate `human` (pausa, so aplicado sob comando explicito do humano pelo
 * chat). Detalhe e prova de seguranca no corpo.
 */
export async function dynamicWorkflowApproveCore(
  runId: string,
  gateId: string,
  decision: DynamicWorkflowGateDecisionInput,
): Promise<WorkflowControlResult> {
  if (!runId || !gateId) return fail('Erro: runId e gateId sao obrigatorios');
  if (!decision || (decision.decision !== 'approve' && decision.decision !== 'reject')) {
    return fail("Erro: decision.decision deve ser 'approve' ou 'reject'");
  }
  const run = getDynamicWorkflowRun(runId);
  if (!run) return fail(`Erro: run "${runId}" nao encontrado`);

  // SM-31 (Maestro = plano de controle total; "aprova ate o merge por chat"): a
  // palavra do humano no chat do run E a decisao do gate. O orquestrador/Maestro
  // EXECUTA approve/reject de QUALQUER gate (incl. ENTREGA/merge), como o Claude Code
  // agindo a partir do "aval" do humano - sem mandar ele apertar botao (SM-21).
  //
  // Por que isto NAO reabre o risco do 11.1/14.1 (o drive NUNCA mergeia sozinho):
  //  - O MODO do gate de ENTREGA e escolhido por AUTONOMIA no template (o `.js`
  //    adversarial-feature-delivery): autonomia 'full' => gate 'orchestrator'
  //    (auto-resolve, opt-in humano explicito; elevar p/ 'full' e acao HUMANA - o
  //    orquestrador NUNCA eleva, ver set-autonomy no intervene). autonomia 'semi'
  //    (default) => gate 'human', que PAUSA. Logo um gate `mode:'human'` so existe
  //    em 'semi', onde o humano esta no loop do chat.
  //  - O unico caminho que chega aqui num gate humano e o orquestrador/Maestro sob
  //    comando EXPLICITO do humano: o jsonrpc exige sessao de chat ativa e recusa
  //    subagentes (assertOrchestratorCaller) e o Maestro so roda no handler de
  //    send-message (run-maestro-chat). Nao ha laco autonomo que aprove sozinho.
  //  - O merge e git LOCAL (workflow-git: "Push NUNCA"), sob o allowlist git-first
  //    do closer = reversivel. Dinheiro (budget-override) e caminho SEPARADO (UI),
  //    NAO passa por aqui.
  //  - REGRA MAXIMA: runner.approveGate trata cada decisao de forma recuperavel -
  //    plan-review reject/replan volta pro planner (NUNCA mata); delivery reject =
  //    "entrega nao aceita", recuperavel. Nenhuma decisao perde trabalho.
  // O gate (mode/kind) e resolvido do MANIFEST (contrato 22.3) so para AUDITORIA.
  const gate = resolveGate(run, gateId);

  const escalate = bumpConductOrEscalate(runId);
  if (escalate) return fail(escalate);

  return withInFlight(runId, async () => {
    try {
      const runner = await ensureWorkflowRunner();
      const res = await runner.approveGate(runId, gateId, decision, 'orchestrator');
      if ('error' in res) return fail(`dynamic_workflow_approve falhou: ${res.error}`);
      const snapshot = await snapshotOf(runId);
      logger.info(
        { runId, gateId, gateMode: gate?.mode, gateKind: gate?.kind, decision: decision.decision },
        'dynamic_workflow_approve aplicado (SM-31: orquestrador/Maestro decide o gate por comando do humano)',
      );
      return done({ runId, gateId, decision: decision.decision, approved: true, snapshot });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ runId, gateId, error: msg }, 'dynamic_workflow_approve failed');
      return fail(`Erro ao aprovar o gate "${gateId}" do run "${runId}": ${msg}`);
    }
  });
}

/**
 * `dynamic_workflow_intervene`: rota generica de intervencao do orquestrador
 * (14.1.1). Cobre pause/resume/adjust-next-node/set-autonomy. Gates: one-in-flight,
 * anti-runaway, descarte de defasado quando a intervencao mira um node especifico.
 * Invariantes:
 *  - approve-gate via intervene respeita o drive (delega ao approve core, que
 *    carrega a regra do gate `human`);
 *  - set-autonomy: o orquestrador NUNCA eleva para `full` (13.2/22.5: full e
 *    opt-in humano explicito). Pode no maximo rebaixar para `semi`.
 *  - switch-agent: completo na S17 (o handler do runner retorna erro claro ate la).
 */
export async function dynamicWorkflowInterveneCore(
  runId: string,
  intervention: DynamicWorkflowIntervention,
): Promise<WorkflowControlResult> {
  if (!runId || !intervention || typeof intervention.type !== 'string') {
    return fail('Erro: runId e intervention sao obrigatorios');
  }
  const run = getDynamicWorkflowRun(runId);
  if (!run) return fail(`Erro: run "${runId}" nao encontrado`);

  // approve-gate via intervene reusa a regra do approve core (barra gate human,
  // exceto o carve-out de re-plan SM-2). Repassa o payload para o pedido de
  // "voltar pro planner" (`{ action: 'replan' }`) chegar ao gate de plano.
  if (intervention.type === 'approve-gate') {
    return dynamicWorkflowApproveCore(runId, intervention.gateId, {
      decision: intervention.decision,
      reason: intervention.reason,
      ...(intervention.payload ? { payload: intervention.payload } : {}),
    });
  }

  // SM-21: switch-agent (trocar agente) pelo orquestrador/Maestro. A validacao
  // ASYNC (catalogo + preflight + ampliacao de permissao) + a persistencia da nova
  // definition version vivem no core dedicado, que injeta o veredito no runner. Sem
  // isto o runner.switchAgent recusava por "validador nao configurado" (a fabrica de
  // deps nao liga validateSwitchAgent/persistSwitchedDefinition). Como o seam do
  // Maestro e o intervene, roteamos AQUI em vez de uma nova tool/metodo JSON-RPC.
  if (intervention.type === 'switch-agent') {
    return dynamicWorkflowSwitchAgentCore(
      runId,
      intervention.nodeId,
      intervention.newAgentId,
      intervention.reason,
    );
  }

  // set-autonomy: guard anti-escalacao. O orquestrador nunca eleva para full.
  if (intervention.type === 'set-autonomy' && intervention.mode === 'full') {
    return fail(
      'dynamic_workflow_intervene: elevar a autonomia para "full" e acao HUMANA (13.2/22.5). ' +
        'Voce pode no maximo rebaixar para "semi". Peca ao humano para ligar o modo full no card do workflow.',
    );
  }

  if (TERMINAL_STATUSES.has(run.status) && intervention.type !== 'resume') {
    return fail(
      `dynamic_workflow_intervene: o run "${runId}" esta "${run.status}" (encerrado) - intervencao nao se aplica.`,
    );
  }

  const escalate = bumpConductOrEscalate(runId);
  if (escalate) return fail(escalate);

  // Gate 6 (defasado): intervencoes de conteudo que miram node especifico.
  const targetNodeId =
    intervention.type === 'adjust-next-node'
      ? intervention.nodeId
      : intervention.type === 'reply'
        ? intervention.targetNodeId
        : undefined;
  if (targetNodeId) {
    const stale = await assertNotStaleNode(runId, targetNodeId);
    if (stale) return stale;
  }

  return withInFlight(runId, async () => interveneViaRunner(runId, intervention));
}

/**
 * Persistencia da nova definition version do switch-agent (22.7) ligada a CRUD
 * REAL do dominio (a mesma que o IPC usa via `makePersistSwitchedDefinition`).
 * Construida UMA vez (memoizada) e injetada no `runner.switchAgent` via s17Override.
 *
 * IMPORTANTE: construcao LAZY (espelha `buildCreateDeps()`). Uma const top-level
 * dereferenciaria `createDynamicWorkflowDefinition` em tempo de module-eval, o que
 * quebra suites de teste que mockam `../db` sem esse export e carregam este modulo
 * transitivamente. Adiando para o primeiro uso, a referencia so eh resolvida quando
 * o switch-agent roda de fato (db real presente).
 */
let persistSwitchedDefinitionRealMemo: ReturnType<typeof makePersistSwitchedDefinition> | undefined;
function getPersistSwitchedDefinitionReal(): ReturnType<typeof makePersistSwitchedDefinition> {
  if (!persistSwitchedDefinitionRealMemo) {
    persistSwitchedDefinitionRealMemo = makePersistSwitchedDefinition({
      createDefinition: createDynamicWorkflowDefinition,
      updateDefinition: updateDynamicWorkflowDefinition,
    });
  }
  return persistSwitchedDefinitionRealMemo;
}

/**
 * SM-21: `switch-agent` (trocar agente) pelo Maestro/orquestrador. Espelha o
 * `handleSwitchAgentIntervention` do IPC humano, mas com `source: 'orchestrator'` e
 * pelos gates do drive (one-in-flight + anti-runaway + defasado). O ponto que
 * faltava: a superficie do runner (`validateSwitchAgent`) e SINCRONA, entao
 * resolvemos a parte ASYNC (catalogo + preflight 8.7 + ampliacao de permissao
 * efetiva) AQUI, pela logica COMPARTILHADA, e passamos o veredito + a persistencia
 * via s17Override. Sem isto o runner recusava por "validador nao configurado" (a
 * fabrica de deps nunca liga essas duas).
 *
 * Regras herdadas do runner (auditaveis): node concluido NAO troca; agente novo
 * precisa existir no catalogo; preflight 8.7 precisa passar; se a troca AMPLIA a
 * permissao efetiva, exige gate humano (o runner marca o gate e NAO aplica - a
 * decisao volta para o humano). Tudo recuperavel: nada e apagado, so uma nova
 * definition version auditavel nasce.
 *
 * O resolver de agente entra por import DINAMICO (mesma disciplina do runner): os
 * testes das cores mockam `../agent-config-resolver` e nunca tocam o SDK.
 */
export async function dynamicWorkflowSwitchAgentCore(
  runId: string,
  nodeId: string,
  newAgentId: string,
  reason: string,
): Promise<WorkflowControlResult> {
  if (!runId || !nodeId || !newAgentId) {
    return fail('Erro: runId, nodeId e newAgentId sao obrigatorios');
  }
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    return fail('Erro: reason obrigatorio (motivo da troca, para a trilha auditavel)');
  }
  const run = getDynamicWorkflowRun(runId);
  if (!run) return fail(`Erro: run "${runId}" nao encontrado`);
  if (TERMINAL_STATUSES.has(run.status)) {
    return fail(
      `dynamic_workflow switch-agent: o run "${runId}" esta "${run.status}" (encerrado) - nada para trocar. ` +
        'Retome o run (resume) primeiro se quiser continuar.',
    );
  }

  const node = resolveManifestNode(run, nodeId);
  if (!node) {
    return fail(
      `switch-agent: node "${nodeId}" nao existe no manifest do run "${runId}". Reavalie com dynamic_workflow_inspect.`,
    );
  }

  const escalate = bumpConductOrEscalate(runId);
  if (escalate) return fail(escalate);

  return withInFlight(runId, async () => {
    try {
      // Validacao ASYNC pela logica COMPARTILHADA (a mesma do IPC humano). O
      // resolver entra por import dinamico (ABI/teste).
      const { resolveAgentQueryConfig } = await import('../agent-config-resolver');
      const verdict = await resolveSwitchAgentVerdict(node, newAgentId, {
        resolveAgent: resolveAgentQueryConfig,
        loadActiveAgentIds: () => getAllAgents().filter((a) => a.isActive).map((a) => a.id),
      });

      const runner = await ensureWorkflowRunner();
      const res = await runner.switchAgent(runId, nodeId, newAgentId, reason, 'orchestrator', {
        validateSwitchAgent: () => verdict,
        persistSwitchedDefinition: getPersistSwitchedDefinitionReal(),
      });
      if ('error' in res) return fail(`dynamic_workflow switch-agent falhou: ${res.error}`);
      const snapshot = await snapshotOf(runId);
      return done({ runId, nodeId, newAgentId, switched: true, snapshot });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ runId, nodeId, newAgentId, error: msg }, 'dynamic_workflow switch-agent failed');
      return fail(`Erro ao trocar o agente do node "${nodeId}" do run "${runId}": ${msg}`);
    }
  });
}

/**
 * `dynamic_workflow_abort`: aborta o run preservando a branch (13.8). Gates:
 * one-in-flight, anti-runaway. Idempotente: abort de run ja terminal = no-op com
 * aviso (nunca erro).
 */
export async function dynamicWorkflowAbortCore(runId: string): Promise<WorkflowControlResult> {
  if (!runId) return fail('Erro: runId obrigatorio');
  const run = getDynamicWorkflowRun(runId);
  if (!run) return fail(`Erro: run "${runId}" nao encontrado`);

  if (TERMINAL_STATUSES.has(run.status)) {
    return done({
      runId,
      aborted: false,
      alreadyTerminal: true,
      note: `o run ja esta "${run.status}" (encerrado); abort e no-op. A branch dynworkflow/<runId> permanece para autopsia.`,
    });
  }
  const escalate = bumpConductOrEscalate(runId);
  if (escalate) return fail(escalate);

  return withInFlight(runId, async () => {
    try {
      const runner = await ensureWorkflowRunner();
      const res = await runner.abort(runId);
      if ('error' in res) return fail(`dynamic_workflow_abort falhou: ${res.error}`);
      return done({ runId, aborted: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ runId, error: msg }, 'dynamic_workflow_abort failed');
      return fail(`Erro ao abortar o run "${runId}": ${msg}`);
    }
  });
}

/** Entrada da edicao-ao-vivo transacional do Maestro (F4b). */
export interface DynamicWorkflowEditCoordinatorInput {
  runId: string;
  /** JS reescrito do coordenador (subset ESM). Obrigatorio. */
  workflowJsSource: string;
  /** Manifest novo (opcional - JS-only reusa o manifest corrente, contrato 22.3). */
  manifestJson?: string;
  /** Motivo/escopo da edicao (entra na trilha auditavel). */
  reason: string;
  /** Retomar o run automaticamente apos a edicao (default: false; o Maestro decide). */
  resume?: boolean;
}

/**
 * `dynamic_workflow_edit_coordinator` (SPEC sec 4.3 / D-6/D-9): edicao-ao-vivo
 * TRANSACIONAL do coordenador pelo Maestro. NAO e um Write generico: e a unica via
 * de reescrever o JS/topologia ao vivo, e diferente do `request-replan` legado ela
 * RE-APONTA o run (caminho novo).
 *
 * Fluxo (delegado ao runner.editCoordinator, que e quem tem o estado): exige
 * QUIESCENCE (run pausado, nenhum writer em voo, nenhum merge) -> escreve o JS num
 * arquivo TEMPORARIO no runDir -> recompila -> revalida (com a regra writer-sem-
 * schemaRef de F1) -> em sucesso cria a nova revision AUDITAVEL + reaponta o run +
 * invalida o sufixo do journal -> opcionalmente LIBERA o resume (re-roda do ponto de
 * divergencia via journal F2).
 *
 * Gates do core (espelho das outras cores): one-in-flight + anti-runaway. A
 * quiescence em si e cravada no runner (ele conhece o ActiveRunState + attempts em
 * voo). Em falha de compile/validate/quiescence o run NAO e mutado e o erro REAL
 * (motivo) volta ao Maestro.
 */
export async function dynamicWorkflowEditCoordinatorCore(
  input: DynamicWorkflowEditCoordinatorInput,
): Promise<WorkflowControlResult> {
  if (!input || !input.runId) return fail('Erro: runId obrigatorio');
  if (typeof input.workflowJsSource !== 'string' || input.workflowJsSource.length === 0) {
    return fail('Erro: workflowJsSource obrigatorio (o JS reescrito do coordenador)');
  }
  if (typeof input.reason !== 'string' || input.reason.trim().length === 0) {
    return fail('Erro: reason obrigatorio (motivo/escopo da edicao, para a trilha auditavel)');
  }
  const runId = input.runId;
  const run = getDynamicWorkflowRun(runId);
  if (!run) return fail(`Erro: run "${runId}" nao encontrado`);
  if (TERMINAL_STATUSES.has(run.status)) {
    return fail(
      `dynamic_workflow_edit_coordinator: o run "${runId}" esta "${run.status}" (encerrado) - nada para editar.`,
    );
  }

  const escalate = bumpConductOrEscalate(runId);
  if (escalate) return fail(escalate);

  return withInFlight(runId, async () => {
    try {
      const runner = await ensureWorkflowRunner();
      const editRes = await runner.editCoordinator(
        runId,
        {
          workflowJsSource: input.workflowJsSource,
          ...(input.manifestJson ? { manifestJson: input.manifestJson } : {}),
          reason: input.reason,
        },
        'orchestrator',
      );
      if (!editRes.ok) {
        // Falha de compile/validate/quiescence: o run NAO foi mutado; devolve o
        // motivo REAL ao Maestro (nunca uma frase generica).
        return fail(`dynamic_workflow_edit_coordinator: ${editRes.error}`);
      }

      // So apos a edicao valida + reaponte, opcionalmente LIBERA o resume (re-roda
      // do ponto de divergencia via journal). Falha de resume nao desfaz a edicao
      // (a nova revisao ja esta aplicada e auditavel); reportamos no retorno.
      let resumed = false;
      let resumeError: string | undefined;
      if (input.resume) {
        const resumeRes = await runner.resume(runId);
        if ('error' in resumeRes) resumeError = resumeRes.error;
        else resumed = true;
      }

      const snapshot = await snapshotOf(runId);
      return done({
        runId,
        edited: true,
        newDefinitionId: editRes.newDefinitionId,
        revisionId: editRes.revisionId,
        manifestHash: editRes.manifestHash,
        resumed,
        ...(resumeError ? { resumeError } : {}),
        snapshot,
        note: input.resume
          ? 'coordenador editado (nova revisao auditavel) e run re-apontado; resume disparado para re-rodar do ponto de divergencia via journal.'
          : 'coordenador editado (nova revisao auditavel) e run re-apontado. Use dynamic_workflow_intervene { type: "resume" } para re-rodar do ponto de divergencia.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ runId, error: msg }, 'dynamic_workflow_edit_coordinator failed');
      return fail(`Erro ao editar o coordenador do run "${runId}": ${msg}`);
    }
  });
}

// ---------------------------------------------------------------------------
// Helpers internos.
// ---------------------------------------------------------------------------

/**
 * Resolve um gate do manifest da definition do run (11.1) por id, devolvendo o
 * registro completo (mode + kind). Fonte da verdade e o manifest (contrato 22.3),
 * nao o snapshot/label: lemos
 * `getDynamicWorkflowDefinition(run.definitionId).manifestJson.gates[]` e achamos
 * o gate por id. `undefined` se a definition/manifest/gate nao resolverem (o caller
 * trata ausencia de forma conservadora). NUNCA lanca: manifest ilegivel -> undefined.
 */
function resolveGate(
  run: DynamicWorkflowRun,
  gateId: string,
): DynamicWorkflowManifestGate | undefined {
  const def = getDynamicWorkflowDefinition(run.definitionId);
  if (!def) return undefined;
  let manifest: DynamicWorkflowManifest;
  try {
    manifest = JSON.parse(def.manifestJson) as DynamicWorkflowManifest;
  } catch (err) {
    logger.warn(
      { runId: run.id, gateId, error: (err as Error).message },
      'manifest da definition ilegivel ao resolver o gate',
    );
    return undefined;
  }
  const gates = Array.isArray(manifest.gates) ? manifest.gates : [];
  return gates.find((g) => g.id === gateId);
}

/**
 * Resolve um node do manifest da definition do run por id (SM-21, para o switch-
 * agent). Mesma disciplina do `resolveGate`: fonte da verdade e o manifest da
 * definition (contrato 22.3), nunca por aproximacao. `undefined` se a definition/
 * manifest/node nao resolverem (o caller recusa de forma conservadora). NUNCA lanca.
 */
function resolveManifestNode(
  run: DynamicWorkflowRun,
  nodeId: string,
): DynamicWorkflowManifestNode | undefined {
  const def = getDynamicWorkflowDefinition(run.definitionId);
  if (!def) return undefined;
  let manifest: DynamicWorkflowManifest;
  try {
    manifest = JSON.parse(def.manifestJson) as DynamicWorkflowManifest;
  } catch (err) {
    logger.warn(
      { runId: run.id, nodeId, error: (err as Error).message },
      'manifest da definition ilegivel ao resolver o node (switch-agent)',
    );
    return undefined;
  }
  const nodes = Array.isArray(manifest.nodes) ? manifest.nodes : [];
  return nodes.find((n) => n.id === nodeId);
}

/**
 * Gate 6 (descarte de comando defasado): recusa quando o `targetNodeId` referido
 * pelo orquestrador nao e o node corrente do run, devolvendo o snapshot ATUAL para
 * que ele reavalie. Nunca aplica "por aproximacao".
 */
async function assertNotStaleNode(
  runId: string,
  targetNodeId: string,
): Promise<WorkflowControlResult | null> {
  const snapshot = await snapshotOf(runId);
  const current = snapshot?.currentNodeId;
  // Sem node corrente conhecido: nao temos base para declarar defasado - deixa o
  // runner validar (ele recusa intervencao em node concluido, 14.1.1).
  if (!current) return null;
  if (current !== targetNodeId) {
    return fail(
      `comando defasado: a acao mira o node "${targetNodeId}", mas o run "${runId}" esta no node ` +
        `"${current}" agora. Reavalie com o snapshot atual e mire o node correto.`,
    );
  }
  return null;
}

/** Despacha uma intervencao ao runner com `source: 'orchestrator'` + snapshot no retorno. */
async function interveneViaRunner(
  runId: string,
  intervention: DynamicWorkflowIntervention,
): Promise<WorkflowControlResult> {
  try {
    const runner = await ensureWorkflowRunner();
    const res = await runner.intervene(runId, intervention, 'orchestrator');
    if ('error' in res) return fail(`dynamic_workflow_intervene falhou: ${res.error}`);
    const snapshot = await snapshotOf(runId);
    return done({ runId, intervention: intervention.type, applied: true, snapshot });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ runId, type: intervention.type, error: msg }, 'intervene via runner failed');
    return fail(`Erro na intervencao "${intervention.type}" do run "${runId}": ${msg}`);
  }
}

/**
 * SM-37: `dynamic_workflow_reopen` - Reabre um run ABORTADO, tornando-o
 * recuperavel (REGRA MAXIMA). Transiciona `aborted` -> `interrupted` e
 * re-executa do checkpoint (mesma logica do resume). Gates: one-in-flight.
 * NAO aplica anti-runaway (reabrir nao e acao de conducao repetida do loop).
 * Idempotente: se o run ja for resumivel ou estiver running, delega ao runner.
 */
export async function dynamicWorkflowReopenCore(runId: string): Promise<WorkflowControlResult> {
  if (!runId) return fail('Erro: runId obrigatorio');
  const run = getDynamicWorkflowRun(runId);
  if (!run) return fail(`Erro: run "${runId}" nao encontrado`);

  // Somente `aborted` usa este caminho dedicado; outros estados delegam ao
  // resume normal (que ja sabe lidar com interrupted/paused/failed). O core
  // nao recusa `failed` aqui: o runner.resume ja faz essa transicao.
  return withInFlight(runId, async () => {
    try {
      const runner = await ensureWorkflowRunner();
      const res = await runner.reopen(runId);
      if ('error' in res) return fail(`dynamic_workflow_reopen falhou: ${res.error}`);
      const snapshot = await snapshotOf(runId);
      logger.info(
        { runId, from: run.status },
        'dynamic_workflow_reopen: run abortado reaberto como recuperavel (SM-37)',
      );
      return done({ runId, reopened: true, from: run.status, snapshot });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ runId, error: msg }, 'dynamic_workflow_reopen failed');
      return fail(`Erro ao reabrir o run "${runId}": ${msg}`);
    }
  });
}

// ---------------------------------------------------------------------------
// Listagem (READ) - usada por reports/diagnostico; nao e tool, mas o dispatch
// pode expor inspect/list. Mantida fina (mesma fonte da pagina).
// ---------------------------------------------------------------------------

export function dynamicWorkflowListCore(): WorkflowControlResult {
  try {
    const runs = listDynamicWorkflowRuns();
    return done(
      runs.map((r) => ({
        runId: r.id,
        status: r.status,
        currentPhaseId: r.currentPhaseId,
        currentNodeId: r.currentNodeId,
        costUsd: r.totalCostUsd,
        createdBy: r.createdBy,
      })),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ error: msg }, 'dynamic_workflow_list failed');
    return fail(`Erro ao listar workflows: ${msg}`);
  }
}
