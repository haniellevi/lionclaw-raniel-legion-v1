/**
 * dynamic-workflows/workflow-builder.ts
 *
 * Roda o agente `dynamic-workflow-builder` (6.1-6.3) e materializa o PACOTE em
 * disco: `workflow.js` + `workflow.manifest.json` + `schemas/*.json` +
 * `builder-report.md` + `cost-estimate.json` em
 * `<project>/.lionclaw/workflows/<runId>/` (3.2).
 *
 * DECISAO R2-F9 (SPRINTS.md): o builder usa `executeAgent` DIRETO, read-only,
 * SEM o adapter policy-aware da S08. Justificativa dupla: (a) o builder NAO e um
 * node do grafo - a policy por node nao se aplica a ele (spec 2.2 permite o
 * caminho direto); (b) manter a S09 sem dependencia intra-onda (S09 nao depende
 * de S08). A migracao opcional para o adapter pertence a S13 (dona deste arquivo
 * na onda 4, quando a S08 ja esta merged).
 *
 * Read-only e enforced por DOIS meios: o seed ja tem `allowedTools` so de
 * leitura (Read/Glob/Grep, sem guard-gated) e o profile `PERM_DEFAULT_NO_BYPASS`
 * (sem bypass; nenhuma auto-aprovacao de Write/Edit/Bash). O builder devolve o
 * conteudo do pacote na RESPOSTA; quem grava em disco e este modulo (o agente
 * nunca escreve - 6.1).
 *
 * ABI-safe: nao importa db.ts. `executeAgent` e injetado (default: o real do
 * agent-runtime, consumido SO por import - zona protegida, sem edicao). O IPC
 * handler nao precisa injetar nada; os testes injetam um fake.
 */

import { mkdirSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createLogger } from '../logger';
import { executeAgent as realExecuteAgent } from '../agent-runtime';
import { PERM_DEFAULT_NO_BYPASS } from '../agent-runtime/permission-profiles';
import type {
  AgentExecutionRequest,
  AgentExecutionResult,
} from '../agent-runtime/types';
import { extractJSON } from '../json-extractor';
import type { DynamicWorkflowStreamChunk } from '../../../src/types/dynamic-workflow';
import { DYNAMIC_WORKFLOW_BUILDER_ID } from '../seed-agents/dynamic-workflow-builder';
import { sha256Hex } from './workflow-context-bundle';
import {
  ensureWorkflowTemplatesSeeded,
  loadSeededTemplate,
  type SeededTemplate,
} from './templates';
import type { DynamicWorkflowContextBundle } from './types';

const logger = createLogger('dynamic-workflow-builder');

/** Nomes canonicos dos artefatos do pacote no run dir (3.2). */
export const WORKFLOW_JS_FILE = 'workflow.js';
export const WORKFLOW_MANIFEST_FILE = 'workflow.manifest.json';
export const BUILDER_REPORT_FILE = 'builder-report.md';
export const COST_ESTIMATE_FILE = 'cost-estimate.json';
export const SCHEMAS_SUBDIR = 'schemas';

/**
 * Pacote estruturado que o agente builder devolve na resposta. O `manifest` e o
 * `costEstimate` ficam como JSON cru (string ou objeto): o create/validator e
 * que interpretam o manifest como contrato (22.3). Aqui so materializamos.
 */
export interface BuilderPackage {
  /** Fonte do coordinator (subset ESM; validado pelo compiler na S09 validator). */
  workflowJs: string;
  /** Manifest como objeto JSON (contrato; nunca derivado do AST - 22.3). */
  manifest: unknown;
  /** Schemas por nome de arquivo (ex: { 'scout.schema.json': {...} }). */
  schemas?: Record<string, unknown>;
  /** Racional das decisoes (markdown). */
  builderReport?: string;
  /** Estimativa de custo (minUsd/maxUsd/unknownCostNodes + por node). */
  costEstimate?: unknown;
}

