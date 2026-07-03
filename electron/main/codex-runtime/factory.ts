/**
 * SPEC-011 / SPEC-009 §5.3 - Codex driver factory + feature flag.
 *
 * Selects the legacy bridge vs the official driver based on the `codexOfficialEnabled` flag.
 * DEFAULT is ALWAYS `'legacy-bridge'` (SPEC-009 §5.3 "default e sempre legacy-bridge";
 * GROUND-TRUTH §0 invariant 1 - flag off => 100% legacy). In S7 the only constructible driver
 * is the legacy one; the official branch throws `CodexOfficialNotImplementedError` (S8 fills it).
 *
 * This factory is NOT called by any executor/dispatch/pipeline code in S7 (that wiring is S9).
 * It compiles and is unit-tested in isolation.
 */

import type { AppSettings } from '../../../src/types';
import { LegacyBridgeDriver } from './legacy-bridge-driver';
import { OfficialAppServerDriver } from './official-app-server-driver';
import type { CodexDriver, CodexImplementation } from './types';

export function getActiveCodexImplementation(
  settings: Pick<AppSettings, 'codexOfficialEnabled' | 'codexOfficialDriver'>,
): CodexImplementation {
  if (settings.codexOfficialEnabled !== true) return 'legacy-bridge';
  return settings.codexOfficialDriver === 'official-sdk-ts'
    ? 'official-sdk-ts'
    : 'official-app-server';
}

export class CodexOfficialNotImplementedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexOfficialNotImplementedError';
  }
}

export function createCodexDriver(
  settings: Pick<AppSettings, 'codexOfficialEnabled' | 'codexOfficialDriver'>,
): CodexDriver {
  const impl = getActiveCodexImplementation(settings);
  if (impl === 'legacy-bridge') return new LegacyBridgeDriver();
  // S8: the official App Server driver is now resolvable. The TS-SDK variant remains unimplemented
  // (the App Server is the OD-2 target, SPEC-011 §5); guard it explicitly. This branch is still
  // NEVER reachable by default (the flag is OFF); it is exercised only by tests until S9 wires it.
  if (impl === 'official-app-server') return new OfficialAppServerDriver();
  throw new CodexOfficialNotImplementedError(
    `Codex official driver '${impl}' not implemented yet (S8). Flag must stay OFF.`,
  );
}
