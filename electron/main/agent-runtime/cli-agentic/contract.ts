/**
 * cli-agentic/contract.ts
 *
 * Shared thin contract for the CLI-driven ("Campo B") runtimes where an external
 * CLI process owns the agentic loop (Kimi now via @moonshot-ai/kimi-agent-sdk;
 * the official Codex App Server driver later). It captures the small surface both
 * drivers conform to: availability probing plus a per-run handle that streams
 * events and tears its own process down.
 *
 * SPEC-011 §4.1, §4.2.
 *
 * DECISION P1 (SPEC-011 §4.2): `CliRunHandle.close()` is `Promise<void>` (ASYNC)
 * and INTERNAL to the driver. It is DELIBERATELY DISTINCT from the pipeline's
 * `CodexSession.close(): void` (SYNCHRONOUS) which the pipeline-engine injects
 * and owns. Never confuse the two:
 *   - `CliRunHandle.close()` -> Promise<void>: the driver awaits the subprocess
 *     teardown before resolving. The kimi run always `await`s it in `finally`.
 *   - `CodexSession.close(): void`: synchronous bookkeeping in the legacy bridge;
 *     it does NOT kill the process synchronously (the pool owns process death).
 * The official Codex driver ADAPTS to the legacy sync contract; this CLI contract
 * is a convenience layer for the new drivers and MUST NOT leak into pipeline-engine
 * or harness code.
 */

export interface CliStreamCallbacks {
  onText?: (chunk: string) => void;
  onThinking?: (chunk: string) => void;
  onToolUse?: (tool: string) => void;
  onToolUseComplete?: (tool: string, input: unknown) => void;
  onActivity?: () => void;
}

export interface CliRunOptions {
  workDir: string;
  model: string;
  thinking: boolean;
  systemPrompt: string;
  executable?: string;
  env?: Record<string, string>;
  abortSignal?: AbortSignal;
}

export interface CliAgenticResponse {
  content: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
  };
  toolUses: number;
  status: 'finished' | 'cancelled' | 'max_steps_reached';
}

export interface CliRunHandle {
  send(prompt: string, cb?: CliStreamCallbacks, abortSignal?: AbortSignal): Promise<CliAgenticResponse>;
  reply(message: string, cb?: CliStreamCallbacks, abortSignal?: AbortSignal): Promise<CliAgenticResponse>;
  interrupt(reason?: string): Promise<void>;
  /**
   * ASYNC + INTERNAL to the driver. Distinct from the pipeline's sync
   * CodexSession.close(): void (see DECISION P1 in the module header).
   */
  close(): Promise<void>;
  forceKillFallback(reason: string): Promise<void>;
}

export interface CliAgenticRuntime {
  isAvailable(): Promise<{
    installed: boolean;
    authenticated: boolean;
    authMode: 'subscription' | 'none';
    version?: string;
    error?: string;
  }>;
  createRun(opts: CliRunOptions): Promise<CliRunHandle>;
}
