/**
 * closer-permission-guard.ts (SPEC-010 S12)
 *
 * Guard PROPRIO do agente closer (SPEC 8.8). O closer e o unico agente do dominio
 * que pode fazer git de ESCRITA, sob confirmacao inline + audit por comando. O
 * guard padrao do app NEGA git de escrita DIRETO, sem modal
 * (`FORBIDDEN_GIT_PATTERNS` em permission-guard.ts:67 - commit/push/reset/rebase/
 * merge/rm/tag/remote): "git completo" sob o guard normal seria contradicao. Por
 * isso o closer tem guard proprio, AQUI, consumindo a REGRA do guard padrao por
 * LEITURA (sem editar permission-guard.ts, zona protegida do BASELINE).
 *
 * ORDEM DE AVALIACAO EXPLICITA (8.8, regra dura):
 *   1. comando git e interceptado PRIMEIRO pela allowlist do closer. NADA de git
 *      e delegado ao fluxo padrao (delegar significaria deny direto pelos
 *      FORBIDDEN_GIT_PATTERNS). Dentro do git:
 *        - leitura livre: status/diff/log/show/blame (e afins read-only);
 *        - escrita LOCAL com confirmacao inline + evento de audit por comando:
 *          add/commit/merge/rebase/reset/stash/branch/checkout, valida APENAS
 *          dentro do workspace do run / repo alvo (cwd e overrides -C/--git-dir/
 *          --work-tree nao podem apontar para fora);
 *        - SEMPRE negados: push e operacoes de remoto (remote add/set-url/remove/
 *          rename, fetch --force);
 *   2. tools NAO-git seguem o guard composto normal (delegate injetado): node
 *      writer, entao Write/Edit validam path guard (8.5) e reads sao livres.
 * Nunca bypass.
 *
 * Containment: NAO importa db.ts nem better-sqlite3 (ABI trap dos testes). Os
 * efeitos (confirmacao inline, audit, broadcast) entram por INJECAO; o default e
 * conservador (sem confirmador injetado => git de escrita NEGADO, fail-closed).
 *
 * specRefs: 8.8, 8.6.1 (excecao nomeada do git do closer); AC-26 (motor).
 */

import type {
  ComposedToolInput,
  ToolDecision,
} from './workflow-agent-adapter';

/**
 * Classe semantica de um comando git para o closer (8.8). Determina o tratamento:
 * - `read`: status/diff/log/show/blame e afins -> ALLOW direto;
 * - `write-local`: add/commit/merge/rebase/reset/stash/branch/checkout -> exige
 *   confirmacao inline + audit, valido so dentro do workspace;
 * - `remote-denied`: push e operacoes de remoto -> DENY SEMPRE;
 * - `unknown`: subcomando git fora da lista -> DENY conservador (fail-closed).
 */
export type CloserGitClass =
  | 'read'
  | 'write-local'
  | 'remote-denied'
  | 'unknown';

/** Subcomandos git de LEITURA livre (8.8: "leitura livre status/diff/log/show/blame"). */
const GIT_READ_SUBCOMMANDS = new Set<string>([
  'status',
  'diff',
  'log',
  'show',
  'blame',
  'branch', // tratado abaixo: `branch` sem args/com -l e leitura; criar/mover e write.
  'rev-parse',
  'rev-list',
  'ls-files',
  'ls-tree',
  'cat-file',
  'describe',
  'shortlog',
  'reflog',
  'whatchanged',
  'grep',
  'config', // `config --get`/`-l` e leitura; set e write (tratado abaixo).
]);

/**
 * Subcomandos git de ESCRITA LOCAL liberados sob confirmacao (8.8 lista unica:
 * add/commit/merge/rebase/reset/stash/branch/checkout). `branch`/`checkout`
 * aparecem nos dois conjuntos: a forma read-only de `branch` (listar) cai em
 * `read`, a forma que cria/move/deleta cai aqui.
 */
