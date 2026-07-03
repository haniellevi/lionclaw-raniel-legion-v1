/**
 * SPEC-011 / SPEC-009 §5.1 - LegacyBridgeDriver.
 *
 * Adapts the EXISTING `codex-bridge.ts` to the new `CodexDriver` contract WITHOUT modifying the
 * bridge (GROUND-TRUTH §4.1; SPEC-011 §5 "SEM mudar uma linha do pipeline-engine"). It imports
 * the bridge's public API as values (`createCodexSession`, `isCodexAvailable`, `resetCodexPool`)
 * and its interfaces as types only. The bridge stays byte-identical.
 *
 * This driver is the DEFAULT path. With `codexOfficialEnabled` OFF the factory always returns it,
 * and its `toLegacyCodexSession()` is a pass-through of the bridge `CodexSession` whose
 * `close(): void` is already synchronous - exactly what the pipeline injects today.
 *
 * The official App Server driver (S8) implements the SAME `CodexDriver` interface and the SAME
 * `toLegacyCodexSession()` sync-close adapter; this file is the reference shape it follows.
 */

import {
  createCodexSession,
  isCodexAvailable,
  resetCodexPool,
} from '../codex-bridge';
import type {
  CodexBridgeOptions,
  CodexSession,
  CodexStreamCallbacks,
  CodexResponse,
} from '../codex-bridge';
import { createLogger } from '../logger';
import type {
  CodexAvailability,
  CodexDriver,
  CodexRunHandle,
  CodexRunOptions,
  CodexRunSessionKey,
  LegacyCompatCodexSession,
} from './types';

const logger = createLogger('codex-runtime:legacy-bridge');

/**
 * Maps the strong `CodexRunSessionKey` to the bridge's `ownerKind`. The legacy bridge only
 * distinguishes `'chat'` vs `'pipeline'`; everything else collapses to `'pipeline'` (its default).
 */
function ownerKindForKey(key: CodexRunSessionKey): 'chat' | 'pipeline' {
  return key.ownerKind === 'chat' ? 'chat' : 'pipeline';
}

/**
 * A `CodexRunHandle` backed by a single legacy bridge `CodexSession`. send/reply delegate to the
 * wrapped session; the async lifecycle methods resolve over the bridge's sync primitives (the
 * bridge has no async interrupt/waitClosed/forceKill - process death is owned by `resetCodexPool`,
 * NOT by this handle).
 */
class LegacyBridgeRunHandle implements CodexRunHandle {
  public readonly key: CodexRunSessionKey;
  public readonly implementation = 'legacy-bridge' as const;
  public turnId: string | null = null;
  public status: CodexRunHandle['status'] = 'idle';

  constructor(private readonly session: CodexSession, key: CodexRunSessionKey) {
    this.key = key;
  }

  get sessionId(): string | null {
    // The legacy bridge exposes only a threadId; there is no separate root session id.
    return this.session.threadId;
  }

  get threadId(): string | null {
    return this.session.threadId;
  }

  async send(
    prompt: string,
    cb?: CodexStreamCallbacks,
    abortSignal?: AbortSignal,
  ): Promise<CodexResponse> {
    this.status = 'running';
    try {
      const res = await this.session.send(prompt, cb, abortSignal);
      this.status = 'completed';
      return res;
    } catch (err) {
      this.status = 'failed';
      throw err;
    }
  }

  async reply(
    message: string,
    cb?: CodexStreamCallbacks,
    abortSignal?: AbortSignal,
  ): Promise<CodexResponse> {
    this.status = 'running';
    try {
      const res = await this.session.reply(message, cb, abortSignal);
      this.status = 'completed';
      return res;
    } catch (err) {
      this.status = 'failed';
      throw err;
    }
  }

  // The bridge has no per-session interrupt; cancellation is via the abortSignal passed to
  // send/reply. interrupt() is therefore a documented no-op for the legacy path.
  async interrupt(_reason?: string): Promise<void> {
    this.status = 'interrupted';
  }

  // The bridge close() is SYNCHRONOUS and does NOT kill the process; it decrements the slot
  // refcount. We await nothing - just delegate and mark closed.
  async close(): Promise<void> {
    this.session.close();
    this.status = 'closed';
  }

