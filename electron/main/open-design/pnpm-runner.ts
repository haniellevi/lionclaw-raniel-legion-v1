import { execFile, spawn, type SpawnOptions, type ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { app } from 'electron';
import { createLogger } from '../logger';

/**
 * Helper que prove pnpm sob demanda, sem exigir que o usuario instale nada.
 * Cascata: `pnpm` > `corepack pnpm@10.33.2` > `npx -y pnpm@10.33.2`.
 *
 * `ensurePnpm()` (async): testa cada bin com `--version`, cacheia o resultado,
 * lanca se nenhum funcionar. Chamado uma vez no boot ou defensivamente antes
 * de qualquer spawn.
 *
 * `spawnPnpm(args, opts)` (sync): exige cache populado; spawna o bin escolhido
 * com `[...prefixArgs, ...args]`. Lanca se cache vazio (fail-fast).
 *
 * Ver SPEC L207-250.
 */

const logger = createLogger('open-design-pnpm-runner');

const PNPM_VERSION = '10.33.2';

export type PnpmInvocation =
  | { kind: 'pnpm'; bin: 'pnpm'; prefixArgs: readonly [] }
  | { kind: 'corepack'; bin: 'corepack'; prefixArgs: readonly [string] }
  | { kind: 'npx'; bin: 'npx'; prefixArgs: readonly [string, string] };

const CANDIDATES: readonly PnpmInvocation[] = [
  { kind: 'pnpm', bin: 'pnpm', prefixArgs: [] },
  { kind: 'corepack', bin: 'corepack', prefixArgs: [`pnpm@${PNPM_VERSION}`] },
  { kind: 'npx', bin: 'npx', prefixArgs: ['-y', `pnpm@${PNPM_VERSION}`] },
];

let cached: PnpmInvocation | null = null;
let inflight: Promise<PnpmInvocation> | null = null;

// No Windows, `execFile`/`spawn` chamam `CreateProcess` direto e nao
// resolvem `.cmd`/`.bat` (pnpm/corepack/npx sao todos `.cmd` no Windows).
// Alem disso, desde Node 21.7.3 (CVE-2024-27980 / BatBadBut), spawn/execFile
// recusam-se a executar `.cmd`/`.bat` sem `shell: true` (EINVAL), mesmo com
// path absoluto. A versao moderna do Node aplica escaping seguro quando
// shell esta habilitado, entao usamos `shell: true` apenas no Windows com
// binarios .cmd/.bat. Linux/Mac permanecem com shell: false.
function resolveBinForPlatform(bin: string): { bin: string; useShell: boolean } {
  if (process.platform !== 'win32') return { bin, useShell: false };
  const pathStr = process.env.PATH ?? process.env.Path ?? '';
  const exts = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';');
  for (const dir of pathStr.split(';')) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, bin + ext);
      try {
        if (fs.statSync(candidate).isFile()) {
          const lower = candidate.toLowerCase();
          const useShell = lower.endsWith('.cmd') || lower.endsWith('.bat');
          return { bin: candidate, useShell };
        }
      } catch {
        /* not here */
      }
    }
  }
  return { bin, useShell: false }; // fallback; vai falhar com ENOENT e a cascade segue
}

function probe(candidate: PnpmInvocation): Promise<boolean> {
  return new Promise((resolve) => {
    const probeArgs = [...candidate.prefixArgs, '--version'];
    const { bin: resolvedBin, useShell } = resolveBinForPlatform(candidate.bin);
    execFile(resolvedBin, probeArgs, { timeout: 8000, shell: useShell }, (err, stdout) => {
      if (err) {
        resolve(false);
        return;
      }
      // Some shells return non-empty stdout for `npx -y pnpm@x --version` (the
      // version string). Anything > 0 chars without error means the chain
      // worked end-to-end (npx fetched pnpm, pnpm ran).
      resolve(typeof stdout === 'string' && stdout.trim().length > 0);
    });
  });
}

/**
 * Async — testa pnpm > corepack pnpm@x > npx -y pnpm@x.
 * Para na primeira invocacao que responde a `--version` sem erro.
 * Cacheia o resultado pra chamadas subsequentes.
 * Lanca se nenhuma das tres funcionar (caso patologico: Node corrompido).
 */
export async function ensurePnpm(): Promise<PnpmInvocation> {
  if (cached) return cached;
  if (inflight) return inflight;

  inflight = (async () => {
    for (const candidate of CANDIDATES) {
      const ok = await probe(candidate);
      if (ok) {
        cached = candidate;
        logger.info({ runner: candidate.kind }, 'pnpm-runner: cascade resolved');
        return candidate;
      }
      logger.warn({ runner: candidate.kind }, 'pnpm-runner: candidate failed --version probe');
    }
    inflight = null;
    throw new Error(
      `pnpm-runner: cascade exhausted (pnpm, corepack pnpm@${PNPM_VERSION}, npx -y pnpm@${PNPM_VERSION} all failed)`,
    );
  })();

  try {
    const result = await inflight;
    inflight = null;
    return result;
  } catch (err) {
    inflight = null;
    throw err;
  }
}

/**
 * Sincrono — exige que `ensurePnpm()` tenha sido chamado antes.
 * Lanca se cache vazio. Spawna `bin [...prefixArgs, ...args]` com opts.
 */
export function spawnPnpm(args: readonly string[], opts: SpawnOptions): ChildProcess {
  if (!cached) {
    throw new Error('pnpm-runner: spawnPnpm called before ensurePnpm()');
  }
  const fullArgs = [...cached.prefixArgs, ...args];
  const { bin: resolvedBin, useShell } = resolveBinForPlatform(cached.bin);
  const mergedOpts: SpawnOptions = useShell ? { ...opts, shell: true } : opts;
  return spawn(resolvedBin, fullArgs, mergedOpts);
}

