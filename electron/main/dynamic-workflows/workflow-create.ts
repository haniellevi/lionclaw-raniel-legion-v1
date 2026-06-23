/**
 * dynamic-workflows/workflow-create.ts
 *
 * Servico UNICO de criacao (SPEC-010, secao 14.2). Chat e menu CONVERGEM aqui,
 * espelhando a licao de `createPipelineProject` (zero duplicacao de logica entre
 * IPC e tool do orquestrador).
 *
 * Sequencia (14.2): resolve projectPath/SPEC -> monta/atualiza ContextBundle (5)
 * -> roda o builder (6) OU carrega workflowPath existente (4.2) -> valida o
 * pacote (15) -> cria definition + run (CRUD da S01) -> opcionalmente inicia.
 * O start REAL e da S11; aqui, quando pedido, marca pending-start e o IPC
 * `generate-and-start` devolve runId em `created` (o start fica
 * `{ error: 'not-implemented' }` ate la, no proprio start).
 *
 * Persistencia do grafo (R3-F2): ao gravar os nodes da definition, popula
 * `produces_json`/`consumes_json` de `node.produces`/`node.consumes` (campos
 * OBRIGATORIOS do manifest 6.3), `gate_config_json` da config do gate do node
 * `type: 'gate'`, `retry_policy_json` com a politica do node OU os defaults da
 * plataforma (10.4), e `risk_level` quando fornecido (metadata opcional/nullable).
 * NUNCA deixa essas colunas no DEFAULT '[]'/'{}' quando o manifest traz valor
 * (12.1; chaves de auditoria do grafo 12.3).
 *
 * Vinculo chat-bound (R4-F1): aceita `chatSessionId?` e o persiste em
 * `chat_session_id` do run (12.1; AC-13) quando a criacao vem do chat. Criacao
 * via menu/UI deixa null. A S09 e a UNICA dona dessa ESCRITA (a S16 so LE).
 *
 * ABI-safe: NAO importa db.ts. Toda a CRUD entra por injecao (`CreateWorkflowDeps`);
 * o IPC handler pluga os acessores reais da S01. O builder/bundle/validator sao
 * modulos puros da propria S09 (compiler da S03 por baixo do validator).
 */

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { createLogger } from '../logger';
import type { DynamicWorkflowStreamChunk } from '../../../src/types/dynamic-workflow';
import type {
  DynamicWorkflowAgentSummary,
  DynamicWorkflowContextBundle,
  DynamicWorkflowCreateFromSpecInput,
  DynamicWorkflowCreateFromWorkflowInput,
  DynamicWorkflowDefinition,
  DynamicWorkflowDefinitionCreateInput,
  DynamicWorkflowManifest,
  DynamicWorkflowManifestNode,
  DynamicWorkflowNode,
  DynamicWorkflowNodeCreateInput,
  DynamicWorkflowRetryPolicy,
  DynamicWorkflowRun,
  DynamicWorkflowRunCreateInput,
  DynamicWorkflowValidationReport,
} from './types';
import {
  buildContextBundle,
  type ContextBundleDeps,
  type ContextBundleGitInfo,
  type ContextBundleRepoGraphInfo,
} from './workflow-context-bundle';
import {
  runBuilder,
  materializeBuilderPackage,
  type WorkflowBuilderDeps,
  type RunBuilderResult,
} from './workflow-builder';
import { validateWorkflowPackage } from './workflow-validator';
import { extractWorkflowMeta } from './workflow-js-compiler';

const logger = createLogger('dynamic-workflow-create');

/** Subpasta canonica de cada run dentro do projeto (3.2). */
export const WORKFLOWS_SUBDIR = join('.lionclaw', 'workflows');

/**
 * Defaults de retry da plataforma (10.4), usados quando o node do manifest nao
 * traz `retryPolicy`. NUNCA gravado como '{}' nesse caso (R3-F2 amplia: a coluna
 * recebe a politica efetiva, nao o vazio).
 */
export const DEFAULT_RETRY_POLICY: DynamicWorkflowRetryPolicy = {
  maxAutoRetries: 3,
  backoff: 'exponential-jitter',
  retryOn: ['provider-limit', 'provider-error', 'timeout'],
  blockOn: ['provider-auth'],
  escalateAfterRetries: true,
};

/**
 * Acessores de CRUD injetados (da S01). Nenhum import direto de db.ts aqui
 * (armadilha ABI dos testes). O IPC handler pluga os reais.
 */
