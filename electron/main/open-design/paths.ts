import path from 'path';
import fs from 'fs';
import { app } from 'electron';

/**
 * Helpers de resolucao para o vendor do Open Design e seus diretorios de
 * runtime. Sem env var, sem override, sem fallback (R-NO-ENV, SPEC L44-53).
 *
 * Tres responsabilidades:
 *  - `resolveOpenDesignRoot()`: caminho do vendor source (read-only).
 *  - `resolveOpenDesignGlobalDataDir()`: data dir GLOBAL do OD (onboarding,
 *    OAuth, providers, sqlite, projects). Persiste entre runs/projetos.
 *  - `resolveInstallSentinelPath()`: arquivo sentinela escrito apos boot-install.
 *
 * Os dois primeiros sao cacheados (computados uma vez por processo).
 */

let cachedRoot: string | null = null;
let cachedDataDir: string | null = null;

/** Source do vendor (read-only -- nao escreve aqui em runtime). */
export function resolveOpenDesignRoot(): string {
  if (cachedRoot) return cachedRoot;
  cachedRoot = path.join(app.getAppPath(), 'vendor', 'open-design');
  return cachedRoot;
}

/**
 * Data dir GLOBAL do Open Design.
 * Onboarding, OAuth, providers, sqlite, projects (.od/projects/<id>/) — TUDO aqui.
 * Persiste entre runs/projetos do LionClaw. Criado se nao existe.
 */
export function resolveOpenDesignGlobalDataDir(): string {
  if (cachedDataDir) return cachedDataDir;
  cachedDataDir = path.join(app.getPath('userData'), 'open-design', 'runtime', '.od');
  fs.mkdirSync(cachedDataDir, { recursive: true });
  return cachedDataDir;
}

/** Arquivo sentinela escrito apos boot-install completar com sucesso. */
export function resolveInstallSentinelPath(): string {
  return path.join(app.getPath('userData'), 'open-design', 'runtime', '.install', 'lionclaw-install-ok');
}

/** Reseta o cache. Util apenas para testes. */
export function resetPathsCache(): void {
  cachedRoot = null;
  cachedDataDir = null;
}
