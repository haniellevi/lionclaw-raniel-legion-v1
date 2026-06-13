// SPEC-001 §11.1 (SP-9.6): Codex SDK execution path entry point.
//
// Routes a main-chat user message through a chat-owned Codex session
// (created via `createChatCodexSession`, see SP-9.2), translating the
// Codex bridge's stream callbacks into renderer-facing StreamChunks
// (see SP-9.5) and persisting the user / assistant exchange.
//
// Cross-sprint reviewer guarantees:
//   - Chat sessions use `ownerKind: 'chat'`, which protects the underlying
//     Codex slot from `resetCodexPool(projectId)` (Rule #2 invariant #4).
//   - `executeCodexSdkQuery` is invoked ONLY by the desktop main-chat
//     lane after the router (`executeQuery` in orchestrator.ts) resolves
//     `runtime === 'codex-sdk'`. Background lane stays on Claude SDK.
//   - The Codex bridge's existing audit and slot bookkeeping is reused.
//     This file does NOT spawn Codex processes directly.

import crypto from "crypto";
import type { BrowserWindow } from "electron";
import { createLogger } from "../logger";
import {
  createSession,
  getActiveChatSession,
  getSessionMessages,
  getSetting,
  insertAuditEntry,
  insertMessage,
} from "../db";
import type { QueryOptions } from "../orchestrator";
import type { OrchestratorSelection } from "../orchestrator-selection";
import type { ArtifactData, AuditEntry, StreamChunk } from "../../../src/types";
import { buildCodexHistoryPreamble } from "./history";
import { createChatCodexSession } from "./session";
import { createCodexStreamTranslator } from "./stream-translator";
import { recordCompletedMainChatTurn } from "../dreaming-turn-engine";
import {
  completeOnboardingFromPersistedProfile,
  extractAndProcessOnboardingData,
  resolveOnboardingCompletedFromState,
} from "../onboarding";

const logger = createLogger("codex-sdk");

let currentAbortController: AbortController | null = null;

export function stopCodexSdkQuery(): void {
  if (currentAbortController) {
    currentAbortController.abort();
    currentAbortController = null;
  }
}

export function isCodexSdkQueryActive(): boolean {
  return currentAbortController !== null;
}

