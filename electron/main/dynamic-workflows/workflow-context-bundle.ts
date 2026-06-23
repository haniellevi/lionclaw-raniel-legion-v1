/**
 * dynamic-workflows/workflow-context-bundle.ts
 *
 * Monta e persiste o Context Bundle (SPEC-010, secao 5): a ponte entre repo
 * scan, SPEC e o workflow-builder. O bundle e persistido em
 * `<project>/.lionclaw/workflows/<runId>/context-bundle.json` (3.2, raiz do run
 * dir; NAO entra na subpasta artifacts/) e versionado por hash do conteudo.
 *
 * Conteudo (5): specSha256, commit/worktreeHash (via probe de git injetado, 2.7
 * - reuso de contexto sem reescanear), repoGraph quando existir (leitura),
 * relevantFiles, protectedPaths, baselineCommands/Results, knownGates,
 * agentCatalogSnapshot (catalogo via CRUD existente, LEITURA).
 *
 * Freshness check (5; risco 9): projectPath existe; specSha256 bate (ou usuario
 * aceita refresh); commit/worktree nao mudou de forma relevante (ou bundle vira
 * `stale`); arquivos citados existem; agentes do catalogo existem.
 *
 * ABI-safe (armadilha dos testes): este modulo NUNCA importa db.ts nem
 * better-sqlite3. Todo acesso a disco/git/catalogo entra por INJECAO de deps; o
 * IPC handler (que pode importar db.ts) pluga os acessores reais. fs/path/crypto
 * sao builtins do Node, seguros sob vitest.
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createLogger } from '../logger';
import type {
  DynamicWorkflowAgentSummary,
  DynamicWorkflowBaselineCommand,
  DynamicWorkflowBaselineResult,
  DynamicWorkflowContextBundle,
  DynamicWorkflowGateTemplate,
} from './types';

const logger = createLogger('dynamic-workflow-context-bundle');

/** Nome canonico do arquivo do bundle no run dir (3.2). */
export const CONTEXT_BUNDLE_FILE = 'context-bundle.json';

/** sha256 hex de uma string (utf-8). */
export function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Resumo de estado de git do projeto que o bundle precisa (commit/worktreeHash).
 * Espelha o que `probeProjectState`/`prepareWorkspace` da S05 sabem, mas sem
 * acoplar a S05 (containment da onda): o create injeta a funcao concreta.
 */
export interface ContextBundleGitInfo {
  gitRoot: string | null;
  commitSha: string | null;
  worktreeHash: string | null;
}

/** Snapshot de repo graph reaproveitavel (2.7), quando ja existe scan/codegraph. */
export interface ContextBundleRepoGraphInfo {
  repoGraphRunId: string | null;
  repoGraphPath: string | null;
  repoScanId: string | null;
}

/** Dependencias injetadas (nenhuma importa db.ts). */
export interface ContextBundleDeps {
  /** Le o conteudo de um arquivo de texto (default: fs.readFileSync utf-8). */
  readTextFile?: (path: string) => string;
  /** True se o path existe (default: fs.existsSync). */
  pathExists?: (path: string) => boolean;
  /** Info de git do projeto (commit/worktreeHash). Default: tudo null (sem git). */
  probeGit?: (projectPath: string) => ContextBundleGitInfo;
  /** Snapshot do catalogo de agentes (2.7/5/6.2): id/name/runtime/model/skills/mcp. */
  loadAgentCatalog: () => DynamicWorkflowAgentSummary[];
  /** Info de repo graph reusavel (2.7). Default: tudo null. */
  loadRepoGraph?: (projectPath: string) => ContextBundleRepoGraphInfo;
  /** Gerador de id do bundle. Default: hash estavel do conteudo. */
  generateId?: (specSha256: string) => string;
  /** Relogio (default: new Date().toISOString()). Injetavel p/ teste determinista. */
  now?: () => string;
}

/** Entrada da montagem do bundle. */
export interface BuildContextBundleInput {
  /** Raiz absoluta do projeto alvo. */
  projectPath: string;
  /** Run dir (`<project>/.lionclaw/workflows/<runId>/`) onde gravar o bundle. */
  runDir: string;
  /** Caminho da SPEC em disco (quando veio de arquivo). */
  specPath?: string | null;
  /** Texto da SPEC (quando colado direto; precedencia sobre specPath para o hash). */
  specText?: string | null;
  createdBy: 'orchestrator' | 'menu' | 'manual';
  /** Arquivos relevantes ja conhecidos (do scout/repo scan). Default: vazio. */
  relevantFiles?: DynamicWorkflowContextBundle['relevantFiles'];
  /** Protected paths do projeto (containment). Default: vazio. */
  protectedPaths?: string[];
  baselineCommands?: DynamicWorkflowBaselineCommand[];
  baselineResults?: DynamicWorkflowBaselineResult[];
  knownGates?: DynamicWorkflowGateTemplate[];
}

export interface BuildContextBundleResult {
  bundle: DynamicWorkflowContextBundle;
  /** Path ABSOLUTO canonico do context-bundle.json gravado. */
  bundlePath: string;
  sha256: string;
}

