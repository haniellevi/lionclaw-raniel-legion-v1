/**
 * SPEC-011 / SPEC-009 §9 - Official Codex App Server event translator.
 *
 * PURE functions only: no I/O, no child process, no timers. Given a stream of App Server
 * JSON-RPC notifications it (a) invokes the FROZEN `CodexStreamCallbacks` (codex-bridge L111-123)
 * and (b) accumulates a normalized `CodexResponse` (codex-bridge L139-151) that the S9 executor can
 * consume with the SAME shape the bridge produces. It also owns the enum casing translation between
 * the LionClaw internal enums (`workspace-write`/`read-only`/`danger-full-access`,
 * `never`/`on-request`/`auto-edit`) and the wire casing the installed `codex app-server` accepts.
 *
 * Reasoning is AUDIT-ONLY (it calls `onReasoning` but never emits a StreamChunk - mirrors
 * codex-sdk/stream-translator.ts L126-142). No new StreamChunk type is introduced (SPEC-009 §9,
 * SPEC-011 §0.1). Unknown events never crash the run; they are reported via `onUnknownEvent`.
 *
 * The translator is the golden-testable core of the official driver. It does NOT know about the
 * process, the registry, or timeouts; the driver wires those signals (timeout -> status 'timeout',
 * process error -> CodexUnavailableError) around the translator output.
 */

// type-only imports keep the bridge FROZEN (no value import => byte-identical).
import type {
  CodexStreamCallbacks,
  CodexResponse,
  CodexTokenUsage,
  CodexPatchFailureSample,
  CodexToolUseMeta,
} from '../codex-bridge';

// ---- Internal LionClaw enums (mirror CodexRunOptions in types.ts) ----

export type LionSandbox = 'workspace-write' | 'read-only' | 'danger-full-access';
export type LionApproval = 'never' | 'on-request' | 'auto-edit';

// ---- T9: enum casing translation (internal <-> wire) ----
//
// The installed `codex app-server` accepts camelCase sandbox policy values and dash-cased approval
// values. These maps are golden-pinned (official-event-translator.test.ts `casing` fixture); never
// pass an internal string to the wire blindly.

const SANDBOX_TO_WIRE: Record<LionSandbox, string> = {
  'workspace-write': 'workspaceWrite',
  'read-only': 'readOnly',
  'danger-full-access': 'dangerFullAccess',
};

const SANDBOX_FROM_WIRE: Record<string, LionSandbox> = {
  workspaceWrite: 'workspace-write',
  readOnly: 'read-only',
  dangerFullAccess: 'danger-full-access',
};

const APPROVAL_TO_WIRE: Record<LionApproval, string> = {
  never: 'never',
  'on-request': 'onRequest',
  'auto-edit': 'autoEdit',
};

const APPROVAL_FROM_WIRE: Record<string, LionApproval> = {
  never: 'never',
  onRequest: 'on-request',
  autoEdit: 'auto-edit',
};

export function sandboxToWire(internal: LionSandbox): string {
  const wire = SANDBOX_TO_WIRE[internal];
  if (wire === undefined) {
    throw new Error(`unknown internal sandbox enum: ${String(internal)}`);
  }
  return wire;
}

export function sandboxFromWire(wire: string): LionSandbox {
  const internal = SANDBOX_FROM_WIRE[wire];
  if (internal === undefined) {
    throw new Error(`unknown wire sandbox enum: ${String(wire)}`);
  }
  return internal;
}

export function approvalToWire(internal: LionApproval): string {
  const wire = APPROVAL_TO_WIRE[internal];
  if (wire === undefined) {
    throw new Error(`unknown internal approval enum: ${String(internal)}`);
  }
  return wire;
}

export function approvalFromWire(wire: string): LionApproval {
  const internal = APPROVAL_FROM_WIRE[wire];
  if (internal === undefined) {
    throw new Error(`unknown wire approval enum: ${String(wire)}`);
  }
  return internal;
}

// ---- App Server event shape (minimal, structural) ----
//
// The App Server emits JSON-RPC notifications `{ method, params }`. We model only the fields we
// consume; unknown methods and unknown fields are tolerated. Shapes verified against the golden
// fixtures in __tests__/__fixtures__/app-server/*.jsonl.

export interface AppServerEvent {
  method: string;
  params?: Record<string, unknown>;
}

const MAX_PATCH_FAILURE_SAMPLES = 5;

// ---- Accumulator: builds the CodexResponse incrementally ----

