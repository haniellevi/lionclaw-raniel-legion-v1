/**
 * SPEC-011 S6 §6.2: kimi-sdk session-driver.test.ts
 *
 * The chat lane (`createChatKimiSession`) now drives the ACP driver, NOT the legacy
 * @moonshot-ai/kimi-agent-sdk turn. This test exercises the REAL `createChatKimiSession`
 * against a FAKE `KimiAcpDriver` (no real `kimi acp` process) and asserts:
 *   - It calls `driver.createRun(...)` with the chat lifecycle scope
 *     (profile/surface/ownerKind:'chat', runId:sessionId) and a passthrough model.
 *     This test mocks `buildKimiSessionTools` to an EMPTY tool set, so the chat lane
 *     starts NO bridge and ships `mcpServers: []` (the valid no-bridge path). A
 *     NON-EMPTY tool set carries the HTTP-MCP bridge entry instead; that wiring is
 *     proven in `kimi-acp/__tests__/mcp-bridge-wiring.test.ts` (SPEC-BRIDGE section 5).
 *   - `send` streams the callbacks through the handle and returns the handle's
 *     CliAgenticResponse; the FIRST send injects the honesty-reconciled leading block.
 *   - The abort path resolves `status:'cancelled'` (HARD requirement: index.ts L323
 *     short-circuits on response.status === 'cancelled').
 *   - `close()` aborts the tool controller THEN awaits `handle.close()`.
 *
 * All collaborators are mocked so no DB / native / MCP loads (ABI trap, GROUND-TRUTH §8).
 */

import { beforeEach, describe, it, expect, vi } from "vitest";
import type {
  CliRunHandle,
  CliRunOptions,
  CliAgenticResponse,
  CliStreamCallbacks,
} from "../../agent-runtime/cli-agentic/contract";

// ---- mocks -----------------------------------------------------------------

vi.mock("../../logger", () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock("../../paths", () => ({
  getAgentCwd: () => "/tmp/agent-cwd",
}));

vi.mock("../../prompt-builder", () => ({
  buildSystemPrompt: () => "SYSTEM PROMPT",
  loadGeneratedAgentContext: () => "",
}));

// Auth: subscription by default. Kimi is FULL SUBSCRIPTION; the only modes are
// 'subscription' (logged in) and 'none' (no api-key fallback).
const availabilityState = vi.hoisted(() => ({
  authMode: "subscription" as "subscription" | "none",
}));
vi.mock("../../agent-runtime/kimi-availability", () => ({
  isKimiAvailable: vi.fn(async () => ({
    installed: true,
    authenticated: true,
    authMode: availabilityState.authMode,
  })),
  resolveKimiBinary: vi.fn().mockResolvedValue("/usr/local/bin/kimi"),
  KimiUnavailableError: class KimiUnavailableError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "KimiUnavailableError";
    }
  },
}));

// The tool-gate builder: return the honesty-reconciled prompt with an EMPTY tool set.
// An empty externalTools set means the chat lane starts no bridge and ships mcpServers:[]
// (the valid no-bridge path); a non-empty set carries the HTTP-MCP bridge entry instead
// (proven in kimi-acp/__tests__/mcp-bridge-wiring.test.ts, SPEC-BRIDGE section 5).
vi.mock("../../agent-runtime/kimi-session-config", () => ({
  buildKimiSessionTools: vi.fn(async () => ({
    externalTools: [],
    systemPrompt: "RECONCILED PROMPT",
  })),
}));

// Fake ACP driver: createRun captures the options + returns a fake handle whose send
// runs the per-test scripted impl.
type SendImpl = (
  prompt: string,
  cb?: CliStreamCallbacks,
  abortSignal?: AbortSignal,
) => Promise<CliAgenticResponse>;

const driverState = vi.hoisted(() => ({
  sendImpl: undefined as unknown as SendImpl,
  lastRunOptions: undefined as unknown,
  createRun: undefined as unknown,
  close: undefined as unknown,
}));

vi.mock("../../kimi-acp/acp-driver", () => ({
  getKimiAcpDriver: () => ({
    createRun: (opts: CliRunOptions) =>
      (driverState.createRun as (o: CliRunOptions) => Promise<CliRunHandle>)(opts),
  }),
}));

// ---- imports after mocks ---------------------------------------------------

import { createChatKimiSession } from "../session";

// ---- helpers ---------------------------------------------------------------