export interface CreateWorkflowDeps {
  createDefinition: (
    input: DynamicWorkflowDefinitionCreateInput,
  ) => DynamicWorkflowDefinition;
  createRun: (input: DynamicWorkflowRunCreateInput) => DynamicWorkflowRun;
  createNode: (input: DynamicWorkflowNodeCreateInput) => DynamicWorkflowNode;
  /** Snapshot do catalogo de agentes (2.7/5): id/name/runtime/model/skills/mcp. */
  loadAgentCatalog: () => DynamicWorkflowAgentSummary[];
  /** Info de git do projeto p/ o bundle (commit/worktreeHash). Default: null. */
  probeGit?: (projectPath: string) => ContextBundleGitInfo;
  /** Info de repo graph reusavel p/ o bundle (2.7). Default: null. */
  loadRepoGraph?: (projectPath: string) => ContextBundleRepoGraphInfo;
  /** Builder injetavel (default: o real, executeAgent direto). Testes mockam. */
  runBuilderFn?: typeof runBuilder;
  /**
   * Broadcast da atividade ao vivo do builder (chunks kind 'builder' no canal
   * `dynamic-workflow:stream`). O IPC handler injeta; ausente = silencioso.
   */
  emitBuilderChunk?: (chunk: DynamicWorkflowStreamChunk) => void;
  /** Le arquivo de texto (default fs.readFileSync). Testes injetam tmpdir. */
  readTextFile?: (path: string) => string;
  /** True se path existe (default fs.existsSync). */
  pathExists?: (path: string) => boolean;
  /** Gera o runId (default: YYYYMMDD_HHmmss-<hex6>). Injetavel p/ determinismo. */
  generateRunId?: () => string;
  /** Gera ids de definition/node. Default: prefixo + hex. */
  generateId?: (prefix: string) => string;
  /** Relogio ISO (default new Date().toISOString()). */
  now?: () => string;
}

/** Origem da criacao (define createdBy do bundle/run). */
export type WorkflowCreateOrigin = 'orchestrator' | 'menu' | 'manual';

/** Entrada normalizada do create (uniao das duas formas de IPC + workflowPath). */
export interface CreateWorkflowInput {
  projectPath: string;
  specPath?: string;
  specText?: string;
  /** Pacote workflow.js JA existente (4.2 passo 4); pula o builder. */
  workflowPath?: string;
  name?: string;
  defaultGateMode?: string;
  builderAgentId?: string;
  /** Vinculo chat-bound (R4-F1); null/undefined quando criado pelo menu/UI. */
  chatSessionId?: string;
  origin: WorkflowCreateOrigin;
  /**
   * Marca a definition/run para start posterior (generate-and-start). O start
   * real e da S11; aqui so registra a intencao em input_json.pendingStart.
   */
  pendingStart?: boolean;
}

export interface CreateWorkflowSuccess {
  ok: true;
  runId: string;
  definitionId: string;
  /** Relatorio da validacao do pacote (15). */
  report: DynamicWorkflowValidationReport;
  /** Run dir absoluto (`<project>/.lionclaw/workflows/<runId>/`). */
  runDir: string;
  /**
   * True quando o pacote veio do template semeado (builder caiu no fallback).
   * Propagado a UI para avisar que o pacote nao e o gerado pelo builder.
   */
  fallback?: boolean;
  fallbackReason?: string;
}

export interface CreateWorkflowFailure {
  ok: false;
  error: string;
  /** Quando a falha foi de validacao do pacote (15), o relatorio acompanha. */
  report?: DynamicWorkflowValidationReport;
}

export type CreateWorkflowResult =
  | CreateWorkflowSuccess
  | CreateWorkflowFailure;

// ---------------------------------------------------------------------------
// Helpers de id / leitura
// ---------------------------------------------------------------------------

function defaultNow(): string {
  return new Date().toISOString();
}

function defaultGenerateId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

/** runId no formato do projeto: `YYYYMMDD_HHmmss-<hex6>` (precedente arch-review). */
function defaultGenerateRunId(): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

function defaultReadTextFile(path: string): string {
  return readFileSync(path, 'utf8');
}

/** Run dir absoluto de um run (3.2). */
export function runDirFor(projectPath: string, runId: string): string {
  return join(projectPath, WORKFLOWS_SUBDIR, runId);
}

// ---------------------------------------------------------------------------
// Mapeamento manifest -> node create input (R3-F2: nenhuma coluna orfa)
// ---------------------------------------------------------------------------

