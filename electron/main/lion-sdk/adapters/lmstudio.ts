// SPEC-001 §12.7 (SP-11.6): LM Studio adapter.
//
// Endpoint:   {normalizedBase}/v1/chat/completions
// Response:   SSE (OpenAI-compatible).
// Auth:       not required (local server).
//
// Delegates to the shared OpenAI-compatible adapter implementation but with
// `requireApiKey=false`.

import { createOpenAiCompatibleAdapter } from './openai-compatible';
import type { AdapterConfig, LionAdapter } from './types';

export function createLmStudioAdapter(config: AdapterConfig): LionAdapter {
  return {
    ...createOpenAiCompatibleAdapter({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      extraHeaders: config.extraHeaders,
      requireApiKey: false,
      localStreamNoBodyTimeout: true,
    }),
    name: 'lmstudio',
  };
}
