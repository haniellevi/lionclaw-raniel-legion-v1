// SPEC-003 §9: Google GenAI / Vertex Gemini Lion-SDK adapter.
//
// Provider name on the wire: `vertex-ai`.
//
// Initialization for Agent Platform / Vertex express-mode API keys:
//
//   new GoogleGenAI({
//     vertexai: true,
//     apiKey,
//   })
//
// Important: project/location belong to the standard Vertex path and are
// mutually exclusive with API-key auth in @google/genai. The express-mode
// endpoint is global and encoded by the SDK when apiKey + vertexai are used.
//
// Hard rules enforced here:
//   - R5: NO Google server-side tools (`googleSearch`, `urlContext`,
//     `codeExecution`, `computerUse`, native `mcpServers`). Only
//     `functionDeclarations` carrying LionClaw's tool catalog.
//   - R4: API key never logged, never echoed in error messages. The
//     `normalizeGoogleGenAiError` helper is the ONLY message source for the UI.
//   - R0/R1: Adapter is invisible to Claude SDK and pipeline runtimes.
//
// Streaming contract:
//   - Adapter is an async generator emitting `LionStreamEvent`s -- shape
//     defined in `./types.ts` and shared across providers.
//   - The runtime (`runLionLoop`) consumes these events as-is; it never knows
//     this adapter exists.
//   - `chunk.functionCalls` (whole function calls) is emitted as a single
//     `tool_call_delta` per call -- Lion-SDK's parser accepts complete native
//     tool calls, no fenced fallback needed for Gemini.
//   - Usage: see SPEC §12.1 lines 778-800 for the exact summation rule
//     (`promptTokenCount + toolUsePromptTokenCount`, `candidatesTokenCount +
//     thoughtsTokenCount`). DO NOT include `cachedContentTokenCount` or
//     `totalTokenCount`.

import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  type Content,
  type FunctionCall,
  type GenerateContentConfig,
  type GenerateContentResponse,
  type Part,
} from '@google/genai';

import { createLogger } from '../../logger';
import type { NativeToolCall } from '../tool-parser';
import type {
  LionAdapter,
  LionChatMessage,
  LionStreamEvent,
  LionStreamRequest,
} from './types';
import { buildGoogleToolConfig } from './google-genai-schema';
import { normalizeGoogleGenAiError } from './google-genai-errors';

const logger = createLogger('lion-adapter-google-genai');

// ---- Internal: message mapping (SPEC §9.3 lines 469-512) ----

/**
 * Try to parse a tool-call arguments string into an object. Gemini's
 * `FunctionCall.args` is typed as `Record<string, unknown>`, so when the
 * assistant message stores the arguments as a JSON string we deserialize
 * here. Non-parseable strings are wrapped under a `_raw` key so the model
 * still receives the original payload without crashing the request.
 */
function parseToolArgs(args: unknown): Record<string, unknown> {
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }
  if (typeof args === 'string' && args.length > 0) {
    try {
      const parsed = JSON.parse(args);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through
    }
    return { _raw: args };
  }
  return {};
}

/**
 * Heuristic: does this tool message content look like an error payload?
 *
 * The Lion-SDK runtime fills tool messages with stringified output; for errors
 * it prefixes with status lines like `"exit=1 ..."` (Bash) or wraps with the
 * tool-specific error shape (`isError: true` in the dispatch result, which the
 * runtime then serializes). We don't have a structured flag in the
 * `LionChatMessage` shape, so we check a small set of well-known prefixes
 * that the LionClaw dispatcher emits when `isError === true`.
 *
 * Conservative: when in doubt, treat as output (no false-positive on the
 * Gemini `error` channel).
 */
function looksLikeToolError(content: string): boolean {
  if (!content) return false;
  const trimmed = content.trimStart();
  if (trimmed.startsWith('exit=')) {
    // Bash dispatch result -- the runtime sets isError when exit !== 0.
    // But the success path also starts with "exit=0", so only treat as error
    // when the integer right after "exit=" is non-zero.
    const m = /^exit=(\d+)/.exec(trimmed);
    if (m && m[1] !== '0') return true;
    return false;
  }
  return false;
}

interface ToGeminiContentsResult {
  systemInstruction?: string;
  contents: Content[];
}

