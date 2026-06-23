/**
 * dynamic-workflows/workflow-git.ts
 *
 * Disciplina de git do HOST para o Dynamic Workflow Pipe (SPEC-010, secao 8.6.1
 * e 8.6.2). Quem commita durante o run e o runner (host), deterministicamente,
 * com autor proprio. Os agentes de node NUNCA recebem git de escrita; este
 * modulo e o unico lugar que materializa commits/reset/merge do workflow.
 *
 * Invariante critica (8.6, regra 10 da Leitura Rapida): "dinheiro gasto nunca
 * evapora". Cada node writer concluido vira um commit; toda interrupcao vira um
 * commit WIP. O reset de node/rodada e `git reset --hard` ao commit do node
 * anterior (13.8). O merge pos-gate e squash host-controlado com checagem de
 * divergencia da base (8.6.2): base parada -> squash direto; base andou + limpo
 * -> staging SEM tocar a base (re-checks sinalizados); conflito -> NUNCA
 * auto-resolve, retorna o estado para o closer/manual/abort. Push NUNCA.
 *
 * Excecao nomeada de 8.6.1: o closer (8.8) e o unico agente com git de escrita,
 * sob guard proprio; ele nao passa por aqui (vive fora do grafo).
 *
 * Containment: este arquivo NAO importa db.ts nem better-sqlite3 (armadilha ABI
 * dos testes); git roda por subprocess via um GitRunner injetavel, o que permite
 * testar com repos reais em tmpdir sob vitest/Node. O path guard canonico
 * (symlink/realpath, secao 8.5) e responsabilidade do adapter/runner; aqui a
 * validacao de writeSet e por glob deterministico sobre os paths que o diff de
 * commit ja produziu (touched-files), que e a contencao pos-hoc da 8.6/7.4.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createLogger } from '../logger';
import { nonInteractiveGitEnv } from './workflow-git-env';

const logger = createLogger('dynamic-workflow-git');
const execFileAsync = promisify(execFile);

/** Autor padrao dos commits do host (8.6.1). */
export const WORKFLOW_GIT_AUTHOR_NAME = 'LionClaw Workflow';
export const WORKFLOW_GIT_AUTHOR_EMAIL = 'workflow@lionclaw.local';

/**
 * Resultado bruto de uma invocacao git. `code` 0 = sucesso; demais valores sao
 * tratados pelo chamador (alguns comandos esperam exit nao-zero, ex: diff com
 * mudancas, merge com conflito).
 */
export interface GitRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Abstracao injetavel da execucao de git. A implementacao real usa subprocess
 * (`runGit`); os testes podem injetar a real (repos em tmpdir) ou uma fake.
 * Toda chamada recebe o `cwd` explicito (worktree, repo principal ou repo do
 * projeto, conforme o estado do run) - este modulo nunca assume cwd implicito.
 */
export type GitRunner = (args: string[], cwd: string) => Promise<GitRunResult>;

/**
 * GitRunner padrao: roda o binario `git` por subprocess. Nunca herda variaveis
 * de ambiente de identidade (autor/committer sao passados explicitos por
 * comando de commit), e desliga prompts interativos.
 *
 * SM-28: o env nao-interativo (terminal prompt OFF, ssh BatchMode/host-key
 * accept-new, askpass /bin/false) vem de `nonInteractiveGitEnv` para que o git do
 * host NUNCA pendure num prompt de host-key/credencial - mesma protecao aplicada
 * aos gates e ao Bash dos agentes de node.
 */
export const runGit: GitRunner = async (args, cwd) => {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
      env: nonInteractiveGitEnv(),
    });
    return { code: 0, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? '',
    };
  }
};

/** Erro tipado do dominio de git do workflow (fluxo normal retorna estado, nao throw - mas erros estruturais sobem tipados). */
export class WorkflowGitError extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'WorkflowGitError';
  }
}

/** Argumentos de identidade do autor/committer do host, injetados por commit. */
function authorEnvArgs(): string[] {
  return [
    '-c',
    `user.name=${WORKFLOW_GIT_AUTHOR_NAME}`,
    '-c',
    `user.email=${WORKFLOW_GIT_AUTHOR_EMAIL}`,
  ];
}

/**
 * Mensagem padrao do commit de node writer concluido (8.6.1):
 * `wf(<runId>): <nodeId> attempt <n>`.
 */
export function nodeCommitMessage(runId: string, nodeId: string, attempt: number): string {
  return `wf(${runId}): ${nodeId} attempt ${attempt}`;
}