export interface TranslatorAccumulator {
  threadId: string | null;
  content: string;
  filesChanged: string[];
  commandsRun: Array<{ cmd: string; exitCode: number; durationMs: number }>;
  usage: CodexTokenUsage;
  applyPatchFailures: number;
  applyPatchFailureSamples: CodexPatchFailureSample[];
  /** Set when the driver aborts the turn via the T4b timer. Drives status 'timeout'. */
  timedOut: boolean;
  /** Set when an auth-required event/turn outcome is observed. Drives status 'auth_required'. */
  authRequired: boolean;
  /** Set on an explicit failure outcome (non-timeout, non-auth). Drives status 'failed'. */
  failed: boolean;
  /** Tracks open command executions by callId so completed events can compute duration. */
  openCommands: Map<string, { cmd: string; startedAt: number }>;
}

export function createAccumulator(threadId?: string | null): TranslatorAccumulator {
  return {
    threadId: threadId ?? null,
    content: '',
    filesChanged: [],
    commandsRun: [],
    usage: {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    },
    applyPatchFailures: 0,
    applyPatchFailureSamples: [],
    timedOut: false,
    authRequired: false,
    failed: false,
    openCommands: new Map(),
  };
}

// ---- T11: usage normalization ----
//
// Maps an App Server usage payload to the FROZEN CodexTokenUsage (codex-bridge L125-131). The shape
// is calculable so the S9 executor can call calculateCost(model, inputTokens, outputTokens,
// cachedInputTokens, 0) exactly like codex-executor L289-295.

function toNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

export function normalizeUsage(payload: Record<string, unknown> | undefined): CodexTokenUsage {
  const p = payload ?? {};
  // Accept both the App Server snake/camel field families and the SDK Usage shape
  // ({ input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens }).
  const inputTokens = toNum(p['inputTokens'] ?? p['input_tokens']);
  const cachedInputTokens = toNum(p['cachedInputTokens'] ?? p['cached_input_tokens']);
  const outputTokens = toNum(p['outputTokens'] ?? p['output_tokens']);
  const reasoningOutputTokens = toNum(
    p['reasoningOutputTokens'] ?? p['reasoning_output_tokens'],
  );
  const explicitTotal = p['totalTokens'] ?? p['total_tokens'];
  const totalTokens =
    typeof explicitTotal === 'number' && Number.isFinite(explicitTotal)
      ? explicitTotal
      : inputTokens + outputTokens;
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

// ---- Helpers to read event fields tolerantly ----

function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

function toolKindFor(method: string): CodexToolUseMeta['kind'] {
  if (method.includes('commandExecution')) return 'bash';
  if (method.includes('fileChange') || method.includes('patch')) return 'file';
  if (method.includes('mcpToolCall')) return 'mcp';
  return undefined;
}

/**
 * Flatten an MCP tool result into the string the shared chat layer (codex-sdk) feeds to the
 * artifact-detector. Mirrors the bridge's extractMcpToolResult (codex-bridge.ts:839-862): join the
 * text content blocks; for image/data blocks keep their JSON so the detector can mine base64/url and
 * render the image (e.g. nano-banana). Falls back to structuredContent / JSON of the whole result.
 */
function flattenMcpResult(result: unknown): string {
  if (result === null || result === undefined) return '';
  if (typeof result === 'string') return result;
  const rec = asRecord(result);
  const content = rec['content'];
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      const b = asRecord(block);
      if (typeof b['text'] === 'string') parts.push(b['text'] as string);
      else if (b['type'] === 'image' || b['data'] !== undefined || b['url'] !== undefined || b['image_url'] !== undefined) {
        try { parts.push(JSON.stringify(b)); } catch { /* skip unserializable block */ }
      }
    }
    if (parts.length) return parts.join('\n');
  }
  const structured = rec['structuredContent'] ?? rec['structured_content'];
  if (structured !== undefined) {
    try { return JSON.stringify(structured); } catch { return ''; }
  }
  try { return JSON.stringify(result); } catch { return ''; }
}

export interface TranslateEventHooks {
  callbacks?: CodexStreamCallbacks;
  /** Called for any event whose method is not explicitly handled. Never throws into the run. */
  onUnknownEvent?: (event: AppServerEvent) => void;
}

/**
 * T10: map ONE App Server event onto the FROZEN callbacks + accumulator.
 *
 * Every event - handled or not - first fires `onActivity` (watchdog reset, mirrors the bridge's
 * onActivity-on-every-event contract at codex-bridge L116-122). Unknown events are then routed to
 * `onUnknownEvent` and ignored for the response; they NEVER crash the run.
 */
