/**
 * provider-presets.test.ts
 *
 * SPEC-001 Sprint 10 (SP-10.5): static curated model list integrity for the
 * Claude-compat SDK provider presets (SPEC §10.3).
 *
 * SPEC-004 §5.2 added MiniMax Token Plan as the second claude-compat preset.
 * The assertions below cover the Z.ai preset (still bit-identical to SPEC-001)
 * and the new MiniMax preset side-by-side.
 *
 * Verifies that:
 *   - CLAUDE_COMPAT_PRESETS contains the registered presets (Z.ai + MiniMax).
 *   - The Z.ai preset has the four GLM models listed in SPEC-001 §10.3.
 *   - The Z.ai baseUrl matches the SPEC-001 literal character-for-character
 *     (no trailing /v1).
 *   - getClaudeCompatPreset('zai') returns the preset.
 *   - getClaudeCompatPreset('<unknown>') throws.
 */

import { describe, it, expect } from 'vitest';
import {
  CLAUDE_COMPAT_PRESETS,
  getClaudeCompatPreset,
} from '../provider-presets';

describe('CLAUDE_COMPAT_PRESETS', () => {
  it('contains exactly 2 presets after SPEC-004 (Z.ai + MiniMax)', () => {
    expect(CLAUDE_COMPAT_PRESETS).toHaveLength(2);
    expect(CLAUDE_COMPAT_PRESETS[0].id).toBe('zai');
    expect(CLAUDE_COMPAT_PRESETS[1].id).toBe('minimax');
  });

  it('has Z.ai baseUrl matching SPEC §10.3 character-for-character (no /v1 suffix)', () => {
    const zai = CLAUDE_COMPAT_PRESETS.find((p) => p.id === 'zai');
    expect(zai).toBeDefined();
    expect(zai!.baseUrl).toBe('https://api.z.ai/api/anthropic');
    expect(zai!.baseUrl.endsWith('/v1')).toBe(false);
    expect(zai!.baseUrl.endsWith('/v1/')).toBe(false);
  });

  it('points apiKeyVaultRef at the settings key defined in SPEC §5', () => {
    const zai = CLAUDE_COMPAT_PRESETS.find((p) => p.id === 'zai');
    expect(zai!.apiKeyVaultRef).toBe('orchestratorZaiApiKeyRef');
  });

  it('lists the 4 GLM models specified in SPEC §10.3', () => {
    const zai = CLAUDE_COMPAT_PRESETS.find((p) => p.id === 'zai');
    expect(zai!.models).toHaveLength(4);
    const ids = zai!.models.map((m) => m.id);
    expect(ids).toEqual(['glm-4.7', 'glm-4.5-air', 'glm-5.1', 'glm-5-turbo']);
  });

  it('has a human-friendly displayName on every model', () => {
    const zai = CLAUDE_COMPAT_PRESETS.find((p) => p.id === 'zai');
    for (const m of zai!.models) {
      expect(m.displayName.length).toBeGreaterThan(0);
    }
  });
});

describe('getClaudeCompatPreset', () => {
  it('returns the Z.ai preset for provider="zai"', () => {
    const preset = getClaudeCompatPreset('zai');
    expect(preset.id).toBe('zai');
    expect(preset.baseUrl).toBe('https://api.z.ai/api/anthropic');
  });

  it('throws when the provider id is not registered', () => {
    // Use a runtime cast: getClaudeCompatPreset accepts OrchestratorProvider,
    // and we deliberately pass a value that is in the union but not registered
    // as a Claude-compat host (e.g. "anthropic" belongs to claude-sdk).
    expect(() => getClaudeCompatPreset('anthropic')).toThrow(/unknown claude-compat provider/i);
    expect(() => getClaudeCompatPreset('ollama')).toThrow(/unknown claude-compat provider/i);
  });
});