/** Dependencias injetadas. */
export interface WorkflowBuilderDeps {
  /** Default: o `executeAgent` real do agent-runtime (consumo por import). */
  executeAgent?: (req: AgentExecutionRequest) => Promise<AgentExecutionResult>;
  /** AbortController da execucao (default: novo). */
  abortController?: AbortController;
  /**
   * Raiz `.lionclaw` para semear/ler o template (S13). Default:
   * `getLionClawHome()` (resolvido dentro do seeder). Os testes injetam um
   * tmpdir para nao tocar a `.lionclaw` real.
   */
  templateRootDir?: string;
  /**
   * Desliga o uso do template SEMEADO como few-shot/fallback (default: ligado).
   * Util em testes que querem isolar o caminho do agente. Quando ligado, o
   * builder garante o seed e injeta o esqueleto no prompt; em falha do agente,
   * cai no template deterministico.
   */
  useSeededTemplate?: boolean;
  /**
   * Atividade ao vivo do builder (kind 'builder'): tools conforme completam +
   * progresso de texto. O caller (IPC do create) liga isto ao broadcast
   * `dynamic-workflow:stream`; aqui e so callback (modulo segue ABI-safe).
   */
  emitChunk?: (chunk: DynamicWorkflowStreamChunk) => void;
}

export interface RunBuilderInput {
  /** Run dir onde gravar o pacote. */
  runDir: string;
  /** SPEC final (texto). */
  specText: string;
  /** Context bundle ja montado (5) - injetado no prompt do builder (6.2). */
  bundle: DynamicWorkflowContextBundle;
  /** Agente builder a usar (default: dynamic-workflow-builder). */
  builderAgentId?: string;
  /** cwd da execucao (default: projectPath do bundle). */
  cwd?: string;
  /** Politica de gate padrao (6.2). */
  defaultGateMode?: string;
  /** Preferencia de nome do workflow. */
  name?: string;
}

export interface RunBuilderResult {
  /** Pacote materializado (paths absolutos gravados). */
  workflowJsPath: string;
  manifestPath: string;
  builderReportPath: string | null;
  costEstimatePath: string | null;
  schemaPaths: string[];
  /** Manifest cru como string (para hash/persistencia da definition). */
  manifestJson: string;
  manifestHash: string;
  /** Modelo que o builder usou (auditoria; persistido na definition). */
  builderModel: string;
  /** Custo da geracao do pacote (somado ao run pelo create). */
  costUsd: number;
  /**
   * True quando o pacote veio do TEMPLATE SEMEADO (fallback deterministico):
   * o builder falhou ou devolveu pacote ininteligivel. Deixa de ser silencioso -
   * a UI surfaca o aviso. fallbackReason traz o motivo (execucao ou parse).
   */
  fallback?: boolean;
  fallbackReason?: string;
}

/**
 * Erro tipado de pacote ininteligivel: a resposta do builder nao trouxe um
 * pacote parseavel (workflowJs/manifest). O create trata como falha de criacao.
 */
export class WorkflowBuilderError extends Error {
  readonly code: 'builder-no-package' | 'builder-execution-failed';
  constructor(
    code: 'builder-no-package' | 'builder-execution-failed',
    detail: string,
  ) {
    super(`builder do workflow falhou: ${detail}`);
    this.code = code;
    this.name = 'WorkflowBuilderError';
  }
}

/** Garante que `fileName` cai dentro do run dir canonico (disciplina da 3.2). */
function resolveWithinRunDir(runDir: string, fileName: string): string {
  const canonicalRoot = existsSync(runDir) ? realpathSync(runDir) : resolve(runDir);
  const absoluteTarget = resolve(canonicalRoot, fileName);
  const canonicalTarget = existsSync(absoluteTarget)
    ? realpathSync(absoluteTarget)
    : absoluteTarget;
  const rel = relative(canonicalRoot, canonicalTarget);
  const within =
    canonicalTarget === canonicalRoot ||
    (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel));
  if (!within) {
    throw new Error(
      `artefato do builder fora do run dir (runDir=${canonicalRoot}, alvo=${fileName})`,
    );
  }
  return canonicalTarget;
}

function writeFileWithinRunDir(
  runDir: string,
  fileName: string,
  content: string,
): string {
  const abs = resolveWithinRunDir(runDir, fileName);
  const parentDir = abs.slice(0, abs.lastIndexOf(sep)) || sep;
  mkdirSync(parentDir, { recursive: true });
  writeFileSync(abs, content, 'utf8');
  return abs;
}