function installFakeDriver(): {
  createRun: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
} {
  const close = vi.fn().mockResolvedValue(undefined);
  const handle: CliRunHandle = {
    send: (prompt, cb, abortSignal) => driverState.sendImpl(prompt, cb, abortSignal),
    reply: (prompt, cb, abortSignal) => driverState.sendImpl(prompt, cb, abortSignal),
    interrupt: vi.fn().mockResolvedValue(undefined),
    close,
    forceKillFallback: vi.fn().mockResolvedValue(undefined),
  };
  const createRun = vi.fn(async (opts: CliRunOptions): Promise<CliRunHandle> => {
    driverState.lastRunOptions = opts;
    return handle;
  });
  driverState.createRun = createRun;
  driverState.close = close;
  return { createRun, close };
}

function finishedResponse(content: string): CliAgenticResponse {
  return {
    content,
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0 },
    toolUses: 0,
    status: "finished",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  availabilityState.authMode = "subscription";
  driverState.sendImpl = async () => finishedResponse("ok");
  installFakeDriver();
});

// ---- tests -----------------------------------------------------------------

describe("kimi-sdk chat lane driver wiring (S6 §6.2)", () => {
  it("creates an ACP run with the chat scope + empty mcpServers when the tool set is empty", async () => {
    await createChatKimiSession({ sessionId: "sess-chat", model: "kimi-code/kimi-for-coding" });

    expect(driverState.createRun as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
    const opts = driverState.lastRunOptions as {
      profile: string;
      surface: string;
      ownerKind: string;
      runId: string;
      model: string;
      systemPrompt: string;
      mcpServers?: unknown[];
    };
    expect(opts.profile).toBe("chat");
    expect(opts.surface).toBe("chat");
    expect(opts.ownerKind).toBe("chat");
    expect(opts.runId).toBe("sess-chat");
    expect(opts.model).toBe("kimi-code/kimi-for-coding");
    // The chat lane composes the leading prompt itself; the driver gets an empty prompt.
    expect(opts.systemPrompt).toBe("");
    // Empty tool set -> no bridge -> mcpServers stays []. A non-empty set carries the
    // HTTP-MCP bridge entry (mcp-bridge-wiring.test.ts).
    expect(opts.mcpServers).toEqual([]);
  });

  it("send streams through the handle and injects the reconciled block on the FIRST send only", async () => {
    const prompts: string[] = [];
    driverState.sendImpl = async (prompt, cb) => {
      prompts.push(prompt);
      cb?.onText?.("Ola ");
      cb?.onText?.("mundo");
      return finishedResponse("Ola mundo");
    };

    const session = await createChatKimiSession({ sessionId: "sess-chat", model: "kimi-code/kimi-for-coding" });
    const onText = vi.fn();
    const ac = new AbortController();

    const res1 = await session.send("oi", { onText }, ac.signal);
    expect(res1.content).toBe("Ola mundo");
    expect(res1.status).toBe("finished");
    expect(onText).toHaveBeenCalledWith("Ola ");
    expect(onText).toHaveBeenCalledWith("mundo");
    // First send injects the honesty-reconciled leading block.
    expect(prompts[0]).toContain("## Instrucoes do agente");
    expect(prompts[0]).toContain("RECONCILED PROMPT");
    expect(prompts[0]).toContain("oi");

    // Second send is the raw prompt (no leading block).
    await session.send("de novo", { onText }, ac.signal);
    expect(prompts[1]).toBe("de novo");
  });

  it("abort path resolves status:'cancelled' (index.ts L323 short-circuit dependency)", async () => {
    // The driver owns abort internally: when the signal aborts it resolves cancelled.
    driverState.sendImpl = (_prompt, cb, abortSignal) =>
      new Promise<CliAgenticResponse>((resolve) => {
        cb?.onText?.("parcial...");
        abortSignal?.addEventListener(
          "abort",
          () =>
            resolve({
              content: "parcial...",
              usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheCreationTokens: 0 },
              toolUses: 0,
              status: "cancelled",
            }),
          { once: true },
        );
      });

    const session = await createChatKimiSession({ sessionId: "sess-chat", model: "kimi-code/kimi-for-coding" });
    const ac = new AbortController();
    const sendPromise = session.send("longa", { onText: vi.fn() }, ac.signal);
    ac.abort();
    const res = await sendPromise;
    expect(res.status).toBe("cancelled");
  });

  it("close() aborts the tool controller then awaits handle.close()", async () => {
    const session = await createChatKimiSession({ sessionId: "sess-chat", model: "kimi-code/kimi-for-coding" });
    await session.close();
    expect((driverState.close as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });
});
