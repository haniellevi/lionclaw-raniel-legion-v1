/**
 * validate-root.ts
 *
 * Containment de paths do repo-graph (SPEC spec-chat-repo-codegraph.md, secao
 * 13.2; precedente preview-open.ts, F9: fs.realpathSync no candidato E nas
 * raizes ANTES de qualquer comparacao).
 *
 * - `validateRepoRootPath(raw)`: canonicaliza a pasta candidata. `../` no input
 *   cru e rejeitado (sem normalizacao silenciosa); symlinks resolvem para o
 *   realpath (que vira o canonical registrado). Se a pasta esta DENTRO de um
 *   git repo, `git rev-parse --show-toplevel` vira o canonical root.
 * - `validateRepoRootAgainstCanonical(raw, canonical)`: TODO repoRoot recebido
 *   (run_codex_agent, Lion Agent, IPC) e validado por IGUALDADE com o canonical
 *   root do repo ativo — nao por prefixo solto. `../` e symlink que escape ->
 *   { error }.
 *
 * Erros em fluxo normal: { error: string } (convencao IPC secao 9), nunca throw.
 */

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import type { ValidateRepoRootResult } from './types';

/** Dependencias injetaveis (testes sem git real quando preciso). */
export interface ValidateRootDeps {
  /** `git rev-parse --show-toplevel` no cwd dado; lanca quando fora de git repo. */
  gitToplevel: (cwd: string) => string;
}

const defaultDeps: ValidateRootDeps = {
  gitToplevel: (cwd) =>
    execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    }).trim(),
};

/** True quando o path cru contem segmento `..` (rejeitado sem resolver). */
export function hasParentTraversal(raw: string): boolean {
  return raw.split(/[\\/]+/).some((segment) => segment === '..');
}

/**
 * Valida e canonicaliza a pasta candidata a repositorio ativo (13.2).
 * Sucesso: { canonicalRootPath, gitRoot, name }. Erro: { error }.
 */
export function validateRepoRootPath(
  raw: string,
  deps: ValidateRootDeps = defaultDeps,
): ValidateRepoRootResult {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { error: 'caminho do repositorio vazio' };
  }
  const trimmed = raw.trim();
  if (!path.isAbsolute(trimmed)) {
    return { error: `caminho do repositorio deve ser absoluto (recebido "${trimmed}")` };
  }
  if (hasParentTraversal(trimmed)) {
    return { error: `caminho com "../" nao e permitido (recebido "${trimmed}")` };
  }

  // (F9) realpath no CANDIDATO antes de qualquer uso: resolve symlinks.
  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync(trimmed);
  } catch {
    return { error: `pasta nao encontrada: ${trimmed}` };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realCandidate);
  } catch {
    return { error: `pasta inacessivel: ${realCandidate}` };
  }
  if (!stat.isDirectory()) {
    return { error: `o caminho nao e uma pasta: ${realCandidate}` };
  }

  // Subdir de git repo -> o toplevel vira o canonical root (13.2). O toplevel
  // tambem passa por realpath (F9: realpath na RAIZ alem do candidato).
  let gitRoot: string | null = null;
  try {
    const toplevel = deps.gitToplevel(realCandidate);
    if (toplevel) {
      gitRoot = fs.realpathSync(toplevel);
    }
  } catch {
    // fora de git repo: canonical = realpath do candidato (codegraph nao exige git)
    gitRoot = null;
  }

  const canonicalRootPath = gitRoot ?? realCandidate;
  return {
    canonicalRootPath,
    gitRoot,
    name: path.basename(canonicalRootPath),
  };
}

/**
 * Valida um repoRoot RECEBIDO (IPC/subagent) por IGUALDADE com o canonical root
 * do repo ativo da sessao (13.2). realpath nos DOIS lados; `../` e symlink que
 * escape viram { error } — nunca prefix check solto.
 */
export function validateRepoRootAgainstCanonical(
  raw: string,
  canonicalRootPath: string,
): { canonicalRootPath: string } | { error: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { error: 'repoRoot vazio' };
  }
  const trimmed = raw.trim();
  if (!path.isAbsolute(trimmed)) {
    return { error: `repoRoot deve ser absoluto (recebido "${trimmed}")` };
  }
  if (hasParentTraversal(trimmed)) {
    return { error: `repoRoot com "../" nao e permitido (recebido "${trimmed}")` };
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(trimmed);
  } catch {
    return { error: `repoRoot nao encontrado: ${trimmed}` };
  }

  let realCanonical: string;
  try {
    realCanonical = fs.realpathSync(canonicalRootPath);
  } catch {
    return { error: `repositorio ativo nao encontrado no disco: ${canonicalRootPath}` };
  }

  if (realTarget !== realCanonical) {
    return {
      error: `repoRoot "${trimmed}" nao corresponde ao repositorio ativo da sessao`,
    };
  }
  return { canonicalRootPath: realCanonical };
}

// ---------------------------------------------------------------------------
// (A3) repoRoot de SUBAGENT (run_codex_agent / Lion Agent, secoes 11.3/11.4)
// ---------------------------------------------------------------------------

/** Superficie de DB que a resolucao precisa (injetavel; default = db.ts lazy). */
export interface SubagentRepoRootDeps {
  getSessionActiveRepository: (sessionId: string) => { repositoryId: string } | null;
  getLocalRepository: (repositoryId: string) => { canonicalRootPath: string } | null;
}

/**
 * Valida o `repoRoot` recebido por um subagent (11.3/11.4 + 13.2):
 *  - `sessionId` e OBRIGATORIO quando `repoRoot` vem;
 *  - o repo ativo da SESSAO informada e resolvido (session_active_repository);
 *  - `repoRoot` e validado por IGUALDADE com o canonical root (realpath nos
 *    dois lados via validateRepoRootAgainstCanonical) — nunca prefixo solto;
 *  - `../` e symlink que escape -> { error }.
 *
 * Sucesso: { cwd } = canonical root validado (cwd EXPLICITO da sessao do
 * subagent; getAgentCwd permanece intocado, Y3). Erro: { error } sem throw.
 */
export async function resolveSubagentRepoRoot(
  input: { repoRoot: string; sessionId?: string },
  deps?: SubagentRepoRootDeps,
): Promise<{ cwd: string } | { error: string }> {
  if (typeof input.repoRoot !== 'string' || !input.repoRoot.trim()) {
    return { error: 'repoRoot vazio' };
  }
  if (typeof input.sessionId !== 'string' || !input.sessionId.trim()) {
    return { error: 'sessionId e obrigatorio quando repoRoot e informado' };
  }

  let resolvedDeps = deps;
  if (!resolvedDeps) {
    // Lazy: db.ts puxa better-sqlite3; o import dinamico mantem este modulo
    // importavel em testes puros (ABI trap) e nos callers que injetam deps.
    const db = await import('../db');
    resolvedDeps = {
      getSessionActiveRepository: (sessionId) => db.getSessionActiveRepository(sessionId),
      getLocalRepository: (repositoryId) => db.getLocalRepository(repositoryId),
    };
  }

  const attach = resolvedDeps.getSessionActiveRepository(input.sessionId);
  if (!attach) {
    return { error: `nenhum repositorio ativo na sessao ${input.sessionId}` };
  }
  const repo = resolvedDeps.getLocalRepository(attach.repositoryId);
  if (!repo) {
    return { error: 'repositorio ativo da sessao nao encontrado no registro' };
  }

  const validated = validateRepoRootAgainstCanonical(input.repoRoot, repo.canonicalRootPath);
  if ('error' in validated) return validated;
  return { cwd: validated.canonicalRootPath };
}