/**
 * Monta o prompt do builder (6.2): SPEC final + context bundle serializado +
 * politica de gate + contrato de saida (devolver um unico objeto JSON com os
 * campos do pacote). O catalogo de agentes vai no bundle (agentCatalogSnapshot),
 * entao o builder ve os ids REAIS para nunca inventar agentId (6.3). Budget e
 * METRICA (sec 7): o builder NAO recebe teto e nao dimensiona o plano por custo.
 */
export function buildBuilderPrompt(
  input: RunBuilderInput,
  skeleton?: SeededTemplate | null,
): string {
  const bundleJson = JSON.stringify(input.bundle, null, 2);
  const gateLine =
    input.defaultGateMode !== undefined
      ? `Politica de gate padrao: ${input.defaultGateMode}.`
      : 'Politica de gate padrao: human no gate final.';
  const nameLine = input.name
    ? `Nome desejado do workflow: ${input.name}.`
    : '';

  // Few-shot do template oficial SEMEADO (S13): o builder parte deste esqueleto
  // provado PLAN-DRIVEN e o adapta a SPEC, em vez de inventar topologia do zero.
  // O esqueleto comeca no Sprint Planner que gera as sprints EM RUNTIME, valida o
  // plano (check deterministico + 3 validadores adversariais), materializa os
  // nodes de dev a partir do plano JA validado e itera as sprints. NAO existe
  // coder fixo no build (SPEC-010 redesign sec 2/4/5/6).
  const skeletonBlock: string[] = [];
  if (skeleton) {
    skeletonBlock.push(
      '',
      `## Template oficial de referencia (${skeleton.name} v${skeleton.version})`,
      'Use este esqueleto PLAN-DRIVEN provado como ponto de partida. Mantenha a',
      'topologia:',
      '  Planejamento: Sprint Planner (forced structured output) ->',
      '    validateSprintPlan (check deterministico em runtime) -> 3 plan-validators',
      '    adversariais paralelos read-only (eixos cobertura/topologia/criterios) ->',
      '    re-plan bounded por maxPlanRounds (o PROPRIO Planner re-roda corrigindo as',
      '    sprints sinalizadas; NAO existe node plan-fixer) -> materializeSprintPlan.',
      '  Desenvolvimento: POR SPRINT, na ordem -> coder especialista -> validadores',
      '    adversariais paralelos read-only -> fix loop bounded por maxDevRounds.',
      '  Entrega: gate de entrega (humano OU orquestrador conforme a autonomia) ->',
      '    artifact de relatorio.',
      'NAO emita um coder unico fixo para a feature inteira: o run decompoe em',
      'sprints via Planner em RUNTIME. Os nodes de DEV (coder/validators/fix por',
      'sprint+rodada) NAO entram no manifest do build: o plano so existe em runtime,',
      'logo materializeSprintPlan os cria pos-validacao. No manifest do build voce',
      'PRE-EXPANDE apenas os nodes de PLANEJAMENTO por rodada ate maxPlanRounds',
      '(planner-r0..rN + os 3 plan-validators-r0..rN + o grupo paralelo) e os gates',
      '(plan-review opcional + os DOIS gates de entrega). Adapte ao escopo da SPEC',
      'ajustando o campo manifest.sprintPlan { maxPlanRounds, maxDevRounds } - NUNCA',
      'constantes literais dentro do workflow.js. O sprintPlan e a FONTE UNICA: o `.js`',
      'le ctx.maxPlanRounds/ctx.maxDevRounds dele e a pre-expansao do manifest usa o',
      'MESMO maxPlanRounds. O numero de planner-r0..rN no manifest DEVE bater com',
      'manifest.sprintPlan.maxPlanRounds (senao o run chama um node fora do manifest).',
      'Os agentIds do esqueleto sao PLACEHOLDERS de papel: mantenha a topologia, mas',
      'o Planner atribui o coder ESPECIALISTA por stack em cada sprint',
      '(PlannedSprint.coderAgentId); dynamic-workflow-coder/fixer sao apenas o',
      'fallback quando nenhum especialista cobre a stack. O Sprint Planner e os 3',
      'plan-validators (eixos coverage/topology/criteria) sao os agentes de PLANO',
      'dedicados; os 3 validadores de CODIGO continuam pros validadores POR SPRINT.',
      '',
      '### workflow.js (esqueleto plan-driven)',
      '```js',
      skeleton.workflowJs,
      '```',
      '',
      '### workflow.manifest.json (contrato de referencia; so planejamento pre-expandido)',
      '```json',
      skeleton.manifestJson,
      '```',
    );
  }

  return [
    'Gere o pacote completo de um workflow dinamico para a SPEC abaixo.',
    '',
    '## SPEC',
    input.specText,
    '',
    '## Context Bundle (catalogo de agentes, protected paths, baseline, gates conhecidos)',
    '```json',
    bundleJson,
    '```',
    ...skeletonBlock,
    '',
    '## Parametros',
    gateLine,
    nameLine,
    '',
    '## Formato da resposta (OBRIGATORIO)',
    'Devolva UM unico objeto JSON (e nada mais) com exatamente estas chaves:',
    '- "workflowJs": string com a fonte completa do workflow.js (subset ESM restrito).',
    '- "manifest": objeto JSON do workflow.manifest.json (o CONTRATO; ver regras).',
    '- "schemas": objeto mapeando nome de arquivo de schema para o JSON Schema (ex: {"scout.schema.json": {...}}). Pode ser objeto vazio se nenhum node usa schemaRef.',
    '- "builderReport": string markdown com o racional das decisoes.',
    '- "costEstimate": objeto com minUsd, maxUsd, unknownCostNodes e custo por node.',
    'Use SOMENTE agentId reais do agentCatalogSnapshot do bundle. Nunca invente id nem use label.',
    'O workflow.js DEVE ser PLAN-DRIVEN: run() comeca no Sprint Planner que gera as sprints em runtime, valida o plano (validateSprintPlan + 3 plan-validators adversariais paralelos), re-planeja em loop bounded e so entao materializa os nodes de dev (materializeSprintPlan) e itera as sprints. NUNCA emita um coder unico fixo para a feature inteira.',
    'No manifest, PRE-EXPANDA SO os nodes de PLANEJAMENTO por rodada ate manifest.sprintPlan.maxPlanRounds (planner-r0..rN + os 3 plan-validators-r0..rN + o grupo paralelo) e os gates (plan-review opcional + os DOIS gates de entrega delivery-human/delivery-orchestrator). Os nodes de DEV (coder/validators/fix por sprint+rodada) NAO entram no manifest: sao materializados em runtime a partir do plano validado.',
    'O manifest DEVE conter o campo "sprintPlan": { "maxPlanRounds": N, "maxDevRounds": M } - FONTE UNICA dos tetos dos loops. NUNCA coloque MAX_PLAN_ROUNDS/MAX_DEV_ROUNDS como constantes literais dentro do workflow.js: o `.js` le ctx.maxPlanRounds/ctx.maxDevRounds (vindos de manifest.sprintPlan). O numero de planner-r0..rN pre-expandidos no manifest DEVE ser igual a maxPlanRounds.',
    'A escolha do CODER especialista por stack e feita pelo Sprint Planner em runtime (PlannedSprint.coderAgentId), nao por voce no build: a description de cada agente do catalogo diz a especialidade (ex: stack Electron -> o especialista de Electron; Python -> o de Python; frontend -> o de frontend). Os seeds dynamic-workflow-coder/fixer sao fallback quando nenhum especialista cobre a stack.',
    '',
    'CRITICO (formato): a resposta inteira deve ser UM objeto JSON e NADA MAIS.',
    'Sem texto antes (nada de "Vou gerar..."), sem texto depois, sem cerca de',
    'codigo (sem tres crases, sem "json"), sem comentarios. Comeca com { e termina',
    'com }. Tudo deve passar por JSON.parse de primeira: dentro de "workflowJs",',
    'escape quebras de linha como \\n e aspas como \\" (string JSON valida).',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

/** Teto duro da geracao do pacote (timeout -> abort -> fallback semeado). */
const BUILDER_HARD_TIMEOUT_MS = 10 * 60_000;

/** Detalhe curto da tool p/ a linha de atividade (file/pattern/query/comando). */
function deriveBuilderToolDetail(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  const v = o.file_path ?? o.path ?? o.pattern ?? o.query ?? o.command ?? o.url;
  return typeof v === 'string' ? v : '';
}

/** Parser tolerante do pacote (reusa o extrator multi-fonte do json-extractor). */
function parseBuilderPackage(result: AgentExecutionResult): BuilderPackage {
  const parsed = extractJSON<Record<string, unknown>>(
    {
      output: result.output,
      accumulatedText: result.accumulatedText ?? '',
      textBlocks: result.textBlocks ?? [],
    },
    {
      contextLabel: 'dynamic-workflow-builder-package',
      parser: (text: string): Record<string, unknown> => {
        const obj = JSON.parse(text) as unknown;
        if (typeof obj !== 'object' || obj === null) {
          throw new Error('pacote do builder nao e objeto JSON');
        }
        return obj as Record<string, unknown>;
      },
    },
  ).value;

  const workflowJs = parsed.workflowJs;
  if (typeof workflowJs !== 'string' || workflowJs.trim().length === 0) {
    throw new WorkflowBuilderError(
      'builder-no-package',
      'resposta sem "workflowJs" (string)',
    );
  }
  if (typeof parsed.manifest !== 'object' || parsed.manifest === null) {
    throw new WorkflowBuilderError(
      'builder-no-package',
      'resposta sem "manifest" (objeto)',
    );
  }

  const schemas =
    typeof parsed.schemas === 'object' && parsed.schemas !== null
      ? (parsed.schemas as Record<string, unknown>)
      : undefined;

  return {
    workflowJs,
    manifest: parsed.manifest,
    schemas,
    builderReport:
      typeof parsed.builderReport === 'string' ? parsed.builderReport : undefined,
    costEstimate:
      typeof parsed.costEstimate === 'object' && parsed.costEstimate !== null
        ? parsed.costEstimate
        : undefined,
  };
}

/**
 * Materializa um pacote JA conhecido (objeto) em disco, no run dir. Separado de
 * `runBuilder` para o create poder reaproveitar quando o usuario trouxe um
 * workflow.js existente (4.2) - nesse caso nao roda o agente, so grava o que ja
 * tem, montando um manifest minimo se necessario.
 */
export function materializeBuilderPackage(
  runDir: string,
  pkg: BuilderPackage,
  builderModel: string,
  costUsd: number,
): RunBuilderResult {
  const workflowJsPath = writeFileWithinRunDir(
    runDir,
    WORKFLOW_JS_FILE,
    pkg.workflowJs,
  );

  const manifestJson = JSON.stringify(pkg.manifest, null, 2);
  const manifestPath = writeFileWithinRunDir(
    runDir,
    WORKFLOW_MANIFEST_FILE,
    manifestJson,
  );

  let builderReportPath: string | null = null;
  if (typeof pkg.builderReport === 'string' && pkg.builderReport.length > 0) {
    builderReportPath = writeFileWithinRunDir(
      runDir,
      BUILDER_REPORT_FILE,
      pkg.builderReport,
    );
  }

  let costEstimatePath: string | null = null;
  if (pkg.costEstimate !== undefined) {
    costEstimatePath = writeFileWithinRunDir(
      runDir,
      COST_ESTIMATE_FILE,
      JSON.stringify(pkg.costEstimate, null, 2),
    );
  }

  const schemaPaths: string[] = [];
  if (pkg.schemas) {
    for (const [fileName, schema] of Object.entries(pkg.schemas)) {
      // Nome do schema fica confinado a subpasta schemas/ (3.2); o
      // resolveWithinRunDir tambem barra qualquer `..` no fileName.
      const rel = join(SCHEMAS_SUBDIR, fileName);
      const abs = writeFileWithinRunDir(runDir, rel, JSON.stringify(schema, null, 2));
      schemaPaths.push(abs);
    }
  }

  return {
    workflowJsPath,
    manifestPath,
    builderReportPath,
    costEstimatePath,
    schemaPaths,
    manifestJson,
    manifestHash: sha256Hex(manifestJson),
    builderModel,
    costUsd,
  };
}

/**
 * Converte um template SEMEADO num `BuilderPackage` deterministico. Usado como
 * FALLBACK quando o agente builder falha ou nao devolve pacote parseavel (S13):
 * com 1 unico template oficial, o esqueleto provado e sempre uma saida valida.
 */
export function seededTemplateToPackage(template: SeededTemplate): BuilderPackage {
  const schemas: Record<string, unknown> = {};
  for (const [fileName, schemaJson] of Object.entries(template.schemas)) {
    try {
      schemas[fileName] = JSON.parse(schemaJson) as unknown;
    } catch {
      // Schema corrompido no disco: ignora (o validador depois sinaliza ausencia).
    }
  }
  return {
    workflowJs: template.workflowJs,
    manifest: template.manifest,
    schemas,
    builderReport: [
      `# Builder report (fallback deterministico)`,
      '',
      `O agente builder nao produziu um pacote utilizavel; o template oficial`,
      `semeado \`${template.name}\` v${template.version} foi usado como esqueleto`,
      `PLAN-DRIVEN deterministico (SPEC 7.1). Este template decompoe a SPEC via`,
      `Sprint Planner em runtime, valida o plano adversarialmente e desenvolve por`,
      `sprint com fix loop bounded; o coder especialista e o writeSet por sprint`,
      `sao definidos pelo Planner no plano. Reveja o plano gerado no cockpit antes`,
      `de aprovar a entrega.`,
    ].join('\n'),
  };
}

/**
 * Roda o builder read-only via `executeAgent` DIRETO (R2-F9) e materializa o
 * pacote no run dir.
 *
 * S13: antes de chamar o agente, GARANTE o seed do template oficial
 * (`ensureWorkflowTemplatesSeeded`) e injeta o esqueleto SEMEADO no prompt como
 * few-shot. Se o agente FALHAR (execucao ou resposta sem pacote parseavel), cai
 * no template deterministico em vez de jogar - assim sempre ha um pacote valido
 * para criar o run. Quando `deps.useSeededTemplate === false`, mantem o
 * comportamento legado (sem few-shot, sem fallback: joga `WorkflowBuilderError`).
 */
export async function runBuilder(
  input: RunBuilderInput,
  deps: WorkflowBuilderDeps = {},
): Promise<RunBuilderResult> {
  const execute = deps.executeAgent ?? realExecuteAgent;
  const abortController = deps.abortController ?? new AbortController();
  const agentId = input.builderAgentId ?? DYNAMIC_WORKFLOW_BUILDER_ID;
  const cwd = input.cwd ?? input.bundle.projectPath;
  const useSeededTemplate = deps.useSeededTemplate !== false;

  // Garante o artefato canonico em disco (22.4) e carrega o esqueleto SEMEADO.
  let seeded: SeededTemplate | null = null;
  if (useSeededTemplate) {
    try {
      ensureWorkflowTemplatesSeeded(deps.templateRootDir);
      seeded = loadSeededTemplate(undefined, deps.templateRootDir);
    } catch (err) {
      // Seed e best-effort: se falhar, segue sem few-shot/fallback (o agente
      // ainda pode produzir um pacote valido).
      logger.warn({ err }, 'seed do template falhou; builder segue sem few-shot');
    }
  }

  const prompt = buildBuilderPrompt(input, seeded);

  // Atividade ao vivo p/ a UI (kind 'builder'): tools conforme completam +
  // progresso de texto com throttle de 1s p/ nao inundar o IPC.
  const streamRunId = basename(input.runDir);
  let textChars = 0;
  let lastTextEmitAt = 0;
  const emitBuilder = (
    type: 'text' | 'tool_call' | 'done' | 'error',
    content?: string,
    toolName?: string,
  ): void => {
    if (!deps.emitChunk) return;
    try {
      deps.emitChunk({ kind: 'builder', runId: streamRunId, type, content, toolName });
    } catch {
      // Stream de UI nunca derruba a geracao.
    }
  };

  // Timeout DURO: aborta a geracao pendurada; com template semeado o fluxo
  // cai no fallback deterministico em vez de deixar o modal preso pra sempre.
  const hardTimeout = setTimeout(() => {
    emitBuilder('error', `builder excedeu ${BUILDER_HARD_TIMEOUT_MS / 60_000} min; abortando`);
    abortController.abort();
  }, BUILDER_HARD_TIMEOUT_MS);

  let result: AgentExecutionResult | null = null;
  let executionError: Error | null = null;
  try {
    result = await execute({
      agentId,
      prompt,
      cwd,
      abortController,
      onText: (chunk: string) => {
        textChars += chunk.length;
        const now = Date.now();
        if (now - lastTextEmitAt >= 1000) {
          lastTextEmitAt = now;
          emitBuilder('text', `escrevendo pacote... ${(textChars / 1024).toFixed(1)} KB`);
        }
      },
      onToolUseComplete: (tool: string, toolInput: unknown) => {
        emitBuilder('tool_call', deriveBuilderToolDetail(toolInput), tool);
      },
      // Read-only puro (6.1): sem bypass, sem guard customizado. O seed ja
      // limita allowedTools a Read/Glob/Grep (nenhuma guard-gated). NUNCA
      // PERM_BYPASS_NO_GUARD aqui: o builder nao precisa de autorizacao de
      // escrita e nao e node de grafo (caminho 2.2).
      permission: PERM_DEFAULT_NO_BYPASS,
    });
  } catch (err) {
    executionError = err as Error;
  } finally {
    clearTimeout(hardTimeout);
  }

  // Tenta parsear o pacote do agente; em qualquer falha, decide o fallback.
  let pkg: BuilderPackage | null = null;
  let parseError: Error | null = null;
  if (result) {
    try {
      pkg = parseBuilderPackage(result);
    } catch (err) {
      parseError = err as Error;
    }
  }

  if (!pkg) {
    // Falha do agente (execucao ou pacote ininteligivel). Com template semeado,
    // cai no esqueleto deterministico; sem ele, mantem o erro tipado (legado).
    if (seeded) {
      const fallbackReason = executionError
        ? `execucao falhou: ${executionError.message}`
        : `pacote invalido: ${parseError?.message ?? 'desconhecido'}`;
      logger.warn(
        {
          agentId,
          runDir: input.runDir,
          reason: fallbackReason,
        },
        'builder caiu no template oficial semeado (fallback deterministico)',
      );
      const fallbackPkg = seededTemplateToPackage(seeded);
      const out = materializeBuilderPackage(
        input.runDir,
        fallbackPkg,
        result?.model ?? `template:${seeded.name}@${seeded.version}`,
        result?.metrics.costUsd ?? 0,
      );
      logger.info(
        {
          agentId,
          runDir: input.runDir,
          manifestHash: out.manifestHash,
          schemas: out.schemaPaths.length,
          fallback: true,
        },
        'pacote do workflow materializado a partir do template semeado',
      );
      emitBuilder('done', `fallback: ${fallbackReason}`);
      return { ...out, fallback: true, fallbackReason };
    }
    if (executionError) {
      throw new WorkflowBuilderError(
        'builder-execution-failed',
        executionError.message,
      );
    }
    // parseError (ou WorkflowBuilderError) ja descreve a falha de pacote.
    if (parseError instanceof WorkflowBuilderError) throw parseError;
    throw new WorkflowBuilderError(
      'builder-no-package',
      parseError?.message ?? 'resposta do builder sem pacote parseavel',
    );
  }

  const out = materializeBuilderPackage(
    input.runDir,
    pkg,
    result?.model ?? 'unknown',
    result?.metrics.costUsd ?? 0,
  );

  logger.info(
    {
      agentId,
      runDir: input.runDir,
      manifestHash: out.manifestHash,
      schemas: out.schemaPaths.length,
      costUsd: out.costUsd,
    },
    'pacote do workflow gerado e materializado',
  );

  emitBuilder('done', 'pacote gerado');
  return { ...out, fallback: false };
}
