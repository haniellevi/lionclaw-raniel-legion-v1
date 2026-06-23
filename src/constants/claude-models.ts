// SPEC-001 §6, §14: Claude (Anthropic) curated model catalog.
//
// Slugs MUST match the entries in electron/main/pricing.ts so cost calculation
// stays consistent. Do NOT add a slug here without also adding it to MODEL_PRICING.
//
// Verified against pricing.ts:
//   claude-fable-5, claude-opus-4-8, claude-opus-4-7, claude-sonnet-4-6,
//   claude-haiku-4-5-20251001
//
// Used by:
//   - listProviderStatuses() for runtime=claude-sdk / provider=anthropic (S4)
//   - OrchestratorSelector dropdown for the Claude group (S12)

export interface ClaudeModelOption {
  id: string;
  displayName: string;
}

export const CLAUDE_MODELS: ClaudeModelOption[] = [
  { id: 'claude-fable-5',             displayName: 'Claude Fable 5' },
  { id: 'claude-opus-4-8',            displayName: 'Claude Opus 4.8' },
  { id: 'claude-opus-4-7',            displayName: 'Claude Opus 4.7' },
  { id: 'claude-sonnet-4-6',          displayName: 'Claude Sonnet 4.6' },
  { id: 'claude-haiku-4-5-20251001',  displayName: 'Claude Haiku 4.5' },
];

export const CLAUDE_DEFAULT_MODEL = 'claude-opus-4-7';
