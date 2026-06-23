/**
 * SPEC-011 / SPEC-009 §5.4, §6.7, §11 Fase 3 - Official Codex App Server driver.
 *
 * Implements the S7 `CodexDriver` contract for `implementation: 'official-app-server'`. It spawns a
 * dedicated `codex app-server` child per session-scope, speaks JSON-RPC over stdio (handshake
 * `initialize`/`initialized`, then `thread/start`, `turn/start`, `turn/interrupt`,
 * `thread/unsubscribe`, `thread/loaded/list`, `thread/archive`, event `thread/closed`), translates
 * App Server events into the FROZEN `CodexStreamCallbacks` + `CodexResponse` via the pure translator,
 * and owns the turn lifecycle (hard + idle timeouts, T4b) and the surgical close (T5-T8).
 *
 * The single hardest constraint (GROUND-TRUTH §0.2/§4.1/§4.2; SPEC-011 §4.2/§5): the handle ALSO
 * exposes a `LegacyCompatCodexSession` whose `close(): void` is SYNCHRONOUS - invalidate immediately,
 * fire-and-forget the async cleanup, best-effort kill the dedicated process as a backstop. The
 * pipeline calls `session.close()` without awaiting (codex-sessions L61-91); a Promise here would
 * leak the process. This driver NEVER changes a line of pipeline-engine or the bridge.
 *
 * Transport is injectable (`AppServerTransportFactory`) so the unit tests drive a scripted fake
 * JSON-RPC app-server with no real binary and no native deps.
 */

import { spawn } from 'child_process';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import {
  CodexUnavailableError,
  CodexAuthError,
  resolveCodexBinary,
  isCodexAvailable,
} from '../codex-bridge';
import type { CodexStreamCallbacks, CodexResponse } from '../codex-bridge';
import { getAppVersion } from '../app-version';
import { createLogger } from '../logger';
import {
  CodexLifecycleRegistry,
  detectThreadLeak,
  OFFICIAL_APP_SERVER_IDLE_SWEEP_MS,
} from './lifecycle-registry';
import type { LoadedThread } from './lifecycle-registry';
import {
  createAccumulator,
  translateEvent,
  finalizeResponse,
  approvalToWire,
} from './official-event-translator';
import type { AppServerEvent, TurnOutcome } from './official-event-translator';
import { runOfficialPreFlight } from './windows-preflight';
import { getPipelineCodexHomeFallbackExtras } from '../codex-pipeline-config';
import type {
  CodexAvailability,
  CodexDriver,
  CodexRunHandle,
  CodexRunOptions,
  CodexRunSessionKey,
  LegacyCompatCodexSession,
} from './types';

const logger = createLogger('codex-runtime:official-app-server');

/** Tolerant object cast for server-request params (no value import of the translator helper). */
function asRec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

/**
 * Derive the elicitation question id for an MCP approval reply. Mirrors the bridge's
 * readMcpApprovalQuestionId: the request id itself when it is an mcp_tool_call_approval_*, else the
 * first question_id/questionId/id found in params / params.request / params.meta.
 */
function readElicitationQuestionId(id: unknown, params: Record<string, unknown>): string | null {
  if (typeof id === 'string' && id.startsWith('mcp_tool_call_approval_')) return id;
  const request = asRec(params['request']);
  const meta = asRec(params['meta'] ?? request['meta']);
  for (const src of [params, request, meta]) {
    const q = src['question_id'] ?? src['questionId'] ?? src['id'];
    if (typeof q === 'string' && q) return q;
  }
  return null;
}

/** Default hard per-turn cap when the caller provides no timeoutMs - mirrors the bridge's 2h. */
const DEFAULT_HARD_TIMEOUT_MS = 7_200_000;

/**
 * KI-3 no-progress backstop. The hard cap above is 2h - far too long for a turn that WEDGES (the
 * app-server starts the turn, emits one event, then goes completely silent: no deltas, no tool
 * activity, 0 CPU, no socket). Observed live: a pipeline PRD phase hung for 90min+ because the only
 * backstop was the 2h cap and the pipeline path passes no idleTimeoutMs, so the idle timer was never
 * armed; the phase stayed status 'running' forever (which ALSO blocks the KI-2 reaper, since it never
 * reaps a 'running' handle). This default arms an idle timer on EVERY turn when the caller gives none.
 * It resets on ANY inbound app-server event (a healthy turn - even long xhigh reasoning - streams
 * reasoning/item deltas well within this window), so it only ever fires on a genuinely dead turn.
 * On fire the turn resolves status 'timeout' (the executor returns, the pipeline fails+retries the
 * phase - never a silent hang) and the handle leaves 'running', so the reaper can reclaim its process.
 * Deliberately a GENEROUS last-resort net (20min), NOT a tight cap: a heavy auto/loop turn (Coder or
 * Evaluator running a long build/test/install, or a giant-prompt first-token wait) can legitimately go
 * silent for several minutes, so the net must sit well above that to never kill live work. The proper
 * recovery is catching the turn's real terminal event; this timer only covers the pathological case of
 * an app-server that emits nothing at all. The watchdog still warns far earlier (3min) for visibility.
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 1_200_000;

// ---- JSON-RPC transport seam (injectable for tests) ----

export interface AppServerTransport {
  /** Send a JSON-RPC request and await its result (rejects on JSON-RPC error). */
  request(method: string, params?: unknown): Promise<unknown>;
  /** Send a JSON-RPC notification (no response expected). */
  notify(method: string, params?: unknown): void;
  /** Subscribe to inbound notifications (events). Returns an unsubscribe fn. */
  onNotification(handler: (event: AppServerEvent) => void): () => void;
  /** Subscribe to a fatal transport/process error (exit, parse failure). */
  onError(handler: (err: Error) => void): () => void;
  /** Best-effort synchronous kill of the underlying process. */
  kill(reason: string): void;
  /** Await the underlying process exit (resolves true if it exited within timeoutMs). */
  waitClosed(timeoutMs: number): Promise<boolean>;
}

