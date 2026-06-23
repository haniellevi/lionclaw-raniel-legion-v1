/**
 * kimi-acp/acp-translator.ts
 *
 * PURE functions only: no I/O, no child process, no timers, no logger value import.
 * Maps ONE Kimi ACP `session/update` notification onto the FROZEN `CliStreamCallbacks`
 * (cli-agentic/contract.ts L25-31) and accumulates a normalized `CliAgenticResponse`
 * (contract.ts L43-53). Golden-testable. MIRRORS `codex-runtime/official-event-translator.ts`
 * (read, NOT imported - no `codex-runtime/` import here).
 *
 * Every shape mapped below is OBSERVED on the wire (GROUND-TRUTH section 2): the
 * `session/update` sessionUpdate discriminators agent_message_chunk, agent_thought_chunk,
 * tool_call, tool_call_update (status in_progress / completed), available_commands_update.
 * Nothing is invented beyond what was observed.
 *
 * SPEC section 3.2. The translator owns ONLY the response mapping; the DRIVER (S4/S5) owns
 * the process/timer signals. In particular `onActivity` is fired by the driver once per
 * inbound notification, NOT here, so the translator stays a pure function of `(update, acc)`.
 * The top-level `error` notification (method:'error') is ALSO not handled here: it is a
 * top-level JSON-RPC notification, not a `session/update`, and the driver's onNotification
 * owns the error-notification terminal fail (SPEC section 3.3). The translator only ever
 * sees `session/update` payloads.
 */

import type { CliStreamCallbacks, CliAgenticResponse } from '../agent-runtime/cli-agentic/contract';
import type { AcpSessionUpdate } from './types';

/**
 * Mutable accumulator threaded through every `translateSessionUpdate` call for one turn.
 * `finalizeResponse` resolves it into the FROZEN `CliAgenticResponse`.
 */
export interface KimiAcpAccumulator {
  sessionId: string | null;
  /** Accumulated agent_message_chunk text (the visible reply). */
  content: string;
  /** Count of `tool_call` notifications. */
  toolUses: number;
  /** Set on a failure path by the DRIVER immediately before its reject (never reaches finalize). */
  failed: boolean;
  /** Set on interrupt / cancelled stopReason by the DRIVER. */
  cancelled: boolean;
  /** Map toolCallId -> title so a `tool_call_update` can resolve the originating tool name. */
  toolNameById: Map<string, string>;
  /**
   * Map toolCallId -> rawInput. LIVE PROBE (GROUND-TRUTH section 2): rawInput rides the
   * `status:"in_progress"` update; the FINAL `status:"completed"` update carries
   * rawOutput + content but NO rawInput. So we STASH rawInput on in_progress and read it
   * on completed.
   */
  rawInputById: Map<string, unknown>;
}

/** Create a fresh accumulator. Both maps init EMPTY. */
export function createAccumulator(sessionId?: string | null): KimiAcpAccumulator {
  return {
    sessionId: sessionId ?? null,
    content: '',
    toolUses: 0,
    failed: false,
    cancelled: false,
    toolNameById: new Map<string, string>(),
    rawInputById: new Map<string, unknown>(),
  };
}

/** The turn outcome the driver resolves to before calling `finalizeResponse`. */
export type KimiTurnOutcome = 'completed' | 'cancelled' | 'failed';

export interface TranslateHooks {
  callbacks?: CliStreamCallbacks;
  /** Called for any `sessionUpdate` not explicitly handled. NEVER throws into the run. */
  onUnknownUpdate?: (u: AcpSessionUpdate) => void;
}

/**
 * PURE: map ONE `session/update` payload onto the callbacks + accumulator.
 *
 * Does NOT fire `onActivity` (the driver fires it once per inbound notification, SPEC
 * section 3.2). Never throws: an unknown `sessionUpdate` routes to `onUnknownUpdate`.
 */