const GIT_WRITE_LOCAL_SUBCOMMANDS = new Set<string>([
  'add',
  'commit',
  'merge',
  'rebase',
  'reset',
  'stash',
  'branch',
  'checkout',
  'switch', // equivalente moderno de checkout de branch.
  'restore', // restore de working tree (escrita local).
  'cherry-pick',
  'revert',
  'tag', // tag local; remoto seria push (ja negado).
  'mv',
  'rm',
  'apply',
  'clean',
]);

/**
 * Subcomandos git SEMPRE negados (push e remotos, 8.8). Mesmo dentro do
 * workspace: empurrar para um remoto e ato manual do usuario.
 */
const GIT_REMOTE_DENIED_SUBCOMMANDS = new Set<string>([
  'push',
  'fetch',
  'pull',
  'clone',
  'remote',
  'submodule',
  'send-email',
  'request-pull',
  'format-patch', // gera patch para enviar; conservador, fora do escopo local.
]);

/**
 * Tokeniza um comando shell de forma simples e segura para CLASSIFICACAO (nao
 * para execucao). Respeita aspas simples/duplas para nao quebrar argumentos com
 * espaco; nao expande variaveis nem glob (so precisamos identificar o git +
 * subcomando + flags de override). Operadores de shell (`;`, `&&`, `|`, etc.)
 * sao tratados como separadores: se houver QUALQUER operador, devolvemos os
 * tokens da PRIMEIRA sentenca e sinalizamos `compound` para o caller negar
 * (encadear comandos esconderia um git de escrita atras de um read).
 */
export interface TokenizedCommand {
  tokens: string[];
  /** true se o comando encadeia sentencas (;, &&, ||, |, &, subshell). */
  compound: boolean;
}

const SHELL_OPERATOR = /^(;|&&|\|\||\||&)$/;

