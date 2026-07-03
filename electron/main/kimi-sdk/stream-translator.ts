// SPEC-011 §6.3 / §6.5: Kimi chat stream event -> StreamChunk translator.
//
// Translates the chat-surface Kimi callbacks (text deltas, tool lifecycle,
// reasoning/think, final response, errors) into the canonical `StreamChunk`
// shape defined in `src/types/index.ts:210`. SPEC-011 does NOT extend
// StreamChunk and does NOT render reasoning in chat (think is audit-only).
//
// Mapping (mirror of codex-sdk/stream-translator.ts:121-265):
//   onText(delta)             -> { type: 'text',        content: delta }
//   onThinking(delta)         -> DROPPED (audit only; no chunk emitted)
//                                + audit entry { toolName: 'kimi.reasoning' }
//   onToolUse(name)           -> { type: 'tool_call',   tool: name, input: {} }
//   onToolUseComplete(name,i) -> { type: 'tool_result', tool: name, result: <string> }
//                                + audit entry + artifact detector pass
//   final CliAgenticResponse  -> { type: 'usage', usage } + { type: 'done', content: sessionId }
//   error                     -> { type: 'error', error }
//
// Reviewer guardrail (SPEC-011 §0.1, §6.3; GROUND-TRUTH §4.3): no use of types
// that do NOT appear on `StreamChunk['type']`. Specifically: NO 'thinking', NO
// 'reasoning', NO 'tool_start'. The reasoning/think path emits ZERO chunks and
// is recorded ONLY in the audit log under the existing `tool_call` eventType.

import crypto from "crypto";
import { captureToolResult, captureToolUse } from "../artifact-detector";
import { insertAuditEntry } from "../db";
import { createLogger } from "../logger";
import { recordActivity, isWriteTool } from "../activity-log";
import type { ArtifactData, AuditEntry, StreamChunk } from "../../../src/types";
import type { CliAgenticResponse, CliStreamCallbacks } from "../agent-runtime/cli-agentic/contract";

const logger = createLogger("kimi-stream-translator");

export interface KimiStreamTranslatorOptions {
  sessionId: string;
  /** Emits a translated StreamChunk to the renderer / orchestrator. */
  emit: (chunk: StreamChunk) => void;
  /** Receives artifact chunks for persistence in message metadata. */
  onArtifact?: (artifact: ArtifactData) => void;
  /** Receives persisted audit entries for live renderer log streaming. */
  onAuditEntry?: (entry: Omit<AuditEntry, "id" | "createdAt">) => void;
  /** Optional subagent label for the audit log (defaults to undefined). */
  subagent?: string;
  /**
   * Turno (derivado do DB no backend) a que pertence a atividade. Carimbado no
   * `recordActivity`. Default 0 quando nao resolvido.
   */
  turnIndex?: number;
}

export interface KimiStreamTranslator {
  callbacks: CliStreamCallbacks;
  /** Call after `session.send` resolves with the final CliAgenticResponse. */
  finalize(response: CliAgenticResponse): void;
  /** Call on any error thrown by `session.send`. */
  fail(err: unknown): void;
}