/**
 * Erro tipado de SPEC ausente/ilegivel: o bundle nao pode existir sem o
 * specSha256 (5). O create trata isso como falha de criacao (retorno
 * `{ error }`), nunca como bundle stale.
 */
export class ContextBundleSpecError extends Error {
  readonly code = 'context-bundle-spec-missing';
  constructor(detail: string) {
    super(`SPEC ausente ou ilegivel para o context bundle: ${detail}`);
    this.name = 'ContextBundleSpecError';
  }
}

function defaultReadTextFile(path: string): string {
  return readFileSync(path, 'utf8');
}

/** Resultado da leitura dos scripts do package.json do projeto (SPEC 4.1). */
interface PackageScriptsInfo {
  packageScripts: Record<string, string>;
  hasBuildScript: boolean;
}

/**
 * Le `<projectPath>/package.json` (build-detection, SPEC 4.1) reusando os deps
 * ja injetados (readTextFile/pathExists). NUNCA joga: package.json ausente,
 * ilegivel ou malformado => `{ packageScripts: {}, hasBuildScript: false }`
 * (o bundle nao pode falhar por falta de build script).
 */
function readPackageScripts(
  projectPath: string,
  readTextFile: (path: string) => string,
  pathExists: (path: string) => boolean,
): PackageScriptsInfo {
  const empty: PackageScriptsInfo = { packageScripts: {}, hasBuildScript: false };
  const pkgPath = join(projectPath, 'package.json');
  if (!pathExists(pkgPath)) {
    return empty;
  }
  let raw: string;
  try {
    raw = readTextFile(pkgPath);
  } catch (err) {
    logger.warn(
      { projectPath, err: (err as Error).message },
      'package.json ilegivel; build-detection desligada',
    );
    return empty;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    logger.warn(
      { projectPath, err: (err as Error).message },
      'package.json malformado; build-detection desligada',
    );
    return empty;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return empty;
  }
  const scriptsValue = (parsed as { scripts?: unknown }).scripts;
  if (typeof scriptsValue !== 'object' || scriptsValue === null) {
    return empty;
  }
  const packageScripts: Record<string, string> = {};
  for (const [name, value] of Object.entries(scriptsValue as Record<string, unknown>)) {
    if (typeof value === 'string') {
      packageScripts[name] = value;
    }
  }
  return {
    packageScripts,
    hasBuildScript: typeof packageScripts.build === 'string',
  };
}

function defaultNow(): string {
  return new Date().toISOString();
}

function defaultGenerateId(specSha256: string): string {
  return `dwfb_${sha256Hex(`${specSha256}:${Date.now()}`).slice(0, 24)}`;
}

/**
 * Resolve o texto da SPEC: precedencia para `specText` (colado), senao le
 * `specPath`. Sem nenhum dos dois, joga `ContextBundleSpecError` (5: o bundle
 * EXIGE specSha256). Path de SPEC inexistente/ilegivel tambem joga.
 */
function resolveSpecText(
  input: BuildContextBundleInput,
  readTextFile: (path: string) => string,
): string {
  if (typeof input.specText === 'string' && input.specText.length > 0) {
    return input.specText;
  }
  if (typeof input.specPath === 'string' && input.specPath.length > 0) {
    try {
      return readTextFile(input.specPath);
    } catch (err) {
      throw new ContextBundleSpecError(
        `falha ao ler specPath ${input.specPath}: ${(err as Error).message}`,
      );
    }
  }
  throw new ContextBundleSpecError('nem specText nem specPath fornecidos');
}

/**
 * Garante que o alvo cai dentro do run dir canonico (mesma disciplina do
 * workflow-artifacts da S06: o bundle so pode ser gravado no run dir). Resolve
 * symlink dos ancestrais existentes para barrar escape.
 */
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
      `context bundle fora do run dir (runDir=${canonicalRoot}, alvo=${fileName})`,
    );
  }
  return canonicalTarget;
}

/**
 * Monta o Context Bundle (5) e o persiste em `context-bundle.json` no run dir.
 * NAO valida freshness (isso e `checkBundleFreshness`, chamado antes de RODAR);
 * aqui so cria/atualiza o snapshot.
 */