/**
 * Translate Lion messages to Gemini `Content[]` + a merged
 * `systemInstruction` per SPEC §9.3.
 *
 * Multiple `system` messages collapse to a single string joined by `\n\n`,
 * which preserves prompt structure when LionClaw concatenates the canonical
 * `LION_SDK_SYSTEM_PROMPT_V1` blocks before passing them in. Tool roles map to
 * `user` content carrying a `functionResponse` part -- Gemini does not have a
 * dedicated `tool` role.
 */
function toGeminiContents(messages: LionChatMessage[]): ToGeminiContentsResult {
  const systemParts: string[] = [];
  const contents: Content[] = [];
  let pendingFunctionResponseParts: Part[] = [];

  const flushFunctionResponses = () => {
    if (pendingFunctionResponseParts.length === 0) return;
    contents.push({
      role: 'user',
      parts: pendingFunctionResponseParts,
    });
    pendingFunctionResponseParts = [];
  };

  // Track the function name associated with each tool_call_id so that tool
  // messages, which carry only `tool_call_id`, can still emit a Gemini
  // `functionResponse` with the matching `name` field.
  const toolCallNamesById = new Map<string, string>();

  for (const m of messages) {
    if (m.role === 'system') {
      if (typeof m.content === 'string' && m.content.length > 0) {
        systemParts.push(m.content);
      }
      continue;
    }

    if (m.role === 'user') {
      flushFunctionResponses();
      contents.push({
        role: 'user',
        parts: [{ text: m.content ?? '' }],
      });
      continue;
    }

    if (m.role === 'assistant') {
      flushFunctionResponses();
      const parts: Part[] = [];
      const hasText = typeof m.content === 'string' && m.content.length > 0;
      if (hasText) {
        parts.push({ text: m.content });
      }
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        for (const tc of m.tool_calls) {
          const name = tc.function?.name;
          if (!name) continue;
          const id = tc.id;
          if (id) toolCallNamesById.set(id, name);
          const args = parseToolArgs(tc.function?.arguments);
          const fnCall: FunctionCall = {
            ...(id ? { id } : {}),
            name,
            args,
          };
          const fnPart: Part = { functionCall: fnCall };
          const thoughtSignature =
            tc.providerMetadata?.googleGenAi?.thoughtSignature;
          if (thoughtSignature) {
            fnPart.thoughtSignature = thoughtSignature;
          }
          parts.push(fnPart);
        }
      }
      if (parts.length === 0) continue;
      contents.push({ role: 'model', parts });
      continue;
    }

    if (m.role === 'tool') {
      const callId = m.tool_call_id ?? '';
      const name = callId
        ? (toolCallNamesById.get(callId) ?? m.name ?? '')
        : (m.name ?? '');
      const content = m.content ?? '';
      const responseObj: Record<string, unknown> = looksLikeToolError(content)
        ? { error: content }
        : { output: content };
      const fnResp = {
        ...(callId ? { id: callId } : {}),
        ...(name ? { name } : {}),
        response: responseObj,
      };
      pendingFunctionResponseParts.push({ functionResponse: fnResp });
      continue;
    }
  }

  flushFunctionResponses();

  return {
    systemInstruction: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    contents,
  };
}

// ---- Internal: tool-call collection from a stream chunk ----

/**
 * Gemini stream chunks deliver function calls as fully-formed objects (no
 * argument-token deltas like OpenAI). When a chunk's first candidate carries
 * `functionCall` parts -- or the chunk top-level `functionCalls` getter is
 * populated -- we forward each as a `NativeToolCall` with id strategy:
 *   1. Prefer `FunctionCall.id` if the SDK populated it.
 *   2. Else `gemini_call_${turnIndex}_${callIndex}` (stable within a turn).
 *
 * `arguments` is JSON-stringified so the downstream parser
 * (`parseNativeToolCalls`) can dispatch via the same code path as the
 * OpenAI-compatible adapter.
 */