/**
 * Mensagem padrao do commit WIP em interrupcao (8.6.1):
 * `wf-wip(<runId>): <nodeId> attempt <n> interrupted`.
 */
export function wipCommitMessage(runId: string, nodeId: string, attempt: number): string {
  return `wf-wip(${runId}): ${nodeId} attempt ${attempt} interrupted`;
}

/**
 * Mensagem padrao do squash merge pos-gate (8.6.2 passo 2):
 * `wf(<name>): <resumo do delivery> (run <runId>)`.
 */
export function squashCommitMessage(name: string, deliverySummary: string, runId: string): string {
  return `wf(${name}): ${deliverySummary} (run ${runId})`;
}

// ---------------------------------------------------------------------------
// Commits do host
// ---------------------------------------------------------------------------

export interface NodeCommitInput {
  runId: string;
  nodeId: string;
  attempt: number;
  /** Worktree (ou repo do projeto no modo fresh) onde commitar. */
  cwd: string;
}

export interface CommitResult {
  /** SHA do commit criado, ou null quando nao havia nada a commitar. */
  sha: string | null;
  /** True quando o working tree estava limpo (nenhum commit gerado). */
  empty: boolean;
}

/**
 * Commit do HOST ao fim de um node writer concluido (8.6.1). Faz
 * `git add -A` + commit com autor proprio e mensagem padrao. Se o working tree
 * estiver limpo (writer que so leu, ou ja commitado), retorna `empty: true` sem
 * criar commit vazio - o commit de node e unidade de diff/rollback, nao
 * marcador de fase.
 */
export async function commitNode(input: NodeCommitInput, git: GitRunner = runGit): Promise<CommitResult> {
  return commitAll(input.cwd, nodeCommitMessage(input.runId, input.nodeId, input.attempt), git);
}

/**
 * Commit WIP em interrupcao de attempt (limite de provider, pause, crash
 * detectado - 8.6.1). Garante que nada do que o writer escreveu se perde, mesmo
 * que a proxima attempt faca besteira (da pra voltar ao WIP).
 */
export async function commitWip(input: NodeCommitInput, git: GitRunner = runGit): Promise<CommitResult> {
  return commitAll(input.cwd, wipCommitMessage(input.runId, input.nodeId, input.attempt), git);
}

/** Implementacao comum de add-all + commit com autor do host. */
async function commitAll(cwd: string, message: string, git: GitRunner): Promise<CommitResult> {
  // `git add -A` pode falhar por hiccup TRANSITORIO no working tree: index.lock
  // recem-liberado, scan do Spotlight / `.DS_Store` no macOS, FS ocupado. Visto
  // no 1o smoke real: falhou UMA vez (matou um node coder que ja tinha custado
  // ~$2.6) e logo depois a worktree estava limpa e `git add -A` voltava 0. Uma
  // retry imediata recupera o transitorio; erro PERSISTENTE (disco cheio, repo
  // corrompido) ainda falha na 2a e propaga COM o stderr (que antes se perdia -
  // o WorkflowGitError so guardava a mensagem generica).
  let add = await git(['add', '-A'], cwd);
  if (add.code !== 0) {
    add = await git(['add', '-A'], cwd);
  }
  if (add.code !== 0) {
    throw new WorkflowGitError(`falha em git add -A: ${add.stderr}`, add.stderr);
  }
  // Nada staged -> nao cria commit vazio.
  const staged = await git(['diff', '--cached', '--name-only'], cwd);
  if (staged.code !== 0) {
    throw new WorkflowGitError('falha em git diff --cached', staged.stderr);
  }
  if (staged.stdout.trim().length === 0) {
    return { sha: null, empty: true };
  }
  const commit = await git([...authorEnvArgs(), 'commit', '-m', message], cwd);
  if (commit.code !== 0) {
    throw new WorkflowGitError('falha em git commit', commit.stderr);
  }
  const head = await revParseHead(cwd, git);
  return { sha: head, empty: false };
}

/** SHA do HEAD atual do cwd. Lanca se nao houver commit (HEAD unborn). */
export async function revParseHead(cwd: string, git: GitRunner = runGit): Promise<string> {
  const res = await git(['rev-parse', 'HEAD'], cwd);
  if (res.code !== 0) {
    throw new WorkflowGitError('falha em git rev-parse HEAD', res.stderr);
  }
  return res.stdout.trim();
}

// ---------------------------------------------------------------------------
// touched-files: diff por node + validacao de writeSet
// ---------------------------------------------------------------------------

