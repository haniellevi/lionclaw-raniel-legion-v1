/**
 * staleness.ts
 *
 * Detector PROPRIO de staleness do repo graph (SPEC spec-chat-repo-codegraph.md,
 * secao 3.5 / Z1).
 *
 * `codegraph status` NAO reporta pendencias/hash (isso e exclusivo do MCP
 * `codegraph_status` do `serve --mcp`, que esta PROIBIDO aqui) — a deteccao e
 * 100% nossa:
 *
 *  (a) check barato: `git rev-parse HEAD` != indexed_commit -> stale;
 *  (b) detector de dirty: `git status --porcelain` (LISTA de arquivos, rapido)
 *      + fs.stat de cada arquivo listado — algum mtime > last_indexed_at ->
 *      stale. O mtime atualiza a CADA save, entao re-edicao de arquivo JA dirty
 *      e detectada (o furo do hash de texto da rev2). Arquivo novo untracked
 *      entra pela MESMA regra (porcelain lista, mtime > last_indexed_at).
 *
 * NOTAS DE IMPLEMENTACAO OBRIGATORIAS (rev5):
 *  (1) last_indexed_at e TEXT ISO-8601 e fs.stat().mtimeMs e epoch-ms —
 *      conversao `Date.parse(last_indexed_at) < mtimeMs` OBRIGATORIA;
 *  (2) fs.stat em try/catch — QUALQUER erro (deletado/renomeado/ENOENT) = stale;
 *  (3) lista limitada por STALE_CHECK_MAX_DIRTY = 200 (acima = stale sem stat);
 *  (4) throttle in-memory de 5min por repo (reusa o resultado);
 *  (5) indexed_worktree_hash NAO participa (informacional/auditoria);
 *  (6) stale NUNCA bloqueia consulta (badge amarela + CTA de update, so isso).
 *
 * Limitacao ACEITA (documentada): entre o throttle e o proximo check, edicoes
 * recentes podem nao marcar stale. O `codegraph sync` roda no CTA de update.
 *
 * Sem watcher (D-3): nenhum cg.watch(), nenhum fs.watch — deteccao SO por este
 * check, disparado lazy (attach/turno/status).
 */

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { createLogger } from '../logger';
import type { RepoStalenessInput, RepoStalenessResult } from './types';

const logger = createLogger('repo-graph-staleness');

/** Acima disso, assume stale sem fazer stat (constante da spec 3.5). */
export const STALE_CHECK_MAX_DIRTY = 200;

/** Janela do throttle in-memory por repo (3.5). */
export const STALE_CHECK_THROTTLE_MS = 5 * 60_000;

/** Dependencias injetaveis (testes com mock de git/stat/clock). */
export interface StalenessDeps {
  /** Roda git no cwd dado e retorna stdout (string). Lanca em erro. */
  execGit: (args: string[], cwd: string) => string;
  /** fs.stat().mtimeMs do path ABSOLUTO. Lanca em erro (ENOENT etc). */
  statMtimeMs: (absolutePath: string) => number;
  now: () => number;
}

const defaultDeps: StalenessDeps = {
  execGit: (args, cwd) =>
    // windowsHide: nao pisca janela de console do git no Windows (no-op no Mac/Linux).
    execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000, windowsHide: true }),
  statMtimeMs: (absolutePath) => fs.statSync(absolutePath).mtimeMs,
  now: () => Date.now(),
};

interface ThrottleEntry {
  at: number;
  result: RepoStalenessResult;
}

// Throttle in-memory por repositoryId (timestamp do ultimo check; < 5min reusa).
const throttleCache = new Map<string, ThrottleEntry>();

/** Limpa o throttle (SO para testes). */
export function __clearStalenessThrottleForTests(): void {
  throttleCache.clear();
}

/**
 * Invalida o cache de staleness de UM repo. Chamado pelo engine ao concluir
 * build/update (done/cancelled/error): a entrada cacheada foi calculada com o
 * last_indexed_at ANTIGO e, sem a invalidacao, o refetch imediato do renderer
 * regravaria status='stale' apos o run (primeiro CTA de update "nao funciona"
 * ate a janela de 5min expirar — viola 3.5/AC-5).
 */
export function clearStalenessForRepo(repositoryId: string): void {
  throttleCache.delete(repositoryId);
}

/**
 * Parse de uma linha do `git status --porcelain`: 2 chars de status + espaco +
 * path. Renames ("R  old -> new") usam o path NOVO. Paths com aspas (escape do
 * git para nomes especiais) tem as aspas removidas (best-effort).
 */
