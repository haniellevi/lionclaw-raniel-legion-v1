// SPEC-001 §14: orchestrator-options helper.
//
// Thin composition layer that turns the static SPEC-001 constants
// (CLAUDE_MODELS, CLAUDE_COMPAT_PRESETS, OPENAI_COMPATIBLE_PRESETS, CODEX_MODELS)
// into a UI-friendly grouped structure consumed by OrchestratorSelector (S12)
// and ExternalProvidersPanel (S12).
//
// This module is intentionally pure / synchronous: it does NOT call into the
// availability checker (provider-availability.ts ships in S4) and does NOT read
// from settings. It is the static "what could be available" catalog. The selector
// combines this with the live ProviderStatus list to render only the connected
// groups.
//
// Internal API; exact shape may evolve as long as it preserves "groups by runtime".

import type {
  OrchestratorProvider,
  OrchestratorRuntime,
} from '../types';
import {
  CLAUDE_DEFAULT_MODEL,
  CLAUDE_MODELS,
  type ClaudeModelOption,
} from '../constants/claude-models';
import {
  CLAUDE_COMPAT_PRESETS,
  type ClaudeCompatModelInfo,
} from '../constants/claude-compat-presets';
import {
  OPENAI_COMPATIBLE_PRESETS,
  type OpenAiCompatiblePresetEntry,
} from '../constants/openai-compatible-presets';
import {
  CODEX_DEFAULT_MODEL,
  CODEX_MODELS,
  type CodexModelOption,
} from '../constants/codex-models';
import {
  VERTEX_DEFAULT_MODEL,
  VERTEX_MODEL_CATALOG,
} from '../constants/vertex-gemini-models';

export interface OrchestratorModelOption {
  id: string;          // slug sent to the provider
  displayName: string;
}

export interface OrchestratorProviderGroup {
  runtime: OrchestratorRuntime;
  provider: OrchestratorProvider;
  displayName: string;
  /** Curated / static model list. Live discovery is overlaid by the UI from ProviderStatus. */
  staticModels: OrchestratorModelOption[];
  /** Suggested default model id for this group (used when settings have no selection yet). */
  defaultModel: string;
  /** True if a baseUrl is required from the user to operate this group (Lion-SDK providers). */
  requiresBaseUrl: boolean;
  /** True if an API key is required from the user to operate this group. */
  requiresApiKey: boolean;
}

function toOption(m: ClaudeModelOption | ClaudeCompatModelInfo): OrchestratorModelOption {
  return { id: m.id, displayName: m.displayName };
}

function codexToOption(m: CodexModelOption): OrchestratorModelOption {
  return { id: m.slug, displayName: m.label };
}

/**
 * Returns the static catalog of orchestrator option groups, indexed by runtime
 * then provider. Pure: same input -> same output, no I/O.
 */
export function buildOrchestratorOptions(): OrchestratorProviderGroup[] {
  const groups: OrchestratorProviderGroup[] = [];

  // claude-sdk / anthropic
  groups.push({
    runtime: 'claude-sdk',
    provider: 'anthropic',
    displayName: 'Anthropic (Claude SDK)',
    staticModels: CLAUDE_MODELS.map(toOption),
    defaultModel: CLAUDE_DEFAULT_MODEL,
    requiresBaseUrl: false,
    requiresApiKey: false, // managed via existing Claude SDK auth, opaque to SPEC-001
  });

  // claude-compat-sdk / <preset.id>
  for (const preset of CLAUDE_COMPAT_PRESETS) {
    groups.push({
      runtime: 'claude-compat-sdk',
      provider: preset.id,
      displayName: preset.displayName,
      staticModels: preset.models.map(toOption),
      defaultModel: preset.models[0]?.id ?? '',
      requiresBaseUrl: false, // baseUrl is hard-coded in the preset
      requiresApiKey: true,
    });
  }

  // codex-sdk / codex
  groups.push({
    runtime: 'codex-sdk',
    provider: 'codex',
    displayName: 'Codex (OpenAI OAuth)',
    staticModels: CODEX_MODELS.map(codexToOption),
    defaultModel: CODEX_DEFAULT_MODEL,
    requiresBaseUrl: false,
    requiresApiKey: false, // OAuth only (Rule #3), no API key
  });

  // lion-sdk / ollama
  groups.push({
    runtime: 'lion-sdk',
    provider: 'ollama',
    displayName: 'Ollama (local)',
    staticModels: [], // discovered live from /api/tags
    defaultModel: '',
    requiresBaseUrl: true,
    requiresApiKey: false,
  });

  // lion-sdk / lmstudio
  groups.push({
    runtime: 'lion-sdk',
    provider: 'lmstudio',
    displayName: 'LM Studio (local)',
    staticModels: [], // discovered live from /v1/models
    defaultModel: '',
    requiresBaseUrl: true,
    requiresApiKey: false,
  });

  // lion-sdk / openai-compatible
  // One group, parametrized by which preset the user picked. We surface the
  // group regardless of preset selection because the dropdown lives inside it.
  groups.push({
    runtime: 'lion-sdk',
    provider: 'openai-compatible',
    displayName: 'OpenAI-compatible',
    staticModels: [], // discovered live from /v1/models; fallback per preset is owned by S4
    defaultModel: '',
    requiresBaseUrl: true,
    requiresApiKey: true,
  });

  // lion-sdk / vertex-ai (SPEC-003 §13.2 lines 871-877)
  groups.push({
    runtime: 'lion-sdk',
    provider: 'vertex-ai',
    displayName: 'Gemini Agent Platform',
    staticModels: VERTEX_MODEL_CATALOG.map(m => ({
      id: m.id,
      displayName: m.displayName,
    })),
    defaultModel: VERTEX_DEFAULT_MODEL,
    requiresBaseUrl: false,
    requiresApiKey: true,
  });

  return groups;
}

/**
 * Helper: look up a single group by (runtime, provider). Returns undefined if not found.
 */
export function findOrchestratorGroup(
  runtime: OrchestratorRuntime,
  provider: OrchestratorProvider,
): OrchestratorProviderGroup | undefined {
  return buildOrchestratorOptions().find(
    g => g.runtime === runtime && g.provider === provider,
  );
}

/**
 * Helper: return the list of OpenAI-compatible preset entries (id + baseUrl).
 * Exposed here so the UI can render the preset dropdown without importing the
 * constants module directly. Pure passthrough.
 */
export function listOpenAiCompatiblePresets(): OpenAiCompatiblePresetEntry[] {
  return OPENAI_COMPATIBLE_PRESETS;
}
