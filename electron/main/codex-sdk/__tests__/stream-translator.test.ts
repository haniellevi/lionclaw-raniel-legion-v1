/**
 * SPEC-001 Sprint 9 SP-9.10: stream-translator.test.ts
 *
 * Asserts:
 *   - Synthetic Codex events translate to StreamChunks whose `type` is
 *     EXCLUSIVELY one of the existing values in `src/types/index.ts:78`
 *     (no `'thinking'`, no `'tool_start'`, etc).
 *   - `onReasoning` does NOT emit a chunk (audit-only per SPEC §11.5).
 *   - The mapping table in SPEC §11.5 is honored:
 *       onText(delta)             -> { type: 'text', content: delta }
 *       onToolUse(name)           -> { type: 'tool_call', tool: name, input: {} }
 *       onToolUseComplete(name,m) -> { type: 'tool_result', tool: name, result }
 *       finalize(response)        -> emits 'usage' then 'done'
 *       fail(err)                 -> { type: 'error' }
 */

import { beforeEach, describe, it, expect, vi } from "vitest";
import type { CodexResponse } from "../../codex-bridge";
import type { ArtifactData, StreamChunk } from "../../../../src/types";

vi.mock("../../logger", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock("../../db", () => ({
  insertAuditEntry: vi.fn(),
  // SPEC K2 v2 (S4): recordActivity persiste via upsertActivityLog. Mock no-op
  // (a persistencia roda em try/catch; o stream nao depende dela).
  upsertActivityLog: vi.fn(),
}));

vi.mock("../../artifact-detector", () => ({
  captureToolUse: vi.fn(() => null),
  captureToolResult: vi.fn(() => null),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

// Allowed StreamChunk types come from src/types/index.ts:78. Mirror the
// list here so the test asserts an exact subset.
const ALLOWED_STREAM_CHUNK_TYPES: ReadonlyArray<StreamChunk["type"]> = [
  "text",
  "tool_call",
  "tool_result",
  "error",
  "done",
  "confirm_request",
  "ask_question",
  "usage",
  "session",
  "onboarding_completed",
  "replace_content",
  "artifact",
  "compacting",
  "activity",
];

describe("codex stream-translator (SP-9.10)", () => {
  it("emits only existing StreamChunk types and drops onReasoning", async () => {
    const { createCodexStreamTranslator } =
      await import("../stream-translator");
    const emitted: StreamChunk[] = [];
    const translator = createCodexStreamTranslator({
      sessionId: "sess-1",
      emit: (chunk) => emitted.push(chunk),
    });

    // Synthetic Codex events.
    translator.callbacks.onText?.("hello ");
    translator.callbacks.onText?.("world");
    translator.callbacks.onReasoning?.("thought: should drop");
    translator.callbacks.onToolUse?.("Bash");
    translator.callbacks.onToolUseComplete?.("Bash", {
      command: "node -v",
      exitCode: 0,
    });

    const response: CodexResponse = {
      threadId: "thread-1",
      content: "hello world",
      filesChanged: [],
      commandsRun: [],
      usage: {
        inputTokens: 10,
        cachedInputTokens: 0,
        outputTokens: 5,
        reasoningOutputTokens: 0,
        totalTokens: 15,
      },
      status: "completed",
      applyPatchFailures: 0,
      applyPatchFailureSamples: [],
    };
    translator.finalize(response);

    // No 'thinking', no 'tool_start', etc.
    for (const chunk of emitted) {
      expect(ALLOWED_STREAM_CHUNK_TYPES).toContain(chunk.type);
    }
    expect(
      emitted.some(
        (c) => c.type === ("thinking" as unknown as StreamChunk["type"]),
      ),
    ).toBe(false);
    expect(
      emitted.some(
        (c) => c.type === ("tool_start" as unknown as StreamChunk["type"]),
      ),
    ).toBe(false);

    // onReasoning is DROPPED: no chunk emitted for it. SPEC K2 v2 (S4) adds the
    // additive `activity` start/end chunks around the codex tool. We had:
    // 2 text + 1 tool_call + 1 activity(start) + 1 tool_result + 1 activity(end)
    // + 1 usage + 1 done = 8.
    expect(emitted).toHaveLength(8);

    // Order + payloads.
    expect(emitted[0]).toEqual({ type: "text", content: "hello " });
    expect(emitted[1]).toEqual({ type: "text", content: "world" });
    expect(emitted[2]).toEqual({ type: "tool_call", tool: "Bash", input: {} });
    // SPEC K2 v2 (S4): activity start for the codex tool.
    expect(emitted[3].type).toBe("activity");
    expect(emitted[3].activity?.kind).toBe("tool");
    expect(emitted[3].activity?.phase).toBe("start");
    expect(emitted[3].activity?.label).toBe("Bash");
    expect(emitted[4].type).toBe("tool_result");
    expect(emitted[4].tool).toBe("Bash");
    expect(typeof emitted[4].result).toBe("string");
    // SPEC K2 v2 (S4): activity end carries command/exitCode from the result.
    expect(emitted[5].type).toBe("activity");
    expect(emitted[5].activity?.phase).toBe("end");
    expect(emitted[5].activity?.status).toBe("done");
    expect(emitted[5].activity?.command).toBe("node -v");
    expect(emitted[5].activity?.exitCode).toBe(0);
    expect(emitted[6].type).toBe("usage");
    expect(emitted[6].usage?.inputTokens).toBe(10);
    expect(emitted[6].usage?.outputTokens).toBe(5);
    expect(emitted[7]).toEqual({ type: "done", content: "sess-1" });
  });

  it("fail() emits a single error chunk with the message", async () => {
    const { createCodexStreamTranslator } =
      await import("../stream-translator");
    const emitted: StreamChunk[] = [];
    const translator = createCodexStreamTranslator({
      sessionId: "sess-2",
      emit: (chunk) => emitted.push(chunk),
    });

    translator.fail(new Error("boom"));

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toEqual({ type: "error", error: "boom" });
  });

  it("does not emit any chunk for onReasoning calls regardless of count", async () => {
    const { createCodexStreamTranslator } =
      await import("../stream-translator");
    const emitted: StreamChunk[] = [];
    const translator = createCodexStreamTranslator({
      sessionId: "sess-3",
      emit: (chunk) => emitted.push(chunk),
    });

    translator.callbacks.onReasoning?.("thought A");
    translator.callbacks.onReasoning?.("thought B");
    translator.callbacks.onReasoning?.("thought C");

    expect(emitted).toHaveLength(0);
  });

  it("streams audit entries through onAuditEntry when Codex emits reasoning and tools", async () => {
    const db = await import("../../db");
    const { createCodexStreamTranslator } =
      await import("../stream-translator");
    const emitted: StreamChunk[] = [];
    const auditEntries: Array<Record<string, unknown>> = [];
    const translator = createCodexStreamTranslator({
      sessionId: "sess-audit",
      subagent: "codex-agent",
      emit: (chunk) => emitted.push(chunk),
      onAuditEntry: (entry) => auditEntries.push(entry),
    });

    translator.callbacks.onReasoning?.("reasoning text");
    translator.callbacks.onToolUse?.("Bash");
    translator.callbacks.onToolUseComplete?.("Bash", "ok");

    expect(db.insertAuditEntry).toHaveBeenCalledTimes(3);
    expect(auditEntries).toEqual([
      {
        sessionId: "sess-audit",
        subagent: "codex-agent",
        eventType: "tool_call",
        toolName: "codex.reasoning",
        input: "reasoning text",
      },
      {
        sessionId: "sess-audit",
        subagent: "codex-agent",
        eventType: "tool_call",
        toolName: "Bash",
      },
      {
        sessionId: "sess-audit",
        subagent: "codex-agent",
        eventType: "tool_result",
        toolName: "Bash",
        output: "ok",
      },
    ]);
    // SPEC K2 v2 (S4): a atividade da tool propria (start/end) intercala os
    // chunks tool_call/tool_result. Audit entries permanecem inalteradas (acima).
    expect(emitted).toHaveLength(4);
    expect(emitted[0]).toEqual({ type: "tool_call", tool: "Bash", input: {} });
    expect(emitted[1].type).toBe("activity");
    expect(emitted[1].activity?.phase).toBe("start");
    expect(emitted[1].activity?.label).toBe("Bash");
    expect(emitted[2]).toEqual({ type: "tool_result", tool: "Bash", result: "ok" });
    expect(emitted[3].type).toBe("activity");
    expect(emitted[3].activity?.phase).toBe("end");
  });

  it("emits final response artifacts and exposes them for persistence", async () => {
    const artifactDetector = await import("../../artifact-detector");
    const artifact: ArtifactData = {
      id: "artifact-1",
      type: "image",
      title: "Imagem: Codex feliz",
      toolName: "nano-banana",
      data: {
        filePath: "/tmp/codex-feliz.png",
        imageBase64: "abc",
        mimeType: "image/png",
      },
    };
    vi.mocked(artifactDetector.captureToolResult).mockReturnValueOnce(artifact);

    const { createCodexStreamTranslator } =
      await import("../stream-translator");
    const emitted: StreamChunk[] = [];
    const persistedArtifacts: ArtifactData[] = [];
    const translator = createCodexStreamTranslator({
      sessionId: "sess-4",
      emit: (chunk) => emitted.push(chunk),
      onArtifact: (found) => persistedArtifacts.push(found),
    });

    const response: CodexResponse = {
      threadId: "thread-4",
      content: "Imagem pronta: ![Codex feliz](/tmp/codex-feliz.png)",
      filesChanged: [],
      commandsRun: [],
      usage: {
        inputTokens: 1,
        cachedInputTokens: 0,
        outputTokens: 1,
        reasoningOutputTokens: 0,
        totalTokens: 2,
      },
      status: "completed",
      applyPatchFailures: 0,
      applyPatchFailureSamples: [],
    };

    translator.finalize(response);

    expect(artifactDetector.captureToolResult).toHaveBeenCalledWith(
      "codex-final-response",
      response.content,
      false,
    );
    expect(emitted[0]).toEqual({ type: "artifact", artifact });
    expect(persistedArtifacts).toEqual([artifact]);
    expect(emitted.at(-1)).toEqual({ type: "done", content: "sess-4" });
  });

  it("turns inline image generation results into artifacts without exposing base64 as tool text", async () => {
    const artifactDetector = await import("../../artifact-detector");
    const artifact: ArtifactData = {
      id: "artifact-inline",
      type: "image",
      title: "Imagem: Codex feliz",
      toolName: "codex.image_generation",
      data: {
        imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ",
        mimeType: "image/png",
      },
    };
    vi.mocked(artifactDetector.captureToolResult).mockReturnValueOnce(artifact);

    const { createCodexStreamTranslator } =
      await import("../stream-translator");
    const emitted: StreamChunk[] = [];
    const translator = createCodexStreamTranslator({
      sessionId: "sess-5",
      emit: (chunk) => emitted.push(chunk),
    });

    translator.callbacks.onToolUseComplete?.("ImageGeneration", {
      type: "image_generation_result",
      imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ",
      mimeType: "image/png",
      prompt: "Codex feliz",
      toolName: "codex.image_generation",
    });

    expect(emitted[0]).toEqual({ type: "artifact", artifact });
    expect(emitted[1]).toEqual({
      type: "tool_result",
      tool: "ImageGeneration",
      result: "Imagem gerada: Codex feliz",
    });
    expect(emitted[1].result).not.toContain("iVBORw0KGgo");
  });
});
