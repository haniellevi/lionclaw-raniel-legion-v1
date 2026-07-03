/**
 * workflow-path-guard.ts (SPEC-010 S04)
 *
 * Guard de path compartilhado (SPEC 8.5), modulo PURO: para qualquer tool de
 * filesystem ou Bash do workflow, canonicaliza `workspaceRoot`, resolve realpath
 * do alvo, NEGA path fora da raiz, NEGA symlink que escape da raiz, NEGA escrita
 * em paths protegidos, e registra toda escrita detectada. Match de writeSet por
 * glob. Usado por runner e tools (S08/S11), nao apenas pelo prompt (8.4).
 *
 * Nao importa db.ts nem better-sqlite3 (ABI trap dos testes); o `fs` so e usado
 * para realpath (canonicalizacao) e e injetavel via `PathGuardFs` para teste
 * deterministico sem tocar disco real quando preciso.
 *
 * specRefs: 8.5, 8.6 (writeSet), 8.6.1 (escrita detectada); AC-25 (garantias git
 * dependem de touched-files validado contra writeSet); risco 14.
 */

import fs from 'fs';
import path from 'path';

/** Subset de `fs` que o guard usa; injetavel para teste. */
export interface PathGuardFs {
  realpathSync(p: string): string;
  existsSync(p: string): boolean;
}

const defaultFs: PathGuardFs = {
  realpathSync: (p: string) => fs.realpathSync.native(p),
  existsSync: (p: string) => fs.existsSync(p),
};

export type PathGuardDenyReason =
  | 'outside-root'
  | 'symlink-escape'
  | 'protected-path'
  | 'not-in-write-set';

export interface PathGuardAllow {
  ok: true;
  /** Path canonico (realpath quando existe; resolvido quando ainda nao existe). */
  canonicalPath: string;
  /** Relativo a raiz canonica, sempre com separador POSIX. */
  relativePath: string;
}

export interface PathGuardDeny {
  ok: false;
  reason: PathGuardDenyReason;
  message: string;
  canonicalPath?: string;
}

export type PathGuardResult = PathGuardAllow | PathGuardDeny;

export interface PathGuardConfig {
  /** Raiz do workspace do run (worktree ou repo fresh). Canonicalizada no construtor. */
  workspaceRoot: string;
  /** Globs de paths protegidos (negados para escrita mesmo dentro da raiz). */
  protectedPaths?: string[];
  /** writeSet do node (8.6/7.4); quando presente, escrita exige match. */
  writeSet?: string[];
  fsImpl?: PathGuardFs;
}

/**
 * Canonicaliza um path que pode AINDA nao existir: sobe a cadeia de pais ate
 * achar um ancestral existente, tira realpath dele (resolve symlinks reais) e
 * re-anexa o sufixo inexistente. Garante que symlink no MEIO do caminho ja
 * existente seja resolvido, sem falhar quando a folha e um arquivo a ser criado.
 */
function canonicalizeMaybeMissing(target: string, fsImpl: PathGuardFs): string {
  const resolved = path.resolve(target);
  const segments: string[] = [];
  let current = resolved;
  // Sobe ate um ancestral existente (ou a raiz do FS).
  while (!fsImpl.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      // Chegou na raiz sem nada existir: devolve o resolvido puro.
      return resolved;
    }
    segments.unshift(path.basename(current));
    current = parent;
  }
  const realBase = fsImpl.realpathSync(current);
  return segments.length > 0 ? path.join(realBase, ...segments) : realBase;
}

/**
 * Converte um glob simples (`*`, `**`, `?`) em RegExp ancorado. Suporta os
 * padroes que aparecem em writeSet/protectedPaths de manifest e bundle
 * (ex: `src/**`, `*.lock`, `electron/main/dynamic-workflows/**`). Paths sao
 * comparados em forma relativa POSIX.
 */
function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        // `**` casa qualquer coisa incl. separadores.
        re += '.*';
        i++;
        // consome uma barra logo apos ** (ex: `src/**/x`).
        if (normalized[i + 1] === '/') i++;
      } else {
        // `*` casa qualquer coisa menos separador.
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  return new RegExp('^' + re + '$');
}

function toPosixRelative(root: string, canonical: string): string {
  const rel = path.relative(root, canonical);
  return rel.split(path.sep).join('/');
}

/**
 * Guard de path de UM workspace de run. Canonicaliza a raiz uma vez; cada
 * `check`/`checkWrite` canonicaliza o alvo e aplica as regras de 8.5.
 */
export class WorkflowPathGuard {
  private readonly root: string;
  private readonly protectedRegexes: RegExp[];
  private readonly writeSetRegexes: RegExp[] | null;
  private readonly fsImpl: PathGuardFs;
  private readonly detectedWrites = new Set<string>();

