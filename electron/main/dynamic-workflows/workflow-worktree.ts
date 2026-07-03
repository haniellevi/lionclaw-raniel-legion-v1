/**
 * dynamic-workflows/workflow-worktree.ts
 *
 * Workspace do run do Dynamic Workflow Pipe (SPEC-010, secao 8.6). Decide o MODO
 * de workspace pelo estado do projeto, prepara o terreno (git init + baseline
 * quando aplicavel), cria/recria a worktree dedicada do run e cuida do lock de
 * execucao + marcador de crash para cleanup seguro no proximo boot.
 *
 * Modos (8.6 tabela):
 *  - git com commits          -> 'run-worktree'  (ha o que proteger; worktree + merge gate)
 *  - vazio / HEAD unborn      -> 'fresh-project' (nada a proteger; desenvolve direto na branch)
 *  - codigo sem git           -> host faz git init + commit baseline e segue como 'run-worktree'
 *
 * A disciplina de commits do host (workflow-git.ts) vale IGUAL nos dois modos; e
 * ela, nao a worktree, que garante a invariante "dinheiro gasto nunca evapora".
 * A worktree e a camada EXTRA de protecao quando existe repo do usuario.
 *
 * Containment: NAO importa db.ts nem better-sqlite3 (armadilha ABI). Git roda via
 * o GitRunner injetavel de workflow-git.ts; filesystem via node:fs (testavel em
 * tmpdir). A persistencia de base_commit_sha/worktree_path/etc no run e do
 * runner (S11) via CRUD da S01 - aqui so calculamos e retornamos o estado.
 */

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { createLogger } from '../logger';
import type { DynamicWorkflowWorkspaceMode } from '../../../src/types/dynamic-workflow';
import {
  runGit,
  revParseHead,
  branchTipSha,
  type GitRunner,
  type GitBackoffOptions,
  WorkflowGitError,
  shortRunId,
  sprintBranchName,
  setLongpaths,
  runGitWithBackoff,
} from './workflow-git';

const logger = createLogger('dynamic-workflow-worktree');

/** Autor do commit baseline (mesma identidade do host, 8.6.1). */
const BASELINE_AUTHOR_NAME = 'LionClaw Workflow';
const BASELINE_AUTHOR_EMAIL = 'workflow@lionclaw.local';

/**
 * Estado do projeto detectado para o preflight (8.6). O preflight (S04) consome
 * isto para decidir o modo; a deteccao git em si mora aqui (S05).
 */
export type ProjectGitState =
  | 'git-with-commits' // repo existente com pelo menos 1 commit
  | 'git-unborn' // repo git inicializado mas HEAD unborn (zero commits)
  | 'empty' // pasta vazia (ou inexistente)
  | 'code-no-git'; // pasta com arquivos mas sem repositorio git

export interface ProjectStateProbe {
  state: ProjectGitState;
  /** Modo derivado do estado (8.6 tabela). */
  mode: DynamicWorkflowWorkspaceMode;
  /** Branch base atual quando ha repo com commits (ex: 'main'); null caso contrario. */
  baseBranch: string | null;
  /** True quando o host precisa fazer git init (code-no-git ou empty). */
  needsInit: boolean;
  /** True quando o host precisa fazer commit baseline (code-no-git com arquivos). */
  needsBaselineCommit: boolean;
}

/**
 * Detecta o estado do projeto e deriva o modo de workspace (8.6). Puro de
 * leitura: nao escreve nada (git init/baseline ficam em `prepareWorkspace`).
 */
