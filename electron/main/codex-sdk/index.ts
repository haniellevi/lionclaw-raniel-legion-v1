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
  getSession,
  getSessionMessages,
  getSetting,
  getTurnIndexForUserMessage,
  getLatestUserTurnIndex,
  insertAuditEntry,
  insertMessage,
  updateSessionTokens,
} from "../db";
import type { CodexToolUseMeta } from "../codex-bridge";
import type { QueryOptions } from "../orchestrator";
import type { OrchestratorSelection } from "../orchestrator-selection";
import type { ArtifactData, AuditEntry, StreamChunk } from "../../../src/types";
import { buildCodexHistoryPreamble } from "./history";
import { createChatCodexSession } from "./session";
import { createCodexStreamTranslator } from "./stream-translator";
import { ensureInitialSessionTitle, generateSessionTitle } from "../title-generator";
import { calculateCost } from "../pricing";
// (A3) FINDING-1/AC-6 (linha codex): chat codex repo-aware — RepoChatContext do
// turno (hook F6), validacao do canonical root (13.2) e baseline prefetch
// (repo_graph_minimal_context) injetado no turno.
import { getRepoGraphTurnContext } from "../repo-graph/turn-context";
import { validateRepoRootPath } from "../repo-graph/validate-root";
import { prefetchRepoGraphTurnContext } from "../repo-graph/minimal-context";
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
  // SPEC K2 v2 (secao 5.2): turnIndex DERIVADO DO DB (fonte unica = backend).
  // No insert da user message usamos getTurnIndexForUserMessage (posicao 1-based);
  // numa falha de persistencia, fallback p/ getLatestUserTurnIndex. O codex nao
  // tem retry/_forceNewSession proprio aqui (sempre insere a user message).
  // K1/R3 (pipe-control): turno semeado pelo drive do orquestrador NAO vira bolha de
  // user; so a resposta do assistant streama. Reutiliza o ultimo turno (NAO incrementa).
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
      // Title parity with the other chat runtimes: set a fallback title from the first user message
      // immediately (no-op if a title exists or the session is scheduled/telegram). codex-sdk did
      // neither before, so Codex chat never auto-titled (bridge AND official).
      ensureInitialSessionTitle(sessionId, displayContent);
      logger.debug(
        { queryId, sessionId, displayChars: displayContent.length, turnIndex: currentTurnIndex },
        "Codex SDK user message persisted",
      );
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
  const translator = createCodexStreamTranslator({
    sessionId,
    turnIndex: currentTurnIndex,
    emit,
    subagent: options.agentId,
    onArtifact: (artifact) => {
      collectedArtifacts.push(artifact);
    },
    onAuditEntry: (entry) => sendLogEntry(getWindow, entry),
  });

  // ---- (A3) FINDING-1/AC-6: chat codex repo-aware (SPEC 10.4) ----
  // Com repo ativo + graph ready/stale (RepoChatContext setado pelo hook F6 do
  // orchestrator): (a) canonical root RE-VALIDADO via validateRepoRootPath
  // (13.2); (b) sessao codex do CHAT criada com cwd = canonical root via o
  // `opts.cwd` JA EXISTENTE do bridge (cwdOverride explicito; getAgentCwd
  // INTOCADO, Y3; codex-bridge.ts nao e reaberto). SEM repo (ou graph
  // ausente/building): repoCtx e null e o caminho atual segue byte-identico
  // (sem cwdOverride, sem baseline).
  const repoCtx = isOnboarding ? null : getRepoGraphTurnContext();
  let repoCwdOverride: string | undefined;
  if (repoCtx) {
    const validated = validateRepoRootPath(repoCtx.canonicalRootPath);
    if ("error" in validated) {
      logger.warn(
        { queryId, sessionId, error: validated.error },
        "repo-graph: canonical root invalido; sessao codex segue SEM cwdOverride",
      );
    } else {
      repoCwdOverride = validated.canonicalRootPath;
    }
  }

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
      cwdOverride: repoCwdOverride,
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
  // (A3) FINDING-1 (c)/(d): baseline prefetch do turno. O prefetch consulta
  // repo_graph_minimal_context e REGISTRA repo_graph_turn_usage com source
  // 'prefetch' (uso efetivo) ou 'runtime-limited' 1x/turno (falha) — best
  // effort, nunca lanca. Sem repo ativo retorna null e o prompt fica
  // byte-identico ao atual. MCP direto no codex so vira primario se o smoke
  // da A4 validar (10.4); ate la o prefetch e o baseline.
  let repoBaseline: string | null = null;
  if (repoCtx) {
    const prefetched = await prefetchRepoGraphTurnContext(message, {
      emitChunk: (chunk) =>
        sendStream(getWindow, options.silent, { ...chunk, sessionId }),
    });
    repoBaseline = prefetched?.renderedMarkdown ?? null;
  }
  const basePrompt = historyPreamble
    ? `Conversation so far:\n${historyPreamble}\n\nNew user message:\n${message}`
    : message;
  const prompt = repoBaseline ? `${repoBaseline}\n\n${basePrompt}` : basePrompt;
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
    onToolUse: (tool: string, meta?: CodexToolUseMeta) => {
      if (!firstToolLogged) {
        firstToolLogged = true;
        logger.info({ queryId, sessionId, tool }, "Codex SDK first tool call");
      }
      // SPEC K2 v2 (secao 5.5): repassa `meta` (callId/kind) do bridge ao
      // translator — sem isso o id estavel da atividade se perderia aqui.
      translator.callbacks.onToolUse?.(tool, meta);
    },
    onToolUseComplete: (tool: string, result: unknown, meta?: { callId?: string }) => {
      logger.debug({ queryId, sessionId, tool }, "Codex SDK tool completed");
      translator.callbacks.onToolUseComplete?.(tool, result, meta);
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
        // Token + title persistence parity (claude-compat-sdk:1465-1552). codex-sdk persisted
        // NEITHER, so Codex chat (bridge AND official) showed zero accumulated session tokens and
        // never generated a real title. updateSessionTokens is additive (per-turn totals).
        try {
          const u = response.usage;
          if (u.inputTokens > 0 || u.outputTokens > 0) {
            const costUsd = calculateCost(
              selection.model,
              u.inputTokens,
              u.outputTokens,
              u.cachedInputTokens,
              0,
            );
            updateSessionTokens(sessionId, u.inputTokens, u.outputTokens, costUsd);
          }
          const session = getSession(sessionId);
          if (session && session.type !== "scheduled" && session.type !== "telegram") {
            const msgs = getSessionMessages(session.id);
            const assistantCount = msgs.filter((m) => m.role === "assistant").length;
            const shouldGenerateTitle = !session.title || assistantCount === 1;
            if (shouldGenerateTitle && msgs.length >= 2) {
              void generateSessionTitle(session.id).catch((err) =>
                logger.error({ err, queryId, sessionId }, "Codex: title generation failed"),
              );
            }
          }
        } catch (err) {
          logger.warn({ err, queryId, sessionId }, "Codex: token/title persistence failed");
        }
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