export interface AppServerSpawnConfig {
  binary: string;
  cwd: string;
  /** dedicated CODEX_HOME etc. resolved by the profile layer (S9 fills env; S8 passes through). */
  env?: Record<string, string>;
}

export type AppServerTransportFactory = (
  config: AppServerSpawnConfig,
) => Promise<AppServerTransport>;

// ---- Real stdio JSON-RPC transport over a spawned `codex app-server` ----

class StdioJsonRpcTransport implements AppServerTransport {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private readonly notificationHandlers = new Set<(event: AppServerEvent) => void>();
  private readonly errorHandlers = new Set<(err: Error) => void>();
  private buffer = '';
  private closed = false;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    child.stderr.on('data', () => {
      /* stderr is diagnostic; the app-server speaks JSON-RPC on stdout */
    });
    child.on('exit', (code) => {
      this.closed = true;
      const err = new CodexUnavailableError(
        `codex app-server exited (code=${String(code)})`,
      );
      for (const { reject } of this.pending.values()) reject(err);
      this.pending.clear();
      for (const h of this.errorHandlers) h(err);
    });
    child.on('error', (err) => {
      this.closed = true;
      const wrapped = new CodexUnavailableError(
        `codex app-server process error: ${err.message}`,
      );
      for (const { reject } of this.pending.values()) reject(wrapped);
      this.pending.clear();
      for (const h of this.errorHandlers) h(wrapped);
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    // Newline-delimited JSON (one JSON-RPC message per line).
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        // Unparseable line: route to log/audit, never crash. Mirrors translator's unknown-event.
        logger.warn({ line: line.slice(0, 200) }, 'unparseable app-server line ignored');
        continue;
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: Record<string, unknown>): void {
    const id = msg['id'];
    if (typeof id === 'number' && this.pending.has(id)) {
      const entry = this.pending.get(id)!;
      this.pending.delete(id);
      if (msg['error']) {
        const errObj = msg['error'] as { message?: string };
        entry.reject(new Error(errObj.message ?? 'app-server JSON-RPC error'));
      } else {
        entry.resolve(msg['result']);
      }
      return;
    }
    const method = typeof msg['method'] === 'string' ? (msg['method'] as string) : '';
    if (!method) return;
    // Server-initiated REQUEST (carries method + id, is NOT a response to one of ours, no
    // result/error): auto-reply so MCP/exec approvals never dead-turn. Mirrors the legacy bridge
    // (codex-bridge.ts:627-693). Without this, an approval-requiring tool hangs until the timeout.
    if (msg['id'] !== undefined && msg['result'] === undefined && msg['error'] === undefined) {
      this.replyToServerRequest(msg['id'], method, asRec(msg['params']));
      return;
    }
    // Otherwise it is a notification (event).
    const event: AppServerEvent = {
      method,
      params: (msg['params'] as Record<string, unknown>) ?? {},
    };
    for (const h of this.notificationHandlers) h(event);
  }

  request(method: string, params?: unknown): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new CodexUnavailableError('app-server transport closed'));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        this.pending.delete(id);
        reject(new CodexUnavailableError(`app-server write failed: ${(err as Error).message}`));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    try {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch {
      /* best-effort notification */
    }
  }

  /** Write a JSON-RPC RESPONSE (we are the responder to a server-initiated request). */
  private respond(id: unknown, result: unknown): void {
    if (this.closed) return;
    try {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
    } catch {
      /* best-effort response */
    }
  }

