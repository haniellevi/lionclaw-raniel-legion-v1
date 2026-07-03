/**
 * SPEC-011 §10 / SPEC-009 §5.3 / §8 - centralized read of the 5 codexOfficial* settings.
 *
 * The four executor-side Codex surfaces (agent-runtime, chat, one-shot, codex-agents-mcp) need the
 * codexOfficial* flags WITHOUT going through the renderer IPC. This module reads them via the SAME
 * `getSetting(...)` accessor + EXACT defaults the `settings:get` handler uses (GROUND-TRUTH §6;
 * electron/main/ipc/settings.ts L193-197), so there is ONE source of truth for selection and one
 * place to unit-test the defaults + CSV parsing.
 *
 * NO renderer IPC, NO new channel: the values already round-trip through `settings:get`/`update`
 * (S7). With `codex_official_enabled` absent/false (the default), `enabled` is false and
 * `isSurfaceOfficial(...)` is false for every surface => the legacy bridge stays 100% in control
 * (GROUND-TRUTH §0 invariant 1).
 */

import { getSetting } from '../db';
import type { CodexSurface } from './types';

/**
 * The surface axis the factory selects against. It is `CodexSurface` (the S8 lifecycle surface)
 * PLUS `'agent-scoped'`, which is a standalone-agent run (no pipeline-owned session). `'agent-scoped'`
 * is also a `CodexMcpProfile`; it is accepted here as a surface so a user can flip standalone agent
 * runs to the official driver independently from pipeline runs via the CSV.
 */
export type CodexSelectableSurface = CodexSurface | 'agent-scoped';

const ALL_SELECTABLE_SURFACES: readonly CodexSelectableSurface[] = [
  'chat',
  'pipeline',
  'one-shot',
  'codex-agents-mcp',
  'agent-scoped',
];

export interface CodexOfficialConfig {
  enabled: boolean;
  /** 'official-app-server' (default) | 'official-sdk-ts'. Also the implementation NAME on a fallback log. */
  driver: string;
  /** The set of surfaces explicitly enabled. EMPTY means "all surfaces" when `enabled` (see below). */
  surfaces: Set<CodexSelectableSurface>;
  fallbackToBridge: boolean;
  canaryPercent: number;
}

/** Parse a known CodexSelectableSurface from a raw CSV token; unknown tokens are ignored. */
function parseSurfaceToken(raw: string): CodexSelectableSurface | null {
  const t = raw.trim() as CodexSelectableSurface;
  return ALL_SELECTABLE_SURFACES.includes(t) ? t : null;
}

/**
 * Read the 5 codexOfficial* settings with the EXACT defaults S7 established (GROUND-TRUTH §6):
 *  - codex_official_enabled === 'true'                              (default false)
 *  - codex_official_driver || 'official-app-server'
 *  - codex_official_surfaces || '' parsed into a Set of surfaces
 *  - codex_official_fallback_to_bridge !== 'false'                  (default true)
 *  - parseInt(codex_official_canary_percent || '0', 10)
 */
export function readCodexOfficialConfig(): CodexOfficialConfig {
  const enabled = getSetting('codex_official_enabled') === 'true';
  const driver = getSetting('codex_official_driver') || 'official-app-server';
  const csv = getSetting('codex_official_surfaces') || '';
  const surfaces = new Set<CodexSelectableSurface>();
  for (const token of csv.split(',')) {
    const surface = parseSurfaceToken(token);
    if (surface) surfaces.add(surface);
  }
  const fallbackToBridge = getSetting('codex_official_fallback_to_bridge') !== 'false';
  const canaryPercent = parseInt(getSetting('codex_official_canary_percent') || '0', 10);
  return { enabled, driver, surfaces, fallbackToBridge, canaryPercent };
}

/**
 * The SOLE per-surface selection predicate. A surface is official iff the flag is enabled AND the
 * surface is in the enabled set. An EMPTY surface set means "all surfaces enabled when `enabled`"
 * (so flipping `codex_official_enabled=true` with no CSV turns the whole Codex surface area on).
 *
 * This is DISTINCT from `getActiveCodexImplementation` (factory.ts), which is a driver-LEVEL
 * predicate returning the implementation NAME; that name is used only to LOG the original
 * implementation on a fallback, never as the per-surface on/off gate.
 */
export function isSurfaceOfficial(
  surface: CodexSelectableSurface,
  cfg: CodexOfficialConfig = readCodexOfficialConfig(),
): boolean {
  if (!cfg.enabled) return false;
  return cfg.surfaces.size === 0 || cfg.surfaces.has(surface);
}

/**
 * Project a `CodexOfficialConfig` onto the typed settings shape the S7 factory
 * (`createCodexDriver` / `getActiveCodexImplementation`) consumes. ONE source of truth so the
 * factory selection and the official-config read never drift.
 */
export function toFactorySettings(
  cfg: CodexOfficialConfig = readCodexOfficialConfig(),
): { codexOfficialEnabled: boolean; codexOfficialDriver: string } {
  return { codexOfficialEnabled: cfg.enabled, codexOfficialDriver: cfg.driver };
}