export function parsePorcelainLine(line: string): string | null {
  if (line.length < 4) return null;
  let p = line.slice(3);
  const arrow = p.indexOf(' -> ');
  if (arrow !== -1) p = p.slice(arrow + 4);
  if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
  return p || null;
}

/**
 * Check de staleness com throttle. Nunca lanca: erro de git (ex: pasta sem git)
 * = nao-determinavel -> { stale: false, reason: 'git-indisponivel' } (stale
 * nunca bloqueia e a ausencia de git nao pode virar falso-positivo perpetuo).
 */
export function checkRepoStaleness(
  input: RepoStalenessInput,
  deps: StalenessDeps = defaultDeps,
): RepoStalenessResult {
  const cached = throttleCache.get(input.repositoryId);
  if (cached && deps.now() - cached.at < STALE_CHECK_THROTTLE_MS) {
    return cached.result;
  }
  const result = computeStaleness(input, deps);
  throttleCache.set(input.repositoryId, { at: deps.now(), result });
  return result;
}

function computeStaleness(
  input: RepoStalenessInput,
  deps: StalenessDeps,
): RepoStalenessResult {
  // Sem index registrado nao ha o que comparar (status absent/error cuida).
  if (!input.lastIndexedAt) {
    return { stale: false, reason: 'sem-last-indexed-at' };
  }

  // (a) check barato: HEAD != indexed_commit
  let head: string;
  try {
    head = deps.execGit(['rev-parse', 'HEAD'], input.canonicalRootPath).trim();
  } catch (err) {
    logger.warn(
      { err, root: input.canonicalRootPath },
      'staleness: git rev-parse falhou (repo sem git?); staleness nao-determinavel',
    );
    return { stale: false, reason: 'git-indisponivel' };
  }
  if (input.indexedCommit && head !== input.indexedCommit) {
    return { stale: true, reason: `HEAD ${head.slice(0, 8)} != indexed ${input.indexedCommit.slice(0, 8)}` };
  }

  // (b) detector proprio de dirty: porcelain + stat por arquivo
  let porcelain: string;
  try {
    porcelain = deps.execGit(['status', '--porcelain'], input.canonicalRootPath);
  } catch (err) {
    logger.warn({ err, root: input.canonicalRootPath }, 'staleness: git status falhou');
    return { stale: false, reason: 'git-indisponivel' };
  }

  const dirtyFiles = porcelain
    .split('\n')
    .map((line) => parsePorcelainLine(line))
    .filter((p): p is string => p !== null)
    // Artefatos que NAO sao codigo do usuario e nao podem marcar stale:
    // .codegraph/ e o PROPRIO indice (recem-escrito no build -> sem este filtro
    // todo repo ficava stale eterno logo apos indexar, bug do smoke do dono);
    // .lionclaw/ sao artefatos de runtime do LionClaw (pipelines/specs) que
    // mudam o tempo todo sem alterar o codigo indexado.
    .filter((p) => !p.startsWith('.codegraph') && !p.startsWith('.lionclaw'));

  if (dirtyFiles.length === 0) {
    return { stale: false };
  }
  if (dirtyFiles.length > STALE_CHECK_MAX_DIRTY) {
    return { stale: true, reason: `${dirtyFiles.length} arquivos dirty (> ${STALE_CHECK_MAX_DIRTY})` };
  }

  // (1) conversao OBRIGATORIA: ISO-8601 (TEXT) -> epoch-ms p/ comparar com mtimeMs
  const indexedAtMs = Date.parse(input.lastIndexedAt);
  if (!Number.isFinite(indexedAtMs)) {
    // last_indexed_at corrompido: melhor sinalizar stale (CTA de update conserta)
    return { stale: true, reason: 'last_indexed_at invalido' };
  }

  for (const rel of dirtyFiles) {
    const abs = path.join(input.canonicalRootPath, rel);
    let mtimeMs: number;
    try {
      mtimeMs = deps.statMtimeMs(abs);
    } catch {
      // (2) QUALQUER erro de stat (deletado/renomeado/ENOENT) conta como stale
      return { stale: true, reason: `arquivo dirty inacessivel: ${rel}` };
    }
    if (indexedAtMs < mtimeMs) {
      return { stale: true, reason: `editado apos o index: ${rel}` };
    }
  }

  return { stale: false };
}