export function tokenizeCommand(command: string): TokenizedCommand {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let compound = false;
  let sawAny = false;

  const push = (): void => {
    if (current.length > 0) {
      tokens.push(current);
      current = '';
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      sawAny = true;
      continue;
    }
    if (ch === '\\') {
      // Escape: anexa o proximo caractere literalmente (basta para classificar).
      if (i + 1 < command.length) {
        current += command[i + 1];
        i++;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      push();
      continue;
    }
    // Operadores de shell: marcam comando composto. Paramos a tokenizacao da
    // primeira sentenca aqui (o caller nega comando composto de qualquer forma).
    if (ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')' || ch === '`') {
      compound = true;
      push();
      break;
    }
    current += ch;
    sawAny = true;
  }
  push();

  // Detecta operador isolado capturado como token (defensivo; o break acima ja
  // cobre a maioria dos casos).
  if (tokens.some((t) => SHELL_OPERATOR.test(t))) {
    compound = true;
  }
  void sawAny;
  return { tokens, compound };
}

/** true se o primeiro token (executavel) e `git`. */
export function isGitCommand(command: string): boolean {
  const { tokens } = tokenizeCommand(command);
  return tokens.length > 0 && tokens[0] === 'git';
}

/**
 * Resultado da classificacao de um comando git do closer: a classe semantica +
 * o subcomando detectado + eventuais paths de override (-C/--git-dir/--work-tree)
 * que precisam ser validados contra o workspace + flag de comando composto.
 */
export interface GitClassification {
  klass: CloserGitClass;
  subcommand: string | null;
  /** Paths apontados por -C/--git-dir/--work-tree (validar contra o workspace). */
  overridePaths: string[];
  /** true se o comando encadeia sentencas (negado por seguranca). */
  compound: boolean;
}

/**
 * Flags globais do git que ANTECEDEM o subcomando e que podem mover o alvo para
 * fora do workspace. `-C <path>` muda o diretorio; `--git-dir`/`--work-tree`
 * apontam repo/arvore. Capturamos os paths para o caller validar.
 */
function classifyGit(command: string): GitClassification {
  const { tokens, compound } = tokenizeCommand(command);
  const overridePaths: string[] = [];
  let idx = 1; // tokens[0] === 'git'
  // Consome flags globais ate o subcomando.
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (t === '-C' && idx + 1 < tokens.length) {
      overridePaths.push(tokens[idx + 1]);
      idx += 2;
      continue;
    }
    if (t === '--git-dir' && idx + 1 < tokens.length) {
      overridePaths.push(tokens[idx + 1]);
      idx += 2;
      continue;
    }
    if (t.startsWith('--git-dir=')) {
      overridePaths.push(t.slice('--git-dir='.length));
      idx += 1;
      continue;
    }
    if (t === '--work-tree' && idx + 1 < tokens.length) {
      overridePaths.push(tokens[idx + 1]);
      idx += 2;
      continue;
    }
    if (t.startsWith('--work-tree=')) {
      overridePaths.push(t.slice('--work-tree='.length));
      idx += 1;
      continue;
    }
    if (t === '-c' && idx + 1 < tokens.length) {
      // `git -c key=value` injeta config inline; ignoramos o par e seguimos.
      idx += 2;
      continue;
    }
    if (t.startsWith('-')) {
      // Outras flags globais (ex: --no-pager, --paginate): pula uma.
      idx += 1;
      continue;
    }
    break; // chegou no subcomando.
  }

  const subcommand = idx < tokens.length ? tokens[idx] : null;
  const rest = tokens.slice(idx + 1);

  if (!subcommand) {
    // `git` puro (sem subcomando) e inofensivo (imprime help); trata como read.
    return { klass: 'read', subcommand: null, overridePaths, compound };
  }

  if (GIT_REMOTE_DENIED_SUBCOMMANDS.has(subcommand)) {
    return { klass: 'remote-denied', subcommand, overridePaths, compound };
  }

  // Refinamento de `branch`/`config`: forma read-only vs escrita.
  if (subcommand === 'branch') {
    // `git branch` / `git branch -l` / `git branch --list` / `git branch -a` =
    // listagem (read). Qualquer outro arg (nome de branch, -d, -D, -m, -f, -c) =
    // criar/mover/deletar (write-local).
    const writeFlags = new Set(['-d', '-D', '-m', '-M', '-c', '-C', '-f', '--delete', '--move', '--copy', '--force']);
    const hasName = rest.some((a) => !a.startsWith('-'));
    const hasWriteFlag = rest.some((a) => writeFlags.has(a));
    if (!hasName && !hasWriteFlag) {
      return { klass: 'read', subcommand, overridePaths, compound };
    }
    return { klass: 'write-local', subcommand, overridePaths, compound };
  }

  if (subcommand === 'config') {
    // `config --get`/`-l`/`--list` = leitura; set/unset/--add = escrita.
    const isRead = rest.some((a) => a === '--get' || a === '-l' || a === '--list' || a === '--get-all' || a === '--get-regexp');
    const isWrite = rest.some((a) => a === '--unset' || a === '--add' || a === '--replace-all') || rest.filter((a) => !a.startsWith('-')).length >= 2;
    if (isRead && !isWrite) {
      return { klass: 'read', subcommand, overridePaths, compound };
    }
    // `git config user.name X` (2 args nao-flag) = escrita; so `git config user.name` = leitura.
    if (isWrite) {
      return { klass: 'write-local', subcommand, overridePaths, compound };
    }
    return { klass: 'read', subcommand, overridePaths, compound };
  }

  if (subcommand === 'stash') {
    // `git stash list`/`show` = read; `push`/`pop`/`apply`/`drop`/`save`/sem-arg = write.
    const sub2 = rest.find((a) => !a.startsWith('-'));
    if (sub2 === 'list' || sub2 === 'show') {
      return { klass: 'read', subcommand, overridePaths, compound };
    }
    return { klass: 'write-local', subcommand, overridePaths, compound };
  }

  if (GIT_WRITE_LOCAL_SUBCOMMANDS.has(subcommand)) {
    return { klass: 'write-local', subcommand, overridePaths, compound };
  }

  if (GIT_READ_SUBCOMMANDS.has(subcommand)) {
    return { klass: 'read', subcommand, overridePaths, compound };
  }

  // Subcomando git fora de toda lista: deny conservador (fail-closed).
  return { klass: 'unknown', subcommand, overridePaths, compound };
}

