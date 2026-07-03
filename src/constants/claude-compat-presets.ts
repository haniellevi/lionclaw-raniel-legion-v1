// SPEC-001 §10.3: Claude-compat SDK provider presets.
//
// Anthropic-API-emulating hosts. The Anthropic SDK appends /v1/messages itself
// when given a base URL, so the baseUrl here MUST NOT include /v1.
//
// SPEC 001 ships ONE preset (Z.ai). Adding a new compat host is a single
// append-only entry; no code change in executeClaudeCompatSdkQuery (S10).
//
// There is NO `modelsDiscoveryEndpoint` field by design: the Z.ai Anthropic-compat
// endpoint does not reliably expose /v1/models, so the curated model list is
// updated by hand as new GLM versions ship. Availability check (§6) is purely
// "Vault has the key for apiKeyVaultRef".
//
// The model list below must stay in sync with §6 / §10.3.

import type { OrchestratorProvider } from '../types';

export interface ClaudeCompatModelInfo {
  id: string;         // slug sent to the provider (e.g. 'glm-4.7')
  displayName: string;
  /** SPEC-006: level of official Token Plan support for this model. Optional; absent = 'official'. */
  supportTier?: 'official' | 'parameter-only' | 'highspeed-only';
  /** SPEC-006: optional human-readable note about support caveats. */
  notes?: string;
}

export interface ClaudeCompatPreset {
  id: OrchestratorProvider;     // 'zai'
  displayName: string;
  baseUrl: string;              // ANTHROPIC_BASE_URL value (no trailing /v1)
  apiKeyVaultRef: string;       // settings key holding the Vault reference
  models: ClaudeCompatModelInfo[];
}

export const CLAUDE_COMPAT_PRESETS: ClaudeCompatPreset[] = [
  {
    id: 'zai',
    displayName: 'Z.ai',
    baseUrl: 'https://api.z.ai/api/anthropic',
    apiKeyVaultRef: 'orchestratorZaiApiKeyRef',
    models: [
      { id: 'glm-5.2',     displayName: 'GLM-5.2' },
      { id: 'glm-5.1',     displayName: 'GLM-5.1' },
      { id: 'glm-5-turbo', displayName: 'GLM-5-Turbo' },
      { id: 'glm-4.7',     displayName: 'GLM-4.7' },
      { id: 'glm-4.5-air', displayName: 'GLM-4.5-Air' },
    ],
  },
  {
    id: 'minimax',
    displayName: 'Minimax TokenPlan',
    baseUrl: 'https://api.minimax.io/anthropic',
    apiKeyVaultRef: 'orchestratorMinimaxApiKeyRef',
    models: [
      { id: 'MiniMax-M2.7',           displayName: 'MiniMax M2.7',                supportTier: 'official' },
      { id: 'MiniMax-M2.7-highspeed', displayName: 'MiniMax M2.7 (High-Speed)',   supportTier: 'official' },
      { id: 'MiniMax-M2.5',           displayName: 'MiniMax M2.5',                supportTier: 'parameter-only', notes: 'Aceito no parametro, sem quota dedicada. Pode degradar.' },
      { id: 'MiniMax-M2.5-highspeed', displayName: 'MiniMax M2.5 (High-Speed)',   supportTier: 'highspeed-only', notes: 'Disponivel apenas via endpoint High-Speed.' },
      // Append-only (M2.7 permanece o models[0]/default). M3 lancou 31/05/2026, 1M context, via Token Plan.
      { id: 'MiniMax-M3',             displayName: 'MiniMax M3',                  supportTier: 'official' },
    ],
  },
];