/**
 * Constroi o `DynamicWorkflowNodeCreateInput` a partir do node do manifest,
 * populando TODAS as colunas de 12.1. produces/consumes vem direto do manifest
 * (OBRIGATORIOS, 6.3); gateConfig do node de gate; retryPolicy do node OU os
 * defaults da plataforma (10.4); riskLevel quando fornecido.
 */
export function manifestNodeToCreateInput(
  node: DynamicWorkflowManifestNode,
  definitionId: string,
  nodeRowId: string,
): DynamicWorkflowNodeCreateInput {
  // gateConfig: a config do gate vive no node `type: 'gate'`. Aceita as formas
  // `node.gateConfig` (objeto) ou `node.checks`/`node.gate` quando o builder
  // emitir inline; cai para {} so quando o node NAO e gate.
  const extra = node as DynamicWorkflowManifestNode & {
    gateConfig?: Record<string, unknown>;
    checks?: unknown;
    gate?: Record<string, unknown>;
    retryPolicy?: DynamicWorkflowRetryPolicy | Record<string, unknown>;
    riskLevel?: string | null;
    dependencies?: string[];
  };

  let gateConfig: Record<string, unknown> = {};
  if (node.type === 'gate') {
    if (extra.gateConfig && typeof extra.gateConfig === 'object') {
      gateConfig = extra.gateConfig;
    } else if (extra.gate && typeof extra.gate === 'object') {
      gateConfig = extra.gate;
    } else if (extra.checks !== undefined) {
      gateConfig = { checks: extra.checks };
    }
  }

  // retryPolicy: do node, senao os defaults da plataforma (10.4). Writers e
  // agents se beneficiam dos defaults; gates/artifacts/checkpoints tambem
  // recebem a politica (a coluna nunca fica '{}').
  const retryPolicy: DynamicWorkflowRetryPolicy | Record<string, unknown> =
    extra.retryPolicy && typeof extra.retryPolicy === 'object'
      ? extra.retryPolicy
      : DEFAULT_RETRY_POLICY;

  return {
    id: nodeRowId,
    definitionId,
    nodeId: node.id,
    phaseId: node.phaseId,
    type: node.type,
    agentId: node.agentId ?? null,
    label: node.label ?? null,
    access: node.access ?? null,
    readSet: node.readSet ?? [],
    writeSet: node.writeSet ?? [],
    isolation: node.isolation ?? null,
    allowedTools: node.allowedTools ?? [],
    allowedMcp: {
      servers: node.allowedMcpServers ?? [],
      tools: node.allowedMcpTools ?? [],
    },
    timeoutMs: node.timeoutMs ?? null,
    costCeilingUsd: node.costCeilingUsd ?? null,
    dependencies: extra.dependencies ?? [],
    retryPolicy,
    gateConfig,
    riskLevel: extra.riskLevel ?? null,
    schemaRef: node.schemaRef ?? null,
    // OBRIGATORIOS no manifest (6.3): nunca '[]' por omissao quando ha valor.
    produces: node.produces ?? [],
    consumes: node.consumes ?? [],
  };
}

// ---------------------------------------------------------------------------
// Servico
// ---------------------------------------------------------------------------

function fail(error: string, report?: DynamicWorkflowValidationReport): CreateWorkflowFailure {
  return { ok: false, error, ...(report ? { report } : {}) };
}

/**
 * Servico unico de criacao (14.2). Resolve SPEC -> bundle -> builder/loadExisting
 * -> valida -> cria definition + run + nodes. Nunca inicia o run (start = S11);
 * quando `pendingStart`, marca a intencao em input_json.
 */