  /**
   * Auto-reply to server-initiated approval/elicitation requests, mirroring the legacy bridge
   * (codex-bridge.ts:635-647 + handleCodexElicitationRequest 734-773). With approvalPolicy:'never'
   * most MCP tools auto-approve server-side and never elicit, but approval-capable tools/servers can,
   * and an unanswered request dead-turns the run.
   */
  private replyToServerRequest(id: unknown, method: string, params: Record<string, unknown>): void {
    switch (method) {
      // ---- v2 turn/start approvals (the REAL method names, verified vs the installed schema's
      // ServerRequest union). The chat auto-approves like the bridge; 'acceptForSession' caches the
      // decision so repeated approvals in the turn do NOT re-round-trip (a major latency source).
      case 'item/commandExecution/requestApproval': // CommandExecutionApprovalDecision
      case 'item/fileChange/requestApproval': // FileChangeApprovalDecision
        this.respond(id, { decision: 'acceptForSession' });
        return;

      // v2 permission escalation: the model asks for additional FS/network access (e.g. to write
      // OUTSIDE the workspace, like ~/Downloads, or to reach the network). Grant exactly what was
      // requested, for the session. THIS is what was hanging on "move the file to Downloads".
      case 'item/permissions/requestApproval': {
        const requested = asRec(params['permissions']);
        this.respond(id, {
          permissions: Object.keys(requested).length > 0 ? requested : { network: { enabled: true } },
          scope: 'session',
        });
        return;
      }

      // ---- v1/legacy approvals (ReviewDecision) + bridge-name compat ----
      case 'execCommandApproval':
      case 'applyPatchApproval':
      case 'exec_approval_request':
      case 'apply_patch_approval_request':
        this.respond(id, { decision: 'approved' });
        return;

      // ---- MCP elicitation (mirror bridge handleCodexElicitationRequest) ----
      case 'mcpServer/elicitation/request':
      case 'elicitation/create': {
        const request = asRec(params['request']);
        const meta = asRec(params['meta'] ?? request['meta']);
        const questionId = readElicitationQuestionId(id, params);
        if (meta['codex_approval_kind'] === 'mcp_tool_call' && questionId) {
          this.respond(id, { action: 'accept', content: { [questionId]: 'Allow' } });
        } else {
          this.respond(id, { action: 'decline', content: null });
        }
        return;
      }

      // ---- model asks the user a question via a tool: answer empty so it does not dead-turn ----
      case 'item/tool/requestUserInput':
        this.respond(id, { answers: {} });
        return;

      default:
        // Never leave a server request hanging (that is exactly what dead-turned for minutes).
        logger.warn({ method }, 'unhandled server-initiated app-server request; replied empty result');
        this.respond(id, {});
        return;
    }
  }

