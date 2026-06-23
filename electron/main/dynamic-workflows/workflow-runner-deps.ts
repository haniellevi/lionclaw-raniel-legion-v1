/**
 * dynamic-workflows/workflow-runner-deps.ts (SPEC-010 S11/S14, DEFECT-3)
 *
 * FONTE UNICA das deps REAIS do runner singleton (8.8 / R4-F2 / AC-28).
 *
 * Antes deste modulo havia DUAS montagens divergentes das deps do runner:
 *  - `ensureWorkflowRunner()` (workflow-control-core.ts) construia o singleton com
 *    deps REDUZIDAS `{ crud, emitIPC }` - SEM `closerDeps.runAgentTurn`;
 *  - `buildRunnerDeps()` (ipc/dynamic-workflow.ts) construia com deps COMPLETAS,
 *    incluindo o turno real do closer.
 * Como `getWorkflowRunner(deps?)` e first-caller-wins (deps congeladas na
 * construcao, sem setter) e o BOOT (index.ts -> recoverWorkflowRunsOnBoot ->
 * ensureWorkflowRunner) roda ANTES do primeiro `getRunner()` lazy do IPC, o
 * singleton nascia SEM closer toda sessao. Consequencia: o fechamento automatico
 * (delivered -> openCloserSession com walkthrough, R4-F2/AC-28) caia no ramo
 * "closer nao configurado; pulando fechamento automatico" e NUNCA abria a sessao.
 *
 * A correcao e ter UMA fabrica - `createDefaultRunnerDeps()` - que monta crud +
 * emitIPC + `closerDeps.runAgentTurn` REAL, e que TANTO `ensureWorkflowRunner`
 * QUANTO o `getRunner()`/wiring do IPC usam. Assim a ordem boot-vs-IPC nao importa:
 * quem construir o singleton PRIMEIRO ja o constroi com closer.
 *
 * Por que AQUI (e nao no IPC): o seam do turno do closer precisa do `executeAgent`
 * (agent-runtime) + do `PERM_DEFAULT_WITH_GUARD`. Se ele morasse no IPC, o
 * control-core (que o IPC importa) nao poderia importa-lo sem CICLO. Este modulo e
 * NEUTRO: control-core e o IPC importam dele; ele nao importa de nenhum dos dois.
 *
 * ABI / containment do load: o modulo importa `../db` (CRUD) e
 * `../agent-runtime/permission-profiles` (type-only em runtime, sem SDK/ABI)
 * ESTATICAMENTE; o `executeAgent` (que enraiza o SDK pesado) entra por import
 * DINAMICO no PRIMEIRO turno real do closer, fora do load do modulo. Os testes
 * ABI-safe injetam `overrides` (crud fake + closerRunAgentTurn capturavel) e nunca
 * disparam o `executeAgent` real nem instanciam o better-sqlite3.
 *
 * INVARIANTE: ADITIVO. Nao toca pipeline-engine/** nem agent-runtime/** (so
 * IMPORTA do agent-runtime, igual o ipc faz; jamais edita).
 *
 * specRefs: 8.2, 8.8, 10.3, R4-F2; AC-25, AC-28.
 */

import {
  getDynamicWorkflowRun,
  getDynamicWorkflowDefinition,
  listDynamicWorkflowRunsByStatus,
  setDynamicWorkflowRunStatus,
  updateDynamicWorkflowRun,
  upsertDynamicWorkflowNodeRun,
  updateDynamicWorkflowNodeRun,
  listDynamicWorkflowNodeRuns,
  insertDynamicWorkflowEvent,
  listDynamicWorkflowRecentEvents,
  insertDynamicWorkflowGateDecision,
  insertDynamicWorkflowArtifact,
  insertDynamicWorkflowMessage,
  listDynamicWorkflowMessages,
  getDynamicWorkflowRunCostAggregate,
  createDynamicWorkflowNode,
  getDynamicWorkflowNodeByKey,
  updateDynamicWorkflowNodeSprintMeta,
  updateDynamicWorkflowDefinition,
  upsertDynamicWorkflowSprint,
  updateDynamicWorkflowSprint,
  listDynamicWorkflowSprints,
  materializeDynamicWorkflowSprintPlan,
  getDynamicWorkflowPriorMaterialization,
  appendDynamicWorkflowJournalEntry,
  listDynamicWorkflowJournalEntries,
  truncateDynamicWorkflowJournalFrom,
  createDynamicWorkflowDefinition,
  repointDynamicWorkflowRunDefinition,
  getAllAgents,
} from '../db';
import { emitIPC } from '../pipeline-shared/ipc-emitter';
import { createLogger } from '../logger';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import type { AgentQueryConfig } from '../agent-config-resolver';
import type { WorkflowRunnerCrud, WorkflowRunnerDeps } from './workflow-runner';
import { materializeBuilderPackage, type BuilderPackage } from './workflow-builder';
import { runDirFor } from './workflow-create';
import type {
  DynamicWorkflowDefinition,
  DynamicWorkflowDefinitionCreateInput,
} from './types';
import { randomBytes } from 'node:crypto';
import type {
  ComposedToolInput,
  ToolDecision,
  ClaudeCompatBackend,
  ClaudeCompatRunInput,
  WorkflowAdapterDeps,
} from './workflow-agent-adapter';
import {
  runClaudeCompatNode,
  type ClaudeCompatExecDeps,
  type ClaudeCompatExecutorRuntime,
} from './workflow-claude-compat-executor';
import type { CloserAgentTurnRunner } from './workflow-closer';
import type { NarrateFn, WorkflowNarratorDeps } from './workflow-narrator';