// ---------------------------------------------------------------------------
// Validacao de containment dos overrides de path do git.
// ---------------------------------------------------------------------------

/**
 * Verifica se um path de override (-C/--git-dir/--work-tree) aponta para DENTRO
 * do workspace do run. Aceita injecao de um resolvedor de path canonico
 * (default: resolucao posix relativa simples, suficiente para o teste e para o
 * caso comum; o runner pode injetar realpath). Um path RELATIVO e resolvido
 * contra o workspaceRoot e portanto e sempre interno (salvo `..` que escape).
 */
export type PathContainmentCheck = (
  workspaceRoot: string,
  candidate: string,
) => boolean;

/**
 * Containment default por normalizacao de segmentos (sem tocar o FS): resolve o
 * candidate contra a raiz quando relativo, normaliza `.`/`..` e confirma que o
 * resultado e a raiz ou esta sob ela. Conservador: na duvida (ex: path absoluto
 * fora), retorna false.
 */
export const defaultPathContainment: PathContainmentCheck = (
  workspaceRoot,
  candidate,
) => {
  const root = normalizeAbs(workspaceRoot);
  const target = candidate.startsWith('/')
    ? normalizeAbs(candidate)
    : normalizeAbs(joinPosix(workspaceRoot, candidate));
  return target === root || target.startsWith(root + '/');
};

function joinPosix(a: string, b: string): string {
  return `${a.replace(/\/+$/, '')}/${b.replace(/^\/+/, '')}`;
}

/** Normaliza um path absoluto posix resolvendo `.`/`..` e barras duplicadas. */
function normalizeAbs(p: string): string {
  const isAbs = p.startsWith('/');
  const parts = p.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(part);
  }
  return (isAbs ? '/' : '') + out.join('/');
}

// ---------------------------------------------------------------------------
// Guard do closer.
// ---------------------------------------------------------------------------

/** Pedido de confirmacao inline de um comando git de escrita do closer (8.8). */
export interface CloserGitConfirmRequest {
  runId: string;
  command: string;
  subcommand: string;
  /** Diretorio onde o comando rodaria (workspace do run / repo alvo). */
  cwd: string;
}

/** Evento de audit emitido por comando git de escrita do closer (8.8). */
export interface CloserGitAuditEvent {
  runId: string;
  command: string;
  subcommand: string;
  decision: 'approved' | 'denied';
  reason: string;
}

export interface CloserPermissionGuardOptions {
  runId: string;
  /** Diretorio do workspace do run / repo alvo (cwd correto por estado, 8.8). */
  workspaceCwd: string;
  /**
   * Confirmador inline do git de escrita (8.8). Recebe o pedido e resolve para
   * true (aprovado) ou false (negado). AUSENTE => git de escrita NEGADO
   * (fail-closed): o guard nunca aprova escrita sem confirmacao humana.
   */
  confirmGitWrite?: (req: CloserGitConfirmRequest) => Promise<boolean> | boolean;
  /** Audit por comando git (8.8): persiste/emite o evento. Best-effort. */
  auditGit?: (event: CloserGitAuditEvent) => void;
  /**
   * Delegate para tools NAO-git (guard composto normal, 8.8). Default: nega tudo
   * que nao for read-only obvio - mas o caller real injeta o composto da policy
   * workspace-write do closer (Write/Edit via path guard). Recebe o input cru.
   */
  delegate?: (input: ComposedToolInput) => ToolDecision | Promise<ToolDecision>;
  /** Resolvedor de containment dos overrides de path do git (default: normalizacao posix). */
  pathContainment?: PathContainmentCheck;
}

/**
 * Constroi o guard PROPRIO do closer (8.8). Retorna uma funcao ASSINCRONA porque
 * git de escrita exige confirmacao inline (round-trip humano) + audit. Toda
 * decisao e `ToolDecision` ({ behavior: 'allow' } | { behavior: 'deny', message }).
 *
 * A funcao retornada e o canUseTool do closer: o adapter (S08) roteia as
 * guard-gated (Bash/Write/Edit) para ela. Bash com git e tratado AQUI (allowlist
 * do closer, ordem explicita); Bash sem git, Write e Edit caem no delegate.
 */