export async function probeProjectState(
  projectPath: string,
  git: GitRunner = runGit,
): Promise<ProjectStateProbe> {
  if (!isAbsolute(projectPath)) {
    throw new WorkflowGitError(`projectPath deve ser absoluto: ${projectPath}`);
  }

  const exists = existsSync(projectPath);
  const isEmpty = !exists || isDirEmpty(projectPath);

  const insideRepo = exists ? await isGitRepo(projectPath, git) : false;

  if (insideRepo) {
    const hasCommit = await hasAnyCommit(projectPath, git);
    if (hasCommit) {
      const baseBranch = await currentBranch(projectPath, git);
      return {
        state: 'git-with-commits',
        mode: 'run-worktree',
        baseBranch,
        needsInit: false,
        needsBaselineCommit: false,
      };
    }
    // git inicializado, HEAD unborn -> fresh-project (nada a proteger nem base pra divergir).
    return {
      state: 'git-unborn',
      mode: 'fresh-project',
      baseBranch: null,
      needsInit: false,
      needsBaselineCommit: false,
    };
  }

  if (isEmpty) {
    // Pasta vazia -> fresh-project (host faz git init, desenvolve direto).
    return {
      state: 'empty',
      mode: 'fresh-project',
      baseBranch: null,
      needsInit: true,
      needsBaselineCommit: false,
    };
  }

  // Pasta com codigo mas SEM git -> protecao de graca: init + commit baseline e vira run-worktree.
  return {
    state: 'code-no-git',
    mode: 'run-worktree',
    baseBranch: null,
    needsInit: true,
    needsBaselineCommit: true,
  };
}

export interface PrepareWorkspaceInput {
  runId: string;
  projectPath: string;
  /** Probe ja calculado (do preflight); se ausente, recalcula. */
  probe?: ProjectStateProbe;
  /**
   * Raiz onde a worktree do run vai morar. Default:
   * `<projectPath>/.lionclaw/workflows/<runId>/worktree`. Sempre inclui runId
   * (8.6: "path inclui runId").
   */
  worktreeRoot?: string;
}

export interface WorkspaceHandle {
  runId: string;
  mode: DynamicWorkflowWorkspaceMode;
  /** Repo principal / repo do projeto (cwd da branch base). */
  repoRoot: string;
  baseBranch: string;
  baseCommitSha: string;
  /** Hash da arvore do commit base (auditoria de divergencia, 8.6). */
  baseWorktreeHash: string;
  /** Diretorio onde os agentes escrevem. No fresh-project = repoRoot; no worktree = worktree dedicada. */
  workspaceDir: string;
  /** Caminho da worktree (null no fresh-project). */
  worktreePath: string | null;
  /** Branch do run (null no fresh-project, onde se trabalha na branch principal). */
  worktreeBranch: string | null;
}

/** Nome da branch dedicada do run no modo worktree (8.6). */
export function runBranchName(runId: string): string {
  return `dynworkflow/${runId}`;
}

/** Diretorio padrao da worktree do run (sempre inclui runId). */
export function defaultWorktreeRoot(projectPath: string, runId: string): string {
  return join(projectPath, '.lionclaw', 'workflows', runId, 'worktree');
}

/**
 * Prepara o workspace do run conforme o modo (8.6):
 *  - fresh-project vazio/unborn: git init (se preciso), commit inicial vazio-base
 *    so quando necessario para ter um HEAD, trabalha direto na branch principal;
 *  - code-no-git: git init + commit baseline (codigo pre-existente vira baseline
 *    recuperavel) e segue como run-worktree;
 *  - run-worktree: captura baseCommitSha/baseWorktreeHash, cria worktree
 *    `dynworkflow/<runId>` numa branch propria, registra lock + marcador de crash.
 *
 * Idempotente o suficiente para resume: se a worktree do run ja existe e e
 * valida, reaproveita; se sumiu, `recreateWorktree` recria de baseCommitSha.
 */
