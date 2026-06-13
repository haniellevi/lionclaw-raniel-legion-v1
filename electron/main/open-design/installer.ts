import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { createLogger } from '../logger';
import type { PreflightResult } from '../../../src/types/open-design';
import { resolveOpenDesignRoot } from './paths';
import { ensurePnpm } from './pnpm-runner';

const logger = createLogger('open-design-installer');

export type { PreflightResult };

/**
 * Preflight do Open Design vendor.
 *
 * Mudancas (Sprint 1, SPEC L252-284):
 *  - Async (chama `await ensurePnpm()`).
 *  - Sem env var `OPEN_DESIGN_ROOT` (R-NO-ENV). Usa `resolveOpenDesignRoot()`.
 *  - Nao bloqueia por versao de Node ou pnpm; apenas loga a versao detectada.
 *  - Status reduzido a `ready` / `deps-missing` / `vendor-missing`.
 *  - Campo `vendorRoot` (antes `openDesignRoot`).
 */
export async function preflight(): Promise<PreflightResult> {
  const vendorRoot = resolveOpenDesignRoot();

  // Log Node version (debug only — nao bloqueia).
  try {
    const nodeVer = execFileSync('node', ['--version'], { encoding: 'utf-8', timeout: 5000 }).trim();
    logger.info({ nodeVersion: nodeVer }, 'open-design preflight: node detected');
  } catch (err) {
    logger.warn({ err }, 'open-design preflight: failed to detect node version');
  }

  // Garante o cache do pnpm-runner para que manager.start/boot-installer
  // possam usar spawnPnpm sincrono. Erro aqui sobe como falha tecnica.
  try {
    const inv = await ensurePnpm();
    logger.info({ runner: inv.kind }, 'open-design preflight: pnpm-runner ready');
  } catch (err) {
    logger.error({ err }, 'open-design preflight: pnpm-runner cascade failed');
    // Continua: vendor pode existir e o erro real de install/start sera mais claro la.
  }

  if (!fs.existsSync(vendorRoot)) {
    logger.warn({ vendorRoot }, 'open-design preflight: vendor directory missing');
    return {
      ok: false,
      vendorRoot,
      status: 'vendor-missing',
      reason: `vendor/open-design ausente em ${vendorRoot}. Rode \`git status\` e recupere o vendor.`,
    };
  }

  const nodeModulesPath = path.join(vendorRoot, 'node_modules');
  if (!fs.existsSync(nodeModulesPath)) {
    return {
      ok: false,
      vendorRoot,
      status: 'deps-missing',
      reason: 'node_modules ausente no vendor. boot-installer cuida disso em background.',
    };
  }

  return {
    ok: true,
    vendorRoot,
    status: 'ready',
  };
}