function collectToolCallsFromChunk(
  chunk: GenerateContentResponse,
  turnIndex: number,
  startCallIndex: number,
): NativeToolCall[] {
  const out: NativeToolCall[] = [];

  // Walk the explicit parts on the first candidate. Some SDK versions emit
  // `functionCall` per part, others surface the convenience getter
  // `functionCalls` on the chunk; we handle both without double-counting.
  const seen = new Set<FunctionCall>();
  const candidate = chunk.candidates?.[0];
  const parts = candidate?.content?.parts;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      const fn = part.functionCall;
      if (!fn || !fn.name) continue;
      seen.add(fn);
      const callIndex = startCallIndex + out.length;
      const id = fn.id && fn.id.length > 0 ? fn.id : `gemini_call_${turnIndex}_${callIndex}`;
      const args = fn.args && typeof fn.args === 'object' ? fn.args : {};
      out.push({
        index: callIndex,
        id,
        type: 'function',
        function: {
          name: fn.name,
          arguments: JSON.stringify(args),
        },
        ...(part.thoughtSignature
          ? {
              providerMetadata: {
                googleGenAi: { thoughtSignature: part.thoughtSignature },
              },
            }
          : {}),
      });
    }
  }

  // Convenience getter on the response.
  const convenience = chunk.functionCalls;
  if (Array.isArray(convenience)) {
    for (const fn of convenience) {
      if (!fn || !fn.name) continue;
      if (seen.has(fn)) continue;
      const callIndex = startCallIndex + out.length;
      const id = fn.id && fn.id.length > 0 ? fn.id : `gemini_call_${turnIndex}_${callIndex}`;
      const args = fn.args && typeof fn.args === 'object' ? fn.args : {};
      out.push({
        index: callIndex,
        id,
        type: 'function',
        function: {
          name: fn.name,
          arguments: JSON.stringify(args),
        },
      });
    }
  }

  return out;
}

// ---- Safety / block detection (SPEC §9.5 lines 587-624) ----

// Set of finishReasons that should surface as adapter errors, not normal
// completions. `MAX_TOKENS` is intentionally absent -- it is a normal stop
// reason that may carry partial text.
const FATAL_FINISH_REASONS = new Set<string>([
  'SAFETY',
  'RECITATION',
  'LANGUAGE',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'MALFORMED_FUNCTION_CALL',
  'IMAGE_SAFETY',
  'UNEXPECTED_TOOL_CALL',
]);

// ---- Public factory ----

export interface GoogleGenAiAdapterOptions {
  apiKey: string;
}

