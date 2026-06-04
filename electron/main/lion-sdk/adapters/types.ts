// SPEC-001 §12.7 (SP-11.6): shared adapter types for Lion-SDK.
//
// The runtime loop builds a provider-agnostic message + tools payload and
// hands it to the resolved adapter via `streamCompletion`. Adapters return
// an async iterator of normalized events; the runtime then turns these into
// StreamChunks via stream-translator.

import type { LionToolSchema } from '../tool-registry';
import type { AnthropicContentBlock, NativeToolCall } from '../tool-parser';

export type LionRole = 'system' | 'user' | 'assistant' | 'tool';

export interface LionChatMessage {
  role: LionRole;
  content: string;
  /** Provider-native reasoning content (Kimi thinking models require this during tool loops). */
  reasoning_content?: string;
  /** Filled on assistant turns when native function calls were emitted. */
  tool_calls?: NativeToolCall[];
  /** Filled on tool messages so the model can correlate the result. */
  tool_call_id?: string;
  /** Filled on tool messages so the model knows which tool produced the output. */
  name?: string;
}

export interface LionStreamRequest {
  model: string;
  messages: LionChatMessage[];
  tools?: LionToolSchema[];
  abortSignal?: AbortSignal;
  /** Extra adapter-specific options (temperature, top_p, etc). */
  extra?: Record<string, unknown>;
}

export type LionStreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'tool_call_delta'; toolCalls: NativeToolCall[] }
  | { type: 'content_block'; blocks: AnthropicContentBlock[] }
  | { type: 'usage'; usage: { inputTokens: number; outputTokens: number } }
  | { type: 'done'; finishReason?: string }
  | { type: 'error'; error: string };

export interface LionAdapter {
  // SPEC-003 §9.2 lines 419-426: 'vertex-ai' added for the Google GenAI adapter.
  name: 'ollama' | 'lmstudio' | 'openai-compatible' | 'vertex-ai';
  streamCompletion(req: LionStreamRequest): AsyncIterable<LionStreamEvent>;
}

/** Inputs needed to construct an adapter. */
export interface AdapterConfig {
  baseUrl: string;
  apiKey?: string;
  /** Additional headers (e.g. for proxies / OpenRouter compat). */
  extraHeaders?: Record<string, string>;
}
