// SPEC-011 §6.5: Kimi CLI-native orchestrator chat entrypoint.
//
// Routes a main-chat user message through a chat-owned Kimi session (created via
// `createChatKimiSession`), translating the Kimi wire callbacks into
// renderer-facing StreamChunks (via `createKimiStreamTranslator`) and persisting
// the user / assistant exchange exactly like the Claude / Codex chat lanes.
//
// Reasoning (`think`) is AUDIT-ONLY in chat (SPEC-011 §6.3): it emits NO
// StreamChunk; it is recorded in the audit log under `kimi.reasoning`. This file
// introduces NO new `StreamChunk['type']` and NO new IPC channel (chat reuses
// `chat:stream` / `chat:stop`).
//
// Direct structural mirror of `codex-sdk/index.ts`. `executeKimiSdkQuery` is
// invoked ONLY by the desktop main-chat lane after the router (`executeQuery` in
// orchestrator.ts) resolves `runtime === 'kimi-sdk'`.

import crypto from "crypto";
import type { BrowserWindow } from "electron";
import { createLogger } from "../logger";
import {
  createSession,
  getActiveChatSession,
  getSession,
  getSessionMessages,
  getSetting,
  getTurnIndexForUserMessage,
  getLatestUserTurnIndex,
  insertAuditEntry,
  insertMessage,
} from "../db";
import { ensureInitialSessionTitle, generateSessionTitle } from "../title-generator";
import type { QueryOptions } from "../orchestrator";
import type { OrchestratorSelection } from "../orchestrator-selection";
import type { ArtifactData, AuditEntry, StreamChunk } from "../../../src/types";
import { buildKimiHistoryPreamble } from "./history";
import { createChatKimiSession } from "./session";
import { createKimiStreamTranslator } from "./stream-translator";
import { recordCompletedMainChatTurn } from "../dreaming-turn-engine";
import {
  completeOnboardingFromPersistedProfile,
  extractAndProcessOnboardingData,
  resolveOnboardingCompletedFromState,
} from "../onboarding";

const logger = createLogger("kimi-sdk");

let currentAbortController: AbortController | null = null;

export function stopKimiSdkQuery(): void {
  if (currentAbortController) {
    currentAbortController.abort();
    currentAbortController = null;
  }
}

export function isKimiSdkQueryActive(): boolean {
  return currentAbortController !== null;
}

export function resetKimiSdkSessionState(): void {
  stopKimiSdkQuery();
}

function sendStream(
  getWindow: () => BrowserWindow | null,
  silent: boolean | undefined,
  chunk: StreamChunk,
): void {
  if (silent) return;
  try {
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send("chat:stream", chunk);
    }
  } catch {
    // Render frame disposed (e.g. window reload). Drop silently; persistence has
    // already captured the data.
  }
}

function sendLogEntry(
  getWindow: () => BrowserWindow | null,
  entry: Omit<AuditEntry, "id" | "createdAt">,
): void {
  try {
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      const liveEntry: AuditEntry = {
        id: -1,
        createdAt: new Date().toISOString(),
        ...entry,
      };
      win.webContents.send("logs:entry", liveEntry);
    }
  } catch {
    // Render frame disposed. The DB audit row has already been written.
  }
}

function recordAuditEntry(
  getWindow: () => BrowserWindow | null,
  entry: Omit<AuditEntry, "id" | "createdAt">,
): void {
  insertAuditEntry(entry);
  sendLogEntry(getWindow, entry);
}

/**
 * Resolves (or creates) the chat sessionId backing this query. Mirrors the
 * Claude / Codex SDK path's behavior.
 */
function resolveSessionId(options: QueryOptions): {
  sessionId: string;
  created: boolean;
} {
  if (options.sessionId) {
    return { sessionId: options.sessionId, created: false };
  }
  const active = getActiveChatSession();
  if (active) {
    return { sessionId: active.id, created: false };
  }
  const sessionId = crypto.randomUUID();
  createSession(sessionId, "");
  return { sessionId, created: true };
}

