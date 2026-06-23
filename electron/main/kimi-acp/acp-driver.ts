/**
 * kimi-acp/acp-driver.ts
 *
 * The Kimi ACP driver: spawns `kimi acp`, runs the `initialize` handshake, `session/new`,
 * drives `session/prompt`, auto-replies permission, owns the KI-3 termination contract
 * (resolve / fail / idle backstop) and the surgical async close. Implements the FROZEN
 * `CliAgenticRuntime` + `CliRunHandle` contract (agent-runtime/cli-agentic/contract.ts).
 *
 * MIRRORS `OfficialAppServerDriver` + `OfficialAppServerRunHandle`
 * (electron/main/codex-runtime/official-app-server-driver.ts) - read, NOT imported (no
 * codex-runtime/ import here). The driver owns the process/timer signals; the translator
 * (acp-translator.ts) stays a pure function.
 *
 * Every protocol fact is grounded in live wire probes of `kimi acp` (Kimi Code CLI 0.15.0);
 * see docs/kimi-acp-build/GROUND-TRUTH.md section 2 + the S1 probe corrections. Two shapes
 * needed by the KI-3 contract were UNOBSERVED on the wire even under forced-error probing
 * (S1 + S5 probe: a bogus sessionId / malformed prompt return a JSON-RPC error ON THE
 * `session/prompt` REQUEST, code -32602, NOT a separate `error` notification, and NOT a
 * failure `{stopReason}`). So the `error`-notification handler and the failure-stopReason
 * literals ship as DEFENSIVE readers (any unrecognized `error` notification REJECTS; an
 * unknown stopReason maps to `completed`) - nothing is hardcoded as an observed string.
 *
 * Relative imports only, TypeScript strict, no `any`.
 */

import {
  KimiUnavailableError,
  resolveKimiBinary,
  isKimiAvailable,
} from '../agent-runtime/kimi-availability';
import { createLogger } from '../logger';
import type {
  CliRunHandle,
  CliAgenticRuntime,
  CliAgenticResponse,
  CliStreamCallbacks,
} from '../agent-runtime/cli-agentic/contract';
import {
  defaultAcpTransportFactory,
  type AcpTransport,
  type AcpTransportFactory,
} from './acp-transport';
import {
  createAccumulator,
  translateSessionUpdate,
  finalizeResponse,
  stopReasonToOutcome,
  type KimiTurnOutcome,
} from './acp-translator';
import {
  KimiAcpLifecycleRegistry,
  KIMI_ACP_IDLE_SWEEP_MS,
} from './acp-lifecycle-registry';
import { getKimiBridgeRegistry } from './mcp-bridge-registry';
import type {
  KimiAcpRunOptions,
  KimiAcpRunSessionKey,
  KimiAcpProfile,
  KimiAcpMcpServerEntry,
  AcpSessionUpdate,
  AcpNotification,
} from './types';

const logger = createLogger('kimi-acp:driver');

/**
 * KI-3 no-progress backstop (GROUND-TRUTH section 5). Generous last-resort net, NOT a
 * tight cap: a heavy auto/loop turn (Coder/Evaluator running a long build/test/install)
 * can legitimately go silent for minutes; the net must sit well above that. Resets on ANY
 * inbound notification. Identical to the Codex driver.
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 1_200_000; // 20 min

/** Hard per-turn cap fallback when the caller passes none (mirror the Codex 2h). */
const DEFAULT_HARD_TIMEOUT_MS = 7_200_000; // 2h

/** A turn-status union local to the handle (DB-side statuses live in the executor). */
type HandleStatus = 'idle' | 'running' | 'completed' | 'cancelled' | 'failed' | 'closed';

/** Tolerant object cast for inbound notification params (never throws on a malformed shape). */
function asRec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

/**
 * kimi-code native tools we DENY at the ACP permission gate: its swarm/parallel-subagent tool
 * (AgentSwarm) hangs under our minimal ACP client. Matched on the permission request's toolCall
 * title (observed verbatim "AgentSwarm"), space/underscore-insensitive. LionClaw sub-agent work
 * goes through `lion_run_subagent` (the HTTP-MCP bridge) instead, which is reliable.
 */
function isDeniedKimiNativeTool(title: string): boolean {
  const t = title.replace(/[\s_-]/g, '').toLowerCase();
  return t.includes('agentswarm') || t === 'swarm';
}

