/**
 * SPEC-011 (Codex oficial + Kimi runtimes CLI-nativos) - codex-runtime driver contract.
 *
 * This is the ISOLATED, ADDITIVE driver contract for the Codex dual-path. It is consumed
 * ONLY inside `codex-runtime/` (factory + drivers) and, in a later sprint (S9), wired into the
 * executor behind the `codexOfficialEnabled` flag. With the flag OFF (default) nothing here is
 * reachable and the legacy bridge stays 100% in control (GROUND-TRUTH §0 invariant 1).
 *
 * The type surface for `CodexImplementation` / `CodexSurface` / `CodexOwnerKind` /
 * `CodexMcpProfile` / `CodexRunSessionKey` / `CodexRunOptions` / `CodexRunHandle` /
 * `CodexAvailability` / `CodexDriver` originates from SPEC-009 §5.2. NOTE: `CodexRunOptions`
 * is NO LONGER a verbatim copy - it gained an ADDITIVE, default-OFF extension for the Codex
 * official Fase A node opt-ins (`disableBridgeFallback` / `disableGlobalMcp`). These fields are
 * default-undefined; when not passed, behavior is byte-identical to the SPEC-009 contract.
 *
 * The pipeline consumes Codex via the EXISTING `CodexSession` (codex-bridge.ts:153-158), whose
 * `close()` is SYNCHRONOUS. The official driver ADAPTS to that contract; it does NOT replace it
 * (SPEC-011 §0.1+§5 OVERRIDE SPEC-009's invasive refactor - GROUND-TRUTH §0.2, §4.1). The two
 * close() interfaces are intentionally distinct: the driver-internal `CodexRunHandle.close()` is
 * async lifecycle; the pipeline-facing `LegacyCompatCodexSession.close()` is sync `void`
 * (SPEC-011 §4.2 "DUAS interfaces de close()").
 */

// import type only - keeps the legacy bridge FROZEN (no runtime import, byte-identical).
import type { CodexStreamCallbacks, CodexResponse } from '../codex-bridge';

// ---- SPEC-009 §5.2 driver interface (verbatim) ----

export type CodexImplementation =
  | 'legacy-bridge'
  | 'official-app-server'
  | 'official-sdk-ts';

export type CodexSurface =
  | 'chat'
  | 'pipeline'
  | 'one-shot'
  | 'codex-agents-mcp';

export type CodexOwnerKind = 'chat' | 'pipeline';

export type CodexMcpProfile =
  | 'chat'
  | 'pipeline'
  | 'one-shot'
  | 'agent-scoped';

export interface CodexRunSessionKey {
  surface: CodexSurface;
  projectId?: string;
  phaseNumber?: number;
  agentId?: string;
  runId: string;
  attemptId?: string;
  sprintIndex?: number;
  loopIteration?: number;
  ownerKind: CodexOwnerKind;
  ownerId?: string;
  mcpProfile: CodexMcpProfile;
  allowedMcpServerIds?: string[];
  allowedMcpToolNames?: string[];
}

export interface CodexRunOptions {
  key: CodexRunSessionKey;
  model: string;
  cwd: string;
  systemPrompt?: string;
  approvalPolicy: 'never' | 'on-request' | 'auto-edit';
  sandbox: 'workspace-write' | 'read-only' | 'danger-full-access';
  reasoningEffort?: 'low' | 'medium' | 'high';
  timeoutMs?: number;
  idleTimeoutMs?: number;
  // Fase A (aditivo, default-OFF): quando true, a falha do driver oficial NAO cai no bridge.
  // So a surface do no do workflow passa este flag. Undefined -> comportamento legado inalterado.
  disableBridgeFallback?: boolean;
  // Fase A (aditivo, default-OFF): quando true, isola o MCP global do spawn oficial via
  // CODEX_HOME dedicado (so o no do workflow passa). Undefined -> spawn byte-identico ao legado.
  disableGlobalMcp?: boolean;
}