export function createGoogleGenAiAdapter(opts: GoogleGenAiAdapterOptions): LionAdapter {
  // Express-mode API-key auth. Do not pass project/location here:
  // @google/genai rejects API key + project/location as mutually exclusive.
  const ai = new GoogleGenAI({
    vertexai: true,
    apiKey: opts.apiKey,
  });

  // Turn counter is used to make tool-call IDs stable+unique across an entire
  // adapter lifetime. The runtime calls `streamCompletion` once per round, so
  // we increment per call.
  let turnIndex = 0;

  const adapter: LionAdapter = {
    name: 'vertex-ai',
    async *streamCompletion(req: LionStreamRequest): AsyncIterable<LionStreamEvent> {
      if (!opts.apiKey || opts.apiKey.length === 0) {
        yield { type: 'error', error: 'Vertex Gemini adapter requer apiKey.' };
        return;
      }

      const localTurn = ++turnIndex;

      // 1. Convert messages.
      const { systemInstruction, contents } = toGeminiContents(req.messages);

      // 2. Build tool config (omit when no tools).
      const tools = buildGoogleToolConfig(req.tools);

      // 3. Build the request config. AbortSignal is supported natively by the
      // SDK on `GenerateContentConfig.abortSignal` (see node_modules/@google/
      // genai/dist/genai.d.ts:4225) so we wire `req.abortSignal` directly --
      // no need for cooperative cancellation.
      const config: GenerateContentConfig = {};
      if (systemInstruction) config.systemInstruction = systemInstruction;
      if (tools) {
        config.tools = tools;
        // Default to AUTO so the model can still answer in plain text when
        // tool use is not appropriate. SPEC §9.6 lines 626-640.
        config.toolConfig = {
          functionCallingConfig: { mode: FunctionCallingConfigMode.AUTO },
        };
      }
      if (req.abortSignal) {
        config.abortSignal = req.abortSignal;
      }

      let stream: AsyncGenerator<GenerateContentResponse>;
      try {
        stream = await ai.models.generateContentStream({
          model: req.model,
          contents,
          config,
        });
      } catch (e) {
        const normalized = normalizeGoogleGenAiError(e);
        logger.warn(
          { code: normalized.code, status: normalized.status },
          'Vertex Gemini stream initialization failed',
        );
        yield { type: 'error', error: normalized.userMessage };
        return;
      }

      // 4. Iterate the stream. We track enough state to satisfy SPEC §9.5
      // (text accumulation, function calls, usage, safety) and the empty
      // candidate defense (S2.9b).
      let anyTextEmitted = false;
      let anyFunctionCall = false;
      let anyErrorEmitted = false;
      let sawFinishReason = false;
      let totalToolCallsEmitted = 0;

      try {
        for await (const chunk of stream) {
          // Cooperative abort check: even though the SDK consumes the signal,
          // be defensive in case the underlying transport yielded a chunk
          // after the abort fired (race in some Node fetch impls).
          if (req.abortSignal?.aborted) {
            anyErrorEmitted = true;
            yield { type: 'error', error: 'Vertex Gemini: stream abortado' };
            return;
          }

          // 4a. Prompt-level block.
          const blockReason = chunk.promptFeedback?.blockReason;
          if (blockReason) {
            const normalized = normalizeGoogleGenAiError({
              promptFeedback: { blockReason },
            });
            anyErrorEmitted = true;
            yield { type: 'error', error: normalized.userMessage };
            return;
          }

          // 4b. Text delta. The SDK exposes a convenience getter that
          // concatenates text parts of the FIRST candidate (excluding thought
          // parts) -- exactly what we want to surface to the UI.
          const textDelta = chunk.text;
          if (typeof textDelta === 'string' && textDelta.length > 0) {
            anyTextEmitted = true;
            yield { type: 'text', delta: textDelta };
          }

          // 4c. Function calls.
          const toolCalls = collectToolCallsFromChunk(
            chunk,
            localTurn,
            totalToolCallsEmitted,
          );
          if (toolCalls.length > 0) {
            anyFunctionCall = true;
            totalToolCallsEmitted += toolCalls.length;
            yield { type: 'tool_call_delta', toolCalls };
          }

          // 4d. Usage. SPEC §12.1 lines 778-800: input = prompt + toolUse;
          // output = candidates + thoughts. cachedContentTokenCount and
          // totalTokenCount are deliberately EXCLUDED.
          const um = chunk.usageMetadata;
          if (um) {
            const inputTokens =
              (um.promptTokenCount ?? 0) + (um.toolUsePromptTokenCount ?? 0);
            const outputTokens =
              (um.candidatesTokenCount ?? 0) + (um.thoughtsTokenCount ?? 0);
            if (inputTokens > 0 || outputTokens > 0) {
              yield {
                type: 'usage',
                usage: { inputTokens, outputTokens },
              };
            }
          }

          // 4e. Candidate finishReason. MAX_TOKENS is a normal stop.
          const candidate = chunk.candidates?.[0];
          const finishReason = candidate?.finishReason;
          if (finishReason) {
            sawFinishReason = true;
            const reasonStr = String(finishReason).toUpperCase();
            if (FATAL_FINISH_REASONS.has(reasonStr)) {
              const normalized = normalizeGoogleGenAiError({
                finishReason: reasonStr,
              });
              anyErrorEmitted = true;
              yield { type: 'error', error: normalized.userMessage };
              return;
            }
          }
        }
      } catch (e) {
        // AbortError surfaces as a normal stop; everything else goes through
        // the error normalizer.
        const err = e as Error;
        if (err?.name === 'AbortError' || req.abortSignal?.aborted) {
          anyErrorEmitted = true;
          yield { type: 'error', error: 'Vertex Gemini: stream abortado' };
          return;
        }
        const normalized = normalizeGoogleGenAiError(e);
        logger.warn(
          { code: normalized.code, status: normalized.status },
          'Vertex Gemini stream iteration failed',
        );
        anyErrorEmitted = true;
        yield { type: 'error', error: normalized.userMessage };
        return;
      }

      // 4f. Empty candidate defense (S2.9b). If we reach here with no text,
      // no function call, no finishReason, and no error already emitted, the
      // upstream `runLionLoop` would otherwise finalize as a silent empty
      // assistant message. Surface an explicit error instead so the UI knows
      // the response was vacuous.
      if (
        !anyTextEmitted &&
        !anyFunctionCall &&
        !anyErrorEmitted &&
        !sawFinishReason
      ) {
        yield { type: 'error', error: 'Gemini returned empty response.' };
        return;
      }

      yield { type: 'done' };
    },
  };

  return adapter;
}