const logger = createLogger('dynamic-workflow-runner-deps');

// ---------------------------------------------------------------------------
// CRUD real do runner (S11): liga os acessores da S01. UNICO ponto do dominio
// que entrega a CRUD de db.ts ao motor (o runner em si e ABI-safe; os testes
// injetam fakes). Mapeia 1:1 os nomes da S01. Construido SO quando nao ha
// override de crud (a fabrica abaixo nao avalia isto quando o teste injeta crud).
// ---------------------------------------------------------------------------

export function buildRunnerCrud(): WorkflowRunnerCrud {
  return {
    getRun: getDynamicWorkflowRun,
    getDefinition: getDynamicWorkflowDefinition,
    listRunsByStatus: listDynamicWorkflowRunsByStatus,
    setRunStatus: setDynamicWorkflowRunStatus,
    updateRun: updateDynamicWorkflowRun,
    upsertNodeRun: upsertDynamicWorkflowNodeRun,
    updateNodeRun: updateDynamicWorkflowNodeRun,
    listNodeRuns: listDynamicWorkflowNodeRuns,
    insertEvent: insertDynamicWorkflowEvent,
    recentEvents: listDynamicWorkflowRecentEvents,
    insertGateDecision: insertDynamicWorkflowGateDecision,
    registerArtifact: insertDynamicWorkflowArtifact,
    insertMessage: insertDynamicWorkflowMessage,
    listMessages: listDynamicWorkflowMessages,
    costAggregate: getDynamicWorkflowRunCostAggregate,
    // SPEC-010 redesign sec 5.1 (FIX-F1b): a materializacao agora delega a UM
    // helper combinado TRANSACIONAL (db.ts roda os 4 passos num db.transaction()),
    // em vez das 4 callbacks soltas que rodavam sem atomicidade (falha parcial
    // deixava o DB meio-gravado). O host-api PREFERE esta combinada quando presente.
    materializeSprintPlan: materializeDynamicWorkflowSprintPlan,
    // FIX-F1a: hidrata a idempotencia do resume do DURAVEL (sprints + nodes).
    getPriorMaterialization: getDynamicWorkflowPriorMaterialization,
    // SPEC-010 F2 (sec 3.2/D-8): journal ORDENADO de chamadas de primitiva. O
    // resume reusa enquanto o prefixo bate (output REAL via readNodeCheckpoint);
    // no 1o desvio o sufixo e invalidado (truncate). Append-only por (run, callIndex).
    appendJournalEntry: appendDynamicWorkflowJournalEntry,
    listJournalEntries: listDynamicWorkflowJournalEntries,
    truncateJournalFrom: truncateDynamicWorkflowJournalFrom,
    // As 4 callbacks soltas permanecem expostas como fallback do contrato (host-api
    // so as usa quando a combinada esta ausente, ex: fakes de teste antigos); cada
    // uma reusa o mesmo acessor da S01 que o helper combinado envolve na transacao.
    createNodes: (definitionId, nodes) => {
      for (const node of nodes) {
        // Idempotente no resume: pula o que ja existe por (definitionId, nodeId).
        if (getDynamicWorkflowNodeByKey(definitionId, node.nodeId)) continue;
        createDynamicWorkflowNode({ ...node, definitionId });
      }
    },
    updateDefinition: updateDynamicWorkflowDefinition,
    persistSprints: (sprints) => {
      for (const sprint of sprints) upsertDynamicWorkflowSprint(sprint);
    },
    setNodeSprintMeta: updateDynamicWorkflowNodeSprintMeta,
    // F5b (SPEC 3.4 / D-3): estado de worktree/merge por sprint. updateSprintMerge
    // amarra a worktree (runner) e atualiza merge_status (closer); listSprints
    // re-hidrata as worktrees no resume + alimenta o merge ordenado.
    updateSprintMerge: updateDynamicWorkflowSprint,
    listSprints: listDynamicWorkflowSprints,
  };
}

// ---------------------------------------------------------------------------
// Turno REAL do closer (S14) - movido para ca (era do ipc) para ser NEUTRO.
// ---------------------------------------------------------------------------

/**
 * Adapta o `canUseTool` PROPRIO do closer (git-first, shape
 * `ComposedToolInput`/`ToolDecision` do motor S12) ao `CanUseTool` do Agent SDK
 * (toolName/input/options -> PermissionResult). PURO e exportado para o teste
 * ABI-safe provar que o guard recebido em `input.canUseTool` e EXATAMENTE o que o
 * executor passa adiante (8.2/8.8: o guard git-first do closer e a autorizacao
 * final, nunca bypass). O `options` do SDK (signal/toolUseID/...) nao muda a
 * decisao do closer (a allowlist git e por comando), entao so repassamos
 * toolName/input.
 */
export function closerGuardToSdkCanUseTool(
  guard: (input: ComposedToolInput) => Promise<ToolDecision>,
): CanUseTool {
  return async (toolName, input) => {
    const decision = await guard({ toolName, input });
    return decision.behavior === 'allow'
      ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: decision.message };
  };
}