export async function prepareWorkspace(
  input: PrepareWorkspaceInput,
  git: GitRunner = runGit,
): Promise<WorkspaceHandle> {
  const probe = input.probe ?? (await probeProjectState(input.projectPath, git));
  const repoRoot = input.projectPath;

  if (probe.needsInit) {
    if (!existsSync(repoRoot)) {
      mkdirSync(repoRoot, { recursive: true });
    }
    const init = await git(['init'], repoRoot);
    if (init.code !== 0) {
      throw new WorkflowGitError('falha em git init', init.stderr);
    }
  }

  if (probe.needsBaselineCommit) {
    await commitBaseline(repoRoot, input.runId, git);
  }

  // -------------------- fresh-project --------------------
  if (probe.mode === 'fresh-project') {
    // Garante um HEAD: se ainda nao ha commit (pasta vazia recem-init), cria um
    // commit raiz vazio para o run ter base de checkpoints. Se ja ha commit
    // (unborn falso ou baseline), reaproveita.
    let baseCommitSha: string;
    if (!(await hasAnyCommit(repoRoot, git))) {
      await commitEmptyRoot(repoRoot, input.runId, git);
    }
    baseCommitSha = await revParseHead(repoRoot, git);
    const baseBranch = (await currentBranch(repoRoot, git)) ?? 'main';
    const baseWorktreeHash = await treeHash(repoRoot, baseCommitSha, git);
    return {
      runId: input.runId,
      mode: 'fresh-project',
      repoRoot,
      baseBranch,
      baseCommitSha,
      baseWorktreeHash,
      workspaceDir: repoRoot, // desenvolve direto na branch principal
      worktreePath: null,
      worktreeBranch: null,
    };
  }

  // -------------------- run-worktree --------------------
  const baseBranch = probe.baseBranch ?? (await currentBranch(repoRoot, git)) ?? 'main';
  const baseCommitSha = await revParseHead(repoRoot, git);
  const baseWorktreeHash = await treeHash(repoRoot, baseCommitSha, git);
  const worktreePath = input.worktreeRoot ?? defaultWorktreeRoot(input.projectPath, input.runId);
  const branch = runBranchName(input.runId);

  await ensureWorktree(repoRoot, worktreePath, branch, baseCommitSha, git);
  writeRunLock(worktreePath, input.runId);

  return {
    runId: input.runId,
    mode: 'run-worktree',
    repoRoot,
    baseBranch,
    baseCommitSha,
    baseWorktreeHash,
    workspaceDir: worktreePath,
    worktreePath,
    worktreeBranch: branch,
  };
}

/**
 * Recria a worktree do run a partir de `baseCommitSha` quando ela sumiu (resume,
 * 8.6 + 10.3.5). O runner retoma do ultimo checkpoint bom apos isto. Se a
 * worktree ainda existe e e valida, e no-op. Remove qualquer registro orfao de
 * worktree antes de recriar (crash anterior).
 */
export async function recreateWorktree(
  params: { repoRoot: string; worktreePath: string; runId: string; baseCommitSha: string },
  git: GitRunner = runGit,
): Promise<void> {
  const branch = runBranchName(params.runId);
  // Limpa registro orfao no git (worktree sumiu do disco mas o git ainda a lista).
  await git(['worktree', 'prune'], params.repoRoot);
  await ensureWorktree(params.repoRoot, params.worktreePath, branch, params.baseCommitSha, git);
  writeRunLock(params.worktreePath, params.runId);
}

export interface CleanupInput {
  repoRoot: string;
  worktreePath: string;
  runId: string;
  /** Default false: remove a branch do run no cleanup. true preserva ("manter branch", 8.6.2 passo 5). */
  keepBranch?: boolean;
}

/**
 * Cleanup pos-merge da worktree e da branch (8.6.2 passo 5), com opcao de manter
 * a branch. Artifacts/DB/eventos NAO dependem da worktree e permanecem. Seguro
 * chamar mesmo se a worktree ja sumiu (idempotente).
 */