export async function executeKimiSdkQuery(
  message: string,
  options: QueryOptions,
  getWindow: () => BrowserWindow | null,
  selection: OrchestratorSelection,
): Promise<void> {
  const queryId = crypto.randomUUID();
  const { sessionId, created } = resolveSessionId(options);
  logger.info(
    {
      queryId,
      sessionId,
      createdSession: created,
      agentId: options.agentId,
      model: selection.model,
      provider: selection.provider,
      messageChars: message.length,
    },
    "Kimi SDK query started",
  );

  // Inform the renderer which session is active. Same shape as the Claude /
  // Codex SDK path so the UI does not need to know which runtime is in play.
  sendStream(getWindow, options.silent, {
    type: "session",
    content: sessionId,
  });

  // Persist the user message before invoking Kimi (matches the chat contract:
  // the DB record exists for every user turn even if the model call errors).
  // K1/R3 (pipe-control): a turn seeded by the orchestrator drive does NOT
  // become a user bubble; only the assistant response streams.
  const displayContent = options.displayMessage ?? message;
  const skipUserPersistence =
    options.origin === "system-event" || options.skipUserMessagePersistence === true;
  let currentTurnIndex = 0;
  if (skipUserPersistence) {
    try {
      currentTurnIndex = getLatestUserTurnIndex(sessionId);
    } catch {
      currentTurnIndex = 0;
    }
  } else {
    try {
      const userMessageId = insertMessage(sessionId, "user", displayContent);
      currentTurnIndex = getTurnIndexForUserMessage(sessionId, userMessageId);
      logger.debug(
        { queryId, sessionId, displayChars: displayContent.length, turnIndex: currentTurnIndex },
        "Kimi SDK user message persisted",
      );
      // Immediate fallback title from the first user message (mirrors codex /
      // lion / claude chat lanes; the AI title is generated after the first
      // assistant turn below). Best-effort; the helper no-ops when a title
      // already exists or the session is scheduled/telegram.
      ensureInitialSessionTitle(sessionId, displayContent);
    } catch (err) {
      logger.warn({ err, queryId, sessionId }, "failed to persist user message");
      try {
        currentTurnIndex = getLatestUserTurnIndex(sessionId);
      } catch {
        currentTurnIndex = 0;
      }
    }
  }

  const abort = new AbortController();
  currentAbortController = abort;

  const emit = (chunk: StreamChunk): void => {
    sendStream(getWindow, options.silent, { ...chunk, sessionId });
  };

  let isOnboarding = getSetting("onboarding_completed") !== "true";
  if (isOnboarding && resolveOnboardingCompletedFromState()) {
    emit({ type: "onboarding_completed" });
    isOnboarding = false;
  }

  const collectedArtifacts: ArtifactData[] = [];
  const translator = createKimiStreamTranslator({
    sessionId,
    turnIndex: currentTurnIndex,
    emit,
    subagent: options.agentId,
    onArtifact: (artifact) => {
      collectedArtifacts.push(artifact);
    },
    onAuditEntry: (entry) => sendLogEntry(getWindow, entry),
  });

  let session;
  try {
    logger.info(
      { queryId, sessionId, model: selection.model, agentId: options.agentId },
      "Creating chat Kimi session",
    );
    session = await createChatKimiSession({
      sessionId,
      model: selection.model,
      agentId: options.agentId,
      isOnboarding,
    });
    logger.info({ queryId, sessionId }, "Chat Kimi session created");
  } catch (err) {
    const errMessage = err instanceof Error ? err.message : String(err);
    logger.error({ err, queryId, sessionId }, "failed to create chat Kimi session");
    emit({ type: "error", error: errMessage });
    try {
      recordAuditEntry(getWindow, {
        sessionId,
        subagent: options.agentId,
        eventType: "error",
        toolName: "kimi.session",
        output: errMessage,
      });
    } catch (auditErr) {
      logger.debug({ err: auditErr, sessionId }, "audit insert for kimi session error failed");
    }
    if (currentAbortController === abort) {
      currentAbortController = null;
    }
    return;
  }

  // Chat continuity comes from prepending the most recent turns as plain context
  // (the kimi-agent-sdk opens a fresh thread per send). The renderer-visible
  // history lives in the DB the CLI does not see.
  const priorTurns = getSessionMessages(sessionId);
  const historyPreamble = buildKimiHistoryPreamble(priorTurns);
  const historyTurns = historyPreamble ? historyPreamble.split("\n\n").length : 0;
  const prompt = historyPreamble
    ? `Conversation so far:\n${historyPreamble}\n\nNew user message:\n${message}`
    : message;
  logger.info(
    {
      queryId,
      sessionId,
      priorTurns: priorTurns.length,
      historyTurns,
      historyChars: historyPreamble.length,
      promptChars: prompt.length,
    },
    "Kimi SDK context prepared",
  );
  try {
    recordAuditEntry(getWindow, {
      sessionId,
      subagent: options.agentId,
      eventType: "tool_call",
      toolName: "kimi.context",
      input: JSON.stringify({
        runtime: "kimi-sdk",
        model: selection.model,
        provider: selection.provider,
        historyChars: historyPreamble.length,
        historyTurns,
        messageChars: message.length,
      }),
    });
  } catch (err) {
    logger.debug({ err, sessionId }, "audit insert for kimi context failed");
  }

  let assistantText = "";
  let firstTextLogged = false;
  // Wrap onText to capture for persistence in addition to forwarding.
  const wrappedCallbacks = {
    ...translator.callbacks,
    onText: (delta: string) => {
      if (!firstTextLogged) {
        firstTextLogged = true;
        logger.info(
          { queryId, sessionId, deltaChars: delta.length },
          "Kimi SDK first text delta",
        );
      }
      assistantText += delta;
      translator.callbacks.onText?.(delta);
    },
  };

  try {
    logger.info({ queryId, sessionId, promptChars: prompt.length }, "Kimi SDK send starting");
    const response = await session.send(prompt, wrappedCallbacks, abort.signal);
    logger.info(
      {
        queryId,
        sessionId,
        status: response.status,
        contentChars: response.content.length,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
      },
      "Kimi SDK send completed",
    );
    // Clean-cancel short-circuit (SPEC-011 S5 §5 task 4 / §6.2): a Kimi cancel
    // RESOLVES the turn with status:'cancelled' (the ACP driver maps the cancelled
    // terminal outcome onto CliAgenticResponse.status, surfaced as response.status
    // here) instead of rejecting like the Codex bridge. So a genuine stop
    // lands in THIS success branch, not the catch. We must bail BEFORE finalize /
    // persist so no usage/done chunk is emitted, no assistant message is persisted,
    // and the dreaming hook never fires. Mirror the catch's abort handling.
    if (abort.signal.aborted || response.status === "cancelled") {
      logger.info(
        { queryId, sessionId, status: response.status },
        "Kimi SDK query cancelled",
      );
      return;
    }
    const finalText = response.content || assistantText;
    let persistedFinalText = finalText;
    if (persistedFinalText.trim().length > 0) {
      const recordOnboardingAudit = ({
        toolName,
        input,
        output,
      }: {
        toolName: string;
        input: string;
        output: string;
      }) => {
        recordAuditEntry(getWindow, {
          sessionId,
          subagent: options.agentId,
          eventType: "tool_call",
          toolName,
          input,
          output,
        });
      };
      const cleaned = extractAndProcessOnboardingData(persistedFinalText, {
        sendStream: emit,
        onAudit: recordOnboardingAudit,
      });
      if (cleaned !== null) persistedFinalText = cleaned;
      if (cleaned === null && isOnboarding) {
        completeOnboardingFromPersistedProfile({
          sendStream: emit,
          onAudit: recordOnboardingAudit,
        });
      }
    }
    translator.finalize({ ...response, content: persistedFinalText });
    // Guard against an empty response: do not persist nor fire the dreaming hook.
    // Consistent with codex / lion-sdk / orchestrator (SPEC §4.4: empty responses
    // do not count).
    if (persistedFinalText.trim().length > 0) {
      try {
        const messageMetadata =
          collectedArtifacts.length > 0
            ? JSON.stringify({ artifacts: collectedArtifacts })
            : undefined;
        insertMessage(
          sessionId,
          "assistant",
          persistedFinalText,
          options.agentId,
          messageMetadata,
        );
        recordCompletedMainChatTurn(sessionId, getWindow);
        // Auto-generate the session title after the first assistant turn (fire
        // and forget). Mirrors codex-sdk/index.ts:485 + claude/lion; runtime-
        // agnostic (title-generator uses Haiku directly). Must run AFTER the
        // assistant insertMessage so getSessionMessages sees user + assistant.
        const session = getSession(sessionId);
        if (session && session.type !== "scheduled" && session.type !== "telegram") {
          const msgs = getSessionMessages(session.id);
          const assistantCount = msgs.filter((m) => m.role === "assistant").length;
          const shouldGenerateTitle = !session.title || assistantCount === 1;
          if (shouldGenerateTitle && msgs.length >= 2) {
            void generateSessionTitle(session.id).catch((err) =>
              logger.error({ err, queryId, sessionId }, "Kimi: title generation failed"),
            );
          }
        }
      } catch (err) {
        logger.warn({ err, queryId, sessionId }, "failed to persist assistant message");
      }
    } else {
      logger.debug(
        { queryId, sessionId },
        "Kimi: empty response - skipping insertMessage and dreaming hook",
      );
    }
    try {
      recordAuditEntry(getWindow, {
        sessionId,
        subagent: options.agentId,
        eventType: "tool_result",
        toolName: "kimi.send",
        output: `inputTokens=${response.usage.inputTokens} outputTokens=${response.usage.outputTokens} status=${response.status}`,
      });
    } catch (err) {
      logger.debug({ err }, "audit insert for completion failed");
    }
  } catch (err) {
    if (abort.signal.aborted) {
      logger.info({ queryId, sessionId }, "Kimi SDK query aborted");
    } else {
      translator.fail(err);
      logger.error({ err, queryId, sessionId }, "Kimi SDK query failed");
      const errMessage = err instanceof Error ? err.message : String(err);
      try {
        recordAuditEntry(getWindow, {
          sessionId,
          subagent: options.agentId,
          eventType: "error",
          toolName: "kimi.send",
          output: errMessage,
        });
      } catch (auditErr) {
        logger.debug({ err: auditErr, sessionId }, "audit insert for kimi send error failed");
      }
    }
  } finally {
    try {
      await session.close();
    } catch (err) {
      logger.debug({ err }, "session.close threw");
    }
    if (currentAbortController === abort) {
      currentAbortController = null;
    }
    logger.info({ queryId, sessionId }, "Kimi SDK query finished");
  }
}