export function resetCodexSdkSessionState(): void {
  stopCodexSdkQuery();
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
    // Render frame disposed (e.g. window reload). Drop silently; pipeline
    // and persistence have already captured the data.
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
 * Claude SDK path's behavior: if the caller passes `options.sessionId`, we
 * use it; otherwise we resume the active chat session or open a new one.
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

export async function executeCodexSdkQuery(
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
    "Codex SDK query started",
  );

  // Inform the renderer which session is active. Same shape as the Claude
  // SDK path so the UI does not need to know which runtime is in play.
  sendStream(getWindow, options.silent, {
    type: "session",
    content: sessionId,
  });

  // Persist the user message before invoking Codex. This matches the
  // Claude SDK contract: the DB record exists for every user turn even
  // if the model call later errors.
  const displayContent = options.displayMessage ?? message;
  try {
    insertMessage(sessionId, "user", displayContent);
    logger.debug(
      { queryId, sessionId, displayChars: displayContent.length },
      "Codex SDK user message persisted",
    );
  } catch (err) {
    logger.warn({ err, queryId, sessionId }, "failed to persist user message");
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
  const translator = createCodexStreamTranslator({
    sessionId,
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
      "Creating chat Codex session",
    );
    session = await createChatCodexSession({
      sessionId,
      model: selection.model,
      agentId: options.agentId,
      isOnboarding,
    });
    logger.info({ queryId, sessionId }, "Chat Codex session created");
  } catch (err) {
    const errMessage = err instanceof Error ? err.message : String(err);
    logger.error(
      { err, queryId, sessionId },
      "failed to create chat Codex session",
    );
    emit({ type: "error", error: errMessage });
    try {
      recordAuditEntry(getWindow, {
        sessionId,
        subagent: options.agentId,
        eventType: "error",
        toolName: "codex.session",
        output: errMessage,
      });
    } catch (auditErr) {
      logger.debug(
        { err: auditErr, sessionId },
        "audit insert for codex session error failed",
      );
    }
    if (currentAbortController === abort) {
      currentAbortController = null;
    }
    return;
  }

  // The Codex bridge stamps history into its own thread, but we still want
  // the renderer to see prior assistant turns on resume. The Claude SDK
  // path leans on the SDK's `resume` flag; the Codex bridge instead opens
  // a fresh thread per `send`, so chat continuity comes from including
  // the most recent turns as plain context. We surface them via the DB
  // history that the bridge does not see.
  const priorTurns = getSessionMessages(sessionId);
  const historyPreamble = buildCodexHistoryPreamble(priorTurns);
  const historyTurns = historyPreamble
    ? historyPreamble.split("\n\n").length
    : 0;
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
    "Codex SDK context prepared",
  );
  try {
    recordAuditEntry(getWindow, {
      sessionId,
      subagent: options.agentId,
      eventType: "tool_call",
      toolName: "codex.context",
      input: JSON.stringify({
        runtime: "codex-sdk",
        model: selection.model,
        provider: selection.provider,
        historyChars: historyPreamble.length,
        historyTurns,
        messageChars: message.length,
      }),
    });
  } catch (err) {
    logger.debug({ err, sessionId }, "audit insert for codex context failed");
  }

  let assistantText = "";
  let firstActivityLogged = false;
  let firstTextLogged = false;
  let firstReasoningLogged = false;
  let firstToolLogged = false;
  // Wrap onText to capture for persistence in addition to forwarding.
  const wrappedCallbacks = {
    ...translator.callbacks,
    onActivity: () => {
      if (!firstActivityLogged) {
        firstActivityLogged = true;
        logger.info({ queryId, sessionId }, "Codex SDK first bridge activity");
      }
    },
    onText: (delta: string) => {
      if (!firstTextLogged) {
        firstTextLogged = true;
        logger.info(
          { queryId, sessionId, deltaChars: delta.length },
          "Codex SDK first text delta",
        );
      }
      assistantText += delta;
      translator.callbacks.onText?.(delta);
    },
    onReasoning: (delta: string) => {
      if (!firstReasoningLogged) {
        firstReasoningLogged = true;
        logger.info(
          { queryId, sessionId, deltaChars: delta.length },
          "Codex SDK first reasoning delta",
        );
      }
      translator.callbacks.onReasoning?.(delta);
    },
    onToolUse: (tool: string) => {
      if (!firstToolLogged) {
        firstToolLogged = true;
        logger.info({ queryId, sessionId, tool }, "Codex SDK first tool call");
      }
      translator.callbacks.onToolUse?.(tool);
    },
    onToolUseComplete: (tool: string, result: unknown) => {
      logger.debug({ queryId, sessionId, tool }, "Codex SDK tool completed");
      translator.callbacks.onToolUseComplete?.(tool, result);
    },
  };

  try {
    logger.info(
      { queryId, sessionId, promptChars: prompt.length },
      "Codex SDK send starting",
    );
    const response = await session.send(prompt, wrappedCallbacks, abort.signal);
    logger.info(
      {
        queryId,
        sessionId,
        status: response.status,
        threadId: response.threadId,
        contentChars: response.content.length,
        totalTokens: response.usage.totalTokens,
      },
      "Codex SDK send completed",
    );
    const finalText = response.content || assistantText;
    let persistedFinalText = finalText;
    if (persistedFinalText.trim().length > 0) {
      const recordOnboardingAudit = ({ toolName, input, output }: { toolName: string; input: string; output: string }) => {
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
    // Guard contra resposta vazia: nao persiste nem dispara o hook do dreaming.
    // Consistente com lion-sdk (if assistantText.trim().length > 0) e orchestrator
    // (if assistantContent). SPEC §4.4: "respostas vazias nao contam".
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
      } catch (err) {
        logger.warn(
          { err, queryId, sessionId },
          "failed to persist assistant message",
        );
      }
    } else {
      logger.debug(
        { queryId, sessionId },
        "Codex: empty response — skipping insertMessage and dreaming hook",
      );
    }
    try {
      recordAuditEntry(getWindow, {
        sessionId,
        subagent: options.agentId,
        eventType: "tool_result",
        toolName: "codex.send",
        output: `tokens=${response.usage.totalTokens} status=${response.status}`,
      });
    } catch (err) {
      logger.debug({ err }, "audit insert for completion failed");
    }
  } catch (err) {
    if (abort.signal.aborted) {
      logger.info({ queryId, sessionId }, "Codex SDK query aborted");
    } else {
      translator.fail(err);
      logger.error({ err, queryId, sessionId }, "Codex SDK query failed");
      const errMessage = err instanceof Error ? err.message : String(err);
      try {
        recordAuditEntry(getWindow, {
          sessionId,
          subagent: options.agentId,
          eventType: "error",
          toolName: "codex.send",
          output: errMessage,
        });
      } catch (auditErr) {
        logger.debug(
          { err: auditErr, sessionId },
          "audit insert for codex send error failed",
        );
      }
    }
  } finally {
    try {
      session.close();
    } catch (err) {
      logger.debug({ err }, "session.close threw");
    }
    if (currentAbortController === abort) {
      currentAbortController = null;
    }
    logger.info({ queryId, sessionId }, "Codex SDK query finished");
  }
}