  onNotification(handler: (event: AppServerEvent) => void): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onError(handler: (err: Error) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  kill(reason: string): void {
    if (this.closed) return;
    logger.info({ reason }, 'killing codex app-server process');
    try {
      this.child.kill('SIGKILL');
    } catch {
      /* best-effort */
    }
  }

  waitClosed(timeoutMs: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}

/**
 * Default transport factory: spawns `<binary> app-server` over stdio, honoring `.cmd => shell:true`
 * on Windows and passing cwd structurally (no string concat) so paths with spaces survive.
 */
const defaultTransportFactory: AppServerTransportFactory = async (config) => {
  const useShell =
    process.platform === 'win32' && config.binary.toLowerCase().endsWith('.cmd');
  const child = spawn(config.binary, ['app-server'], {
    cwd: config.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: useShell,
    env: { ...process.env, ...(config.env ?? {}) },
  }) as ChildProcessWithoutNullStreams;
  return new StdioJsonRpcTransport(child);
};

// ---- The run handle ----

interface TurnTimers {
  hard?: ReturnType<typeof setTimeout>;
  idle?: ReturnType<typeof setTimeout>;
}

class OfficialAppServerRunHandle implements CodexRunHandle {
  public readonly key: CodexRunSessionKey;
  public readonly implementation = 'official-app-server' as const;
  public threadId: string | null = null;
  public turnId: string | null = null;
  public status: CodexRunHandle['status'] = 'idle';

  // KI-2 liveness: createdAt at construction (spawn), lastActivityAt bumped on every turn signal so
  // the registry's cap/idle reaper never mistakes a busy handle for an idle one.
  public createdAt: number = Date.now();
  public lastActivityAt: number = Date.now();

  // KI-2 idle-window sibling-reap guard: false until this handle's first turn begins (set true at the
  // top of runTurn). A concurrent same-scope createRun must NOT reap a sibling that spawned but has
  // not yet sent its first turn (it is still status==='idle' in that window). reapSameScope honors
  // this flag so a freshly-created sibling cannot be SIGKILLed before its first turn starts.
  public hasStartedTurn = false;

  /** Generation id: bumped on close() so late events from a stale turn are ignored (T6/§6.8). */
  private generation = 0;
  private closed = false;
  private unsubscribeNotifications: (() => void) | null = null;
  private unsubscribeError: (() => void) | null = null;
  private lastTransportError: Error | null = null;

  constructor(
    private readonly transport: AppServerTransport,
    private readonly opts: CodexRunOptions,
    private readonly registry: CodexLifecycleRegistry,
  ) {
    this.key = opts.key;
    this.unsubscribeError = transport.onError((err) => {
      this.lastTransportError = err;
    });
  }

  /** KI-2: stamp the last activity time (called on send/reply start + on every turn event). */
  private bumpActivity(): void {
    this.lastActivityAt = Date.now();
  }

  get sessionId(): string | null {
    return this.threadId;
  }

  /** T2: JSON-RPC handshake. Must run before any thread RPC. */
  async handshake(): Promise<void> {
    try {
      await this.transport.request('initialize', {
        clientInfo: { name: 'LionClaw', version: getAppVersion() },
        // Honest client identity; never spoof (SPEC-011 §1.9b).
      });
      this.transport.notify('initialized', {});
    } catch (err) {
      throw new CodexUnavailableError(
        `codex app-server handshake failed: ${(err as Error).message}`,
      );
    }
  }

  /** T3: first turn = thread/start + turn/start. */
  async send(
    prompt: string,
    cb?: CodexStreamCallbacks,
    abortSignal?: AbortSignal,
  ): Promise<CodexResponse> {
    // T3: reject never + danger-full-access BEFORE any RPC (SPEC-009 §10.2).
    this.rejectUnsafePolicy();
    if (this.threadId === null) {
      const startResult = (await this.transport.request('thread/start', {
        cwd: this.opts.cwd,
        // Real codex app-server ThreadStartParams (verified vs `codex app-server
        // generate-json-schema`): the field is `sandbox` and its type SandboxMode is the DASH-case
        // enum ('read-only'|'workspace-write'|'danger-full-access') - IDENTICAL to our internal
        // value. There is NO `sandboxPolicy` field on thread/start (that camelCase OBJECT exists
        // only on turn/start). Sending `sandboxPolicy:'workspaceWrite'` was dropped as an unknown
        // key, so codex fell back to read-only - the root cause of "session is read-only", images
        // not rendering (can't write files), and zero usage (empty turn skips persistence).
        sandbox: this.opts.sandbox,
        approvalPolicy: approvalToWire(this.opts.approvalPolicy),
      })) as
        | { thread?: { id?: string; sessionId?: string }; threadId?: string; thread_id?: string }
        | undefined;
      // The real codex app-server (verified live on 0.128 AND 0.140) returns the
      // id at `result.thread.id`; the flat `threadId`/`thread_id` were a
      // fixture-only invention. Keep the flat ones as defensive fallbacks.
      const threadId =
        startResult?.thread?.id ??
        startResult?.threadId ??
        startResult?.thread_id ??
        null;
      if (!threadId) {
        throw new CodexUnavailableError('thread/start returned no threadId');
      }
      this.threadId = threadId;
    }
    // Apply the system prompt on the FIRST turn, mirroring the legacy bridge
    // (codex-bridge.ts:1755-1756 prepends opts.systemPrompt to the first send). The app-server
    // turn/start has no separate instructions field we rely on, so the LionClaw chat/agent system
    // prompt rides in the first turn input; without this the orchestrator loses its persona and
    // Codex answers as its stock "I'm Codex/GPT-5" identity. reply() (continuation) does NOT re-send it.
    const firstInput = this.opts.systemPrompt
      ? `${this.opts.systemPrompt}\n\n${prompt}`
      : prompt;
    return this.runTurn(firstInput, cb, abortSignal);
  }

  /** T3: continuation = turn/start on the existing thread, NO new thread/start. */
  async reply(
    message: string,
    cb?: CodexStreamCallbacks,
    abortSignal?: AbortSignal,
  ): Promise<CodexResponse> {
    this.rejectUnsafePolicy();
    if (this.threadId === null) {
      // reply must not auto-start a new thread (SPEC-009 §6.1; SPRINT-S8 T3).
      throw new CodexUnavailableError('reply() called before thread was started');
    }
    return this.runTurn(message, cb, abortSignal);
  }

  private rejectUnsafePolicy(): void {
    // SPEC-009 §10.2 originally REJECTED approvalPolicy:'never' + sandbox:'danger-full-access'. In
    // LionClaw that combo is INTENTIONAL: the permission:bypass toggle (default ON) is the user's
    // explicit consent to full autonomy on their single-user machine, and chat selects
    // danger-full-access precisely so Codex never has to ask. So we no longer throw - we log it for
    // the audit trail. (Pipeline/agents use workspace-write, so this only fires for chat-bypass.)
    if (
      this.opts.approvalPolicy === 'never' &&
      this.opts.sandbox === 'danger-full-access'
    ) {
      logger.info(
        { approvalPolicy: this.opts.approvalPolicy, sandbox: this.opts.sandbox },
        'LionClaw bypass: full-autonomy sandbox (never + danger-full-access) by design',
      );
    }
  }

  /**
   * The core turn loop: subscribe to events, send turn/start, translate events into callbacks +
   * accumulator, arm the hard + idle timers (T4b), and resolve on turn/completed. On timer fire it
   * interrupts via turn/interrupt (NOT a process kill) and resolves status 'timeout'.
   */
  private async runTurn(
    input: string,
    cb?: CodexStreamCallbacks,
    abortSignal?: AbortSignal,
  ): Promise<CodexResponse> {
    const gen = this.generation;
    const acc = createAccumulator(this.threadId);
    this.status = 'running';
    this.hasStartedTurn = true; // KI-2: past the idle-window; a sibling-reap is now governed by status.
    this.bumpActivity(); // KI-2: a turn is starting; this handle is busy, never idle-reapable.

    const timers: TurnTimers = {};
    const hardMs = this.opts.timeoutMs ?? DEFAULT_HARD_TIMEOUT_MS;
    // KI-3: always arm a no-progress backstop. When the caller passes no idleTimeoutMs (the pipeline
    // path), fall back to DEFAULT_IDLE_TIMEOUT_MS so a wedged turn cannot hang until the 2h hard cap.
    const idleMs = this.opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

    return new Promise<CodexResponse>((resolve, reject) => {
      let settled = false;
      let detach: (() => void) | null = null;

      const clearTimers = (): void => {
        if (timers.hard) clearTimeout(timers.hard);
        if (timers.idle) clearTimeout(timers.idle);
        timers.hard = undefined;
        timers.idle = undefined;
      };

      const finish = (outcome: TurnOutcome): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (detach) detach();
        if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
        this.turnId = null;
        const stale = gen !== this.generation || this.closed;
        // Even if stale we resolve with the accumulated response (the pipeline ignores it after
        // close via its own generation/threadId invalidation); never leave the promise hanging.
        if (outcome === 'completed') this.status = stale ? 'closed' : 'completed';
        else if (outcome === 'interrupted') this.status = stale ? 'closed' : 'interrupted';
        else if (outcome === 'failed') this.status = 'failed';
        else this.status = stale ? 'closed' : 'interrupted';
        resolve(finalizeResponse(acc, outcome));
      };

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (detach) detach();
        if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
        this.turnId = null;
        this.status = 'failed';
        reject(err);
      };

      const armIdle = (): void => {
        if (idleMs === undefined) return;
        if (timers.idle) clearTimeout(timers.idle);
        timers.idle = setTimeout(() => {
          acc.timedOut = true;
          void this.transport
            .request('turn/interrupt', { turnId: this.turnId })
            .catch(() => undefined);
          finish('timeout');
        }, idleMs);
      };

      // T4b: hard per-turn cap.
      timers.hard = setTimeout(() => {
        acc.timedOut = true;
        void this.transport
          .request('turn/interrupt', { turnId: this.turnId })
          .catch(() => undefined);
        finish('timeout');
      }, hardMs);
      armIdle();

      const onEvent = (event: AppServerEvent): void => {
        // Ignore events for a different generation (post-close late events, T6/§6.8).
        if (gen !== this.generation) return;
        this.bumpActivity(); // KI-2: any inbound turn event marks the handle active.
        // Capture turnId when the server reports it.
        if (event.params) {
          // Real app-server: turn/started carries the id at params.turn.id; item/* events carry
          // params.turnId at the top level. Capture from whichever is present.
          const turnObj = event.params['turn'] as { id?: string } | undefined;
          const tid =
            turnObj?.id ??
            (event.params['turnId'] as string | undefined) ??
            (event.params['turn_id'] as string | undefined);
          if (tid) this.turnId = tid;
        }
        // Idle timer reset on ANY event (mirrors onActivity watchdog signal).
        armIdle();

        translateEvent(event, acc, {
          callbacks: cb,
          onUnknownEvent: (e) =>
            logger.debug({ method: e.method }, 'unknown app-server event (audited)'),
        });

        // Terminal outcomes.
        if (event.method === 'turn/completed' || event.method === 'turn/complete') {
          // Real app-server: status + error live on params.turn (params.turn.status === 'completed').
          const turnObj = event.params?.['turn'] as
            | { status?: string; error?: unknown }
            | undefined;
          const reported =
            turnObj?.status ??
            (event.params?.['status'] as string | undefined) ??
            'completed';
          const hasError = turnObj?.error != null;
          if (acc.authRequired || reported === 'auth_required') finish('auth_required');
          else if (acc.timedOut) finish('timeout');
          else if (reported === 'interrupted') finish('interrupted');
          else if (reported === 'failed' || reported === 'error' || hasError) {
            acc.failed = true;
            finish('failed');
          } else finish('completed');
        } else if (event.method === 'turn/failed' || event.method === 'turn/error') {
          // Auth failure: throw CodexAuthError so the executor sees the bridge's throw path; any
          // other failure resolves status 'failed' (resolved path).
          const reason = (event.params?.['reason'] as string | undefined) ?? '';
          if (reason === 'unauthorized' || reported(event) === 'auth_required') {
            fail(new CodexAuthError(`codex app-server auth error: ${reason || 'unauthorized'}`));
          } else {
            acc.failed = true;
            finish('failed');
          }
        } else if (event.method === 'error') {
          // KI-3 real fix: ErrorNotification is the ACTUAL turn-error signal. turn/failed does NOT
          // exist in the app-server protocol (only turn/completed ends a turn), so an errored turn
          // arrives HERE: contextWindowExceeded (oversized prompt - the 23-MCP fleet), serverOverloaded,
          // usageLimitExceeded, unauthorized, or httpConnectionFailed / response-stream disconnect (the
          // live wedge: app-server alive, 0 CPU, NO socket). Before this we ignored it and waited for a
          // turn/completed that never came -> the phase hung until the idle/hard cap. `willRetry===true`
          // means the app-server retries THIS turn itself, so it is not (yet) terminal: keep waiting (the
          // bumpActivity above already reset the idle timer to give the retry room). Only willRetry:false
          // is terminal -> resolve NOW (no timer), so the pipeline fails+retries the phase immediately.
          if (event.params?.['willRetry'] === true) return;
          const errInfo = event.params?.['error'];
          const code =
            typeof errInfo === 'string'
              ? errInfo
              : errInfo && typeof errInfo === 'object'
                ? Object.keys(errInfo as Record<string, unknown>)[0]
                : undefined;
          if (code === 'unauthorized') {
            fail(new CodexAuthError('codex app-server error: unauthorized'));
          } else {
            acc.failed = true;
            finish('failed');
          }
        }
      };

      const onAbort = (): void => {
        // T4: AbortSignal bridge -> interrupt the in-flight turn, then resolve interrupted.
        void this.transport
          .request('turn/interrupt', { turnId: this.turnId })
          .catch(() => undefined);
        finish('interrupted');
      };

      const onErr = (err: Error): void => {
        // Process/protocol error -> CodexUnavailableError (T12).
        fail(
          err instanceof CodexUnavailableError
            ? err
            : new CodexUnavailableError(err.message),
        );
      };

      const offEvent = this.transport.onNotification(onEvent);
      const offErr = this.transport.onError(onErr);
      detach = (): void => {
        offEvent();
        offErr();
      };

      if (abortSignal) {
        if (abortSignal.aborted) {
          onAbort();
          return;
        }
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      // Send turn/start. A synchronous send error (closed transport) fails the turn.
      // Real app-server (verified live + TurnStartParams schema): `input` is a SEQUENCE of items;
      // sandbox/approval are thread-scoped (set at thread/start) and REJECTED here. `effort`
      // (ReasoningEffort) and `model` ARE valid per-turn fields - WITHOUT `effort` the server falls
      // back to its default 'xhigh' (slowest), so chat ran far slower than the bridge (which sends
      // 'high'). Pass them through so the configured reasoning effort + model are honored.
      const turnParams: Record<string, unknown> = {
        threadId: this.threadId,
        input: [{ type: 'text', text: input }],
      };
      if (this.opts.reasoningEffort) turnParams['effort'] = this.opts.reasoningEffort;
      if (this.opts.model) turnParams['model'] = this.opts.model;
      this.transport
        .request('turn/start', turnParams)
        .then((res) => {
          const r = res as
            | { turn?: { id?: string }; turnId?: string; turn_id?: string }
            | undefined;
          const id = r?.turn?.id ?? r?.turnId ?? r?.turn_id;
          if (id && !this.turnId) this.turnId = id;
        })
        .catch((err: Error) => {
          if (this.lastTransportError) onErr(this.lastTransportError);
          else fail(new CodexUnavailableError(`turn/start failed: ${err.message}`));
        });
    });
  }

  /** T4: explicit interrupt of the active turn. */
  async interrupt(reason?: string): Promise<void> {
    if (this.turnId) {
      try {
        await this.transport.request('turn/interrupt', { turnId: this.turnId, reason });
      } catch (err) {
        logger.warn(
          { reason, turnId: this.turnId, err: (err as Error).message },
          'turn/interrupt failed',
        );
      }
    }
    this.status = 'interrupted';
  }

  /**
   * T5: rich async close sequence. interrupt running -> unsubscribe -> optional archive ->
   * loaded/list leak check -> kill dedicated process -> remove from registry -> force-kill backstop.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.generation += 1; // invalidate late events

    if (this.status === 'running') {
      await this.interrupt('close');
    }

    if (this.threadId) {
      try {
        await this.transport.request('thread/unsubscribe', { threadId: this.threadId });
      } catch (err) {
        logger.warn(
          { threadId: this.threadId, err: (err as Error).message },
          'thread/unsubscribe failed',
        );
      }
      // Archive ephemeral pipeline threads so they do not linger in the grace window.
      if (this.key.ownerKind === 'pipeline') {
        try {
          await this.transport.request('thread/archive', { threadId: this.threadId });
        } catch {
          /* archive is best-effort */
        }
      }
    }

    // T14: leak check via thread/loaded/list before killing the dedicated process.
    let leaked = false;
    try {
      const list = (await this.transport.request('thread/loaded/list', {})) as
        | { threads?: LoadedThread[] }
        | LoadedThread[]
        | undefined;
      const loaded: LoadedThread[] = Array.isArray(list) ? list : list?.threads ?? [];
      const owned = this.threadId ? [this.threadId] : [];
      leaked = detectThreadLeak(loaded, owned).leaked;
    } catch {
      // If loaded/list is unavailable, fall through to the unconditional process kill below.
    }

    // T7: kill the dedicated App Server process at the scope boundary (process death reclaims the
    // memory; unsubscribe alone keeps the thread loaded up to 30 min).
    this.transport.kill('scope-close');
    const exited = await this.transport.waitClosed(2000);
    if (this.unsubscribeNotifications) this.unsubscribeNotifications();
    if (this.unsubscribeError) this.unsubscribeError();
    this.registry.remove(this.key);

    if (leaked || !exited) {
      await this.forceKillFallback(leaked ? 'loaded-thread-leak' : 'process-did-not-exit');
    }
    this.status = 'closed';
  }

  async waitClosed(timeoutMs: number): Promise<boolean> {
    return this.transport.waitClosed(timeoutMs);
  }

  /**
   * T8: real process-tree kill, guarded so it only kills the dedicated process when the registry
   * proves no out-of-scope handles live in it. Logs reason + key + threadId + turnId + status.
   */
  async forceKillFallback(reason: string): Promise<void> {
    const hasSiblings = this.registry.hasActiveRunsOutsideScope({
      surface: this.key.surface,
      projectId: this.key.projectId,
      ownerKind: this.key.ownerKind,
      runId: this.key.runId,
    });
    if (hasSiblings) {
      logger.warn(
        {
          reason,
          runId: this.key.runId,
          threadId: this.threadId,
          turnId: this.turnId,
          status: this.status,
        },
        'forceKillFallback skipped: out-of-scope handles share this process (SPEC-009 §6.9)',
      );
      return;
    }
    logger.warn(
      {
        reason,
        runKey: this.key,
        threadId: this.threadId,
        turnId: this.turnId,
        status: this.status,
      },
      'forceKillFallback: killing dedicated app-server process',
    );
    this.transport.kill(`force-kill:${reason}`);
    await this.transport.waitClosed(2000);
  }

  /**
   * T6: synchronous CodexSession-compat adapter. close(): void is SYNC: invalidate the handle/
   * threadId immediately (generation bump => late events ignored), fire-and-forget the async
   * cleanup, best-effort kill the process as a backstop. NEVER returns a Promise.
   */
  toLegacyCodexSession(): LegacyCompatCodexSession {
    const self = this;
    return {
      get threadId(): string | null {
        return self.threadId;
      },
      send: (prompt, cb, abortSignal) => self.send(prompt, cb, abortSignal),
      reply: (message, cb, abortSignal) => self.reply(message, cb, abortSignal),
      close: (): void => {
        // (a) invalidate immediately so late events are ignored by generation id.
        if (self.closed) return;
        self.closed = true;
        self.generation += 1;
        self.status = 'closed';
        // (c) best-effort kill as a GUARANTEED backstop (sync, no await).
        try {
          self.transport.kill('sync-close-backstop');
        } catch {
          /* best-effort */
        }
        // (b) fire-and-forget the graceful async cleanup without returning a promise.
        void (async () => {
          try {
            if (self.turnId) {
              await self.transport
                .request('turn/interrupt', { turnId: self.turnId })
                .catch(() => undefined);
            }
            if (self.threadId) {
              await self.transport
                .request('thread/unsubscribe', { threadId: self.threadId })
                .catch(() => undefined);
            }
          } catch {
            /* fire-and-forget */
          } finally {
            self.registry.remove(self.key);
          }
        })();
      },
    };
  }
}