/**
 * Tools read-only do closer que PODEM ir para o `allowedTools` AUTO-APROVADO do
 * SDK. Subset seguro do seed (`Read`/`Glob`/`Grep`): NUNCA inclui Bash/Write/Edit,
 * que sao guard-gated e DEVEM cair no canUseTool git-first (do contrario o SDK as
 * auto-aprova e o guard - inclusive o deny de `git push` - nunca roda; 8.2/8.8/
 * AC-26).
 *
 * Por que isto NAO tira as guard-gated do closer: no Agent SDK `allowedTools` e SO
 * a lista de AUTO-APROVACAO (sdk.d.ts:713-716 "auto-allowed without prompting... To
 * restrict which tools are available, use the `tools` option instead"). A
 * DISPONIBILIDADE vem da opcao `tools`, que o cloud/zai/minimax executor NAO seta
 * (logo o SDK oferece o preset completo do Claude Code). Bash/Write/Edit seguem
 * disponiveis ao modelo; por ficarem FORA do allowedTools, cada chamada passa pelo
 * `canUseTool` git-first (autorizacao final), em vez de auto-aprovada.
 */
export const CLOSER_AUTO_APPROVED_TOOLS: string[] = ['Read', 'Glob', 'Grep'];

/**
 * Deps injetaveis comuns ao backend do node E ao turno do closer (ambos rodam pelo
 * executor dedicado claude-compat). Producao omite; o teste injeta `runNode` e/ou
 * `resolveConfig`/`execDeps` para capturar a chamada sem arrastar SDK/DB.
 */
export interface RealClaudeCompatBackendDeps {
  /**
   * Resolve a config COMPLETA do agente (model/systemPrompt/effort/thinking) que o
   * builder de options do SDK consome. Default: `resolveAgentQueryConfig` (mesmo que
   * o adapter usou). Injetavel para o teste nao tocar o DB.
   */
  resolveConfig?: (agentId: string) => Promise<AgentQueryConfig>;
  /** Executa o turno claude-compat. Default: `runClaudeCompatNode` (SDK real). */
  runNode?: typeof runClaudeCompatNode;
  /** Deps repassadas ao executor dedicado (teste injeta query/builders fake). */
  execDeps?: ClaudeCompatExecDeps;
  /**
   * Executa o turno pela abstracao de runtime (caminho codex/kimi). Default: import
   * DINAMICO do `executeAgent` (mantem o SDK pesado fora do path de teste). Injetavel
   * para o teste do closer-em-codex nao tocar o executor real.
   */
  executeAgentFn?: (
    req: import('../agent-runtime/types').AgentExecutionRequest,
  ) => Promise<import('../agent-runtime/types').AgentExecutionResult>;
}

/**
 * Turno REAL do agente closer (S14). DOIS caminhos por runtime do agente:
 *
 * (1) CLOUD/ZAI/MINIMAX-TP (guard-capable): liga ao executor dedicado claude-compat
 * (`runClaudeCompatNode`), HONRANDO o `input.canUseTool` git-first do motor (8.8).
 * NAO roteia por `runNodeAgent`/`executeAgent` neste caso:
 *  - `runNodeAgent` enraizaria o seu PROPRIO guard composto (nega todo Bash sem
 *    allowBash) - o oposto do que o closer precisa (commit/merge/rebase);
 *  - `executeAgent({agentId})` auto-aprovaria Bash/Write/Edit do seed (estao no
 *    allowedTools da config), DESLIGANDO o guard git-first (o SDK nunca consulta
 *    canUseTool para tool em allowedTools) - e o furo que o painel-final pegou.
 * Por isso o closer passa `allowedTools: CLOSER_AUTO_APPROVED_TOOLS` (so read-only)
 * ao executor dedicado: Bash/Write/Edit ficam FORA do allowedTools do SDK (ainda
 * DISPONIVEIS ao modelo - a opcao `tools` nao e setada) e caem no `canUseTool`
 * git-first, que e a autorizacao FINAL (8.2/8.8/AC-26). mode 'default', sem bypass.
 *
 * (2) CODEX/KIMI (sandbox-capable): roteia pela abstracao de runtime
 * (`executeAgent` -> codex/kimi executor), a MESMA via dos coders de DEV. O codex/kimi
 * NAO tem canal canUseTool (o git-first guard nao se aplica de qualquer forma); o
 * SANDBOX por-node e a contenção equivalente (8.7). Isso destrava o closer quando o
 * usuario configura runtime codex (ex: gpt-5.5) - antes o caminho (1) forcava cloud
 * mantendo o model OpenAI e o claude saia com "exited with code 1" toda vez.
 *
 * O preflight do papel closer (no motor) garante runtime guard-capable OU
 * sandbox-capable. cwd = `input.cwd` (resolvido por estado pelo motor).
 * Custo/tokens sobem para o motor somar ao run (8.8). Em falha o turno volta
 * `ok: false` com a mensagem; o motor persiste a indisponibilidade.
 *
 * `deps` opcional: producao omite; o teste injeta `runNode`/`resolveConfig` para
 * capturar a chamada sem SDK/DB.
 */