export function translateEvent(
  event: AppServerEvent,
  acc: TranslatorAccumulator,
  hooks: TranslateEventHooks = {},
): void {
  const cb = hooks.callbacks;
  // Any event = liveness signal (watchdog reset). Mirrors codex-bridge onActivity.
  cb?.onActivity?.();

  const method = event.method;
  const params = event.params ?? {};

  switch (method) {
    // ---- thread/turn identity ----
    case 'thread/started':
    case 'thread/start': {
      const threadId = asString(params['threadId'] ?? params['thread_id']);
      if (threadId) acc.threadId = threadId;
      return;
    }

    // ---- text delta -> onText ----
    case 'item/agentMessage/delta':
    case 'agentMessage/delta': {
      const delta = asString(params['delta'] ?? params['text']);
      if (delta) {
        acc.content += delta;
        cb?.onText?.(delta);
      }
      return;
    }

    // ---- reasoning delta -> onReasoning (AUDIT-ONLY, no StreamChunk) ----
    case 'item/reasoning/delta':
    case 'reasoning/delta': {
      const delta = asString(params['delta'] ?? params['text']);
      if (delta) {
        // Audit-only: invoke onReasoning, accumulate NOTHING into content (mirrors
        // codex-sdk/stream-translator.ts L126-142). No new StreamChunk type.
        cb?.onReasoning?.(delta);
      }
      return;
    }

    // ---- command execution started -> onToolUse ----
    case 'commandExecution/started':
    case 'item/commandExecution/started': {
      const callId = asString(params['callId'] ?? params['call_id']);
      const cmd = asString(params['command'] ?? params['cmd']);
      if (callId) {
        acc.openCommands.set(callId, { cmd, startedAt: toNum(params['startedAt']) || Date.now() });
      }
      // Tool NAME is 'Bash' (parity with the legacy bridge, codex-bridge.ts:1160), NOT the raw
      // command. The command rides in the completion result below; the shared chat translator
      // surfaces it as the command DETAIL. Passing the command as the tool name made the chat
      // tool-call indicator render the full shell line per call (the "leaking commands" bug).
      cb?.onToolUse?.('Bash', { callId: callId || undefined, kind: 'bash' });
      return;
    }

    // ---- command execution completed -> onToolUseComplete + commandsRun ----
    case 'commandExecution/completed':
    case 'item/commandExecution/completed': {
      const callId = asString(params['callId'] ?? params['call_id']);
      const cmd = asString(params['command'] ?? params['cmd']);
      const exitCode = toNum(params['exitCode'] ?? params['exit_code']);
      const open = callId ? acc.openCommands.get(callId) : undefined;
      const durationMs =
        toNum(params['durationMs'] ?? params['duration_ms']) ||
        (open ? Math.max(0, Date.now() - open.startedAt) : 0);
      const resolvedCmd = cmd || open?.cmd || 'command';
      acc.commandsRun.push({ cmd: resolvedCmd, exitCode, durationMs });
      if (callId) acc.openCommands.delete(callId);
      // Mirror the bridge (codex-bridge.ts:1191): name 'Bash', command in the result object so the
      // chat translator extracts it as the command detail (NOT as the tool name).
      cb?.onToolUseComplete?.('Bash', { command: resolvedCmd, exitCode, durationMs }, {
        callId: callId || undefined,
      });
      return;
    }

    // ---- file change / patch item -> filesChanged + apply-patch failure tracking ----
    case 'fileChange':
    case 'item/fileChange':
    case 'item/patch': {
      const path = asString(params['path'] ?? params['file']);
      if (path && !acc.filesChanged.includes(path)) {
        acc.filesChanged.push(path);
      }
      // apply_patch verification failure tracking (mirrors codex-bridge applyPatchFailures).
      const failed = params['applyPatchFailed'] === true || params['apply_patch_failed'] === true;
      if (failed) {
        acc.applyPatchFailures += 1;
        if (acc.applyPatchFailureSamples.length < MAX_PATCH_FAILURE_SAMPLES) {
          acc.applyPatchFailureSamples.push({
            source: 'tool-output',
            text: asString(params['failureText'] ?? params['failure_text']).slice(0, 2000),
            ts: Date.now(),
          });
        }
      }
      return;
    }

    // ---- dynamic tool call -> onToolUse/onToolUseComplete ----
    case 'dynamicToolCall/started':
    case 'item/dynamicToolCall/started': {
      const callId = asString(params['callId'] ?? params['call_id']);
      const name = asString(params['name'] ?? params['tool']);
      cb?.onToolUse?.(name || 'dynamic-tool', { callId: callId || undefined });
      return;
    }
    case 'dynamicToolCall/completed':
    case 'item/dynamicToolCall/completed': {
      const callId = asString(params['callId'] ?? params['call_id']);
      const name = asString(params['name'] ?? params['tool']);
      cb?.onToolUseComplete?.(name || 'dynamic-tool', asRecord(params['result']), {
        callId: callId || undefined,
      });
      return;
    }

    // ---- MCP tool call -> onToolUse/onToolUseComplete ----
    case 'mcpToolCall/started':
    case 'item/mcpToolCall/started': {
      const callId = asString(params['callId'] ?? params['call_id']);
      const name = asString(params['name'] ?? params['tool']);
      cb?.onToolUse?.(name || 'mcp-tool', { callId: callId || undefined, kind: 'mcp' });
      return;
    }
    case 'mcpToolCall/completed':
    case 'item/mcpToolCall/completed': {
      const callId = asString(params['callId'] ?? params['call_id']);
      const name = asString(params['name'] ?? params['tool']);
      cb?.onToolUseComplete?.(name || 'mcp-tool', asRecord(params['result']), {
        callId: callId || undefined,
      });
      return;
    }

    // ---- usage -> CodexTokenUsage ----
    case 'thread/tokenUsage/updated':
    case 'tokenUsage/updated': {
      // Real app-server (verified live): params.tokenUsage.total.{inputTokens, cachedInputTokens,
      // outputTokens, reasoningOutputTokens}. Older shapes: params.usage, or a flat params object.
      const tuRoot = asRecord(params['tokenUsage'] ?? params['usage'] ?? params);
      const total =
        tuRoot['total'] && typeof tuRoot['total'] === 'object'
          ? asRecord(tuRoot['total'])
          : tuRoot;
      acc.usage = normalizeUsage(total);
      return;
    }

    // ---- generic item lifecycle (real app-server: item/{started,updated,completed} + item.type) ----
    // Verified live: text streams via item/agentMessage/delta (handled above); the agentMessage
    // item also arrives as item/started + item/completed with the full text. reasoning/userMessage
    // also flow through here. We use item.text only as a fallback so we never double-count deltas.
    case 'item/started':
    case 'item/updated':
    case 'item/completed': {
      const item = asRecord(params['item']);
      const itemType = asString(item['type']);
      if (itemType === 'agentMessage') {
        if (method === 'item/completed' && acc.content === '') {
          const text = asString(item['text']);
          if (text) {
            acc.content = text;
            cb?.onText?.(text);
          }
        }
      } else if (itemType === 'reasoning') {
        // Audit-only (no StreamChunk); surface any final reasoning text via onReasoning.
        if (method === 'item/completed') {
          const rtext = asString(item['text']);
          if (rtext) cb?.onReasoning?.(rtext);
        }
      } else if (itemType === 'commandExecution') {
        const cmd = asString(item['command'] ?? item['cmd']);
        const callId = asString(item['id']) || undefined;
        if (method === 'item/started') {
          // Name 'Bash', not the raw command (see commandExecution/started above).
          cb?.onToolUse?.('Bash', { callId, kind: 'bash' });
        } else if (method === 'item/completed') {
          const exitCode = toNum(item['exitCode'] ?? item['exit_code']);
          const durationMs = toNum(item['durationMs'] ?? item['duration_ms']);
          acc.commandsRun.push({
            cmd: cmd || 'command',
            exitCode,
            durationMs,
          });
          // Mirror the bridge: name 'Bash', normalized result carries the command/exit/duration so
          // the chat translator (camelCase keys) surfaces them as the command detail.
          cb?.onToolUseComplete?.('Bash', { command: cmd || 'command', exitCode, durationMs }, { callId });
        }
      } else if (itemType === 'fileChange' && method === 'item/completed') {
        const path = asString(item['path'] ?? item['file']);
        if (path && !acc.filesChanged.includes(path)) acc.filesChanged.push(path);
      } else if (itemType === 'mcpToolCall') {
        // Verified live: MCP tools arrive ONLY as item/started + item/completed with item.type
        // 'mcpToolCall' { id, server, tool, status, arguments, result:{content:[...]} } - there is NO
        // standalone mcpToolCall/started|completed notification. Surface them via the FROZEN tool
        // callbacks (label `mcp:<server>.<tool>`, like the bridge's resolveMcpToolLabel) so the shared
        // chat layer renders the tool activity AND the artifact-detector can pull images/text from the
        // flattened result. Without this branch MCP results never reached chat (owner report).
        const server = asString(item['server']);
        const tool = asString(item['tool']);
        const label = server && tool ? `mcp:${server}.${tool}` : tool || server || 'mcp-tool';
        const callId = asString(item['id']) || undefined;
        if (method === 'item/started') {
          cb?.onToolUse?.(label, { callId, kind: 'mcp' });
        } else if (method === 'item/completed') {
          cb?.onToolUseComplete?.(label, flattenMcpResult(item['result']), { callId });
        }
      }
      // userMessage and unmodeled item types: no response impact, ignore.
      return;
    }

    // ---- auth-required outcome (resolved, NOT only the throw path) ----
    case 'auth/required':
    case 'thread/authRequired': {
      acc.authRequired = true;
      return;
    }

    // ---- terminal/turn-lifecycle events: recognized but resolved by the DRIVER, not the ----
    // ---- translator. They are NOT unknown noise; the translator records nothing and the ----
    // ---- driver (official-app-server-driver runTurn) inspects the reported status to ----
    // ---- finalize the response. We mark a failed turn outcome here so a translator-only ----
    // ---- replay still reflects it; the driver overrides via finalizeResponse(outcome). ----
    case 'turn/started':
    case 'turn/start':
    case 'turn/completed':
    case 'turn/complete':
    case 'thread/closed':
      return;
    case 'turn/failed':
    case 'turn/error': {
      acc.failed = true;
      return;
    }
    case 'error': {
      // ErrorNotification - the REAL turn-error signal (turn/failed does not exist in the protocol).
      // A willRetry:false error is a terminal failure; willRetry:true means the app-server retries the
      // SAME turn, so it is not (yet) a failure. The driver resolves the turn (honoring willRetry); we
      // record the failed outcome here so a translator-only replay reflects it.
      if (params['willRetry'] !== true) acc.failed = true;
      return;
    }

    // ---- recognized but response-irrelevant status/lifecycle noise (NOT "unknown") ----
    // The real app-server emits these continuously: one mcpServer/startupStatus per MCP server
    // (x2 for starting+ready, ~50 lines with a full fleet), plus rate-limit / thread-status /
    // remote-control churn. They carry no response data; swallow them so they do not flood the
    // audit log via onUnknownEvent. (onActivity already fired at the top as a liveness signal.)
    case 'mcpServer/startupStatus/updated':
    case 'account/rateLimits/updated':
    case 'thread/status/changed':
    case 'remoteControl/status/changed':
      return;

    default: {
      // T10: genuinely unknown event -> log/audit, NEVER crash the run.
      hooks.onUnknownEvent?.(event);
      void toolKindFor(method); // keep helper referenced; classifier is available for callers.
      return;
    }
  }
}

