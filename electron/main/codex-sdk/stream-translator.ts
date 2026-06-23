// SPEC-001 §11.5 (SP-9.5): Codex stream event -> StreamChunk translator.
//
// Translates the bridge-level `CodexStreamCallbacks` (text deltas, tool
// lifecycle, reasoning, final response, errors) into the canonical
// `StreamChunk` shape defined in `src/types/index.ts:78`. SPEC 001 does
// NOT extend StreamChunk and does NOT render reasoning.
//
// Mapping (from §11.5):
//   onText(delta)             -> { type: 'text',        content: delta }
//   onReasoning(delta)        -> DROPPED (audit only; no chunk emitted)
//   onToolUse(name)           -> { type: 'tool_call',   tool: name, input: {} }
//   onToolUseComplete(name,m) -> { type: 'tool_result', tool: name, result: <string> }
//                                + audit entry + artifact detector pass
//   final CodexResponse       -> { type: 'usage', usage } + { type: 'done', content: sessionId }
//   error                     -> { type: 'error', error }
//
// Reviewer guardrail (cross-sprint checklist): no use of types that do
// NOT appear on `StreamChunk['type']`. Specifically: NO `'thinking'`, NO
// `'tool_start'`.

import crypto from "crypto";
import type { CodexResponse, CodexStreamCallbacks, CodexToolUseMeta } from "../codex-bridge";
import { captureToolResult, captureToolUse } from "../artifact-detector";
import { insertAuditEntry } from "../db";
import { createLogger } from "../logger";
import { recordActivity, isWriteTool } from "../activity-log";
import type { ArtifactData, AuditEntry, StreamChunk } from "../../../src/types";

const logger = createLogger("codex-stream-translator");

export interface CodexStreamTranslatorOptions {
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
   * SPEC K2 v2 (secao 5.5): turno (derivado do DB no backend) a que pertence a
   * atividade. Carimbado no `recordActivity`. Default 0 quando nao resolvido.
   */
  turnIndex?: number;
}

export interface CodexStreamTranslator {
  callbacks: CodexStreamCallbacks;
  /** Call after `session.send` resolves with the final CodexResponse. */
  finalize(response: CodexResponse): void;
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

export function createCodexStreamTranslator(
  opts: CodexStreamTranslatorOptions,
): CodexStreamTranslator {
  const { sessionId, emit, onArtifact, onAuditEntry, subagent, turnIndex = 0 } = opts;
  // Each begin/complete pair is matched by a synthetic toolUseId so the
  // artifact detector can dedupe internally. Codex bridge does not surface
  // a stable tool_use_id, so we mint one per tool start.
  let pendingToolUseId: string | null = null;
  const emittedArtifactKeys = new Set<string>();
  // SPEC K2 v2 (secao 5.5): id ESTAVEL de atividade por tool. O bridge agora
  // repassa o `call_id` em meta (correlaciona begin/end sob concorrencia). Sem
  // callId, geramos um id sintetico no start e reusamos no end (fallback).
  const activityIdByCallId = new Map<string, string>();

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

  const callbacks: CodexStreamCallbacks = {
    onText: (delta: string) => {
      if (!delta) return;
      emit({ type: "text", content: delta });
    },
    onReasoning: (delta: string) => {
      // §11.5: reasoning is DROPPED for SPEC 001. Audit-only.
      // Mapped to `tool_call` event type with a synthetic tool name so the
      // existing audit log enum (`AuditEntry.eventType`) accepts it without
      // schema changes. Future SPEC may add a dedicated 'reasoning' type.
      try {
        recordAuditEntry({
          sessionId,
          subagent,
          eventType: "tool_call",
          toolName: "codex.reasoning",
          input: delta,
        });
      } catch (err) {
        logger.debug({ err }, "audit insert for reasoning failed");
      }
    },
    onToolUse: (name: string, meta?: CodexToolUseMeta) => {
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
      // SPEC K2 v2 (secao 5.5): atividade da tool PROPRIA do codex (bash/edit/
      // write/web/image). `mcp:*` (call_agent) ja coberto no v1 -> ignorar.
      if (!name.startsWith("mcp:")) {
        const callId = meta?.callId;
        const activityId = callId
          ? activityIdByCallId.get(callId) ??
            (() => {
              const id = pendingToolUseId ?? crypto.randomUUID();
              activityIdByCallId.set(callId, id);
              return id;
            })()
          : pendingToolUseId ?? crypto.randomUUID();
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
    onToolUseComplete: (name: string, result: unknown, meta?: { callId?: string }) => {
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
      // SPEC K2 v2 (secao 5.5): fim da tool propria. Extrai do result:
      // command/exitCode/durationMs (Bash), filesChanged/changed (Edit/Write),
      // success -> status. `mcp:*` ignorado (call_agent ja coberto).
      if (!name.startsWith("mcp:")) {
        const callId = meta?.callId;
        const activityId = callId
          ? activityIdByCallId.get(callId) ?? crypto.randomUUID()
          : crypto.randomUUID();
        if (callId) activityIdByCallId.delete(callId);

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
        // `success` so vem no patch_apply_end; Bash/mcp/web nao trazem -> default ok.
        const success = typeof record?.success === "boolean" ? record.success : true;
        // TD-8: um Bash que falha (exitCode != 0) tambem e erro, alinhando ao
        // claude (que deriva isError do tool_result). Sai com status 'error'.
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
            // CHANGED-PARITY: write sem erro -> changed:true; leitura (nao-write,
            // sem erro) -> changed:false, para o badge "leu" aparecer aqui igual
            // ao claude. Com erro -> undefined (nem leu nem alterou).
            changed: isError ? undefined : write,
            endedAt: new Date().toISOString(),
          },
          emit,
        );
      }
    },
  };

  function finalize(response: CodexResponse): void {
    try {
      const artifact = captureToolResult(
        "codex-final-response",
        response.content,
        false,
      );
      emitArtifactIfAny(artifact);
    } catch (err) {
      logger.debug({ err }, "captureToolResult threw for final response");
    }
    emit({
      type: "usage",
      usage: {
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        cacheReadTokens: response.usage.cachedInputTokens,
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