/**
 * Build the strong lifecycle scope key from the run options. A `runId` is generated when the
 * caller passes none (chat / oneshot) so the registry storage key is always stable.
 */
export function buildKimiAcpRunKey(opts: KimiAcpRunOptions): KimiAcpRunSessionKey {
  const surface: KimiAcpRunSessionKey['surface'] = opts.surface ?? 'oneshot';
  const ownerKind: KimiAcpRunSessionKey['ownerKind'] = opts.ownerKind ?? surface;
  const runId =
    opts.runId ?? `kimi-acp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return {
    surface,
    ownerKind,
    runId,
    projectId: opts.projectId,
    agentId: opts.agentId,
    ownerId: opts.ownerId,
  };
}

/**
 * One live `kimi acp` run. Owns its dedicated transport (one process per handle). Drives a
 * turn (`runTurn`) with the load-bearing KI-3 resolve/reject split: RESOLVE on a
 * completion/cancelled `{stopReason}` or an explicit abort; REJECT on a failure stopReason,
 * an `error` notification, a transport error/exit, or the idle/hard backstop. The translator
 * populates `acc` from the streamed `session/update`s before the terminal signal lands.
 */
export class KimiAcpRunHandle implements CliRunHandle {
  public sessionId: string | null = null;
  public status: HandleStatus = 'idle';
  public readonly createdAt: number = Date.now();
  public lastActivityAt: number = Date.now();
  /** KI-2 young-grace: false until the first turn begins. */
  public hasStartedTurn = false;
  /** Bumped on close so late notifications (post-close) are ignored. */
  private generation = 0;
  private closed = false;
  private lastTransportError: Error | null = null;

  private readonly detachError: () => void;
  private readonly detachServerRequest: () => void;

  constructor(
    private readonly transport: AcpTransport,
    private readonly opts: KimiAcpRunOptions,
    private readonly profile: KimiAcpProfile,
    public readonly key: KimiAcpRunSessionKey,
    private readonly registry: KimiAcpLifecycleRegistry,
  ) {
    // onError is active for the whole session: a process exit at any time is a hard fail.
    this.detachError = this.transport.onError((err) => {
      this.lastTransportError = err;
    });
    // The permission auto-reply lives here so it is active for the WHOLE session, not one turn.
    this.detachServerRequest = this.transport.onServerRequest((id, method, params) =>
      this.replyToServerRequest(id, method, params),
    );
  }

  private bumpActivity(): void {
    this.lastActivityAt = Date.now();
  }

  /** Default model is correct (GROUND-TRUTH section 2); we never override it. */
  private buildMcpServers(): KimiAcpMcpServerEntry[] {
    // Forwards the caller-supplied `opts.mcpServers` (the HTTP-MCP bridge entry for tool-bearing
    // chat / agent-scoped runs; empty for pipeline / one-shot). The profile no longer drives the
    // entry (the caller owns the bridge lifecycle, SPEC-BRIDGE sections 3.3 / 5); `void this.profile`
    // is kept only to document that the field is no longer read here.
    void this.profile;
    return this.opts.mcpServers ?? [];
  }

  /** `initialize` handshake (D3 minimal client capabilities). */
  async handshake(): Promise<void> {
    try {
      await this.transport.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    } catch (err) {
      throw new KimiUnavailableError(`kimi acp handshake failed: ${(err as Error).message}`);
    }
  }

  /** Lazily create the ACP session (one per handle). */
  private async ensureSession(): Promise<void> {
    if (this.sessionId !== null) return;
    const result = asRec(
      await this.transport.request('session/new', {
        cwd: this.opts.workDir,
        mcpServers: this.buildMcpServers(),
      }),
    );
    const sessionId = result['sessionId'];
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new KimiUnavailableError('session/new returned no sessionId');
    }
    this.sessionId = sessionId;
    // kimi-code defaults to 'manual' mode, where it does ONE step and PAUSES to await the user.
    // Over our one-shot ACP turn that pause ends the turn early: the orchestrator explores then
    // stops mid-task without the deliverable (observed live: end_turn at ~200 chars). We already
    // auto-approve every permission (D2 bypass, Field B), so the session is effectively full-bypass;
    // set the agent to 'yolo' (autonomous, approves tools + plan changes automatically) so it runs
    // to completion in a single turn. Best-effort: an older kimi-code without 'yolo' stays default
    // (we never fail the run on a mode-set rejection). session/set_mode confirmed on the live wire.
    try {
      await this.transport.request('session/set_mode', { sessionId, modeId: 'yolo' });
    } catch (err) {
      logger.warn(
        { err: (err as Error).message },
        'kimi acp: session/set_mode yolo failed; continuing in default mode',
      );
    }
  }

  async send(
    prompt: string,
    cb?: CliStreamCallbacks,
    abortSignal?: AbortSignal,
  ): Promise<CliAgenticResponse> {
    await this.ensureSession();
    // The CALLER composes the system prompt + task; the driver passes it straight through as
    // the `prompt:[{type:'text', text}]` block (Field B: it is context for kimi, not our harness).
    return this.runTurn(prompt, cb, abortSignal);
  }

  async reply(
    message: string,
    cb?: CliStreamCallbacks,
    abortSignal?: AbortSignal,
  ): Promise<CliAgenticResponse> {
    if (this.sessionId === null) {
      throw new KimiUnavailableError('kimi acp reply() called before a session exists');
    }
    return this.runTurn(message, cb, abortSignal);
  }

  /**
   * The core turn loop. Owns the KI-3 termination contract. Always settles exactly once:
   * RESOLVE on completion/cancelled stopReason or abort; REJECT on a failure stopReason, an
   * `error` notification, a transport error/exit, or the idle/hard backstop.
   */
  private runTurn(
    input: string,
    cb?: CliStreamCallbacks,
    abortSignal?: AbortSignal,
  ): Promise<CliAgenticResponse> {
    const gen = this.generation;
    const acc = createAccumulator(this.sessionId);
    this.status = 'running';
    this.hasStartedTurn = true;
    this.bumpActivity();

    const hardMs = this.opts.timeoutMs ?? DEFAULT_HARD_TIMEOUT_MS;
    // KI-3: ALWAYS arm an idle backstop, even when the caller passes none (the pipeline path
    // passes none). Reset on ANY inbound notification.
    const idleMs = this.opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

    return new Promise<CliAgenticResponse>((resolve, reject) => {
      let settled = false;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let hardTimer: ReturnType<typeof setTimeout> | null = null;
      let detachNotification: (() => void) | null = null;
      let detachTurnError: (() => void) | null = null;

      const clearTimers = (): void => {
        if (idleTimer) clearTimeout(idleTimer);
        if (hardTimer) clearTimeout(hardTimer);
        idleTimer = null;
        hardTimer = null;
      };

      const cleanup = (): void => {
        clearTimers();
        if (detachNotification) detachNotification();
        detachNotification = null;
        if (detachTurnError) detachTurnError();
        detachTurnError = null;
        if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      };

      const finish = (outcome: KimiTurnOutcome): void => {
        if (settled) return;
        settled = true;
        cleanup();
        this.status = outcome === 'cancelled' ? 'cancelled' : 'completed';
        resolve(finalizeResponse(acc, outcome));
      };

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        this.status = 'failed';
        reject(err instanceof KimiUnavailableError ? err : new KimiUnavailableError(err.message));
      };

      const armIdle = (): void => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          // No-progress WEDGE. Best-effort cleanup (notify, NOT request - section 2), then REJECT
          // so the executor's catch FAILS the phase and the pipeline retries (KI-3).
          if (this.sessionId) this.transport.notify('session/cancel', { sessionId: this.sessionId });
          logger.warn(
            { runId: this.key.runId, reason: 'idle-timeout', idleMs },
            'kimi acp turn idle-timeout (no progress)',
          );
          fail(new KimiUnavailableError(`kimi acp turn idle-timeout (no progress for ${idleMs}ms)`));
        }, idleMs);
        if (typeof idleTimer.unref === 'function') idleTimer.unref();
      };

      hardTimer = setTimeout(() => {
        if (this.sessionId) this.transport.notify('session/cancel', { sessionId: this.sessionId });
        logger.warn(
          { runId: this.key.runId, reason: 'hard-timeout', hardMs },
          'kimi acp turn hard-timeout',
        );
        fail(new KimiUnavailableError(`kimi acp turn hard-timeout (${hardMs}ms)`));
      }, hardMs);
      if (typeof hardTimer.unref === 'function') hardTimer.unref();
      armIdle();

      const onError = (err: Error): void => {
        // KI-3: a transport error / process exit during the turn -> REJECT, NEVER hang. Ignore a
        // post-close late error (generation bumped).
        if (gen !== this.generation) return;
        fail(err instanceof KimiUnavailableError ? err : new KimiUnavailableError(err.message));
      };
      // Subscribe to transport errors FOR THIS TURN so a process exit rejects the in-flight turn
      // immediately, even if the session/prompt request never settles (the real transport rejects
      // pending requests on exit, but the turn-level subscription is the authoritative net).
      detachTurnError = this.transport.onError(onError);

      const onAbort = (): void => {
        // An abort is a CALLER cancel, NOT a phase failure: notify (not request) then RESOLVE
        // cancelled (chat's index.ts short-circuit requires the resolved status:'cancelled').
        if (this.sessionId) this.transport.notify('session/cancel', { sessionId: this.sessionId });
        acc.cancelled = true;
        finish('cancelled');
      };

      const onNotification = (n: AcpNotification): void => {
        // Post-close late event: ignore (the generation was bumped in close()).
        if (gen !== this.generation) return;
        this.bumpActivity();
        cb?.onActivity?.();
        // Liveness on ANY inbound notification: re-arm the idle backstop.
        armIdle();

        if (n.method === 'session/update') {
          const update = asRec(n.params)['update'] as AcpSessionUpdate | undefined;
          if (update) {
            translateSessionUpdate(update, acc, {
              callbacks: cb,
              onUnknownUpdate: (u) =>
                logger.debug({ sessionUpdate: u.sessionUpdate }, 'unknown acp update (audited)'),
            });
          }
          return;
        }

        if (n.method === 'error') {
          // MID-TURN TERMINAL FAIL (the Codex KI-3 hardest-won lesson). An ACP `error`
          // notification is the REAL mid-turn error signal; a session/prompt result may NEVER
          // follow it. UNOBSERVED on the wire (S1 + S5 probe), so read field names defensively.
          const params = asRec(n.params);
          if (params['willRetry'] === true) {
            // The agent retries this turn itself -> NOT terminal; the bumpActivity above already
            // gave the retry idle room. Keep waiting for the next terminal signal.
            return;
          }
          acc.failed = true;
          const errObj = asRec(params['error']);
          const code =
            (typeof params['code'] === 'string' || typeof params['code'] === 'number'
              ? String(params['code'])
              : undefined) ??
            (typeof errObj['code'] === 'string' || typeof errObj['code'] === 'number'
              ? String(errObj['code'])
              : undefined) ??
            (typeof errObj['message'] === 'string' ? String(errObj['message']) : undefined) ??
            Object.keys(errObj)[0] ??
            'unknown';
          fail(new KimiUnavailableError(`kimi acp error notification: ${code}`));
          return;
        }
        // Any other top-level notification is audited noise; liveness already counted it.
      };

      detachNotification = this.transport.onNotification(onNotification);

      if (abortSignal) {
        if (abortSignal.aborted) {
          onAbort();
          return;
        }
        abortSignal.addEventListener('abort', onAbort);
      }

      // Send the turn. THIS is the KI-3 resolve/fail point: the `{stopReason}` result is the
      // terminal signal. A completion/cancelled outcome RESOLVES; a failure stopReason REJECTS.
      // The streamed session/update notifications have already populated `acc` before it lands.
      this.transport
        .request('session/prompt', {
          sessionId: this.sessionId,
          prompt: [{ type: 'text', text: input }],
        })
        .then((res) => {
          const stop = (asRec(res)['stopReason'] as string | undefined) ?? undefined;
          const outcome = stopReasonToOutcome(stop);
          if (outcome === 'failed') {
            acc.failed = true;
            fail(new KimiUnavailableError(`kimi acp turn failed: stopReason=${String(stop)}`));
          } else {
            if (outcome === 'cancelled') acc.cancelled = true;
            finish(outcome);
          }
        })
        .catch((err: Error) => {
          // A transport error already captured by onError is the truer cause; prefer it.
          if (this.lastTransportError) onError(this.lastTransportError);
          else fail(new KimiUnavailableError(`session/prompt failed: ${err.message}`));
        });
    });
  }

  /**
   * Reply policy for server-initiated requests. Active for the whole session (subscribed in the
   * constructor). The ONE reply that uses `respond` (these ARE server-initiated requests).
   */
  private replyToServerRequest(id: unknown, method: string, params: Record<string, unknown>): void {
    switch (method) {
      case 'session/request_permission': {
        // kimi-code's native swarm tool (AgentSwarm) spawns sub-agents that HANG under our ACP
        // client (the minimal client does not provide what those sub-agents need); proven live.
        // DENY it at the permission gate so the swarm never starts; kimi then falls back gracefully
        // (ends the turn normally, no hang - proven live). This handler is shared by the WHOLE
        // session, so the deny applies to EVERY kimi-acp run: chat orchestrator, pipeline phase,
        // and agent-scoped. Every OTHER tool is auto-approved (D2 bypass, Field B).
        const toolCall = asRec(params['toolCall']);
        const title = typeof toolCall['title'] === 'string' ? toolCall['title'] : '';
        if (isDeniedKimiNativeTool(title)) {
          const options = Array.isArray(params['options'])
            ? (params['options'] as Array<Record<string, unknown>>)
            : [];
          const reject = options.find((o) =>
            /reject|deny/i.test(String(o['kind'] ?? o['optionId'] ?? '')),
          );
          if (reject && typeof reject['optionId'] === 'string') {
            this.transport.respond(id, { outcome: { outcome: 'selected', optionId: reject['optionId'] } });
          } else {
            // No explicit reject option: the ACP 'cancelled' outcome denies the call.
            this.transport.respond(id, { outcome: { outcome: 'cancelled' } });
          }
          logger.info({ title }, 'kimi acp: denied native swarm tool (unsupported over ACP); kimi falls back');
          return;
        }
        // D2 bypass (Field B): always approve so later tool calls need no round-trip.
        this.transport.respond(id, { outcome: { outcome: 'selected', optionId: 'approve_always' } });
        return;
      }
      case 'fs/read_text_file':
      case 'fs/write_text_file':
        // Not expected under D3 minimal caps; reply minimal + warn (defensive, never dead-turn).
        logger.warn({ method }, 'unexpected acp fs server request under minimal caps; replied empty');
        this.transport.respond(id, {});
        return;
      default:
        if (method.startsWith('terminal/')) {
          logger.warn({ method }, 'unexpected acp terminal server request under minimal caps; replied empty');
          this.transport.respond(id, {});
          return;
        }
        logger.warn({ method }, 'unhandled acp server request; replied empty');
        this.transport.respond(id, {});
        return;
    }
  }

  async interrupt(_reason?: string): Promise<void> {
    if (this.sessionId && this.status === 'running') {
      // NOTIFICATION, not request (section 2: session/cancel-as-request returns -32601). It only
      // SENDS the cancel; the in-flight send() is settled by runTurn's onAbort / the natural
      // {stopReason:'cancelled'} result under the `settled` guard. Mark cancelled for reap-safety.
      this.transport.notify('session/cancel', { sessionId: this.sessionId });
      this.status = 'cancelled';
    }
  }

  /** ASYNC close (the contract's P1 close). Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // Bump generation so any late session/update after close fires no callback.
    this.generation += 1;
    if (this.status === 'running') {
      await this.interrupt('close');
    }
    this.transport.kill('scope-close');
    const exited = await this.transport.waitClosed(2000);
    this.detachError();
    this.detachServerRequest();
    this.registry.remove(this.key);
    if (!exited) {
      await this.forceKillFallback('process-did-not-exit');
    }
    this.status = 'closed';
  }

  /**
   * Force-kill fallback. Kimi has ONE process per handle (unlike Codex's shared app-server), so
   * the sibling guard is kept for API parity but is always safe to kill here.
   */
  async forceKillFallback(reason: string): Promise<void> {
    this.transport.kill(`force-kill:${reason}`);
    await this.transport.waitClosed(2000);
  }
}

/**
 * The Kimi ACP runtime. One per process (use `getKimiAcpDriver()`), so the KI-2 cap + idle
 * reaper are shared across chat + pipeline + one-shot. Implements `CliAgenticRuntime`.
 */
export class KimiAcpDriver implements CliAgenticRuntime {
  private readonly registry = new KimiAcpLifecycleRegistry();
  private idleReaperTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly transportFactory: AcpTransportFactory = defaultAcpTransportFactory,
  ) {}

  /**
   * CONTRACT-MANDATED (the `implements CliAgenticRuntime` clause requires it), NOT an orphan: it
   * is structurally referenced by the interface, not a runtime caller. The Kimi availability path
   * calls `isKimiAvailable()` DIRECTLY (provider-availability checkKimiSdk + the executor); this
   * SPEC does NOT re-route them through the driver. S10's dead-code pass must KEEP this method
   * (removing it breaks the `implements` conformance); it is contract-required-kept, not junk.
   */
  async isAvailable(): Promise<{
    installed: boolean;
    authenticated: boolean;
    authMode: 'subscription' | 'none';
    version?: string;
    error?: string;
  }> {
    try {
      const a = await isKimiAvailable();
      return {
        installed: a.installed,
        authenticated: a.authenticated,
        authMode: a.authMode,
        version: a.version ?? undefined,
      };
    } catch (err) {
      return {
        installed: false,
        authenticated: false,
        authMode: 'none',
        error: (err as Error).message,
      };
    }
  }

  /**
   * Spawn + handshake + register a run. KI-2 reaping runs BEFORE register so the new live handle
   * counts against an already-trimmed registry (SPEC section 3.3 steps 1-8). Returns the concrete
   * `KimiAcpRunHandle` (which satisfies `CliRunHandle`).
   */
  async createRun(opts: KimiAcpRunOptions): Promise<CliRunHandle> {
    // 1. abort-before-start guard.
    if (opts.abortSignal?.aborted) {
      throw new KimiUnavailableError('kimi acp run aborted before start');
    }
    // 2. resolve the binary.
    const binary = await resolveKimiBinary();
    if (!binary) {
      throw new KimiUnavailableError('kimi binary not found');
    }
    // 3. spawn the transport.
    const transport = await this.transportFactory({
      binary,
      cwd: opts.workDir,
      env: opts.env,
    });
    // 4. build the lifecycle scope key (generate a runId if the caller passes none).
    const key = buildKimiAcpRunKey(opts);
    // 5. construct the handle.
    const handle = new KimiAcpRunHandle(
      transport,
      opts,
      opts.profile ?? 'one-shot',
      key,
      this.registry,
    );
    // 6. handshake.
    await handle.handshake();
    // 7. KI-2 BEFORE register: reap same-scope leaks then trim under the cap.
    this.reapHandles(this.registry.reapSameScope(key), 'reap-on-register-same-scope');
    this.reapHandles(this.registry.reapForCap(), 'cap');
    // 8. register + ensure the idle reaper is running.
    this.registry.register(key, handle);
    this.ensureIdleReaper();
    return handle;
  }

  /** Fire-and-forget close of reaped handles (never block createRun on teardown). */
  private reapHandles(
    handles: ReadonlyArray<{ close(): Promise<void> }>,
    reason: string,
  ): void {
    for (const handle of handles) {
      logger.warn({ reason }, 'KI-2: reaping kimi acp handle');
      void handle.close().catch(() => {
        /* fire-and-forget */
      });
    }
  }

  /** One unref'd idle-reaper interval, started lazily on first createRun. */
  private ensureIdleReaper(): void {
    if (this.idleReaperTimer) return;
    this.idleReaperTimer = setInterval(() => {
      this.reapHandles(this.registry.reapIdle(), 'idle-reaper');
    }, KIMI_ACP_IDLE_SWEEP_MS);
    if (typeof this.idleReaperTimer.unref === 'function') this.idleReaperTimer.unref();
  }

  /** Clear the idle reaper and close every live handle. */
  async shutdown(): Promise<void> {
    if (this.idleReaperTimer) {
      clearInterval(this.idleReaperTimer);
      this.idleReaperTimer = null;
    }
    for (const h of this.registry.matching({})) {
      await h.close();
    }
    this.registry.clear();
    // Defense in depth + test-path parity (SPEC-BRIDGE section 3.3): reap any MCP bridge left
    // registered by a caller whose normal teardown did not run. The LIVE backstop is the app
    // `before-quit` hook (shutdown() is test-only); this additive call makes the test-driven path
    // also reap bridges. Best-effort, never throws.
    await getKimiBridgeRegistry().stopAll();
  }
}

// ---- module singleton (mirror createOfficialAppServerDriver + a memoized singleton) ----

let cachedDriver: KimiAcpDriver | null = null;

/**
 * The lazily-constructed module singleton. All three call sites (executor / chat / one-shot)
 * use the SAME singleton so the KI-2 cap is shared across surfaces (SPEC section 6.4).
 */
export function getKimiAcpDriver(): KimiAcpDriver {
  if (!cachedDriver) {
    cachedDriver = new KimiAcpDriver();
  }
  return cachedDriver;
}