/** Conteudo persistido em `touched-files.json` por node (deriva dos commits). */
export interface TouchedFilesReport {
  runId: string;
  nodeId: string;
  attempt: number;
  /** Commit anterior (base do diff); null no primeiro commit do run. */
  fromSha: string | null;
  /** Commit do node (alvo do diff). */
  toSha: string;
  /** Paths relativos ao repo, ordenados. */
  files: string[];
  /** Paths fora do writeSet do node (8.6/7.4): node falha salvo gate de escopo. */
  outsideWriteSet: string[];
}

/**
 * Calcula os arquivos tocados entre dois commits de node (8.6.1). `fromSha` null
 * usa a arvore vazia (primeiro commit do run), de modo que o primeiro node tem
 * touched-files completo. Os paths sao relativos a raiz do repo.
 */
export async function computeTouchedFiles(
  cwd: string,
  fromSha: string | null,
  toSha: string,
  git: GitRunner = runGit,
): Promise<string[]> {
  const range = fromSha ? `${fromSha}..${toSha}` : toSha;
  // diff-tree -r --no-commit-id --name-only enumera os paths do range/commit.
  const args = fromSha
    ? ['diff', '--name-only', range]
    : ['diff-tree', '-r', '--no-commit-id', '--name-only', '--root', toSha];
  const res = await git(args, cwd);
  if (res.code !== 0) {
    throw new WorkflowGitError('falha ao calcular touched-files', res.stderr);
  }
  return res.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort();
}

/**
 * Monta o relatorio touched-files do node validado contra o writeSet (8.6/7.4).
 * Um writeSet vazio significa "nenhuma escrita permitida": qualquer arquivo
 * tocado fica fora. A validacao e por glob deterministico (matchWriteSet); a
 * canonicalizacao de path/symlink (8.5) e do path guard do adapter/runner.
 */
export async function buildTouchedFilesReport(
  params: {
    runId: string;
    nodeId: string;
    attempt: number;
    cwd: string;
    fromSha: string | null;
    toSha: string;
    writeSet: string[];
  },
  git: GitRunner = runGit,
): Promise<TouchedFilesReport> {
  // SM-29: arquivos INTERNOS do workflow (o run-lock `.lionclaw-workflow-run.lock`,
  // `.lionclaw/`) vivem na worktree mas NAO sao output do agente - quem os escreve
  // e o proprio run. Atribui-los ao node fazia o writer falhar por "fora do
  // writeSet" (failure_class logic) mesmo com o codigo perfeito e os validadores
  // passando, e o loop de dev churnava sem nunca convergir. Removidos da contagem.
  // SM-38: alem dos internos do workflow (SM-29), excluimos os arquivos
  // GITIGNORED (node_modules, dist, logs, e os TEMPORARIOS que o proprio agente
  // cria pra se autovalidar e gitignora - ex: `.verify.mjs`/`.tmp-verify.mjs`).
  // Um arquivo gitignored NAO entra no commit do merge, logo nao e entregavel:
  // atribui-lo ao writer fazia o node falhar por "fora do writeSet" e o loop de
  // dev churnava (o contador subia a cada rodada conforme o agente deixava mais
  // temp). So contam contra o writeSet os arquivos que de fato seriam entregues.
  const nonInternal = (
    await computeTouchedFiles(params.cwd, params.fromSha, params.toSha, git)
  ).filter((f) => !isInternalWorkflowFile(f) && !isBuildArtifact(f));
  const files = await filterGitIgnoredFiles(params.cwd, nonInternal, git);
  const outsideWriteSet = files.filter((f) => !matchWriteSet(f, params.writeSet));
  if (outsideWriteSet.length > 0) {
    logger.warn(
      { runId: params.runId, nodeId: params.nodeId, outsideWriteSet },
      'node tocou arquivos fora do writeSet (8.6/7.4)',
    );
  }
  return {
    runId: params.runId,
    nodeId: params.nodeId,
    attempt: params.attempt,
    fromSha: params.fromSha,
    toSha: params.toSha,
    files,
    outsideWriteSet,
  };
}

/**
 * SM-29: arquivos INTERNOS do workflow que vivem na worktree mas NAO sao output
 * do agente - o run escreve `.lionclaw-workflow-run.lock` (marcador/lock) e usa
 * `.lionclaw/` como bookkeeping. Atribui-los ao node reprovava o writer no check
 * de writeSet (failure_class logic) e travava o loop de dev. Excluidos da
 * contagem de "tocados". (Funcao hoisted; consts inicializadas no load do modulo,
 * antes de qualquer chamada em runtime.)
 */