/** Retorna a invocacao cacheada (ou null). Util para testes/diagnostico. */
export function getCachedPnpm(): PnpmInvocation | null {
  return cached;
}

/** Reseta o cache. Util so pra testes. */
export function resetPnpmCache(): void {
  cached = null;
  inflight = null;
  cachedShimDir = null;
}

// ---------------------------------------------------------------------------
// PATH shim para subprocessos do vendor
// ---------------------------------------------------------------------------
//
// O `tools-dev` do vendor faz `pnpm exec tools-dev run web ...` internamente
// num sub-shell. Se o sistema nao tem `pnpm` no PATH (cascata caiu em corepack/
// npx), o sub-shell falha com `sh: 1: pnpm: not found`.
//
// Solucao: gerar um shim executavel `pnpm` em `<userData>/open-design/runtime/bin/`
// que delega para a invocacao escolhida pelo `ensurePnpm()`, e prepender esse
// diretorio no PATH do `buildSidecarRuntimeEnv()` antes de spawnar o sidecar.
//
// O shim eh idempotente (so escreve se ainda nao existe) e auto-recupera se
// for apagado.

let cachedShimDir: string | null = null;

function safeUserDataPath(): string | null {
  // `app.getPath('userData')` so funciona depois de `app.whenReady()`. Em testes
  // que importam o modulo cedo, caimos no tmpdir do sistema.
  try {
    return app.getPath('userData');
  } catch {
    return null;
  }
}

/**
 * Procura `bin` no PATH excluindo `excludeDir`. Retorna caminho absoluto ou null.
 *
 * Usado pelo shim writer: quando `cached.kind === 'pnpm'`, o shim precisa
 * apontar pra um pnpm real fora do shim-dir, senao sub-shells do `tools-dev`
 * resolvem `pnpm` no proprio shim (que esta no inicio do PATH via `withPnpmShimPath`)
 * e entram em recursao infinita (`exec 'pnpm' "$@"` -> shim -> shim -> ...).
 */
function findBinInPath(bin: string, excludeDir: string): string | null {
  const pathStr = process.env.PATH ?? process.env.Path ?? '';
  const isWindows = process.platform === 'win32';
  const sep = isWindows ? ';' : ':';
  const exts = isWindows
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.toLowerCase())
    : [''];
  const normalizedExclude = path.resolve(excludeDir);
  for (const dir of pathStr.split(sep)) {
    if (!dir) continue;
    let resolvedDir: string;
    try {
      resolvedDir = path.resolve(dir);
    } catch {
      continue;
    }
    if (resolvedDir === normalizedExclude) continue;
    for (const ext of exts) {
      const candidate = path.join(resolvedDir, bin + ext);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (!isWindows) {
          try {
            fs.accessSync(candidate, fs.constants.X_OK);
          } catch {
            continue;
          }
        }
        return candidate;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

/**
 * Garante que existe um shim `pnpm` executavel em `<userData>/open-design/runtime/bin/`
 * que invoca o backend escolhido pelo `ensurePnpm()`. Idempotente.
 *
 * Retorna o diretorio do shim para prepend no PATH dos subprocessos.
 * Em Windows escreve `pnpm.cmd` ao inves de `pnpm` + shebang.
 */
export function ensurePnpmShimDir(): string {
  if (cachedShimDir && fs.existsSync(cachedShimDir)) return cachedShimDir;
  if (!cached) {
    throw new Error('pnpm-runner: ensurePnpmShimDir called before ensurePnpm()');
  }

  const baseDir =
    safeUserDataPath() ?? path.join(os.tmpdir(), 'lionclaw-open-design-runtime');
  const binDir = path.join(baseDir, 'open-design', 'runtime', 'bin');
  fs.mkdirSync(binDir, { recursive: true });

  const isWindows = process.platform === 'win32';
  const shimName = isWindows ? 'pnpm.cmd' : 'pnpm';
  const shimPath = path.join(binDir, shimName);

  const quoted = (s: string): string => {
    if (isWindows) return `"${s}"`;
    return `'${s.replace(/'/g, `'\\''`)}'`;
  };

  // Se a cascata caiu em `pnpm` direto, o shim NAO pode chamar `pnpm` pelo
  // nome (resolveria no proprio shim, ja que `withPnpmShimPath` prepende este
  // diretorio no PATH -> recursao infinita do `exec`). Resolvemos o pnpm real
  // pelo PATH excluindo o shim-dir e bakeamos o absolute path no shim.
  // Para corepack/npx isso nao se aplica: o shim chama outro binario.
  let cmdParts: string;
  if (cached.kind === 'pnpm') {
    const realPnpm = findBinInPath('pnpm', binDir);
    if (!realPnpm) {
      throw new Error(
        'pnpm-runner: cached invocation is direct `pnpm` but no real pnpm found in PATH outside shim dir',
      );
    }
    cmdParts = quoted(realPnpm);
  } else {
    cmdParts = [cached.bin, ...cached.prefixArgs].map(quoted).join(' ');
  }

  const body = isWindows
    ? `@echo off\r\n${cmdParts} %*\r\n`
    : `#!/usr/bin/env sh\nexec ${cmdParts} "$@"\n`;

  // Reescreve sempre — o backend escolhido pode ter mudado entre runs (ex:
  // corepack -> npx). Custo desprezivel; idempotente conceitualmente.
  fs.writeFileSync(shimPath, body, { mode: 0o755 });
  if (!isWindows) {
    try { fs.chmodSync(shimPath, 0o755); } catch { /* ignore */ }
  }

  cachedShimDir = binDir;
  logger.info({ binDir, runner: cached.kind }, 'pnpm-runner: shim written');
  return binDir;
}