export async function createWorkflow(
  input: CreateWorkflowInput,
  deps: CreateWorkflowDeps,
): Promise<CreateWorkflowResult> {
  const now = deps.now ?? defaultNow;
  const generateId = deps.generateId ?? defaultGenerateId;
  const generateRunId = deps.generateRunId ?? defaultGenerateRunId;
  const readTextFile = deps.readTextFile ?? defaultReadTextFile;
  const pathExists = deps.pathExists ?? ((p: string) => existsSync(p));

  if (!isAbsolute(input.projectPath)) {
    return fail(`projectPath deve ser absoluto: ${input.projectPath}`);
  }

  // SPEC obrigatoria (5): texto colado tem precedencia; senao le specPath.
  let specText: string;
  if (typeof input.specText === 'string' && input.specText.length > 0) {
    specText = input.specText;
  } else if (typeof input.specPath === 'string' && input.specPath.length > 0) {
    if (!pathExists(input.specPath)) {
      return fail(`specPath nao existe: ${input.specPath}`);
    }
    try {
      specText = readTextFile(input.specPath);
    } catch (err) {
      return fail(`falha ao ler specPath: ${(err as Error).message}`);
    }
  } else {
    return fail('SPEC obrigatoria: forneca specText ou specPath');
  }

  const runId = generateRunId();
  const runDir = runDirFor(input.projectPath, runId);

  // 1. Context bundle (5). Monta o snapshot do catalogo, git e SPEC.
  let bundle: DynamicWorkflowContextBundle;
  try {
    const bundleDeps: ContextBundleDeps = {
      readTextFile,
      pathExists,
      probeGit: deps.probeGit,
      loadRepoGraph: deps.loadRepoGraph,
      loadAgentCatalog: deps.loadAgentCatalog,
      now,
    };
    const built = buildContextBundle(
      {
        projectPath: input.projectPath,
        runDir,
        specPath: input.specPath ?? null,
        specText,
        createdBy: input.origin,
      },
      bundleDeps,
    );
    bundle = built.bundle;
  } catch (err) {
    return fail(`falha ao montar context bundle: ${(err as Error).message}`);
  }

  // 2. Pacote: builder (6) OU carrega workflow.js existente (4.2).
  let pkg: RunBuilderResult;
  try {
    pkg = input.workflowPath
      ? loadExistingWorkflow(input.workflowPath, runDir, readTextFile)
      : await (deps.runBuilderFn ?? runBuilder)(
          {
            runDir,
            specText,
            bundle,
            builderAgentId: input.builderAgentId,
            cwd: input.projectPath,
            defaultGateMode: input.defaultGateMode,
            name: input.name,
          },
          { emitChunk: deps.emitBuilderChunk } as WorkflowBuilderDeps,
        );
  } catch (err) {
    return fail(`falha ao gerar/carregar o pacote: ${(err as Error).message}`);
  }

  // Manifest parseado (contrato; nunca derivado do AST - 22.3).
  let manifest: DynamicWorkflowManifest;
  try {
    manifest = JSON.parse(pkg.manifestJson) as DynamicWorkflowManifest;
  } catch (err) {
    return fail(`manifest do pacote invalido (JSON): ${(err as Error).message}`);
  }

  // 3. Validacao do pacote (15).
  let workflowJsSource: string;
  try {
    workflowJsSource = readTextFile(pkg.workflowJsPath);
  } catch (err) {
    return fail(`falha ao reler workflow.js: ${(err as Error).message}`);
  }
  const report = validateWorkflowPackage(
    {
      workflowJsSource,
      manifest,
      catalogAgentIds: bundle.agentCatalogSnapshot.map((a) => a.id),
      schemaFileNames: pkg.schemaPaths.map((p) => basename(p)),
    },
    now,
  );
  if (!report.ok) {
    // Surfaca os motivos REAIS (15) em vez de so "secao 15": o report sempre
    // volta no retorno, mas a UI mostrava so a frase generica. Junta os issues
    // de severidade 'error' (os que reprovam) numa mensagem acionavel - ex:
    // "agentId 'x' do node 'y' nao existe no catalogo".
    const reasons = report.issues
      .filter((i) => i.severity === 'error')
      .map((i) => i.message);
    const detail = reasons.length > 0 ? `: ${reasons.join('; ')}` : '';
    return fail(`pacote do workflow invalido (secao 15)${detail}`, report);
  }

  // 4. Cria definition + run + nodes (CRUD da S01).
  const definitionId = generateId('dwfd');
  const inputJson = JSON.stringify({
    name: input.name ?? manifest.name,
    defaultGateMode: input.defaultGateMode ?? null,
    autonomy: 'semi', // semi default (13.2/22.5); full so por acao humana explicita.
    pendingStart: input.pendingStart === true,
  });

  let definition: DynamicWorkflowDefinition;
  let run: DynamicWorkflowRun;
  try {
    definition = deps.createDefinition({
      id: definitionId,
      name: input.name ?? manifest.name,
      sourceType: input.workflowPath ? 'existing-workflow' : 'builder',
      projectPath: input.projectPath,
      specPath: input.specPath ?? null,
      specSha256: bundle.specSha256,
      workflowJsPath: pkg.workflowJsPath,
      manifestPath: pkg.manifestPath,
      manifestJson: pkg.manifestJson,
      manifestHash: pkg.manifestHash,
      contextBundlePath: join(runDir, 'context-bundle.json'),
      builderAgentId: input.workflowPath
        ? null
        : input.builderAgentId ?? 'dynamic-workflow-builder',
      builderModel: pkg.builderModel || null,
      status: 'validated',
    });

    // Persiste os nodes do grafo (R3-F2: produces/consumes/gate_config/retry/risk).
    for (const node of manifest.nodes) {
      deps.createNode(
        manifestNodeToCreateInput(node, definitionId, generateId('dwfn')),
      );
    }

    run = deps.createRun({
      id: runId,
      definitionId,
      // Vinculo chat-bound (R4-F1): persiste chat_session_id quando veio do chat.
      chatSessionId: input.chatSessionId ?? null,
      status: 'created',
      createdBy: input.origin,
      inputJson,
    });
  } catch (err) {
    return fail(`falha ao persistir definition/run/nodes: ${(err as Error).message}`);
  }

  logger.info(
    {
      runId: run.id,
      definitionId: definition.id,
      origin: input.origin,
      chatSessionId: input.chatSessionId ?? null,
      nodes: manifest.nodes.length,
      pendingStart: input.pendingStart === true,
    },
    'workflow criado (definition + run + nodes)',
  );

  return {
    ok: true,
    runId: run.id,
    definitionId: definition.id,
    report,
    runDir,
    ...(pkg.fallback ? { fallback: true, fallbackReason: pkg.fallbackReason } : {}),
  };
}