export function translateSessionUpdate(
  update: AcpSessionUpdate,
  acc: KimiAcpAccumulator,
  hooks?: TranslateHooks,
): void {
  const cb = hooks?.callbacks;

  switch (update.sessionUpdate) {
    // ---- visible reply text -> onText + content ----
    case 'agent_message_chunk': {
      const text = update.content?.text;
      if (text) {
        acc.content += text;
        cb?.onText?.(text);
      }
      return;
    }

    // ---- reasoning -> onThinking (AUDIT-ONLY; NOT accumulated into content) ----
    case 'agent_thought_chunk': {
      const text = update.content?.text;
      if (text) {
        cb?.onThinking?.(text);
      }
      return;
    }

    // ---- a tool the AGENT runs itself -> onToolUse + count + stash name/rawInput ----
    case 'tool_call': {
      const title = update.title ?? 'tool';
      if (update.toolCallId) {
        acc.toolNameById.set(update.toolCallId, title);
        if (update.rawInput !== undefined) {
          acc.rawInputById.set(update.toolCallId, update.rawInput);
        }
      }
      acc.toolUses += 1;
      cb?.onToolUse?.(title);
      return;
    }

    // ---- streaming input then completion ----
    case 'tool_call_update': {
      if (update.status === 'in_progress') {
        // rawInput rides THIS update on the live wire, NOT the completed one. Stash it.
        if (update.toolCallId && update.rawInput !== undefined) {
          acc.rawInputById.set(update.toolCallId, update.rawInput);
        }
        // No callback fired on in_progress.
        return;
      }
      if (update.status === 'completed') {
        const name =
          (update.toolCallId ? acc.toolNameById.get(update.toolCallId) : undefined) ??
          update.title ??
          'tool';
        // The completed update carries rawOutput/content but NO rawInput, so read the
        // stashed in_progress rawInput; fall back to rawOutput. Avoids passing undefined.
        const input =
          (update.toolCallId ? acc.rawInputById.get(update.toolCallId) : undefined) ??
          update.rawInput ??
          update.rawOutput;
        cb?.onToolUseComplete?.(name, input);
        return;
      }
      // Other tool_call_update statuses (e.g. pending) carry no response impact.
      return;
    }

    // ---- recognized noise (no response impact) ----
    case 'available_commands_update':
    case 'plan':
    case 'current_mode_update':
      return;

    // ---- genuinely unknown -> audit, NEVER crash, no content impact ----
    default: {
      hooks?.onUnknownUpdate?.(update);
      return;
    }
  }
}

/**
 * PURE: resolve the accumulator + the turn outcome into the FROZEN `CliAgenticResponse`.
 *
 * Kimi subscription is FLAT, so usage is all ZEROS (the executor's zero-usage subscription
 * path handles the cost estimate). `status` maps:
 *   - cancelled (acc.cancelled OR outcome 'cancelled') -> 'cancelled'
 *   - failed    (acc.failed    OR outcome 'failed')    -> 'max_steps_reached'
 *   - else                                              -> 'finished'
 *
 * NOTE: a failed turn does NOT resolve through `finalizeResponse` on the live path - the
 * DRIVER rejects `send()` on every failure path (SPEC section 3.3). The 'max_steps_reached'
 * arm is kept only as a defensive total mapping for the `CliAgenticResponse.status` union.
 */
export function finalizeResponse(
  acc: KimiAcpAccumulator,
  outcome: KimiTurnOutcome,
): CliAgenticResponse {
  const status: CliAgenticResponse['status'] =
    acc.cancelled || outcome === 'cancelled'
      ? 'cancelled'
      : acc.failed || outcome === 'failed'
        ? 'max_steps_reached'
        : 'finished';

  return {
    content: acc.content,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    toolUses: acc.toolUses,
    status,
  };
}

/**
 * PURE: map an ACP `session/prompt` stopReason onto the turn outcome.
 *
 * OBSERVED (GROUND-TRUTH section 2): `end_turn` (happy path) + `cancelled` (cancel probe).
 * The failure literals max_tokens/max_steps/refusal are pinned defensively from the S1
 * probe; an UNKNOWN stopReason maps to 'completed' (a turn that ended without a transport
 * error or an `error` notification is a completion), so an unrecognized-but-real failure is
 * never mislabeled as resolve-failed - the error-notification + idle backstop (driver, S5)
 * are the hard nets for a truly wedged/errored turn.
 */
export function stopReasonToOutcome(stopReason: string | undefined): KimiTurnOutcome {
  switch (stopReason) {
    case 'end_turn':
    case 'stop':
    case 'completed':
      return 'completed';
    case 'cancelled':
    case 'interrupted':
      return 'cancelled';
    case 'max_tokens':
    case 'max_steps':
    case 'refusal':
      return 'failed';
    default:
      return 'completed';
  }
}