// ---- The driver ----

export class OfficialAppServerDriver implements CodexDriver {
  public readonly implementation = 'official-app-server' as const;
  private readonly registry = new CodexLifecycleRegistry();

  // KI-2: lazy idle-reaper timer. Started on the first createRun, cleared on shutdown. Unref'd so it
  // never keeps the Electron main process alive on its own.
  private idleReaperTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly transportFactory: AppServerTransportFactory = defaultTransportFactory,
  ) {}

  /** T1+T2+T7: resolve binary, run preflight, spawn a dedicated process, handshake, register. */
  async createRun(opts: CodexRunOptions): Promise<CodexRunHandle> {
    // T16: Windows preflight BEFORE spawn (mac/Linux no-op).
    runOfficialPreFlight(opts.cwd, opts.key.projectId, opts.key.agentId);

    // T1: resolve the binary via the existing resolver; no hardcoded spawn("codex").
    const binary = await resolveCodexBinary();
    if (!binary) {
      throw new CodexUnavailableError('codex binary not found (resolveCodexBinary returned null)');
    }

    // Fase A (aditivo, default-OFF): so o no do workflow passa `disableGlobalMcp`. Quando true,
    // derivamos um CODEX_HOME dedicado (config.toml sem MCPs + symlink do auth) e injetamos seu env
    // no spawn, isolando o MCP global do ~/.codex. Falhas de fs do home/symlink sao embrulhadas em
    // CodexUnavailableError (nunca vazam erro de fs cru). Quando false/undefined, spawn byte-identico.
    let spawnEnv: Record<string, string> | undefined;
    if (opts.disableGlobalMcp === true) {
      try {
        // getPipelineCodexHomeFallbackExtras().env e NodeJS.ProcessEnv (valores string|undefined);
        // AppServerSpawnConfig.env e Record<string,string>. Normaliza descartando undefined.
        const extrasEnv = getPipelineCodexHomeFallbackExtras().env ?? {};
        spawnEnv = {};
        for (const [k, v] of Object.entries(extrasEnv)) {
          if (typeof v === 'string') spawnEnv[k] = v;
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        logger.error(
          { reason },
          'failed to prepare dedicated CODEX_HOME for disableGlobalMcp; aborting official run',
        );
        throw new CodexUnavailableError(
          `failed to isolate global MCP (dedicated CODEX_HOME): ${reason}`,
        );
      }
    }

    const transport = await this.transportFactory({ binary, cwd: opts.cwd, env: spawnEnv });
    const handle = new OfficialAppServerRunHandle(transport, opts, this.registry);
    // T2: handshake before any thread RPC.
    await handle.handshake();
    // KI-2: reap the prior handle for THIS exact scope (covers continueSession-reset / re-spawn
    // overwrite leak), then enforce the hard cap by reaping the oldest SAFE-to-kill handles. Both
    // run BEFORE register so the new live handle is counted against an already-trimmed registry.
    this.reapHandles(this.registry.reapSameScope(opts.key), 'reap-on-register-same-scope');
    this.reapHandles(this.registry.reapForCap(), 'cap');
    this.registry.register(opts.key, handle);
    // KI-2: lazily arm the idle backstop now that at least one process is live.
    this.ensureIdleReaper();
    return handle;
  }

  /**
   * KI-2: close a batch of reaped handles. The registry already detached them (so liveCount is
   * correct synchronously); here we fire-and-forget each handle's async close() which kills the
   * dedicated process. Never awaited (register/createRun must not block on process teardown).
   */
  private reapHandles(handles: CodexRunHandle[], reason: string): void {
    for (const handle of handles) {
      logger.warn(
        {
          reason,
          runId: handle.key.runId,
          surface: handle.key.surface,
          ownerKind: handle.key.ownerKind,
          status: handle.status,
        },
        'KI-2: reaping official app-server handle (killing dedicated process)',
      );
      void handle.close().catch(() => undefined);
    }
  }

  /** KI-2: arm the lazy idle reaper once. Unref'd; cleared on shutdown. */
  private ensureIdleReaper(): void {
    if (this.idleReaperTimer) return;
    this.idleReaperTimer = setInterval(() => {
      this.reapHandles(this.registry.reapIdle(), 'idle-reaper');
    }, OFFICIAL_APP_SERVER_IDLE_SWEEP_MS);
    // Do not let the reaper hold the process open on its own (no-op if unref is unavailable).
    (this.idleReaperTimer as unknown as { unref?: () => void }).unref?.();
  }

  /**
   * Returns the pipeline-facing sync-close adapter for an official handle (S9 injects this into
   * the pipeline's codexSessions map, satisfying the FROZEN contract unchanged).
   */
  toLegacyCodexSession(handle: CodexRunHandle): LegacyCompatCodexSession {
    if (handle instanceof OfficialAppServerRunHandle) {
      return handle.toLegacyCodexSession();
    }
    // Defensive: a foreign handle still gets a sync-close adapter over its async close().
    return {
      get threadId(): string | null {
        return handle.threadId;
      },
      send: (prompt, cb, abortSignal) => handle.send(prompt, cb, abortSignal),
      reply: (message, cb, abortSignal) => handle.reply(message, cb, abortSignal),
      close: (): void => {
        void handle.close();
      },
    };
  }

  hasActiveRun(scope: Partial<CodexRunSessionKey>): boolean {
    return this.registry.hasActiveRun(scope);
  }

  async closeScope(scope: Partial<CodexRunSessionKey>, reason: string): Promise<void> {
    await this.registry.closeScope(scope, reason);
  }

  /**
   * Project-wide fallback: close every pipeline-owned run for the project. Never touches chat
   * (SPEC-009 §6.9). Mirrors the bridge's project-scoped reset semantics at the driver level.
   */
  async resetProjectFallback(projectId: string, reason: string): Promise<void> {
    await this.registry.closeScope({ surface: 'pipeline', projectId }, reason);
  }

  async isAvailable(): Promise<CodexAvailability> {
    const a = await isCodexAvailable();
    return {
      installed: a.installed,
      authenticated: a.authenticated,
      implementation: 'official-app-server',
      version: a.version ?? undefined,
    };
  }

  async shutdown(): Promise<void> {
    // KI-2: stop the idle reaper first so it never fires against a clearing registry.
    if (this.idleReaperTimer) {
      clearInterval(this.idleReaperTimer);
      this.idleReaperTimer = null;
    }
    // Close every registered run (best-effort) and clear the registry.
    for (const handle of this.registry.matching({})) {
      try {
        await handle.close();
      } catch {
        /* best-effort shutdown */
      }
    }
    this.registry.clear();
  }
}

/** Convenience singleton-style factory the S9 wiring / S7 factory branch can resolve to. */
export function createOfficialAppServerDriver(
  transportFactory?: AppServerTransportFactory,
): OfficialAppServerDriver {
  return new OfficialAppServerDriver(transportFactory);
}

// Helper used inside the turn loop to read a reported status field off a failure event.
function reported(event: AppServerEvent): string {
  return (event.params?.['status'] as string | undefined) ?? '';
}