const INTERNAL_WORKFLOW_PATH_PREFIXES = ['.lionclaw/', '.lionclaw\\'];
const INTERNAL_WORKFLOW_FILES = new Set([
  '.lionclaw-workflow-run.lock',
  // SM-38: arquivos TRANSITORIOS que o agente cria pra se autovalidar (ele nao
  // consegue rodar npm/tsc nativo no sandbox - SM-39 -, entao escreve um script
  // temporario, roda e descarta). NAO sao entregaveis. Cobre o caso da rodada 0
  // (antes do agente gitignora-los); rodadas seguintes + node_modules/dist sao
  // pegos por filterGitIgnoredFiles. Quando o SM-39 deixar o coder validar
  // nativamente, esses temp deixam de existir.
  '.verify.mjs',
  '.tmp-verify.mjs',
]);
function isInternalWorkflowFile(file: string): boolean {
  const f = file.replace(/^\.\//, '');
  return (
    INTERNAL_WORKFLOW_FILES.has(f) ||
    INTERNAL_WORKFLOW_PATH_PREFIXES.some((prefix) => f.startsWith(prefix))
  );
}

/**
 * SM-38b: artefatos de BUILD / dependencias (dist, node_modules, .tsbuildinfo,
 * coverage, caches de bundler). NUNCA sao entregaveis escritos a mao - sao saida de
 * `pnpm build`/tsc/bundler, regeneraveis a partir do source e NAO devem ir pro
 * commit do merge. O design original (SM-38) confiava SO no `.gitignore`
 * (filterGitIgnoredFiles) para exclui-los; mas num monorepo NOVO (sprint 1 de
 * fundacao) o `.gitignore` ainda nao existe, entao o build inteiro (dezenas de
 * `dist/**` .js/.d.ts/.map/.tsbuildinfo) caia "fora do writeSet" e reprovava o node
 * (failure_class logic) mesmo com o codigo-fonte correto. Excluimos por PADRAO,
 * sem depender de git, cobrindo o caso chicken-and-egg do repo recem-criado.
 */
const BUILD_ARTIFACT_DIR_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.vite',
  '.svelte-kit',
]);
function isBuildArtifact(file: string): boolean {
  const f = file.replace(/^\.\//, '');
  if (f.endsWith('.tsbuildinfo')) return true;
  // So contam os SEGMENTOS DE DIRETORIO (o nome do arquivo final nao decide:
  // `src/dist.ts` e codigo-fonte; `pkg/dist/x.js` e build).
  const dirSegments = f.split('/').slice(0, -1);
  return dirSegments.some((seg) => BUILD_ARTIFACT_DIR_SEGMENTS.has(seg));
}

/**
 * SM-38: remove da contagem de "tocados" os arquivos cobertos pelo `.gitignore` do
 * projeto (node_modules, dist, logs, e os TEMPORARIOS que o agente cria pra
 * validar e gitignora - ex: `.verify.mjs`). Um arquivo gitignored NAO entra no
 * commit do merge, logo nao e entregavel: atribui-lo ao writer reprovava o node
 * por "fora do writeSet" e travava/encarecia o loop de dev. Usa `git check-ignore
 * --no-index` (casa o PADRAO mesmo que o arquivo tenha sido staged pelo agente).
 *
 * Fail-safe ESTRITO: qualquer erro/inconclusao do git mantem TODOS os arquivos na
 * contagem (NUNCA enfraquece o guard silenciosamente). `runGit` nao lanca em exit
 * nao-zero: code 0 = ha >=1 ignorado (stdout lista); 1 = nenhum; outro = erro.
 */
async function filterGitIgnoredFiles(
  cwd: string,
  files: string[],
  git: GitRunner,
): Promise<string[]> {
  if (files.length === 0) return files;
  try {
    const res = await git(['check-ignore', '--no-index', '--', ...files], cwd);
    if (res.code !== 0 && res.code !== 1) return files; // erro do git -> estrito
    if (res.code === 1) return files; // nenhum ignorado
    const ignored = new Set(
      res.stdout
        .split('\n')
        .map((l) => l.trim().replace(/^\.\//, ''))
        .filter((l) => l.length > 0),
    );
    if (ignored.size === 0) return files;
    return files.filter((f) => !ignored.has(f.replace(/^\.\//, '')));
  } catch {
    return files; // fail-safe estrito
  }
}

/**
 * Match de um path (relativo a raiz do repo, separador `/`) contra um writeSet
 * de globs. Suporta `**` (qualquer profundidade, incl. zero segmentos), `*`
 * (qualquer coisa exceto `/`) e `?` (um caractere exceto `/`). Deterministico,
 * sem dependencia externa. Um padrao identico ao path (sem curinga) casa exato.
 */
export function matchWriteSet(path: string, writeSet: string[]): boolean {
  const normalized = normalizeRel(path);
  for (const pattern of writeSet) {
    if (globMatch(normalizeRel(pattern), normalized)) {
      return true;
    }
  }
  return false;
}

/** Normaliza para separador `/` e remove `./` e barras duplicadas/iniciais. */
function normalizeRel(p: string): string {
  return p
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/')
    .replace(/^\//, '');
}

/** Glob -> RegExp ancorado, com semantica de `**` cobrindo zero ou mais segmentos. */
function globMatch(pattern: string, value: string): boolean {
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        // `**` ou `**/` -> qualquer coisa incluindo `/` (e zero segmentos).
        i++;
        if (pattern[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else {
          re += '.*';
        }
      } else {
        // `*` -> qualquer coisa exceto separador.
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  re += '$';
  return new RegExp(re).test(value);
}

// ---------------------------------------------------------------------------
// Reset de node/rodada (13.8)
// ---------------------------------------------------------------------------

/**
 * Reset de node/rodada: `git reset --hard` ao commit do node anterior (13.8).
 * Usado quando o agente "fez besteira no codigo" - o estrago de um node fica
 * isolado entre commits de node, entao voltar e deterministico. O chamador (o
 * runner) passa o SHA do commit do node anterior (do checkpoint). A nova attempt
 * recomeca desse ponto.
 */
export async function resetToCommit(cwd: string, sha: string, git: GitRunner = runGit): Promise<void> {
  const res = await git(['reset', '--hard', sha], cwd);
  if (res.code !== 0) {
    throw new WorkflowGitError(`falha em git reset --hard ${sha}`, res.stderr);
  }
}

// ---------------------------------------------------------------------------
// Merge pos-gate (8.6.2)
// ---------------------------------------------------------------------------

/** Resultado do merge pos-gate aprovado (8.6.2). */
export type MergeOutcome =
  | {
      kind: 'squashed';
      mergeSha: string;
      baseAdvanced: false;
      /**
       * Entrega VAZIA: o run nao produziu commit/diff alem da base e o merge e
       * no-op (a base ja e o resultado). Sem este caminho, aprovar o gate de
       * uma entrega vazia estourava "nothing to commit" como WorkflowGitError.
       */
      empty?: true;
    }
  | { kind: 'staged'; stagingSha: string; baseAdvanced: true; recheckRequired: true }
  | { kind: 'conflict'; baseAdvanced: boolean; conflicted: true; conflictPaths: string[] };

export interface SquashMergeInput {
  /** Repo principal (cwd da branch base). */
  cwd: string;
  /** Branch base que recebe a entrega (ex: 'main'). */
  baseBranch: string;
  /** Branch do run (ex: 'dynworkflow/<runId>'). */
  runBranch: string;
  /** SHA da base no momento em que o run comecou (8.6: captura antes de Implementar). */
  baseCommitSha: string;
  /** Nome e resumo para a mensagem do squash. */
  name: string;
  deliverySummary: string;
  runId: string;
  /**
   * Nome da branch de staging quando a base ja andou (passo 3). Default:
   * `dynworkflow-staging/<runId>`. No merge ORDENADO por sprint (F5b) cada sprint
   * precisa de um nome UNICO (`dynworkflow-staging/<runId>/s<idx>`) - sem isso, a
   * staging de uma sprint sobrescreve a da anterior (`git branch -f`) e o codigo
   * staged some antes de chegar na base (data loss).
   */
  stagingBranch?: string;
}

/**
 * Merge pos-gate host-controlado (8.6.2), so chamado quando o gate humano de
 * merge APROVA. Decide pela divergencia da base:
 *
 * - base NAO andou desde `baseCommitSha` -> squash merge direto na base, um
 *   unico commit limpo (passo 2). O historico interno colapsa.
 * - base ANDOU, merge LIMPO -> staging branch (sem tocar a base), sinaliza
 *   re-checks automaticos (passo 3); quem conclui o merge apos os re-checks
 *   verdes e o runner (`finalizeStagedMerge`).
 * - base ANDOU, CONFLITO -> NUNCA auto-resolve (passo 4): retorna os paths em
 *   conflito; o caminho default e o closer. A branch do run fica viva.
 *
 * Push NUNCA (passo 6).
 */
export async function squashMergePostGate(
  input: SquashMergeInput,
  git: GitRunner = runGit,
): Promise<MergeOutcome> {
  const currentBase = await branchTipSha(input.cwd, input.baseBranch, git);
  const baseAdvanced = currentBase !== null && currentBase !== input.baseCommitSha;

  // Entrega vazia (zero commits do run alem da base): merge e no-op. Visto no
  // primeiro smoke real: todos os nodes falharam, o humano aprovou o gate mesmo
  // assim e o commit do squash estourava "nothing to commit".
  const ahead = await git(
    ['rev-list', '--count', `${input.baseBranch}..${input.runBranch}`],
    input.cwd,
  );
  if (ahead.code === 0 && ahead.stdout.trim() === '0') {
    return {
      kind: 'squashed',
      mergeSha: currentBase ?? input.baseCommitSha,
      baseAdvanced: false,
      empty: true,
    };
  }

  if (!baseAdvanced) {
    // Passo 2: base parada -> squash direto na base.
    await checkout(input.cwd, input.baseBranch, git);
    const squash = await git(['merge', '--squash', input.runBranch], input.cwd);
    if (squash.code !== 0) {
      // Base parada nao deveria conflitar; se conflitar, trata como friccao.
      const conflictPaths = await unmergedPaths(input.cwd, git);
      await abortMergeAttempt(input.cwd, git);
      return { kind: 'conflict', baseAdvanced: false, conflicted: true, conflictPaths };
    }
    // Squash sem NADA staged (commits que netam diff zero): no-op, nao commita.
    const stagedDiff = await git(['diff', '--cached', '--quiet'], input.cwd);
    if (stagedDiff.code === 0) {
      const headSha = await revParseHead(input.cwd, git);
      return { kind: 'squashed', mergeSha: headSha, baseAdvanced: false, empty: true };
    }
    const commit = await git(
      [...authorEnvArgs(), 'commit', '-m', squashCommitMessage(input.name, input.deliverySummary, input.runId)],
      input.cwd,
    );
    if (commit.code !== 0) {
      throw new WorkflowGitError('falha no commit do squash merge', commit.stderr);
    }
    const mergeSha = await revParseHead(input.cwd, git);
    return { kind: 'squashed', mergeSha, baseAdvanced: false };
  }

  // Passo 3/4: base andou -> merge em STAGING, sem tocar a base.
  const stagingBranch = input.stagingBranch ?? `dynworkflow-staging/${input.runId}`;
  // Cria a staging a partir do tip ATUAL da base e tenta trazer o conteudo do run.
  await git(['branch', '-f', stagingBranch, input.baseBranch], input.cwd);
  await checkout(input.cwd, stagingBranch, git);
  const squashIntoStaging = await git(['merge', '--squash', input.runBranch], input.cwd);
  if (squashIntoStaging.code !== 0) {
    // Passo 4: CONFLITO - nunca auto-resolve.
    const conflictPaths = await unmergedPaths(input.cwd, git);
    await abortMergeAttempt(input.cwd, git);
    await checkout(input.cwd, input.baseBranch, git);
    // staging fica viva para inspecao; branch do run permanece.
    return { kind: 'conflict', baseAdvanced: true, conflicted: true, conflictPaths };
  }
  // Squash limpo mas VAZIO na staging: no-op; desfaz a staging e segue como base.
  const stagedIntoStagingDiff = await git(['diff', '--cached', '--quiet'], input.cwd);
  if (stagedIntoStagingDiff.code === 0) {
    await checkout(input.cwd, input.baseBranch, git);
    await git(['branch', '-D', stagingBranch], input.cwd);
    return {
      kind: 'squashed',
      mergeSha: currentBase ?? input.baseCommitSha,
      baseAdvanced: false,
      empty: true,
    };
  }
  // Passo 3: merge LIMPO em staging -> commit do squash na staging, re-checks pendentes.
  const stagingCommit = await git(
    [
      ...authorEnvArgs(),
      'commit',
      '-m',
      `${squashCommitMessage(input.name, input.deliverySummary, input.runId)} [staging]`,
    ],
    input.cwd,
  );
  if (stagingCommit.code !== 0) {
    // Nada para commitar (base ja contem o conteudo): tratamos como concluido sem re-check.
    const tip = await branchTipSha(input.cwd, stagingBranch, git);
    await checkout(input.cwd, input.baseBranch, git);
    return { kind: 'staged', stagingSha: tip ?? currentBase, baseAdvanced: true, recheckRequired: true };
  }
  const stagingSha = await revParseHead(input.cwd, git);
  await checkout(input.cwd, input.baseBranch, git);
  return { kind: 'staged', stagingSha, baseAdvanced: true, recheckRequired: true };
}

/**
 * Conclui um merge que ficou em staging (8.6.2 passo 3) APOS os re-checks
 * automaticos do gate passarem (verde). O runner so chama esta funcao com os
 * re-checks verdes; a revalidacao e mecanica e nao exige novo aceite humano.
 * Faz fast-forward da base para o tip da staging (a staging foi criada do tip
 * atual da base, entao e sempre fast-forward).
 */
export async function finalizeStagedMerge(
  params: { cwd: string; baseBranch: string; stagingSha: string },
  git: GitRunner = runGit,
): Promise<{ mergeSha: string }> {
  await checkout(params.cwd, params.baseBranch, git);
  const ff = await git(['merge', '--ff-only', params.stagingSha], params.cwd);
  if (ff.code !== 0) {
    throw new WorkflowGitError('falha no fast-forward da staging para a base', ff.stderr);
  }
  const mergeSha = await revParseHead(params.cwd, git);
  return { mergeSha };
}

// ---------------------------------------------------------------------------
// Helpers de baixo nivel
// ---------------------------------------------------------------------------

/** SHA do tip de uma branch, ou null se a branch nao existir. */
export async function branchTipSha(cwd: string, branch: string, git: GitRunner = runGit): Promise<string | null> {
  const res = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], cwd);
  if (res.code !== 0) {
    return null;
  }
  const sha = res.stdout.trim();
  return sha.length > 0 ? sha : null;
}

/** Checkout de uma branch existente. */
export async function checkout(cwd: string, branch: string, git: GitRunner = runGit): Promise<void> {
  const res = await git(['checkout', branch], cwd);
  if (res.code !== 0) {
    throw new WorkflowGitError(`falha em git checkout ${branch}`, res.stderr);
  }
}

/**
 * Limpa o working tree apos uma tentativa de `merge --squash` que conflitou.
 * `merge --squash` NAO cria MERGE_HEAD, entao `git merge --abort` nao serve; o
 * reset hard ao HEAD descarta os conflitos staged/no working tree sem mover a
 * branch. Best-effort: cleanup nunca deve mascarar o estado de conflito ja
 * capturado pelo chamador.
 */
async function abortMergeAttempt(cwd: string, git: GitRunner): Promise<void> {
  // Aborta um merge de verdade se houver MERGE_HEAD (caso futuro de merge sem squash).
  await git(['merge', '--abort'], cwd);
  // Descarta qualquer residuo do squash conflitado.
  await git(['reset', '--hard', 'HEAD'], cwd);
}

/** Paths em conflito (unmerged) apos uma tentativa de merge. */
export async function unmergedPaths(cwd: string, git: GitRunner = runGit): Promise<string[]> {
  const res = await git(['diff', '--name-only', '--diff-filter=U'], cwd);
  if (res.code !== 0) {
    return [];
  }
  return res.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .sort();
}

// ---------------------------------------------------------------------------
// F5b: paralelismo por sprint - raiz CURTA, branch sanitizada, longpaths,
// backoff de lock no add/merge (SPEC-010 secao 6.2.3 / 3.4 / D-3).
//
// O Windows e o caso critico (MAX_PATH 260 + file locking + N worktrees
// simultaneas), mas a regra vale para os 3 OSes. Tudo aqui e ABI-safe (so git
// por subprocess + crypto) e injetavel (GitRunner) para teste em tmpdir.
// ---------------------------------------------------------------------------

/**
 * Chars invalidos em nome de ref no Windows (alem dos que o git ja proibe). A
 * branch da sprint deriva do runId, que e gerado pelo host (`YYYYMMDD_HHmmss-<hex>`),
 * entao na pratica ja e seguro - mas a sanitizacao e DEFENSIVA (o runId podia
 * virar config no futuro) e DETERMINISTICA. Substitui qualquer char fora de
 * `[A-Za-z0-9._/-]` por `-`, colapsa `-` repetidos e apara nas pontas.
 */
export function sanitizeBranchSegment(segment: string): string {
  return segment
    .replace(/[^A-Za-z0-9._/-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '');
}

/**
 * Nome da branch da sprint `s<idx>` no esquema `dynworkflow/<runId>-s<idx>`
 * (SPEC 6.2.3 b), sanitizado para o Windows.
 *
 * SM-24: o esquema antigo `dynworkflow/<runId>/s<idx>` ANINHAVA a branch da
 * sprint sob a branch do run (`dynworkflow/<runId>`, ver runBranchName). No git
 * um ref e folha OU diretorio/namespace, nunca os dois: como o run ja cria
 * `dynworkflow/<runId>` como folha, o `worktree add -b dynworkflow/<runId>/s3`
 * falhava com "cannot lock ref ... 'dynworkflow/<runId>' exists; cannot create
 * .../s3" e TODOS os worktrees paralelos quebravam. Usamos um IRMAO com hifen
 * (`dynworkflow/<runId>-s<idx>`) - mesmo namespace, sem aninhar.
 */
export function sprintBranchName(runId: string, sprintIndex: number): string {
  const safeRun = sanitizeBranchSegment(runId);
  return `dynworkflow/${safeRun}-s${Math.max(0, Math.floor(sprintIndex))}`;
}

/**
 * Hash curto e DETERMINISTICO (6-8 chars hex) derivado do runId, usado como raiz
 * curta da worktree da sprint (`<project>/.lionclaw/wf/<shortRunId>/s<idx>`,
 * SPEC 6.2.3 a). NUNCA usa relogio/random: mesmo runId -> mesmo shortRunId
 * (idempotente no resume). `len` clamp em [6, 8].
 */
export function shortRunId(runId: string, len = 7): string {
  const n = Math.min(8, Math.max(6, Math.floor(len)));
  return createHash('sha1').update(runId).digest('hex').slice(0, n);
}

/**
 * Liga `core.longpaths=true` no repo (SPEC 6.2.3 c). No-op fora do Windows (o
 * git aceita a config em qualquer OS; so o Windows a honra para passar de
 * MAX_PATH 260). Best-effort: falha de config nao deve abortar o run, so loga.
 */
export async function setLongpaths(repoRoot: string, git: GitRunner = runGit): Promise<void> {
  const res = await git(['config', 'core.longpaths', 'true'], repoRoot);
  if (res.code !== 0) {
    logger.debug({ repoRoot, stderr: res.stderr }, 'falha ao setar core.longpaths (ignorado)');
  }
}

/** Detecta erro de LOCK do git (index.lock / ref lock / packed-refs ocupado). */
export function isGitLockError(res: GitRunResult): boolean {
  if (res.code === 0) return false;
  const text = `${res.stderr}\n${res.stdout}`.toLowerCase();
  return (
    text.includes('index.lock') ||
    text.includes('unable to create') && text.includes('.lock') ||
    text.includes('cannot lock ref') ||
    text.includes('could not lock') ||
    text.includes('another git process') ||
    text.includes('packed-refs.lock')
  );
}

/** Opcoes de backoff (DETERMINISTICO; o sleep e injetavel para teste sem tempo real). */
export interface GitBackoffOptions {
  /** Tentativas totais (1 = sem retry). Default 4. */
  maxAttempts?: number;
  /** Atraso base em ms (cresce linear: base*attempt). Default 50. */
  baseDelayMs?: number;
  /** Sleep injetavel (testes passam um no-op / fake timer). Default real. */
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Roda um comando git com BACKOFF de lock (SPEC 6.2.3 d). Re-tenta SO em erro de
 * lock (index.lock / ref lock); qualquer outro codigo nao-zero retorna na hora
 * (nao mascara erro real). N worktrees simultaneas no mesmo repo competem pelo
 * index.lock / refs; o backoff linear absorve a competicao. Determinismo: o
 * atraso e linear (base*attempt) e o sleep e injetavel.
 */
export async function runGitWithBackoff(
  args: string[],
  cwd: string,
  git: GitRunner = runGit,
  options: GitBackoffOptions = {},
): Promise<GitRunResult> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 50);
  const sleep = options.sleep ?? realSleep;
  let last: GitRunResult = { code: 1, stdout: '', stderr: 'git nao executado' };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    last = await git(args, cwd);
    if (last.code === 0 || !isGitLockError(last)) return last;
    if (attempt < maxAttempts) {
      logger.debug({ cwd, args, attempt, stderr: last.stderr }, 'git lock; backoff e retry');
      await sleep(baseDelayMs * attempt);
    }
  }
  return last;
}