export async function cleanupWorktree(input: CleanupInput, git: GitRunner = runGit): Promise<void> {
  clearRunLock(input.worktreePath);
  // Remove a worktree (force: pode haver arquivos nao rastreados).
  await git(['worktree', 'remove', '--force', input.worktreePath], input.repoRoot);
  await git(['worktree', 'prune'], input.repoRoot);
  if (existsSync(input.worktreePath)) {
    rmSync(input.worktreePath, { recursive: true, force: true });
  }
  if (!input.keepBranch) {
    const branch = runBranchName(input.runId);
    const del = await git(['branch', '-D', branch], input.repoRoot);
    if (del.code !== 0) {
      // branch ja removida ou nunca existiu: nao e erro fatal de cleanup.
      logger.debug({ runId: input.runId, branch, stderr: del.stderr }, 'branch do run ja ausente no cleanup');
    }
  }
}

// ---------------------------------------------------------------------------
// F5b: worktree POR SPRINT (paralelismo, SPEC-010 secao 3.4 / 6.2.3 / D-3)
//
// Cada sprint paralelizavel roda na PROPRIA worktree/branch, com RAIZ CURTA
// (`<project>/.lionclaw/wf/<shortRunId>/s<idx>`) - NUNCA o runDir longo
// (`<project>/.lionclaw/workflows/<runId>/...`) como raiz, que estoura MAX_PATH
// 260 no Windows com N worktrees. Cap de comprimento + fallback pra temp;
// branch sanitizada; `core.longpaths=true`; backoff de lock no add; cleanup
// DETERMINISTICO. Tudo ABI-safe e injetavel (GitRunner + opts de backoff).
// ---------------------------------------------------------------------------

/**
 * Teto conservador de comprimento da RAIZ da worktree da sprint. Windows tem
 * MAX_PATH 260; reservamos folga para os paths INTERNOS (o git cria
 * `.git/worktrees/...`, e o codigo escrito pelo writer aninha sob a raiz). Se a
 * raiz curta ja passar deste teto, caimos no fallback de temp (raiz ainda mais
 * curta). 150 deixa ~110 chars para o conteudo aninhado.
 */
export const SPRINT_WORKTREE_ROOT_MAX_LEN = 150;

/**
 * Raiz curta da worktree da sprint (SPEC 6.2.3 a): `<project>/.lionclaw/wf/
 * <shortRunId>/s<idx>`. `shortRunId` = hash 6-8 char do runId (deterministico).
 * NAO usa o runDir longo. Se estourar o cap de comprimento, o chamador
 * (`prepareSprintWorktree`) cai no fallback de temp.
 */
export function defaultSprintWorktreePath(
  projectPath: string,
  runId: string,
  sprintIndex: number,
): string {
  return join(projectPath, '.lionclaw', 'wf', shortRunId(runId), `s${Math.max(0, Math.floor(sprintIndex))}`);
}

/**
 * Raiz de FALLBACK em temp (SPEC 6.2.3 a: "ou root em temp/appData curto, com
 * cap de comprimento e fallback pra temp se estourar"). `<tmpdir>/lcwf/
 * <shortRunId>/s<idx>` - tipicamente bem mais curto que o projeto (ex:
 * `/var/folders/.../T` no mac, `C:\\Users\\...\\AppData\\Local\\Temp` no Windows
 * - este ainda pode ser longo, mas e o melhor recurso disponivel sem AppData
 * dedicado, e o `core.longpaths` cobre o restante).
 */
export function tempSprintWorktreePath(runId: string, sprintIndex: number): string {
  return join(tmpdir(), 'lcwf', shortRunId(runId), `s${Math.max(0, Math.floor(sprintIndex))}`);
}

/**
 * Escolhe a raiz da worktree da sprint aplicando o CAP de comprimento (SPEC
 * 6.2.3 a): prefere a raiz curta sob o projeto; se ela estourar
 * `SPRINT_WORKTREE_ROOT_MAX_LEN`, cai pro temp. DETERMINISTICO (mesma entrada ->
 * mesma raiz; idempotente no resume).
 */
export function chooseSprintWorktreePath(
  projectPath: string,
  runId: string,
  sprintIndex: number,
  maxLen = SPRINT_WORKTREE_ROOT_MAX_LEN,
): { path: string; fellBackToTemp: boolean } {
  const preferred = defaultSprintWorktreePath(projectPath, runId, sprintIndex);
  if (preferred.length <= maxLen) {
    return { path: preferred, fellBackToTemp: false };
  }
  return { path: tempSprintWorktreePath(runId, sprintIndex), fellBackToTemp: true };
}

