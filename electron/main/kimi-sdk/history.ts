// SPEC-011 §6.5: Kimi chat history preamble.
//
// Like the Codex chat lane, Kimi chat continuity comes from prepending the most
// recent prior turns as plain context (the kimi-agent-sdk session opens a fresh
// thread per chat send; the renderer-visible continuity lives in the DB history
// that the CLI does not see). Thin mirror of buildCodexHistoryPreamble
// (codex-sdk/history.ts:26): takes the FULL ChatMessage[] and slices the priors
// internally (`.slice(0, -1)` then the last-N user/assistant turns).

import type { ChatMessage } from "../../../src/types";

export const KIMI_HISTORY_MAX_TURNS = 8;
export const KIMI_HISTORY_MAX_CHARS = 12000;
export const KIMI_HISTORY_MESSAGE_MAX_CHARS = 3000;

function roleLabel(role: ChatMessage["role"]): string {
  switch (role) {
    case "user":
      return "User";
    case "assistant":
      return "Assistant";
    case "system":
      return "System";
  }
}

function formatHistoryMessage(message: ChatMessage): string {
  const prefix = roleLabel(message.role);
  const content =
    message.content.length > KIMI_HISTORY_MESSAGE_MAX_CHARS
      ? `${message.content.slice(0, KIMI_HISTORY_MESSAGE_MAX_CHARS)}\n[...message truncated...]`
      : message.content;
  return `${prefix}: ${content}`;
}

export function buildKimiHistoryPreamble(messages: ChatMessage[]): string {
  const priorTurns = messages
    .slice(0, -1)
    .filter((message) => message.role === "user" || message.role === "assistant")
    .slice(-KIMI_HISTORY_MAX_TURNS);

  const selected: string[] = [];
  let usedChars = 0;

  for (let i = priorTurns.length - 1; i >= 0; i -= 1) {
    const formatted = formatHistoryMessage(priorTurns[i]);
    const separatorChars = selected.length > 0 ? 2 : 0;
    const nextChars = formatted.length + separatorChars;

    if (selected.length > 0 && usedChars + nextChars > KIMI_HISTORY_MAX_CHARS) {
      break;
    }

    if (selected.length === 0 && nextChars > KIMI_HISTORY_MAX_CHARS) {
      selected.unshift(formatted.slice(0, KIMI_HISTORY_MAX_CHARS));
      break;
    }

    selected.unshift(formatted);
    usedChars += nextChars;
  }

  return selected.join("\n\n");
}