function stringifyResult(result: unknown): string {
  if (typeof result === "string") return result;
  if (result === undefined || result === null) return "";
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringifyResultForDisplay(result: unknown, fallback: string): string {
  const record = asRecord(result);
  if (record?.type === "image_generation_result") {
    const prompt =
      typeof record.prompt === "string" && record.prompt.trim()
        ? record.prompt.trim()
        : "imagem gerada";
    return `Imagem gerada: ${prompt}`;
  }
  return fallback;
}

function artifactDedupKey(artifact: ArtifactData): string {
  const filePath = artifact.data.filePath;
  const imageBase64 = artifact.data.imageBase64;
  if (typeof filePath === "string") return `${artifact.type}:file:${filePath}`;
  if (typeof imageBase64 === "string")
    return `${artifact.type}:inline:${imageBase64.slice(0, 80)}`;
  return `${artifact.type}:${artifact.id}`;
}

export function createKimiStreamTranslator(
  opts: KimiStreamTranslatorOptions,
): KimiStreamTranslator {
  const { sessionId, emit, onArtifact, onAuditEntry, subagent, turnIndex = 0 } = opts;
  // Each begin/complete pair is matched by a synthetic toolUseId so the
  // artifact detector can dedupe internally. The Kimi chat callbacks do not
  // surface a stable tool_use_id to the translator, so we mint one per start.
  let pendingToolUseId: string | null = null;
  const emittedArtifactKeys = new Set<string>();
  // Id ESTAVEL de atividade por tool (start/end), gerado no start e reusado no
  // end via uma stack simples (a chat lane processa um tool por vez).
  const activityIdStack: string[] = [];

  function emitArtifactIfAny(artifact: ArtifactData | null): void {
    if (!artifact) return;
    const key = artifactDedupKey(artifact);
    if (emittedArtifactKeys.has(key)) return;
    emittedArtifactKeys.add(key);
    emit({ type: "artifact", artifact });
    onArtifact?.(artifact);
  }

  function recordAuditEntry(entry: Omit<AuditEntry, "id" | "createdAt">): void {
    insertAuditEntry(entry);
    onAuditEntry?.(entry);
  }

  const callbacks: CliStreamCallbacks = {
    onText: (delta: string) => {
      if (!delta) return;
      emit({ type: "text", content: delta });
    },
    onThinking: (delta: string) => {
      // SPEC-011 §6.3: reasoning/think is AUDIT-ONLY in chat. NO StreamChunk is
      // emitted. Mapped to the existing `tool_call` audit eventType with a
      // synthetic tool name so the audit log enum (`AuditEntry.eventType`)
      // accepts it WITHOUT a schema change. Mirror codex.reasoning.
      try {
        recordAuditEntry({
          sessionId,
          subagent,
          eventType: "tool_call",
          toolName: "kimi.reasoning",
          input: delta,
        });
      } catch (err) {
        logger.debug({ err }, "audit insert for reasoning failed");
      }
    },
    onToolUse: (name: string) => {
      pendingToolUseId = crypto.randomUUID();
      try {
        const artifact = captureToolUse(pendingToolUseId, name, {});
        emitArtifactIfAny(artifact);
      } catch (err) {
        logger.debug({ err, tool: name }, "captureToolUse threw");
      }
      emit({ type: "tool_call", tool: name, input: {} });
      try {
        recordAuditEntry({
          sessionId,
          subagent,
          eventType: "tool_call",
          toolName: name,
        });
      } catch (err) {
        logger.debug({ err }, "audit insert for tool_call failed");
      }
      // Atividade da tool propria do kimi. `mcp:*` (call_agent) ja coberto no
      // fluxo de subagente -> ignorar para nao duplicar.
      if (!name.startsWith("mcp:")) {
        const activityId = pendingToolUseId ?? crypto.randomUUID();
        activityIdStack.push(activityId);
        recordActivity(
          sessionId,
          turnIndex,
          {
            id: activityId,
            kind: "tool",
            phase: "start",
            label: name,
            status: "running",
            toolName: name,
            startedAt: new Date().toISOString(),
          },
          emit,
        );
      }
    },
    onToolUseComplete: (name: string, result: unknown) => {
      const artifactContent = stringifyResult(result);
      const resultString = stringifyResultForDisplay(result, artifactContent);
      try {
        const toolUseId = pendingToolUseId ?? crypto.randomUUID();
        const artifact = captureToolResult(toolUseId, artifactContent, false);
        emitArtifactIfAny(artifact);
      } catch (err) {
        logger.debug({ err, tool: name }, "captureToolResult threw");
      }
      pendingToolUseId = null;
      emit({ type: "tool_result", tool: name, result: resultString });
      try {
        recordAuditEntry({
          sessionId,
          subagent,
          eventType: "tool_result",
          toolName: name,
          output: resultString,
        });
      } catch (err) {
        logger.debug({ err }, "audit insert for tool_result failed");
      }
      // Fim da tool propria. Extrai do result: command/exitCode/durationMs
      // (Bash), filesChanged (Edit/Write), success -> status. `mcp:*` ignorado.
      if (!name.startsWith("mcp:")) {
        const activityId = activityIdStack.pop() ?? crypto.randomUUID();
        const record = asRecord(result);
        const command =
          typeof record?.command === "string" ? record.command : undefined;
        const exitCode =
          typeof record?.exitCode === "number" ? record.exitCode : undefined;
        const durationMs =
          typeof record?.durationMs === "number" ? record.durationMs : undefined;
        const filesChanged = Array.isArray(record?.filesChanged)
          ? (record.filesChanged.filter((f) => typeof f === "string") as string[])
          : undefined;
        const success = typeof record?.success === "boolean" ? record.success : true;
        const bashFailed = typeof exitCode === "number" && exitCode !== 0;
        const isError = !success || bashFailed;
        const write = isWriteTool(name);

        recordActivity(
          sessionId,
          turnIndex,
          {
            id: activityId,
            kind: "tool",
            phase: "end",
            label: name,
            toolName: name,
            status: isError ? "error" : "done",
            command,
            exitCode,
            durationMs,
            filesChanged: filesChanged && filesChanged.length > 0 ? filesChanged : undefined,
            changed: isError ? undefined : write,
            endedAt: new Date().toISOString(),
          },
          emit,
        );
      }
    },
  };

  function finalize(response: CliAgenticResponse): void {
    try {
      const artifact = captureToolResult(
        "kimi-final-response",
        response.content,
        false,
      );
      emitArtifactIfAny(artifact);
    } catch (err) {
      logger.debug({ err }, "captureToolResult threw for final response");
    }
    // Token-only usage chunk (SPEC-011 S5 note + mirror codex-sdk:278-286). The
    // chat `usage` StreamChunk carries NO cost; cost lives in the executor (D6).
    emit({
      type: "usage",
      usage: {
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        cacheReadTokens: response.usage.cacheReadTokens,
        cacheCreationTokens: response.usage.cacheCreationTokens,
      },
    });
    emit({ type: "done", content: sessionId });
  }

  function fail(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    emit({ type: "error", error: message });
  }

  return { callbacks, finalize, fail };
}