export interface PrepareSprintWorktreeInput {
  runId: string;
  /** Repo principal (cwd da branch base; mesmo `repoRoot` do WorkspaceHandle). */
  repoRoot: string;
  /** Raiz do projeto (base da raiz curta). Tipicamente = repoRoot no run-worktree. */
  projectPath: string;
  /** Indice 0-based da sprint (PlannedSprint.index). */
  sprintIndex: number;
  /** SHA base da worktree da sprint (tip do run quando a sprint comeca, 8.6). */
  baseCommitSha: string;
  /** Override da raiz (testes / casos especiais). Pula o cap/fallback. */
  worktreeRootOverride?: string;
  /** Opcoes de backoff de lock do `worktree add` (injetavel para teste). */
  backoff?: GitBackoffOptions;
}

export interface SprintWorktreeHandle {
  runId: string;
  sprintIndex: number;
  /** Diretorio da worktree da sprint (cwd dos writers da sprint). */
  worktreePath: string;
  /** Branch sanitizada da sprint (`dynworkflow/<runId>/s<idx>`). */
  branch: string;
  baseSha: string;
  /** True quando a raiz caiu no fallback de temp (raiz curta estourou o cap). */
  fellBackToTemp: boolean;
}

/**
 * Prepara a worktree DEDICADA de uma sprint paralela (SPEC 3.4 / 6.2.3 / D-3):
 *  - escolhe a RAIZ CURTA (cap + fallback temp);
 *  - sanitiza a branch (`dynworkflow/<runId>/s<idx>`, sem char invalido no Windows);
 *  - liga `core.longpaths=true` no repo;
 *  - cria a worktree com BACKOFF de lock (N worktrees competem pelo index.lock);
 *  - escreve o lock de execucao na worktree.
 *
 * Idempotente para resume: se a worktree ja existe e e valida, reaproveita; se a
 * branch ja existe, reaponta nela em vez de recriar. O ESTADO (worktree_path/
 * branch/base_sha) e persistido pelo CHAMADOR (runner) via o CRUD de F5a
 * (`updateDynamicWorkflowSprint`) - aqui so calculamos e criamos no disco.
 */
export async function prepareSprintWorktree(
  input: PrepareSprintWorktreeInput,
  git: GitRunner = runGit,
): Promise<SprintWorktreeHandle> {
  if (!isAbsolute(input.repoRoot)) {
    throw new WorkflowGitError(`repoRoot deve ser absoluto: ${input.repoRoot}`);
  }
  const chosen = input.worktreeRootOverride
    ? { path: input.worktreeRootOverride, fellBackToTemp: false }
    : chooseSprintWorktreePath(input.projectPath, input.runId, input.sprintIndex);
  const branch = sprintBranchName(input.runId, input.sprintIndex);

  // (c) longpaths no repo (no-op fora do Windows).
  await setLongpaths(input.repoRoot, git);

  await ensureSprintWorktree(
    input.repoRoot,
    chosen.path,
    branch,
    input.baseCommitSha,
    git,
    input.backoff,
  );
  writeRunLock(chosen.path, input.runId);

  return {
    runId: input.runId,
    sprintIndex: input.sprintIndex,
    worktreePath: chosen.path,
    branch,
    baseSha: input.baseCommitSha,
    fellBackToTemp: chosen.fellBackToTemp,
  };
}

/**
 * Cleanup DETERMINISTICO da worktree de UMA sprint (SPEC 6.2.3 e): prune +
 * remove + rmSync residual, opcionalmente remove a branch. Chamado no
 * fim/abort/pos-merge de cada sprint. Idempotente (seguro se a worktree ja
 * sumiu). Best-effort no nivel de cada passo: cleanup nunca deve estourar.
 */