export interface CodexRunHandle {
  key: CodexRunSessionKey;
  implementation: CodexImplementation;
  sessionId: string | null;
  threadId: string | null;
  turnId: string | null;
  status: 'idle' | 'running' | 'completed' | 'interrupted' | 'closed' | 'failed';

  // Liveness tracking (KI-2 leak-reaper). OPTIONAL + additive so existing handles / test fakes that
  // predate the reaper still satisfy the contract. When present the registry uses them to reap the
  // OLDEST idle (non-running, non-active-chat) handles under a hard cap + an idle backstop.
  // `createdAt` is the register/spawn time; `lastActivityAt` is bumped on every send/reply/turn
  // event so a busy handle is never treated as idle.
  createdAt?: number;
  lastActivityAt?: number;

  // KI-2 idle-window sibling-reap guard. A handle is registered as status==='idle' at spawn and only
  // flips to 'running' synchronously inside its first turn (send/reply). In the gap between
  // createRun resolving and the executor's first send(), a concurrent SAME-SCOPE createRun would run
  // reapSameScope and (because reapSameScope skips 'running' but not 'idle') could SIGKILL this
  // freshly-spawned-but-not-yet-sent sibling - the exact concurrent-sibling race the FROZEN pipeline
  // deliberately avoids. `hasStartedTurn` starts false at construction and is set true at the top of
  // the first runTurn; reapSameScope treats `hasStartedTurn === false` as "too young to reap" so a
  // sibling cannot be reaped before its first turn begins. Optional + additive: an UNDEFINED flag
  // (legacy handle / fake that never tracked this) is treated as "started" so the existing
  // reap-on-register overwrite-leak trimming (a prior handle that already ran a turn) is unchanged.
  hasStartedTurn?: boolean;

  send(
    prompt: string,
    cb?: CodexStreamCallbacks,
    abortSignal?: AbortSignal,
  ): Promise<CodexResponse>;
  reply(
    message: string,
    cb?: CodexStreamCallbacks,
    abortSignal?: AbortSignal,
  ): Promise<CodexResponse>;

  // Driver-INTERNAL lifecycle. This async close() is NOT what the pipeline sees.
  // The pipeline-facing adapter is `LegacyCompatCodexSession` below, with sync close(): void.
  interrupt(reason?: string): Promise<void>;
  close(): Promise<void>;
  waitClosed(timeoutMs: number): Promise<boolean>;
  forceKillFallback(reason: string): Promise<void>;
}

export interface CodexAvailability {
  installed: boolean;
  authenticated: boolean;
  implementation: CodexImplementation;
  version?: string;
  error?: string;
}

export interface CodexDriver {
  implementation: CodexImplementation;
  createRun(opts: CodexRunOptions): Promise<CodexRunHandle>;
  hasActiveRun(scope: Partial<CodexRunSessionKey>): boolean;
  closeScope(scope: Partial<CodexRunSessionKey>, reason: string): Promise<void>;
  resetProjectFallback(projectId: string, reason: string): Promise<void>;
  isAvailable(): Promise<CodexAvailability>;
  shutdown(): Promise<void>;
}

// ---- Pipeline-facing sync-close adapter (SPEC-011 §4.2/§5; GROUND-TRUTH §0.2/§4.1) ----

/**
 * The pipeline consumes Codex via the EXISTING CodexSession (codex-bridge.ts:153-158),
 * whose close() is SYNCHRONOUS. This type is what a driver's `toLegacyCodexSession()`
 * returns. close() is `void`, NEVER `Promise` - if it returned a thenable the pipeline
 * would ignore the await and leak. It structurally matches `CodexSession` from the bridge,
 * but is re-declared here so the driver layer does not depend on importing the bridge value.
 */
export interface LegacyCompatCodexSession {
  threadId: string | null;
  send(
    prompt: string,
    cb?: CodexStreamCallbacks,
    abortSignal?: AbortSignal,
  ): Promise<CodexResponse>;
  reply(
    message: string,
    cb?: CodexStreamCallbacks,
    abortSignal?: AbortSignal,
  ): Promise<CodexResponse>;
  close(): void; // SYNC - matches codex-bridge.ts CodexSession.close(): void
}