export function createCloserPermissionGuard(
  options: CloserPermissionGuardOptions,
): (input: ComposedToolInput) => Promise<ToolDecision> {
  const containment = options.pathContainment ?? defaultPathContainment;

  return async ({ toolName, input }): Promise<ToolDecision> => {
    // 1. Bash: interceptar git PRIMEIRO (ordem explicita 8.8).
    if (toolName === 'Bash') {
      const command = typeof input.command === 'string' ? input.command : '';
      if (isGitCommand(command)) {
        return decideGit(command, options, containment);
      }
      // Bash NAO-git: delegate (guard composto normal).
      return runDelegate(options, { toolName, input });
    }

    // 2. Tools nao-git (Write/Edit/Read/MCP/...): delegate normal.
    return runDelegate(options, { toolName, input });
  };
}

/** Aplica o delegate (ou nega se ausente). */
async function runDelegate(
  options: CloserPermissionGuardOptions,
  input: ComposedToolInput,
): Promise<ToolDecision> {
  if (!options.delegate) {
    return {
      behavior: 'deny',
      message: `tool ${input.toolName} sem delegate configurado no guard do closer (fail-closed)`,
    };
  }
  return options.delegate(input);
}

/** Decide um comando git do closer pela allowlist (8.8). */
async function decideGit(
  command: string,
  options: CloserPermissionGuardOptions,
  containment: PathContainmentCheck,
): Promise<ToolDecision> {
  const cls = classifyGit(command);

  // Comando composto (encadeia sentencas): NEGADO. Encadear esconderia um git de
  // escrita atras de um read aprovado, ou um push atras de um commit.
  if (cls.compound) {
    return {
      behavior: 'deny',
      message:
        'comando git encadeado (;, &&, |, subshell) nao e permitido ao closer: rode um comando git por vez',
    };
  }

  // Overrides de path (-C/--git-dir/--work-tree) DEVEM ficar dentro do workspace.
  const escaping = cls.overridePaths.filter(
    (p) => !containment(options.workspaceCwd, p),
  );
  if (escaping.length > 0) {
    return {
      behavior: 'deny',
      message: `git aponta para fora do workspace do run (${escaping.join(', ')}); o closer so opera dentro do repo alvo`,
    };
  }

  switch (cls.klass) {
    case 'read':
      // Leitura livre (8.8). Sem confirmacao, sem audit (read nao muda state).
      return { behavior: 'allow' };

    case 'remote-denied':
      options.auditGit?.({
        runId: options.runId,
        command,
        subcommand: cls.subcommand ?? '?',
        decision: 'denied',
        reason: 'push/remoto sempre negado (8.8)',
      });
      return {
        behavior: 'deny',
        message: `git ${cls.subcommand}: push e operacoes de remoto sao SEMPRE negados ao closer; o usuario faz push manualmente`,
      };

    case 'unknown':
      return {
        behavior: 'deny',
        message: `git ${cls.subcommand}: subcomando fora da allowlist do closer (negado por seguranca)`,
      };

    case 'write-local': {
      // Escrita LOCAL: confirmacao inline + audit por comando (8.8).
      const confirmed = options.confirmGitWrite
        ? await options.confirmGitWrite({
            runId: options.runId,
            command,
            subcommand: cls.subcommand ?? '?',
            cwd: options.workspaceCwd,
          })
        : false; // fail-closed sem confirmador.

      options.auditGit?.({
        runId: options.runId,
        command,
        subcommand: cls.subcommand ?? '?',
        decision: confirmed ? 'approved' : 'denied',
        reason: confirmed
          ? 'git de escrita local aprovado por confirmacao inline (8.8)'
          : 'git de escrita local negado (sem confirmacao)',
      });

      if (!confirmed) {
        return {
          behavior: 'deny',
          message: `git ${cls.subcommand}: escrita local exige confirmacao inline (nao confirmada)`,
        };
      }
      return { behavior: 'allow' };
    }
  }
}