export async function cleanupSprintWorktree(
  input: { repoRoot: string; worktreePath: string; runId: string; sprintIndex: number; keepBranch?: boolean },
  git: GitRunner = runGit,
): Promise<void> {
  clearRunLock(input.worktreePath);
  await git(['worktree', 'remove', '--force', input.worktreePath], input.repoRoot);
  await git(['worktree', 'prune'], input.repoRoot);
  if (existsSync(input.worktreePath)) {
    rmSync(input.worktreePath, { recursive: true, force: true });
  }
  if (!input.keepBranch) {
    const branch = sprintBranchName(input.runId, input.sprintIndex);
    const del = await git(['branch', '-D', branch], input.repoRoot);
    if (del.code !== 0) {
      logger.debug(
        { runId: input.runId, branch, stderr: del.stderr },
        'branch da sprint ja ausente no cleanup',
      );
    }
  }
}

/**
 * Cria a worktree da sprint no path/branch dados, com BACKOFF de lock (SPEC
 * 6.2.3 d) no `worktree add`. Reaproveita worktree/branch ja existentes (resume).
 */
async function ensureSprintWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string,
  baseCommitSha: string,
  git: GitRunner,
  backoff?: GitBackoffOptions,
): Promise<void> {
  if (existsSync(join(worktreePath, '.git'))) {
    return;
  }
  const parent = join(worktreePath, '..');
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true });
  }
  const branchExists = (await branchTipSha(repoRoot, branch, git)) !== null;
  const args = branchExists
    ? ['worktree', 'add', worktreePath, branch]
    : ['worktree', 'add', '-b', branch, worktreePath, baseCommitSha];
  const res = await runGitWithBackoff(args, repoRoot, git, backoff);
  if (res.code !== 0) {
    throw new WorkflowGitError(`falha em git worktree add da sprint (${branch})`, res.stderr);
  }
}

// ---------------------------------------------------------------------------
// Lock de execucao + marcador de crash (8.6: "crash deixa marcador para cleanup
// seguro no proximo boot")
// ---------------------------------------------------------------------------

/** Nome do arquivo de lock dentro da worktree. */
const RUN_LOCK_FILE = '.lionclaw-workflow-run.lock';

export interface RunLockInfo {
  runId: string;
  pid: number;
  startedAt: string;
}

/**
 * Escreve o lock de execucao na worktree. Presenca do lock no proximo boot, sem
 * o processo dono vivo, sinaliza crash -> cleanup seguro (recovery 10.3). O lock
 * NAO e persistido no DB (intencional, mesmo criterio do lock per-project dos
 * pipes): restart = unlock implicito da camada de RAM, e o marcador de disco
 * permite o boot recovery saber que a worktree precisa de revalidacao.
 */
export function writeRunLock(worktreePath: string, runId: string): void {
  if (!existsSync(worktreePath)) {
    return;
  }
  const info: RunLockInfo = { runId, pid: process.pid, startedAt: new Date().toISOString() };
  writeFileSync(join(worktreePath, RUN_LOCK_FILE), JSON.stringify(info), 'utf8');
}

/** Le o marcador de crash da worktree, se presente. */
export function readRunLock(worktreePath: string): RunLockInfo | null {
  const file = join(worktreePath, RUN_LOCK_FILE);
  if (!existsSync(file)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as RunLockInfo;
  } catch {
    return null;
  }
}

/** Remove o lock (cleanup normal ou apos recovery). Idempotente. */
export function clearRunLock(worktreePath: string): void {
  const file = join(worktreePath, RUN_LOCK_FILE);
  if (existsSync(file)) {
    try {
      unlinkSync(file);
    } catch {
      // best-effort: lock orfao nao bloqueia o cleanup.
    }
  }
}

/**
 * True quando a worktree tem lock mas o processo dono nao e o atual (marcador de
 * crash de um boot anterior). O boot recovery usa isto para saber que a worktree
 * precisa ser revalidada/recriada antes de retomar.
 */
