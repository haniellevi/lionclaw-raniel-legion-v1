// SPEC-001 §10.3: Claude-compat SDK provider presets (main-process side).
//
// This module is the main-process counterpart of
// `src/constants/claude-compat-presets.ts`. Per SPEC §10.3 the model list is a
// curated static catalog (no `modelsDiscoveryEndpoint`), and the renderer
// constants file is the single source of truth - we re-export from it here so
// that adding a future compat host is a single-file append in `src/constants/`
// with no duplication in the main process.
//
// Public surface:
//   - `ClaudeCompatPreset` interface (re-exported from the renderer constants
//     file; same shape SPEC §10.3 mandates).
//   - `CLAUDE_COMPAT_PRESETS` (re-exported array, currently the single Z.ai
//     entry).
//   - `getClaudeCompatPreset(provider)` helper that resolves a preset by id
//     and throws when the provider is unknown.
//
// Notes:
//   - No `modelsDiscoveryEndpoint` field (removed in SPEC §10.3).
//   - `baseUrl` MUST NOT include a trailing `/v1`; the Anthropic SDK appends
//     `/v1/messages` itself.

import type { OrchestratorProvider } from '../../../src/types';
import {
  CLAUDE_COMPAT_PRESETS as RENDERER_CLAUDE_COMPAT_PRESETS,
  type ClaudeCompatPreset as RendererClaudeCompatPreset,
} from '../../../src/constants/claude-compat-presets';

export type ClaudeCompatPreset = RendererClaudeCompatPreset;

export const CLAUDE_COMPAT_PRESETS: ClaudeCompatPreset[] = RENDERER_CLAUDE_COMPAT_PRESETS;

/**
 * Resolve a Claude-compat preset by provider id.
 *
 * Throws when the provider is not registered as a Claude-compat host. The
 * router (S5) routes only `runtime === 'claude-compat-sdk'` here, so any
 * mismatch means the resolver allowed an inconsistent (runtime, provider) pair
 * through; surface it loudly rather than fall back silently.
 */
export function getClaudeCompatPreset(
  provider: OrchestratorProvider,
): ClaudeCompatPreset {
  const preset = CLAUDE_COMPAT_PRESETS.find((p) => p.id === provider);
  if (!preset) {
    throw new Error(
      `Unknown Claude-compat provider "${provider}". ` +
        `Registered ids: ${CLAUDE_COMPAT_PRESETS.map((p) => p.id).join(', ') || '(none)'}.`,
    );
  }
  return preset;
}
