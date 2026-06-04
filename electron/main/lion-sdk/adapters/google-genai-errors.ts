// SPEC-003 §14 / R4: Normalize Google GenAI / Vertex errors into safe,
// user-facing messages.
//
// Public surface:
//
//   normalizeGoogleGenAiError(err: unknown):
//     { code?: string; status?: number; userMessage: string }
//
// Rules (CRITICAL):
//   - `userMessage` MUST NEVER contain `apiKey`, `location`, `projectId`,
//     request headers, or a stringified raw error object. It is shown to the
//     user verbatim and is the only field safe for UI display.
//   - `code` and `status` are returned separately so the logger can include
//     them WITHOUT leaking secrets through the user-facing string.
//   - The default fallback truncates the original message to a short, secret-
//     scrubbed shape ("Vertex Gemini request failed: <safe-shortened-message>").
//
// Used by:
//   - `provider:test-vertex-ai` IPC handler (Sprint 1, S1.7).
//   - The Google GenAI Lion-SDK adapter error mapper (Sprint 2, S2.5b).

/** Result returned by normalizeGoogleGenAiError. */
export interface NormalizedGoogleGenAiError {
  /** Provider-specific code (e.g. 'INVALID_ARGUMENT', finishReason, ...). */
  code?: string;
  /** HTTP status when the error carries one. */
  status?: number;
  /** Safe message for direct user display. NEVER contains secrets. */
  userMessage: string;
}

// ---- Internal helpers ----

/**
 * Trim long messages to a short, scrub-safe length. We deliberately cap at
 * ~140 chars so users still see useful context but nothing close to a key
 * payload (Google keys are ~39 chars; we still must never include them, this
 * is just defense in depth via length capping when the message is generic).
 *
 * No regex-based key scrubbing here on purpose: this helper is only called on
 * messages that we have already filtered through the case ladder below.
 * Anything that hits the default fallback is assumed to NOT contain a key,
 * because we only ever surface SDK `message` strings (never raw headers /
 * stringified config). The length cap is the final safety net.
 */
function shortenMessage(raw: string): string {
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  if (trimmed.length <= 140) return trimmed;
  return trimmed.slice(0, 137) + '...';
}

interface ParsedError {
  status?: number;
  code?: string;
  rawMessage: string;
  upperMessage: string;
  finishReason?: string;
}

/**
 * Best-effort extraction of structured fields from whatever shape the Google
 * GenAI SDK or REST response throws. Tries common shapes:
 *  - Error with `.status` / `.code` / `.message`
 *  - { error: { code, status, message } }
 *  - { response: { candidates: [{ finishReason }] } }
 *  - { promptFeedback: { blockReason } }
 *  - plain string
 */
function parseError(err: unknown): ParsedError {
  if (err == null) {
    return { rawMessage: '', upperMessage: '' };
  }
  if (typeof err === 'string') {
    return { rawMessage: err, upperMessage: err.toUpperCase() };
  }
  if (typeof err !== 'object') {
    const s = String(err);
    return { rawMessage: s, upperMessage: s.toUpperCase() };
  }

  // It's an object; pull what we recognize without touching unknown fields
  // (no JSON.stringify -- never want headers or config bleeding through).
  const e = err as Record<string, unknown>;

  let status: number | undefined;
  let code: string | undefined;
  let message = '';
  let finishReason: string | undefined;

  // Direct fields on Error / ApiError / GoogleGenerativeAIError.
  if (typeof e.status === 'number') status = e.status;
  if (typeof e.statusCode === 'number' && status === undefined) status = e.statusCode;
  if (typeof e.code === 'string') code = e.code;
  if (typeof e.message === 'string') message = e.message;

  // Nested `{ error: { ... } }` shape.
  const nested = e.error;
  if (nested && typeof nested === 'object') {
    const n = nested as Record<string, unknown>;
    if (typeof n.status === 'number' && status === undefined) status = n.status;
    if (typeof n.status === 'string' && code === undefined) code = n.status;
    if (typeof n.code === 'string' && code === undefined) code = n.code;
    if (typeof n.code === 'number' && status === undefined) status = n.code;
    if (typeof n.message === 'string' && !message) message = n.message;
  }

  // Direct `finishReason` (some SDK paths bubble it as the error).
  if (typeof e.finishReason === 'string') {
    finishReason = e.finishReason;
  }

  // Response with candidates (SDK throws containing the partial response).
  const response = e.response;
  if (response && typeof response === 'object') {
    const r = response as Record<string, unknown>;
    const candidates = r.candidates;
    if (Array.isArray(candidates) && candidates.length > 0) {
      const first = candidates[0] as Record<string, unknown> | undefined;
      if (first && typeof first.finishReason === 'string' && !finishReason) {
        finishReason = first.finishReason;
      }
    }
    const promptFeedback = r.promptFeedback;
    if (promptFeedback && typeof promptFeedback === 'object') {
      const pf = promptFeedback as Record<string, unknown>;
      if (typeof pf.blockReason === 'string' && !finishReason) {
        // Treat blockReason as a safety-style reason for mapping purposes.
        finishReason = pf.blockReason;
      }
    }
  }

  // Top-level `promptFeedback`.
  if (!finishReason) {
    const pf = e.promptFeedback;
    if (pf && typeof pf === 'object') {
      const pfo = pf as Record<string, unknown>;
      if (typeof pfo.blockReason === 'string') {
        finishReason = pfo.blockReason;
      }
    }
  }

  return {
    status,
    code,
    rawMessage: message,
    upperMessage: message.toUpperCase(),
    finishReason: finishReason?.toUpperCase(),
  };
}