// ---- T12: turn/completed -> normalized CodexResponse (full status union) ----

export type TurnOutcome = 'completed' | 'failed' | 'interrupted' | 'timeout' | 'auth_required';

/**
 * Resolve the accumulator into the FROZEN CodexResponse (codex-bridge L139-151). The status union
 * has FOUR values (L145): 'completed' | 'failed' | 'timeout' | 'auth_required'.
 *
 * Mapping (T12):
 *  - normal completion            -> 'completed'
 *  - turn/idle-timeout abort (T4b)-> 'timeout'   (acc.timedOut OR outcome 'timeout')
 *  - interrupted-by-error/failure -> 'failed'    (outcome 'failed' or 'interrupted' w/o timeout)
 *  - auth-required resolved       -> 'auth_required' (the fourth union value, NOT only the throw)
 *
 * Protocol/process errors are NOT resolved here; the driver throws CodexUnavailableError for those.
 */
export function finalizeResponse(
  acc: TranslatorAccumulator,
  outcome: TurnOutcome,
): CodexResponse {
  let status: CodexResponse['status'];
  if (acc.authRequired || outcome === 'auth_required') {
    status = 'auth_required';
  } else if (acc.timedOut || outcome === 'timeout') {
    status = 'timeout';
  } else if (acc.failed || outcome === 'failed' || outcome === 'interrupted') {
    status = 'failed';
  } else {
    status = 'completed';
  }

  return {
    threadId: acc.threadId ?? '',
    content: acc.content,
    filesChanged: acc.filesChanged,
    commandsRun: acc.commandsRun,
    usage: acc.usage,
    status,
    applyPatchFailures: acc.applyPatchFailures,
    applyPatchFailureSamples: acc.applyPatchFailureSamples,
  };
}