export function buildContextBundle(
  input: BuildContextBundleInput,
  deps: ContextBundleDeps,
): BuildContextBundleResult {
  if (!isAbsolute(input.projectPath)) {
    throw new Error(`projectPath deve ser absoluto: ${input.projectPath}`);
  }

  const readTextFile = deps.readTextFile ?? defaultReadTextFile;
  const pathExists = deps.pathExists ?? ((p: string) => existsSync(p));
  const now = deps.now ?? defaultNow;
  const generateId = deps.generateId ?? defaultGenerateId;

  const specSource = resolveSpecText(input, readTextFile);
  const specSha256 = sha256Hex(specSource);

  const { packageScripts, hasBuildScript } = readPackageScripts(
    input.projectPath,
    readTextFile,
    pathExists,
  );

  const git: ContextBundleGitInfo = deps.probeGit
    ? deps.probeGit(input.projectPath)
    : { gitRoot: null, commitSha: null, worktreeHash: null };

  const repoGraph: ContextBundleRepoGraphInfo = deps.loadRepoGraph
    ? deps.loadRepoGraph(input.projectPath)
    : { repoGraphRunId: null, repoGraphPath: null, repoScanId: null };

  const agentCatalogSnapshot = deps.loadAgentCatalog();

  const bundle: DynamicWorkflowContextBundle = {
    id: generateId(specSha256),
    projectPath: input.projectPath,
    gitRoot: git.gitRoot,
    commitSha: git.commitSha,
    worktreeHash: git.worktreeHash,
    specPath: input.specPath ?? null,
    specSha256,
    repoGraphRunId: repoGraph.repoGraphRunId,
    repoGraphPath: repoGraph.repoGraphPath,
    repoScanId: repoGraph.repoScanId,
    relevantFiles: input.relevantFiles ?? [],
    protectedPaths: input.protectedPaths ?? [],
    baselineCommands: input.baselineCommands ?? [],
    baselineResults: input.baselineResults ?? [],
    knownGates: input.knownGates ?? [],
    agentCatalogSnapshot,
    createdBy: input.createdBy,
    packageScripts,
    hasBuildScript,
    createdAt: now(),
  };

  const bundlePath = resolveWithinRunDir(input.runDir, CONTEXT_BUNDLE_FILE);
  const parentDir = bundlePath.slice(0, bundlePath.lastIndexOf(sep)) || sep;
  mkdirSync(parentDir, { recursive: true });
  const serialized = JSON.stringify(bundle, null, 2);
  writeFileSync(bundlePath, serialized, 'utf8');

  logger.info(
    {
      projectPath: input.projectPath,
      bundlePath,
      specSha256,
      agents: agentCatalogSnapshot.length,
    },
    'context bundle montado e persistido',
  );

  return { bundle, bundlePath, sha256: sha256Hex(serialized) };
}

/** Resultado do freshness check (5). */
export interface BundleFreshnessReport {
  fresh: boolean;
  /** Codigos estaveis dos motivos de stale (telemetria/teste). */
  reasons: BundleFreshnessReason[];
}

export type BundleFreshnessReason =
  | 'project-missing'
  | 'spec-changed'
  | 'commit-changed'
  | 'relevant-file-missing'
  | 'agent-missing';

/** Entrada do freshness check (5/risco 9): compara o bundle com o estado atual. */
export interface BundleFreshnessInput {
  bundle: DynamicWorkflowContextBundle;
  /** SPEC atual em texto (para recomputar o sha e comparar). */
  currentSpecText?: string | null;
  /** Caminho da SPEC, quando `currentSpecText` ausente. */
  currentSpecPath?: string | null;
}

/**
 * Freshness check antes de RODAR (5): projectPath existe; specSha256 bate;
 * commit/worktree nao mudou; arquivos citados existem; agentes do catalogo
 * existem. Retorna os motivos de stale (vazio = fresh). Nao decide o que fazer
 * (refresh/abort): o create/runner decide.
 */
export function checkBundleFreshness(
  input: BundleFreshnessInput,
  deps: ContextBundleDeps,
): BundleFreshnessReport {
  const readTextFile = deps.readTextFile ?? defaultReadTextFile;
  const pathExists = deps.pathExists ?? ((p: string) => existsSync(p));
  const reasons: BundleFreshnessReason[] = [];
  const { bundle } = input;

  if (!pathExists(bundle.projectPath)) {
    reasons.push('project-missing');
  }

  // SPEC: recomputa o sha do texto atual e compara.
  let currentSpec: string | null = null;
  if (typeof input.currentSpecText === 'string') {
    currentSpec = input.currentSpecText;
  } else if (
    typeof input.currentSpecPath === 'string' &&
    input.currentSpecPath.length > 0 &&
    pathExists(input.currentSpecPath)
  ) {
    try {
      currentSpec = readTextFile(input.currentSpecPath);
    } catch {
      currentSpec = null;
    }
  }
  if (currentSpec !== null && sha256Hex(currentSpec) !== bundle.specSha256) {
    reasons.push('spec-changed');
  }

  // Commit: se o bundle tinha commitSha e o probe atual diverge, e stale.
  if (bundle.commitSha && deps.probeGit) {
    const git = deps.probeGit(bundle.projectPath);
    if (git.commitSha && git.commitSha !== bundle.commitSha) {
      reasons.push('commit-changed');
    }
  }

  // Arquivos relevantes citados precisam existir.
  for (const f of bundle.relevantFiles) {
    const abs = isAbsolute(f.path) ? f.path : join(bundle.projectPath, f.path);
    if (!pathExists(abs)) {
      reasons.push('relevant-file-missing');
      break;
    }
  }

  // Agentes do snapshot precisam existir no catalogo atual.
  if (bundle.agentCatalogSnapshot.length > 0) {
    const current = new Set(deps.loadAgentCatalog().map((a) => a.id));
    const missing = bundle.agentCatalogSnapshot.some((a) => !current.has(a.id));
    if (missing) {
      reasons.push('agent-missing');
    }
  }

  return { fresh: reasons.length === 0, reasons };
}