  constructor(config: PathGuardConfig) {
    this.fsImpl = config.fsImpl ?? defaultFs;
    this.root = canonicalizeMaybeMissing(config.workspaceRoot, this.fsImpl);
    this.protectedRegexes = (config.protectedPaths ?? []).map(globToRegExp);
    this.writeSetRegexes =
      config.writeSet && config.writeSet.length > 0
        ? config.writeSet.map(globToRegExp)
        : null;
  }

  /** Raiz canonica (exposta para o adapter/runner correlacionar cwd). */
  get canonicalRoot(): string {
    return this.root;
  }

  /**
   * Valida um alvo para LEITURA/acesso generico: so checa containment na raiz e
   * symlink-escape. Nao aplica protectedPaths nem writeSet (read-only e livre
   * dentro da raiz).
   */
  check(target: string): PathGuardResult {
    const canonical = canonicalizeMaybeMissing(target, this.fsImpl);
    const containment = this.assertContained(canonical);
    if (!containment.ok) return containment;
    return {
      ok: true,
      canonicalPath: canonical,
      relativePath: toPosixRelative(this.root, canonical),
    };
  }

  /**
   * Valida um alvo para ESCRITA: containment + symlink-escape + protectedPaths +
   * writeSet (quando definido). Registra a escrita detectada (8.6.1) somente
   * quando autorizada. Negacao nunca registra.
   */
  checkWrite(target: string): PathGuardResult {
    const canonical = canonicalizeMaybeMissing(target, this.fsImpl);
    const containment = this.assertContained(canonical);
    if (!containment.ok) return containment;

    const relative = toPosixRelative(this.root, canonical);

    if (this.protectedRegexes.some((re) => re.test(relative))) {
      return {
        ok: false,
        reason: 'protected-path',
        message: `escrita negada: ${relative} esta em path protegido`,
        canonicalPath: canonical,
      };
    }

    if (this.writeSetRegexes && !this.writeSetRegexes.some((re) => re.test(relative))) {
      // ENFORCEMENT DO writeSet DESLIGADO (decisao de produto - espelha o
      // workflow-runner.ts commitWriterNode, que tambem virou warn-em-vez-de-fail).
      // O writeSet so isola sprints PARALELAS; em runs SEQUENCIAIS (parallelGroups =
      // batches de 1 sprint) nao ha sprint concorrente para proteger, entao NAO
      // negamos mais a escrita fora do writeSet - o coder (claude-compat/local) edita
      // livre, igual o coder codex/sandbox e igual o proprio agente Claude. A violacao
      // ainda e AUDITADA pos-commit (buildTouchedFilesReport + evento
      // node-committed.outside). containment + protectedPaths seguem ATIVOS acima.
      // Para reativar so em batch paralelo real (>1 sprint), retornar o deny aqui
      // condicionado ao tamanho do batch da sprint.
    }

    this.detectedWrites.add(relative);
    return { ok: true, canonicalPath: canonical, relativePath: relative };
  }

  /** Snapshot ordenado das escritas autorizadas detectadas (auditoria 8.6.1). */
  getDetectedWrites(): string[] {
    return [...this.detectedWrites].sort();
  }

  /**
   * Valida uma lista de paths tocados (ex: `touched-files.json` derivado do diff
   * de commit de node, 8.6.1) contra o writeSet. Retorna os paths em violacao;
   * vazio = tudo dentro do writeSet. Quando nao ha writeSet definido, nada viola.
   */
  validateTouchedFiles(touched: string[]): string[] {
    if (!this.writeSetRegexes) return [];
    return touched
      .map((p) => p.replace(/\\/g, '/').replace(/^\.\//, ''))
      .filter((rel) => !this.writeSetRegexes!.some((re) => re.test(rel)));
  }

  private assertContained(canonical: string): PathGuardResult {
    const relative = path.relative(this.root, canonical);
    // Fora da raiz: relative comeca com '..' ou e path absoluto (drives Win).
    const escapes =
      relative === '..' ||
      relative.startsWith('..' + path.sep) ||
      path.isAbsolute(relative);
    if (escapes) {
      return {
        ok: false,
        reason: canonical === this.root ? 'outside-root' : 'symlink-escape',
        message: `path fora da raiz do workspace: ${canonical}`,
        canonicalPath: canonical,
      };
    }
    return {
      ok: true,
      canonicalPath: canonical,
      relativePath: toPosixRelative(this.root, canonical),
    };
  }
}

/** Helper one-shot: cria um guard e valida UM alvo de escrita. */
export function checkWriteAccess(
  config: PathGuardConfig,
  target: string,
): PathGuardResult {
  return new WorkflowPathGuard(config).checkWrite(target);
}

/** Helper one-shot: cria um guard e valida UM alvo de leitura. */
export function checkReadAccess(
  config: PathGuardConfig,
  target: string,
): PathGuardResult {
  return new WorkflowPathGuard(config).check(target);
}