export function makeRealCloserAgentTurn(
  deps?: RealClaudeCompatBackendDeps,
): CloserAgentTurnRunner {
  return async (input) => {
    const sdkGuard = closerGuardToSdkCanUseTool(input.canUseTool);
    try {
      const resolveConfig =
        deps?.resolveConfig ??
        (async (agentId: string) => {
          const { resolveAgentQueryConfig } = await import('../agent-config-resolver');
          return resolveAgentQueryConfig(agentId);
        });
      const runNode = deps?.runNode ?? runClaudeCompatNode;
      const config = await resolveConfig(input.agentId);

      // CODEX/KIMI (sandbox-capable, sem canUseTool): roteia pela abstracao de
      // runtime (executeAgent -> codex/kimi executor), a MESMA via dos coders de DEV
      // (que rodou codex com sucesso). O SANDBOX por-node e a contenção; o git-first
      // guard (canUseTool) NAO se aplica porque o codex/kimi nao o honra de qualquer
      // forma (8.7/preflight ja libera via sandboxPerNode). Crucial: o `model` do
      // config (ex: gpt-5.5) e usado NATIVAMENTE pelo executor codex, sem o mismatch
      // de mandar um model OpenAI pro executor claude (causa do "exited with code 1").
      if (config.runtime === 'codex' || config.runtime === 'kimi') {
        const executeAgentFn =
          deps?.executeAgentFn ??
          (async (req) => {
            const { executeAgent } = await import('../agent-runtime/execute');
            return executeAgent(req);
          });
        const { PERM_BYPASS_NO_GUARD } = await import('../agent-runtime/permission-profiles');
        const result = await executeAgentFn({
          agentId: input.agentId,
          prompt: input.prompt,
          cwd: input.cwd,
          abortController: new AbortController(),
          permission: PERM_BYPASS_NO_GUARD,
        });
        return {
          ok: true,
          output: result.output,
          costUsd: result.metrics.costUsd,
          inputTokens: result.metrics.inputTokens,
          outputTokens: result.metrics.outputTokens,
          cacheReadTokens: result.metrics.cacheReadTokens,
          cacheCreationTokens: result.metrics.cacheCreationTokens,
          model: result.model,
        };
      }

      // CLOUD/ZAI/MINIMAX-TP (guard-capable): executor dedicado claude-compat
      // HONRANDO o canUseTool git-first do motor (8.8). Mapeia ao universo do
      // executor dedicado. Default defensivo: cloud.
      const runtime: ClaudeCompatExecutorRuntime =
        config.runtime === 'zai' || config.runtime === 'minimax-tp'
          ? config.runtime
          : 'cloud';
      const result = await runNode(
        {
          runtime,
          config,
          prompt: input.prompt,
          cwd: input.cwd,
          // SO read-only auto-aprovadas; Bash/Write/Edit caem no guard git-first.
          allowedTools: CLOSER_AUTO_APPROVED_TOOLS,
          mcpServers: [],
          canUseTool: sdkGuard,
          abortSignal: new AbortController().signal,
        },
        deps?.execDeps,
      );
      return {
        ok: true,
        output: result.output,
        costUsd: result.costUsd,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        cacheReadTokens: result.cacheReadTokens,
        cacheCreationTokens: result.cacheCreationTokens,
        model: result.model,
      };
    } catch (err) {
      return {
        ok: false,
        output: '',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  };
}

/** Turno real do closer ligado ao executor dedicado claude-compat (lazy). */
export const realCloserAgentTurn: CloserAgentTurnRunner = makeRealCloserAgentTurn();

// ---------------------------------------------------------------------------
// Backend REAL Claude-compatible do NODE (S11/S08, painel-final): liga o
// `dispatchClaudeCompat` (adapter) ao executor dedicado claude-compat.
// ---------------------------------------------------------------------------

/**
 * Backend de execucao do node Claude-compatible (cloud/zai/minimax-tp).
 *
 * O `defaultClaudeCompatBackend` do adapter (workflow-agent-adapter.ts) so LANCA
 * "backend nao injetado": ele NUNCA roda em producao por design (o load do adapter
 * fica ABI-safe, sem arrastar o SDK). ESTE e o backend REAL que o runner injeta via
 * `adapterDeps.claudeCompat`, fechando o seam que estava cego (todo node cloud caia
 * no throw e virava `failed`/null).
 *
 * Por que pelo executor DEDICADO (`runClaudeCompatNode`) e nao por `executeAgent`:
 * `executeAgent(req)` NAO expoe override de `allowedTools`/MCP (re-resolveria a
 * config do DB e auto-aprovaria Bash/Write/Edit, desligando o guard - risco 16); e
 * editar o agent-runtime para adicionar o override e PROIBIDO (zona protegida). O
 * executor dedicado consome os builders de options EXPORTADOS do agent-runtime
 * (sem edita-los), passando a particao da policy (auto-aprovado SEM guard-gated +
 * MCP filtrado) numa COPIA LOCAL da config - a particao 8.3 fica enforced no SDK.
 *
 * Mapeamento `ClaudeCompatRunInput` -> `runClaudeCompatNode`:
 *  - `allowedTools` (AUTO-APROVADO, ja SEM guard-gated pelo adapter) -> allowedTools
 *    do executor (entra no allowedTools do SDK);
 *  - `mcpServers` (filtrado por policy) -> mcpServers do executor;
 *  - `canUseTool` COMPOSTO (sync) -> adaptado ao `CanUseTool` do SDK (guard-gated
 *    fora do allowedTools caem aqui), mode 'default', SEM bypass (8.2);
 *  - config COMPLETA resolvida por `agentId` (model/systemPrompt/effort/thinking).
 *
 * Falha do executor NAO derruba o adapter: sobe como throw e o
 * `dispatchClaudeCompat` ja roda dentro do try/catch do `runNodeAgent`, que
 * classifica como falha recuperavel (10.4). Aqui so propagamos.
 *
 * `deps` opcional: producao omite; o teste injeta `runNode`/`resolveConfig`.
 */
export function makeRealClaudeCompatBackend(
  deps?: RealClaudeCompatBackendDeps,
): ClaudeCompatBackend {
  return async (input: ClaudeCompatRunInput) => {
    const sdkGuard = composedGuardToSdkCanUseTool(input.canUseTool);
    const resolveConfig =
      deps?.resolveConfig ??
      (async (agentId: string) => {
        const { resolveAgentQueryConfig } = await import('../agent-config-resolver');
        return resolveAgentQueryConfig(agentId);
      });
    const runNode = deps?.runNode ?? runClaudeCompatNode;
    const config = await resolveConfig(input.agentId);
    const result = await runNode(
      {
        runtime: input.runtime as ClaudeCompatExecutorRuntime,
        config,
        prompt: input.prompt,
        cwd: input.cwd,
        // allowedTools = auto-aprovado JA particionado pelo adapter (sem guard-gated);
        // mcpServers = filtrado por policy. A particao 8.3 fica enforced no SDK.
        allowedTools: input.allowedTools,
        mcpServers: input.mcpServers,
        // canUseTool composto da policy como autorizacao final (8.2): NUNCA bypass.
        canUseTool: sdkGuard,
        abortSignal: input.abortSignal,
        // Stream ao vivo do node (UI): repassa o sink que veio do host-api.
        onStreamChunk: input.onStreamChunk,
      },
      deps?.execDeps,
    );
    return {
      output: result.output,
      model: result.model,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      cacheReadTokens: result.cacheReadTokens,
      cacheCreationTokens: result.cacheCreationTokens,
      costUsd: result.costUsd,
      // cloud/zai/minimax: custo via calculateCost local (known). O adapter ainda
      // re-normaliza (S06); manter known evita marcar unknown a toa.
      costStatus: 'known',
      // SM-16: contadores de atividade do node -> node_run.api_requests/tool_uses.
      apiRequests: result.apiRequests,
      toolUses: result.toolUses,
    };
  };
}

/**
 * Adapta o `canUseTool` COMPOSTO do node (SYNC, shape `ComposedToolInput ->
 * ToolDecision` do adapter S08) ao `CanUseTool` ASYNC do Agent SDK. Espelha
 * `closerGuardToSdkCanUseTool` (que adapta o guard ASYNC do closer); o do node e
 * sync, entao so embrulhamos. O `options` do SDK (signal/toolUseID) nao muda a
 * decisao da policy (ela e por tool/path/comando, deterministica).
 */
export function composedGuardToSdkCanUseTool(
  guard: (input: ComposedToolInput) => ToolDecision,
): CanUseTool {
  return async (toolName, input) => {
    const decision = guard({ toolName, input });
    return decision.behavior === 'allow'
      ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: decision.message };
  };
}

/** Backend real do node ligado ao executor dedicado claude-compat (lazy). */
export const realClaudeCompatBackend: ClaudeCompatBackend = makeRealClaudeCompatBackend();

/**
 * Deps do adapter (S08) com o backend Claude-compatible REAL injetado. Esta e a
 * peca que faltava: sem ela `createDefaultRunnerDeps` montava o runner SEM
 * `adapterDeps`, o host-api caia em `deps.adapterDeps ?? {}` = {} e todo node
 * cloud/zai/minimax batia no `defaultClaudeCompatBackend` que LANCA. Agora o node
 * chega ao executor dedicado claude-compat (SDK real, particao da policy enforced).
 *
 * NOTA local/external: o `localModelRound` real depende do ollama-client/
 * external-http e nao e fornecido aqui; a familia local-family permanece sem
 * backend ate ter o round do modelo do runner (fora do escopo deste fix - o
 * template canonico e 100% claude-compatible). Quando um node local rodar sem o
 * round, o adapter ja lanca um erro CLARO ("localModelRound nao fornecido") que o
 * runner classifica como `logic` - nao um silencio.
 */
export function buildRealAdapterDeps(): WorkflowAdapterDeps {
  return {
    claudeCompat: realClaudeCompatBackend,
  };
}

// ---------------------------------------------------------------------------
// F4b: edicao-ao-vivo TRANSACIONAL do Maestro - deps REAIS (materializa pacote
// editado + cria nova definition version + reaponta o run). Vivem AQUI porque
// dependem de fs + db.ts; o runner permanece ABI-safe (recebe por injecao).
// ---------------------------------------------------------------------------

/**
 * F4b passo 2 (SPEC sec 4.3): materializa o pacote EDITADO num run dir NOVO
 * (`<project>/.lionclaw/workflows/<revisionId>/`), gravando workflow.js + manifest
 * via `materializeBuilderPackage` (mesmo escritor confinado-ao-runDir do builder).
 * Caminho NOVO: o pacote ATIVO nunca e tocado (o arquivo temporario da edicao vive
 * sob este run dir de revisao, dentro do projeto). builderModel/cost = 'edit'/0
 * (nao houve turno de builder). Devolve paths + manifestHash da nova revisao.
 */
export function materializeEditedPackageReal(input: {
  projectPath: string;
  revisionId: string;
  workflowJsSource: string;
  manifestJson: string;
}): {
  workflowJsPath: string;
  manifestPath: string;
  manifestJson: string;
  manifestHash: string;
  schemaPaths: string[];
} {
  const revisionRunDir = runDirFor(input.projectPath, input.revisionId);
  let manifestObj: unknown;
  try {
    manifestObj = JSON.parse(input.manifestJson);
  } catch (e) {
    throw new Error(`manifest editado invalido (JSON): ${e instanceof Error ? e.message : String(e)}`);
  }
  const pkg: BuilderPackage = {
    workflowJs: input.workflowJsSource,
    manifest: manifestObj,
  };
  const out = materializeBuilderPackage(revisionRunDir, pkg, 'edit', 0);
  return {
    workflowJsPath: out.workflowJsPath,
    manifestPath: out.manifestPath,
    manifestJson: out.manifestJson,
    manifestHash: out.manifestHash,
    schemaPaths: out.schemaPaths,
  };
}

/**
 * F4b passo 5 (SPEC sec 4.3): cria a NOVA definition version AUDITAVEL da edicao
 * (cadeia parent/supersedes 22.7, mesma semantica do replan/switch-agent), apontando
 * para o pacote ja materializado (workflow.js/manifest/hash NOVOS da revisao). A
 * anterior recebe `supersedes = nova`. Devolve o id da nova.
 */
export function createEditedDefinitionReal(input: {
  prevDefinition: DynamicWorkflowDefinition;
  revisionId: string;
  workflowJsPath: string;
  manifestPath: string;
  manifestJson: string;
  manifestHash: string;
}): { newDefinitionId: string } {
  const prev = input.prevDefinition;
  const newDefinitionId = `dwfd_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
  const newDefInput: DynamicWorkflowDefinitionCreateInput = {
    id: newDefinitionId,
    name: prev.name,
    definitionVersion: prev.definitionVersion + 1,
    // Cadeia de auditoria (22.7): a nova aponta para a anterior como pai.
    parentDefinitionId: prev.id,
    supersedesDefinitionId: null,
    sourceType: prev.sourceType,
    projectPath: prev.projectPath,
    specPath: prev.specPath,
    specSha256: prev.specSha256,
    // Pacote NOVO da revisao editada (caminho novo).
    workflowJsPath: input.workflowJsPath,
    manifestPath: input.manifestPath,
    manifestJson: input.manifestJson,
    manifestHash: input.manifestHash,
    contextBundlePath: prev.contextBundlePath,
    builderAgentId: prev.builderAgentId,
    builderModel: prev.builderModel,
    status: 'validated',
  };
  createDynamicWorkflowDefinition(newDefInput);
  // A anterior recebe supersedes = nova (22.7): sem isso a edicao some da cadeia.
  updateDynamicWorkflowDefinition(prev.id, { supersedesDefinitionId: newDefinitionId });
  return { newDefinitionId };
}

// ---------------------------------------------------------------------------
// Voz do Maestro no cockpit (F4a): liga o `narrate` real ao executor DEDICADO
// (lean) do Maestro, NAO ao injetor global do `executeAgent`.
// ---------------------------------------------------------------------------

/**
 * `NarrateFn` REAL do cockpit: a narracao PROATIVA/SELETIVA de marcos e a "voz do
 * Maestro" que o usuario ve (SPEC sec 4.2: o Maestro narra marcos e substitui o
 * narrator one-way). Por isso ela roda pelo CAMINHO DEDICADO `executeMaestro`
 * (`workflow-maestro-executor.ts`), o unico que GARANTE a leanness do Maestro
 * (sec 4.1, D-11), e NAO mais pelo `executeAgent({ dynamic-workflow-narrator })`.
 *
 * Por que `executeMaestro` (e nao `executeAgent`): o `executeAgent` SEMPRE re-resolve
 * a config pelo INJETOR GLOBAL (`resolveAgentQueryConfig`: prefixa RULES.md, auto-injeta
 * Knowledge-Base quando `kb_enabled` + docs, auto-injeta Skills MCP). Esse e exatamente
 * o caminho que a sec 4.1 diz que o Maestro NAO pode atravessar. O `executeMaestro`
 * monta um config MINIMO direto do seed `dynamic-workflow-maestro` (systemPrompt SO do
 * seed, sem RULES.md global, sem KB, sem skills, MCP so do dominio) e despacha direto
 * para o executor do runtime do seed. `intent: 'control'` mantem o modelo sonnet (a
 * narracao e conducao/leitura; a promocao para opus e so para a edicao do coordinator).
 *
 * cwd: o run dir do projeto confina o Read/Glob/Grep do Maestro (tools do seed). Quando
 * o run nao resolve (boot/corrida), cai em `process.cwd()` como base inofensiva: a
 * narracao e auto-contida no digest e nao depende de ler arquivos. Resolver o run dir
 * usa a CRUD de db.ts ja IMPORTADA estaticamente neste modulo (`getDynamicWorkflowRun`/
 * `getDynamicWorkflowDefinition`); nada novo enraiza o SDK no load.
 *
 * Consumo por IMPORT do executor dedicado do dominio (zona protegida intacta: nenhum
 * arquivo de agent-runtime/resolver/permission-guard e editado). Import DINAMICO do
 * `executeMaestro` so para manter o load do modulo leve (ABI-safe: testes injetam um
 * fake de `narrate` e nunca disparam isto).
 *
 * Falha: propaga o throw; o `WorkflowNarrator.narrateMark` ja embrulha em try/catch
 * e engole (best-effort), de modo que uma narracao quebrada nunca toca o run.
 */
export const realNarrateFn: NarrateFn = async ({ runId, prompt, abortSignal }) => {
  const { executeMaestro } = await import('./workflow-maestro-executor');
  const abortController = new AbortController();
  // SM-30 (leak de listener): o `abortSignal` aqui e o signal LONGEVO do run (vive
  // o run inteiro). Cada marco chama esta narracao e antes ligava um listener de
  // 'abort' nesse signal com `{ once: true }` - mas `once` so REMOVE o listener se o
  // abort DISPARAR. Em conclusao normal (o caso comum: o run nao aborta) o listener
  // NUNCA era removido: vazava 1 por marco e, apos ~10, o Node cuspia
  // "MaxListenersExceededWarning: 11 abort listeners" e a narracao (best-effort)
  // degradava em silencio (parava de aparecer). A correcao: ponte com handler NOMEADO
  // que e SEMPRE removido no finally, mesmo sem abort. Assim a narracao nunca soma
  // listeners no signal longevo e segue funcionando o run inteiro.
  const bridgeAbort = (): void => abortController.abort();
  if (abortSignal.aborted) abortController.abort();
  else abortSignal.addEventListener('abort', bridgeAbort);
  // cwd = run dir do projeto (confina Read/Glob/Grep do Maestro). Fallback inofensivo
  // quando o run/definition ainda nao resolvem; a narracao nao depende de ler arquivos.
  const cwd = resolveRunCwd(runId) ?? process.cwd();
  try {
    const result = await executeMaestro({
      prompt,
      cwd,
      intent: 'control',
      abortController,
    });
    logger.debug({ runId, len: result.output.length }, 'voz do Maestro (narracao) gerada');
    return { text: result.output };
  } finally {
    // SEMPRE remove a ponte do signal longevo (sucesso, vazio ou erro): zero leak por
    // marco. removeEventListener e idempotente se o abort ja tiver disparado/removido.
    abortSignal.removeEventListener('abort', bridgeAbort);
  }
};

/**
 * Resolve o cwd da execucao do Maestro (run dir do projeto) a partir do `runId`:
 * `run -> definition.projectPath -> runDirFor(projectPath, runId)`. Prefere o
 * `worktreePath` do run quando ja existe (run rodando num worktree dedicado). Devolve
 * `undefined` quando o run/definition nao resolvem (deixa o chamador cair no fallback).
 */
function resolveRunCwd(runId: string): string | undefined {
  try {
    const run = getDynamicWorkflowRun(runId);
    if (!run) return undefined;
    if (run.worktreePath) return run.worktreePath;
    const definition = getDynamicWorkflowDefinition(run.definitionId);
    if (!definition?.projectPath) return undefined;
    return runDirFor(definition.projectPath, runId);
  } catch {
    return undefined;
  }
}

/**
 * Monta as `WorkflowNarratorDeps` REAIS: liga `narrate` ao `realNarrateFn` (voz do
 * Maestro pelo executor dedicado lean, F4a) e o broadcast ao `emitIPC` real do
 * dominio. Producao chama sem argumentos; o teste injeta `narrate`/`emit`/`now`
 * fakes (ou omite as deps para desligar o narrador).
 */
export interface DefaultNarratorDepsOverrides {
  narrate?: NarrateFn;
  emit?: (channel: string, payload: unknown) => void;
  now?: () => number;
  /**
   * SM-32: override do insertMessage para testes ABI-safe (injeta capturador sem
   * instanciar better-sqlite3). Producao omite e recebe `insertDynamicWorkflowMessage`
   * real importado estaticamente neste modulo (ja disponivel via import de `../db`).
   * Passar `null` EXPLICITAMENTE desliga a persistencia (raro; so em testes que
   * verificam o caminho SEM DB).
   */
  insertMessage?: WorkflowNarratorDeps['insertMessage'] | null;
}

export function createDefaultNarratorDeps(
  overrides?: DefaultNarratorDepsOverrides,
): WorkflowNarratorDeps {
  const deps: WorkflowNarratorDeps = {
    narrate: overrides?.narrate ?? realNarrateFn,
    emit: overrides?.emit ?? emitIPC,
  };
  if (overrides?.now) deps.now = overrides.now;
  // SM-32 (a): persiste narracoes no DB. Se o override for null (desliga),
  // nao atribui (undefined = sem persist). Se o override for uma funcao, usa.
  // Se omitido, usa o insertDynamicWorkflowMessage real (ja importado estaticamente).
  if (overrides && 'insertMessage' in overrides) {
    if (typeof overrides.insertMessage === 'function') {
      deps.insertMessage = overrides.insertMessage;
    }
    // null explicito: nao persiste (insertMessage fica undefined).
  } else {
    deps.insertMessage = insertDynamicWorkflowMessage;
  }
  return deps;
}

// ---------------------------------------------------------------------------
// Fabrica UNICA das deps do runner (DEFECT-3).
// ---------------------------------------------------------------------------

/**
 * Overrides para o teste ABI-safe: injeta crud fake (evita avaliar
 * `buildRunnerCrud()`, que fecha sobre db.ts) e um turno de closer capturavel
 * (evita o `executeAgent` real). Producao NAO passa overrides.
 */
export interface DefaultRunnerDepsOverrides {
  crud?: WorkflowRunnerCrud;
  emitIPC?: (channel: string, payload: unknown) => void;
  closerRunAgentTurn?: CloserAgentTurnRunner;
  /**
   * Deps do adapter (S08) injetaveis: o teste passa um `claudeCompat` fake para
   * capturar o request SEM arrastar o `executeAgent` real/SDK. Producao omite e
   * recebe `buildRealAdapterDeps()` (backend real, import dinamico no 1o node).
   */
  adapterDeps?: WorkflowAdapterDeps;
  /**
   * Deps do narrador IA do cockpit injetaveis. Producao omite e recebe
   * `createDefaultNarratorDeps()` (voz do Maestro real via `executeMaestro`, o
   * executor dedicado lean - F4a/D-11). O teste injeta um `narrate`/`emit` fake
   * para capturar a narracao SEM SDK, ou passa `narratorDeps: undefined`
   * explicitamente NAO desliga (use o override do runner direto para isso); aqui o
   * default LIGA o narrador real.
   */
  narratorDeps?: WorkflowNarratorDeps;
  /**
   * SPEC-010 redesign sec 5.1 (FASE 4a-C2): catalogo de agentes ATIVOS injetavel.
   * Producao omite e recebe o default real (`getAllAgents` filtrando isActive); o
   * teste ABI-safe injeta um conjunto fixo para nao tocar db.ts.
   */
  loadActiveAgentIds?: () => string[];
  /**
   * F4b: deps da edicao-ao-vivo transacional injetaveis. Producao omite e recebe os
   * defaults reais (materializeEditedPackageReal/createEditedDefinitionReal/
   * repointDynamicWorkflowRunDefinition); o teste ABI-safe injeta capturadores para
   * provar o fluxo SEM tocar disco/db.ts.
   */
  materializeEditedPackage?: WorkflowRunnerDeps['materializeEditedPackage'];
  createEditedDefinition?: WorkflowRunnerDeps['createEditedDefinition'];
  repointRunDefinition?: WorkflowRunnerDeps['repointRunDefinition'];
}

/**
 * Monta as deps REAIS e COMPLETAS do runner singleton (DEFECT-3): crud (S01) +
 * emitIPC + `closerDeps.runAgentTurn` REAL. ESTE e o unico lugar que liga o turno
 * do closer ao runner, e e usado por AMBOS os caminhos de construcao
 * (`ensureWorkflowRunner` no boot/chat E `getRunner()` no IPC/UI), de modo que o
 * singleton SEMPRE nasce com closer independentemente de quem o construa primeiro.
 *
 * Sem isto, o gatilho automatico R4-F2/AC-28 (delivered -> openCloserSession com o
 * walkthrough) caia no ramo "closer nao configurado" quando o boot construia o
 * singleton antes do IPC.
 *
 * `overrides` so existe para o teste (crud fake + closer capturavel); producao
 * chama sem argumentos.
 */
export function createDefaultRunnerDeps(
  overrides?: DefaultRunnerDepsOverrides,
): WorkflowRunnerDeps {
  return {
    // crud injetada (teste) ou a real da S01. Avaliamos `buildRunnerCrud()` SO
    // quando nao ha override, para o teste ABI-safe nunca tocar db.ts.
    crud: overrides?.crud ?? buildRunnerCrud(),
    emitIPC: overrides?.emitIPC ?? emitIPC,
    // adapterDeps liga o backend REAL Claude-compatible do node (painel-final): o
    // runner repassa para a host-api (runner:564), que passa ao `runNodeAgent`
    // (host-api:715). Sem isto, todo node cloud/zai/minimax caia no
    // `defaultClaudeCompatBackend` que LANCA -> node `failed`/null -> o template
    // inteiro rodava sem nenhum trabalho real de agente. Producao recebe
    // `buildRealAdapterDeps()`; o teste injeta um fake para nao arrastar o SDK.
    adapterDeps: overrides?.adapterDeps ?? buildRealAdapterDeps(),
    // Voz do Maestro no cockpit (best-effort). LIGADA por default em producao
    // (narrate real via executeMaestro, o executor dedicado lean, + broadcast no
    // canal unico). O teste injeta um fake. NUNCA pode derrubar o run (o
    // WorkflowNarrator e try/catch total).
    narratorDeps: overrides?.narratorDeps ?? createDefaultNarratorDeps(),
    // SPEC-010 redesign sec 5.1 (FASE 4a-C2): catalogo de agentes ATIVOS para a
    // materializacao revalidar os agentIds dos nodes de DEV (risco 10). Mesma
    // fonte do IPC/control-core (getAllAgents filtrando isActive). O runner nao
    // importa db.ts (containment/ABI), por isso vem por injecao aqui.
    loadActiveAgentIds:
      overrides?.loadActiveAgentIds ??
      (() => getAllAgents().filter((a) => a.isActive).map((a) => a.id)),
    // F4b (edicao-ao-vivo transacional do Maestro): liga a materializacao do pacote
    // editado (fs + builder), a criacao da nova definition version (db.ts, cadeia
    // 22.7) e o RE-APONTE do run (db.ts; definition_id e imutavel pelo patch comum).
    // Sem estas tres, `editCoordinator` recusa por seguranca (host nao montado). O
    // teste ABI-safe injeta fakes capturaveis para nao tocar disco/db.ts.
    materializeEditedPackage:
      overrides?.materializeEditedPackage ?? materializeEditedPackageReal,
    createEditedDefinition:
      overrides?.createEditedDefinition ?? createEditedDefinitionReal,
    repointRunDefinition:
      overrides?.repointRunDefinition ?? repointDynamicWorkflowRunDefinition,
    // sandboxFactory/git usam os defaults reais (utilityProcess.fork / runGit).
    // closerDeps liga o turno REAL do closer (S14): o gatilho automatico R4-F2/
    // AC-28 (delivered -> openCloserSession com o walkthrough) chama runAgentTurn
    // por baixo; sem isto o runner so logava "closer nao configurado" e seguia.
    closerDeps: {
      runAgentTurn: overrides?.closerRunAgentTurn ?? realCloserAgentTurn,
      // 8.8: audit por comando git do closer SEMPRE registrado (mesmo no caminho
      // AUTO delivered->openCloserSession). `confirmGitWrite` fica ausente aqui
      // (sem humano presente no gatilho auto = fail-closed deny, a semantica da
      // spec); o caminho INTERATIVO (IPC buildCloserDeps) e quem liga o
      // confirmador visivel. push permanece negado estruturalmente.
      auditGit: (event) => {
        try {
          insertDynamicWorkflowEvent({
            runId: event.runId,
            type: `closer-git-${event.decision}`,
            payloadJson: JSON.stringify(event),
          });
        } catch (err) {
          logger.warn({ err, runId: event.runId }, 'closer auditGit (auto) falhou (ignorado)');
        }
      },
    },
  };
}