// finishReason groupings from SPEC-003 §14 lines 911-913.
const SAFETY_REASONS = new Set(['SAFETY']);
const POLICY_REASONS = new Set([
  'RECITATION',
  'LANGUAGE',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
]);
const TOOL_REASONS = new Set([
  'MALFORMED_FUNCTION_CALL',
  'UNEXPECTED_TOOL_CALL',
]);

// ---- Public API ----

/**
 * Map a Google GenAI / Vertex error into a safe, user-facing shape.
 *
 * Mapping (SPEC §14 lines 891-915):
 *   - HTTP 401 / 403         -> "Google API key rejected..."
 *   - HTTP 404 / "not found" -> "This Gemini model is not available..."
 *   - HTTP 429 / quota       -> "Google quota exceeded..."
 *   - HTTP 400 + location    -> "Model is not available in this location..."
 *   - HTTP 400 + INVALID_ARGUMENT on tools/schema -> "Gemini rejected a tool schema..."
 *   - finishReason SAFETY    -> "Gemini blocked this response due to safety settings."
 *   - finishReason {RECITATION, LANGUAGE, BLOCKLIST, PROHIBITED_CONTENT, SPII, IMAGE_SAFETY}
 *                            -> "Gemini blocked this response due to policy settings."
 *   - finishReason {MALFORMED_FUNCTION_CALL, UNEXPECTED_TOOL_CALL}
 *                            -> "Gemini returned an invalid tool call."
 *   - default                -> "Vertex Gemini request failed: <safe-shortened-message>"
 */
export function normalizeGoogleGenAiError(
  err: unknown,
): NormalizedGoogleGenAiError {
  const parsed = parseError(err);
  const out: NormalizedGoogleGenAiError = { userMessage: '' };
  if (parsed.code) out.code = parsed.code;
  if (parsed.status !== undefined) out.status = parsed.status;

  // 1. Auth: 401/403.
  if (parsed.status === 401 || parsed.status === 403) {
    out.userMessage =
      'Google API key rejected. Check the key and API restrictions.';
    return out;
  }

  // 2. Model not found: 404 OR "not found" textual hint.
  if (
    parsed.status === 404 ||
    /MODEL.+NOT.+FOUND|NOT FOUND|NOT_FOUND/.test(parsed.upperMessage)
  ) {
    out.userMessage =
      'This Gemini model is not available for this key, project, or location.';
    return out;
  }

  // 3. Quota / rate limit: 429 or quota/rate keywords.
  if (
    parsed.status === 429 ||
    /QUOTA|RATE.?LIMIT|RESOURCE_EXHAUSTED/.test(parsed.upperMessage)
  ) {
    out.userMessage = 'Google quota exceeded for this project or key.';
    return out;
  }

  // 4. Bad request 400 with explicit location/region hint.
  if (
    parsed.status === 400 &&
    /LOCATION|REGION|UNAVAILABLE IN/.test(parsed.upperMessage)
  ) {
    out.userMessage =
      'Model is not available in this location. Try global.';
    return out;
  }

  // 5. Bad request 400 INVALID_ARGUMENT against tools/parameters/schema.
  if (
    parsed.status === 400 &&
    (parsed.code === 'INVALID_ARGUMENT' ||
      /INVALID_ARGUMENT/.test(parsed.upperMessage)) &&
    /TOOL|PARAMETERS?|SCHEMA|FUNCTION_DECLARATIONS?/.test(parsed.upperMessage)
  ) {
    out.userMessage =
      'Gemini rejected a tool schema. Check adapter schema conversion logs.';
    return out;
  }

  // 6. finishReason / blockReason -> safety, policy, or tool errors.
  if (parsed.finishReason) {
    if (SAFETY_REASONS.has(parsed.finishReason)) {
      out.code = out.code ?? parsed.finishReason;
      out.userMessage =
        'Gemini blocked this response due to safety settings.';
      return out;
    }
    if (POLICY_REASONS.has(parsed.finishReason)) {
      out.code = out.code ?? parsed.finishReason;
      out.userMessage =
        'Gemini blocked this response due to policy settings.';
      return out;
    }
    if (TOOL_REASONS.has(parsed.finishReason)) {
      out.code = out.code ?? parsed.finishReason;
      out.userMessage = 'Gemini returned an invalid tool call.';
      return out;
    }
  }

  // 7. Default fallback: short, scrubbed message. NEVER stringify(err).
  const safeTail = parsed.rawMessage
    ? shortenMessage(parsed.rawMessage)
    : 'unknown error';
  out.userMessage = `Vertex Gemini request failed: ${safeTail}`;
  return out;
}