  // The bridge close() is synchronous, so the session is already drained once close() returns.
  async waitClosed(_timeoutMs: number): Promise<boolean> {
    return true;
  }

  // No async force-kill primitive exists for the legacy bridge (process death is owned by
  // resetCodexPool, which is project/owner-scoped). Documented no-op here to avoid touching
  // pool semantics from a run handle. Pool reset is exposed at driver level via
  // resetProjectFallback, mirroring the bridge's own public function.
  async forceKillFallback(_reason: string): Promise<void> {
    /* legacy bridge has no per-run force-kill; intentional no-op */
  }
}

export class LegacyBridgeDriver implements CodexDriver {
  public readonly implementation = 'legacy-bridge' as const;

  async createRun(opts: CodexRunOptions): Promise<CodexRunHandle> {
    const bridgeOpts: CodexBridgeOptions = {
      model: opts.model,
      cwd: opts.cwd,
      systemPrompt: opts.systemPrompt,
      approvalPolicy: opts.approvalPolicy,
      sandbox: opts.sandbox,
      reasoningEffort: opts.reasoningEffort,
      timeoutMs: opts.timeoutMs,
      idleTimeoutMs: opts.idleTimeoutMs,
      projectId: opts.key.projectId,
      ownerKind: ownerKindForKey(opts.key),
      ownerId: opts.key.ownerId,
    };
    const session = await createCodexSession(bridgeOpts);
    return new LegacyBridgeRunHandle(session, opts.key);
  }

  /**
   * Returns the pipeline-facing sync-close adapter for a handle. For the legacy driver this is a
   * pass-through: the wrapped bridge `CodexSession` already satisfies `LegacyCompatCodexSession`
   * (its close(): void is synchronous). This is the adapter S9 injects into the pipeline.
   */
  toLegacyCodexSession(handle: CodexRunHandle): LegacyCompatCodexSession {
    return {
      get threadId(): string | null {
        return handle.threadId;
      },
      send: (prompt, cb, abortSignal) => handle.send(prompt, cb, abortSignal),
      reply: (message, cb, abortSignal) => handle.reply(message, cb, abortSignal),
      // SYNC close(): void. The handle's close() is async, but for the legacy bridge it merely
      // delegates to the bridge's own synchronous close() and resolves immediately. Fire it
      // without awaiting; the bridge work is synchronous so nothing leaks. We do NOT expose a
      // Promise here - the pipeline expects close(): void (GROUND-TRUTH §0.2/§4.1).
      close: (): void => {
        void handle.close();
      },
    };
  }

  // The legacy bridge does not track runs by the strong key (it manages an anonymous slot pool).
  // hasActiveRun is therefore conservatively false; lifecycle tracking is the official driver's
  // job (S8). The legacy path relies on the pipeline's own `codexSessions` map for tracking.
  hasActiveRun(_scope: Partial<CodexRunSessionKey>): boolean {
    return false;
  }

  // No scope-level close for the legacy bridge beyond the per-session close() the pipeline already
  // calls. Documented no-op (keeping bridge state untouched).
  async closeScope(_scope: Partial<CodexRunSessionKey>, _reason: string): Promise<void> {
    /* legacy bridge closes sessions individually via the pipeline; intentional no-op */
  }

  // Delegates to the bridge's OWN public, project-scoped pool reset. This is the bridge's existing
  // behavior (resetCodexPool(projectId) kills only that project's pipeline slots; chat survives).
  // It is NOT invoked by any default S7 path; the pipeline calls resetCodexPool directly today.
  async resetProjectFallback(projectId: string, reason: string): Promise<void> {
    logger.info({ projectId, reason }, 'resetProjectFallback delegating to resetCodexPool');
    resetCodexPool(projectId);
  }

  async isAvailable(): Promise<CodexAvailability> {
    const a = await isCodexAvailable();
    return {
      installed: a.installed,
      authenticated: a.authenticated,
      implementation: 'legacy-bridge',
      version: a.version ?? undefined,
    };
  }

  // The legacy bridge has a global lifecycle owned elsewhere (shutdownCodexBridge at boot/exit).
  // The driver shutdown is a documented no-op so it never tears down the shared bridge pool.
  async shutdown(): Promise<void> {
    /* legacy bridge global lifecycle is owned by the bridge itself; intentional no-op */
  }
}