export function isCrashMarkerStale(worktreePath: string): boolean {
  const lock = readRunLock(worktreePath);
  if (!lock) {
    return false;
  }
  return lock.pid !== process.pid;
}

// ---------------------------------------------------------------------------
// Helpers git/fs internos
// ---------------------------------------------------------------------------

function isDirEmpty(dir: string): boolean {
  try {
    return readdirSync(dir).filter((n) => n !== '.git').length === 0;
  } catch {
    return true;
  }
}

async function isGitRepo(dir: string, git: GitRunner): Promise<boolean> {
  const res = await git(['rev-parse', '--is-inside-work-tree'], dir);
  return res.code === 0 && res.stdout.trim() === 'true';
}

async function hasAnyCommit(dir: string, git: GitRunner): Promise<boolean> {
  const res = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], dir);
  return res.code === 0 && res.stdout.trim().length > 0;
}

async function currentBranch(dir: string, git: GitRunner): Promise<string | null> {
  const res = await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir);
  if (res.code !== 0) {
    return null;
  }
  const name = res.stdout.trim();
  return name.length > 0 && name !== 'HEAD' ? name : null;
}

async function treeHash(dir: string, commitSha: string, git: GitRunner): Promise<string> {
  const res = await git(['rev-parse', `${commitSha}^{tree}`], dir);
  if (res.code !== 0) {
    throw new WorkflowGitError('falha ao obter tree hash do commit base', res.stderr);
  }
  return res.stdout.trim();
}

function baselineEnvArgs(): string[] {
  return ['-c', `user.name=${BASELINE_AUTHOR_NAME}`, '-c', `user.email=${BASELINE_AUTHOR_EMAIL}`];
}

/** Commit baseline do codigo pre-existente (code-no-git -> recuperavel, 8.6). */
async function commitBaseline(dir: string, runId: string, git: GitRunner): Promise<void> {
  const add = await git(['add', '-A'], dir);
  if (add.code !== 0) {
    throw new WorkflowGitError('falha em git add -A do baseline', add.stderr);
  }
  const commit = await git(
    [...baselineEnvArgs(), 'commit', '-m', `wf-baseline(${runId}): snapshot inicial do projeto`],
    dir,
  );
  if (commit.code !== 0) {
    // Se nao havia nada para commitar, cai num commit raiz vazio para garantir HEAD.
    await commitEmptyRoot(dir, runId, git);
  }
}

/** Commit raiz vazio para garantir um HEAD em projeto fresh sem arquivos. */
async function commitEmptyRoot(dir: string, runId: string, git: GitRunner): Promise<void> {
  const commit = await git(
    [...baselineEnvArgs(), 'commit', '--allow-empty', '-m', `wf-baseline(${runId}): repositorio inicial`],
    dir,
  );
  if (commit.code !== 0) {
    throw new WorkflowGitError('falha no commit raiz do fresh-project', commit.stderr);
  }
}

/**
 * Garante a worktree do run no path/branch dados, a partir de baseCommitSha. Se
 * a branch ja existe (resume), reaproveita; senao cria. Se o path ja contem uma
 * worktree valida, e no-op.
 */
async function ensureWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string,
  baseCommitSha: string,
  git: GitRunner,
): Promise<void> {
  // Worktree ja presente e registrada? Reaproveita.
  if (existsSync(join(worktreePath, '.git'))) {
    return;
  }
  // Garante o diretorio pai.
  const parent = join(worktreePath, '..');
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true });
  }
  const branchExists = (await branchTipSha(repoRoot, branch, git)) !== null;
  const args = branchExists
    ? ['worktree', 'add', worktreePath, branch]
    : ['worktree', 'add', '-b', branch, worktreePath, baseCommitSha];
  const res = await git(args, repoRoot);
  if (res.code !== 0) {
    throw new WorkflowGitError(`falha em git worktree add (${branch})`, res.stderr);
  }
}