/**
 * Carrega um workflow.js existente (4.2) e o materializa no run dir do run novo,
 * montando o RunBuilderResult sem rodar o agente. O manifest e lido de um
 * `workflow.manifest.json` irmao quando existir; senao, monta um manifest minimo
 * a partir do `meta` extraido estaticamente (que a validacao 15 vai checar).
 */
export function loadExistingWorkflow(
  workflowPath: string,
  runDir: string,
  readTextFile: (path: string) => string,
): RunBuilderResult {
  if (!isAbsolute(workflowPath)) {
    throw new Error(`workflowPath deve ser absoluto: ${workflowPath}`);
  }
  const workflowJs = readTextFile(workflowPath);

  // Manifest irmao (mesma pasta, workflow.manifest.json) quando presente.
  const dir = workflowPath.slice(0, Math.max(0, workflowPath.lastIndexOf('/')));
  const siblingManifest = join(dir, 'workflow.manifest.json');
  let manifest: unknown;
  if (existsSync(siblingManifest)) {
    try {
      manifest = JSON.parse(readTextFile(siblingManifest));
    } catch {
      manifest = null;
    }
  }
  if (manifest === null || manifest === undefined) {
    // Sem manifest: monta esqueleto do meta (a validacao 15 reprova se faltar
    // contrato, mas pelo menos materializa algo auditavel).
    const metaRes = extractWorkflowMeta(workflowJs);
    const name = metaRes.ok ? metaRes.meta.name : basename(workflowPath);
    const phases = metaRes.ok
      ? metaRes.meta.phases.map((id, i) => ({ id, name: id, order: i }))
      : [];
    manifest = {
      version: 1,
      name,
      phases,
      nodes: [],
      parallelism: { maxConcurrentAgents: 1, parallelWritersAllowed: false },
      gates: [],
      estimate: { minUsd: 0, maxUsd: 0, unknownCostNodes: [] },
    };
  }

  // Materializa o pacote (workflow.js + manifest) no run dir do run novo.
  return materializeBuilderPackage(
    runDir,
    { workflowJs, manifest },
    'existing-workflow',
    0,
  );
}

// ---------------------------------------------------------------------------
// Adaptadores das duas formas de IPC (14.2) -> entrada normalizada
// ---------------------------------------------------------------------------

/** create-from-spec / generate-and-start: builder gera o pacote. */
export function createFromSpecInput(
  data: DynamicWorkflowCreateFromSpecInput,
  origin: WorkflowCreateOrigin,
  pendingStart = false,
): CreateWorkflowInput {
  return {
    projectPath: data.projectPath,
    specPath: data.specPath,
    specText: data.specText,
    name: data.name,
    defaultGateMode: data.defaultGateMode,
    builderAgentId: data.builderAgentId,
    chatSessionId: data.chatSessionId,
    origin,
    pendingStart,
  };
}

/** create-from-workflow: carrega workflow.js existente (pula o builder). */
export function createFromWorkflowInput(
  data: DynamicWorkflowCreateFromWorkflowInput,
  origin: WorkflowCreateOrigin,
): CreateWorkflowInput {
  return {
    projectPath: data.projectPath,
    specPath: data.specPath,
    specText: data.specText,
    workflowPath: data.workflowPath,
    name: data.name,
    chatSessionId: data.chatSessionId,
    origin,
  };
}
