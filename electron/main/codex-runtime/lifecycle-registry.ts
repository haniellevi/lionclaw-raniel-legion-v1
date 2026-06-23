/**
 * SPEC-011 / SPEC-009 §6.6, §6.7 - In-RAM lifecycle registry for the official Codex driver.
 *
 * Tracks active official runs by their strong `CodexRunSessionKey`. NOT persisted (mirrors
 * pipeline-shared/lock.ts: a process restart = implicit reset). Provides scope matching with the
 * SPEC-009 §6.6 semantics:
 *   - empty scope is rejected;
 *   - pipeline cleanup always includes `surface:'pipeline'` or `ownerKind:'pipeline'`;
 *   - omitted fields are wildcard only after a boundary field exists (`runId`/`projectId`/`ownerId`);
 *   - `ownerKind:'chat'` is closed only when chat is requested explicitly;
 * plus the leak verification helper (T14) that consumes a `thread/loaded/list` result and flags any
 * thread that stayed loaded past the grace window for a closed scope.
 *
 * This module is pure registry bookkeeping. It does NOT spawn, kill, or interrupt; the driver wires
 * the registry to the real process lifecycle (T5/T7/T8).
 */

import { createLogger } from '../logger';
import type { CodexRunHandle, CodexRunSessionKey } from './types';

const logger = createLogger('codex-runtime:lifecycle-registry');

const SCOPE_BOUNDARY_FIELDS: Array<keyof CodexRunSessionKey> = [
  'runId',
  'projectId',
  'ownerId',
];

const SCOPE_MATCH_FIELDS: Array<keyof CodexRunSessionKey> = [
  'surface',
  'projectId',
  'phaseNumber',
  'agentId',
  'runId',
  'attemptId',
  'sprintIndex',
  'loopIteration',
  'ownerKind',
  'ownerId',
  'mcpProfile',
];

/**
 * KI-2 hard cap: the maximum number of LIVE (non-closed/non-failed) official app-server handles the
 * registry will keep before it starts reaping the oldest SAFE-to-kill ones on register. Each live
 * handle owns a dedicated `codex app-server` child process, so an unbounded count is exactly what
 * froze the machine in the field (15 live processes, load 57 on 10 cores).
 *
 * The cap is a backstop against IDLE accumulation, never a throttle on legitimate concurrency:
 * SAFETY WINS OVER THE CAP. When the official flag is on for the pipeline surface, the 7 parallel
 * security-audit specialists DO resolve through this driver (not only the bridge), so a burst of
 * 7 running audit handles + a live chat handle can legitimately sit ABOVE this number. That is fine:
 * every one of those is `status==='running'` (or chat) during the burst, and `reapForCap` will reap
 * NOTHING when no handle is SAFE to kill - it tolerates the temporary over-cap rather than touch an
 * active session. The cap only ever trims OLDEST IDLE non-chat handles. 6 is a deliberately tight
 * idle ceiling (the leak was idle handles piling up); raising it only buys more idle headroom.
 */
export const MAX_LIVE_OFFICIAL_APP_SERVERS = 6;

/**
 * KI-2 idle backstop: a handle that is NOT running and whose last activity is older than this is
 * eligible for the idle reaper. The official App Server keeps an unsubscribed thread loaded for up
 * to ~30 min; we reclaim far sooner because each handle is a dedicated process and an idle one is
 * pure overhead. 120s is well past any normal inter-turn gap.
 */
export const OFFICIAL_APP_SERVER_IDLE_REAP_MS = 120_000;

/**
 * KI-2 young-handle grace (the owner's CRITICAL concurrency invariant: "as vezes ta rodando um pipe
 * e o orquestrador ta respondendo tb"). A handle registers as status==='idle' at spawn and only
 * flips to 'running' synchronously INSIDE its first turn (`hasStartedTurn` goes true there). Between
 * register and that first turn there is a real gap (transport spawn + app-server init + thread/start
 * + turn/start under machine load). During a cap-exceeding BURST - parallel workflow/security agents
 * and/or a live chat all spawning at once - a just-spawned sibling is idle-but-about-to-run, and the
 * cap/idle reaper would otherwise see it as the "oldest safe" handle and SIGKILL its transport before
 * it ever sends, failing a legitimate agent on a dead pipe. So a handle that has NOT started a turn
 * is protected from cap/idle reaping for this grace. After the grace a still-not-started handle is an
 * abandoned spawn (its agent died pre-send) and BECOMES reapable, so this never reintroduces a leak.
 * Far shorter than the idle threshold (a started handle is reaped on the normal idle path).
 */
export const OFFICIAL_APP_SERVER_YOUNG_GRACE_MS = 30_000;

/** KI-2 idle reaper poll interval (lazy: started on first register, cleared on shutdown). */
export const OFFICIAL_APP_SERVER_IDLE_SWEEP_MS = 60_000;

/** A single thread observed loaded by `thread/loaded/list`. */
export interface LoadedThread {
  threadId: string;
  /** Optional loaded-since timestamp (ms epoch) if the App Server reports it. */
  loadedSince?: number;
}

export interface LeakCheckResult {
  leaked: boolean;
  /** threadIds that should have been released for the closed scope but remain loaded. */
  staleThreadIds: string[];
}

/**
 * Does a registered run key satisfy a (partial) scope? A field present on the scope must equal the
 * key's value; absent scope fields are wildcards. This is used for both `hasActiveRun` and
 * `closeScope` after the scope has been validated by `assertValidScope`.
 */
export function keyMatchesScope(
  key: CodexRunSessionKey,
  scope: Partial<CodexRunSessionKey>,
): boolean {
  for (const field of SCOPE_MATCH_FIELDS) {
    const scopeVal = scope[field];
    if (scopeVal === undefined) continue;
    if (key[field] !== scopeVal) return false;
  }
  // Array fields (allowlists) are not part of scope matching; lifecycle is keyed structurally.
  return true;
}

/**
 * SPEC-009 §6.6 scope validity:
 *  - empty scope is rejected;
 *  - omitted fields are wildcard only after a boundary field exists;
 *  - a non-chat cleanup must NOT accidentally match chat: if no ownerKind is given and the only
 *    fields are boundary fields, that is allowed (it targets that specific run/project/owner), but
 *    a scope that would match chat is only honored when ownerKind:'chat' is explicit.
 * Throws on invalid scope; returns normally on valid scope.
 */
export function assertValidScope(scope: Partial<CodexRunSessionKey>): void {
  const keys = Object.keys(scope) as Array<keyof CodexRunSessionKey>;
  const presentMeaningful = keys.filter(
    (k) => scope[k] !== undefined && scope[k] !== null,
  );
  if (presentMeaningful.length === 0) {
    throw new Error('closeScope: empty scope is forbidden (SPEC-009 §6.6)');
  }
  const hasBoundary = SCOPE_BOUNDARY_FIELDS.some((f) => scope[f] !== undefined);
  const hasSurfaceOrOwnerKind =
    scope.surface !== undefined || scope.ownerKind !== undefined;
  // A scope with NO boundary field AND no surface/ownerKind is too broad (pure wildcard fragment
  // like { phaseNumber: 2 }). Require either a boundary field or a surface/ownerKind anchor.
  if (!hasBoundary && !hasSurfaceOrOwnerKind) {
    throw new Error(
      'closeScope: a scope without a boundary field (runId/projectId/ownerId) must include ' +
        'surface or ownerKind (SPEC-009 §6.6)',
    );
  }
}

export class CodexLifecycleRegistry {
  private readonly runs = new Map<string, CodexRunHandle>();

  /** Stable storage key for a run handle. runId is required on every key (types.ts L50). */
  private storageKey(key: CodexRunSessionKey): string {
    return [
      key.surface,
      key.ownerKind,
      key.mcpProfile,
      key.projectId ?? '',
      key.runId,
      key.phaseNumber ?? '',
      key.agentId ?? '',
      key.attemptId ?? '',
      key.sprintIndex ?? '',
      key.loopIteration ?? '',
      key.ownerId ?? '',
    ].join('|');
  }

  register(key: CodexRunSessionKey, handle: CodexRunHandle): void {
    if (!key.runId) {
      throw new Error('register: CodexRunSessionKey.runId is required');
    }
    this.runs.set(this.storageKey(key), handle);
    logger.debug({ runId: key.runId, surface: key.surface }, 'official run registered');
  }

  get(key: CodexRunSessionKey): CodexRunHandle | undefined {
    return this.runs.get(this.storageKey(key));
  }

  /** All registered handles whose key matches the (validated) scope. */
  matching(scope: Partial<CodexRunSessionKey>): CodexRunHandle[] {
    const out: CodexRunHandle[] = [];
    for (const handle of this.runs.values()) {
      if (keyMatchesScope(handle.key, scope)) out.push(handle);
    }
    return out;
  }

  /**
   * Is there an active (non-closed, non-failed) run matching the scope? Used to guard a process
   * force-kill (T8): only kill the dedicated process when no out-of-scope handle lives in it.
   */
  hasActiveRun(scope: Partial<CodexRunSessionKey>): boolean {
    for (const handle of this.runs.values()) {
      if (!keyMatchesScope(handle.key, scope)) continue;
      if (handle.status === 'closed' || handle.status === 'failed') continue;
      return true;
    }
    return false;
  }

  /**
   * Are there ACTIVE handles registered that do NOT belong to the given scope (live siblings)?
   * The driver consults this before killing a shared process: a kill is only safe when this is
   * false (SPEC-009 §6.9: never kill parallel siblings out of scope).
   */
  hasActiveRunsOutsideScope(scope: Partial<CodexRunSessionKey>): boolean {
    for (const handle of this.runs.values()) {
      if (handle.status === 'closed' || handle.status === 'failed') continue;
      if (!keyMatchesScope(handle.key, scope)) return true;
    }
    return false;
  }

  /** Remove a handle from the registry by its key. */
  remove(key: CodexRunSessionKey): void {
    this.runs.delete(this.storageKey(key));
  }

  /**
   * Close every handle matching the scope. Validates the scope first (empty/over-broad rejected).
   * Each matched handle's async `close()` is awaited; failures are logged and the handle is still
   * removed (the caller's `forceKillFallback` is the backstop). Returns the matched handles so the
   * driver can run the leak check afterward.
   */
  async closeScope(
    scope: Partial<CodexRunSessionKey>,
    reason: string,
  ): Promise<CodexRunHandle[]> {
    assertValidScope(scope);
    const matched = this.matching(scope);
    for (const handle of matched) {
      try {
        await handle.close();
      } catch (err) {
        logger.warn(
          {
            reason,
            runId: handle.key.runId,
            threadId: handle.threadId,
            turnId: handle.turnId,
            status: handle.status,
            err: (err as Error).message,
          },
          'closeScope: handle close() failed; relying on forceKillFallback backstop',
        );
      } finally {
        this.remove(handle.key);
      }
    }
    return matched;
  }

  /** Number of currently registered handles (test/diagnostic). */
  size(): number {
    return this.runs.size;
  }

  /** Number of LIVE (non-closed/non-failed) registered handles (the cap is measured against this). */
  liveCount(): number {
    let n = 0;
    for (const handle of this.runs.values()) {
      if (handle.status === 'closed' || handle.status === 'failed') continue;
      n += 1;
    }
    return n;
  }

  /** Clear everything (test helper / shutdown). */
  clear(): void {
    this.runs.clear();
  }

  // ---- KI-2 leak reaper (cap + idle + reap-on-register) ----
  //
  // Each official handle owns a dedicated `codex app-server` child process; without a backstop they
  // accumulated until the machine froze. The reaper NEVER kills a handle that is mid-turn
  // (status==='running') NOR the active chat handle - chat closes itself per turn and must keep
  // working mid-conversation. "Reaping" = remove the handle from the registry (so the live count
  // drops immediately, synchronously) and fire-and-forget its async close(), which kills the
  // dedicated process and removes itself again (idempotent). The methods RETURN the reaped handles so
  // the driver can run their close()/forceKill; the registry stays pure of process management.

  /**
   * Is this handle SAFE for the cap/idle reaper to kill? Three invariants (the brief's CRITICAL
   * SAFETY): never reap an in-flight turn, never reap the active chat handle, and never reap a
   * just-spawned handle that has not yet sent its first turn (the owner-flagged burst window - see
   * OFFICIAL_APP_SERVER_YOUNG_GRACE_MS). This mirrors the inline `hasStartedTurn === false` guard
   * `reapSameScope` already uses, but as a time-bounded GRACE so an abandoned never-started spawn
   * still becomes reapable afterwards (no leak). A handle already closed/failed is not "live" and is
   * harmless to drop. `now` is injectable so the cap/idle paths share one clock (tests included).
   */
  private isReapSafe(handle: CodexRunHandle, now: number = Date.now()): boolean {
    if (handle.status === 'running') return false; // in-flight turn
    if (handle.key.ownerKind === 'chat') return false; // active chat handle (closes itself per turn)
    if (handle.hasStartedTurn === false) {
      // Freshly spawned, has not sent its first turn yet. Protect it for the grace so a burst cannot
      // SIGKILL a sibling that is about to run; after the grace it is an abandoned spawn => reapable.
      const born = handle.createdAt;
      if (typeof born !== 'number' || now - born < OFFICIAL_APP_SERVER_YOUNG_GRACE_MS) return false;
    }
    return true;
  }

  /** Liveness sort key: prefer createdAt, then lastActivityAt; missing stamps sort as oldest. */
  private ageStamp(handle: CodexRunHandle): number {
    return handle.createdAt ?? handle.lastActivityAt ?? 0;
  }

  /**
   * Remove a handle from the registry map immediately (so liveCount() reflects it at once) and
   * return it for the caller to close(). Idempotent: a handle already gone is a no-op.
   */
  private detach(handle: CodexRunHandle): void {
    this.remove(handle.key);
  }

  /**
   * REAP-ON-REGISTER (same scope): before a new run for an existing scope registers, close the prior
   * live handle(s) for that scope. This covers the continueSession-reset / re-spawn overwrite leak
   * where the old handle was dropped from the consumer's map (e.g. the pipeline's `codexSessions`)
   * but its dedicated process kept running.
   *
   * SCOPE = the STRUCTURAL fields actually present on the PRODUCTION key built by
   * `agent-runtime/codex-session-factory.ts:buildRunKey` (verified GROUND-TRUTH §4.1/§4.2):
   *  - non-chat: `surface + projectId + ownerKind + mcpProfile` (+ `ownerId` when present).
   *    `phaseNumber`/`agentId` are intentionally NOT part of the match: `buildRunKey` NEVER sets them
   *    (they live only inside the FROZEN pipeline's own `${agentId}:${phaseNumber}` session-map key
   *    and never flow through `CodexBridgeOptions` to the factory, so a production official key has
   *    `phaseNumber===undefined && agentId===undefined`). Matching on them would make this a no-op in
   *    production. So reap-on-register is project-scoped idle-reap: a NEW non-chat official run for an
   *    already-running project trims a PRIOR IDLE same-(surface/project/ownerKind/mcpProfile) handle.
   *  - chat: same `ownerId` (keep the newest chat handle for an owner, reap the older idle ones).
   *
   * SAFETY (the brief's CRITICAL invariant, honored exactly): a prior handle still mid-turn
   * (`status==='running'`) is NEVER reaped - it is the in-flight one we must not kill, and a
   * continueSession handle that is about to be `reply()`d is reused on the SAME adapter without
   * re-registering, so it never trips this path against itself. Chat is reaped here only for an OLDER
   * IDLE chat handle of the SAME ownerId; a running chat or a different owner is left alone. The
   * running-guard plus this idle-only rule mean reap-on-register can only ever trim accumulation,
   * never break a live conversation or a running phase. Returns the handles to close.
   *
   * IDLE-WINDOW SIBLING-REAP GUARD (KI-2 major fix): a handle is registered as status==='idle' at
   * spawn and only flips to 'running' synchronously inside its first turn. The 3 parallel
   * security-audit agents resolve to an IDENTICAL same-scope key (surface+projectId+ownerKind+
   * mcpProfile all equal; buildRunKey leaves phaseNumber/agentId undefined), so in the window between
   * agent A's createRun resolving and the executor's subsequent send(), agent B's register runs
   * reapSameScope while A is still 'idle' - and without this guard would SIGKILL A's
   * just-spawned-but-not-yet-sent dedicated process (the concurrent-sibling race the FROZEN pipeline
   * deliberately avoids). So a handle that has NOT started its first turn (`hasStartedTurn === false`)
   * is treated as too young to reap and skipped. An UNDEFINED flag is treated as "started" so the
   * overwrite-leak target (a PRIOR handle that already ran a turn and was dropped from the consumer's
   * map) is still trimmed exactly as before - that handle has hasStartedTurn===true (it ran a turn),
   * so the leak path is unchanged; only the unsent freshly-spawned sibling is protected.
   */
  reapSameScope(incoming: CodexRunSessionKey): CodexRunHandle[] {
    const reaped: CodexRunHandle[] = [];
    for (const handle of this.runs.values()) {
      const k = handle.key;
      if (handle.status === 'closed' || handle.status === 'failed') continue;
      if (handle.status === 'running') continue; // never kill an in-flight turn
      if (handle.hasStartedTurn === false) continue; // freshly-spawned sibling, not yet sent: too young to reap
      const sameScope =
        incoming.ownerKind === 'chat'
          ? k.ownerKind === 'chat' && !!incoming.ownerId && k.ownerId === incoming.ownerId
          : k.ownerKind !== 'chat' &&
            k.surface === incoming.surface &&
            k.projectId === incoming.projectId &&
            k.ownerKind === incoming.ownerKind &&
            k.mcpProfile === incoming.mcpProfile &&
            k.ownerId === incoming.ownerId;
      if (!sameScope) continue;
      // Do not reap the exact same key we are about to (re-)register; storageKey collision replaces.
      if (this.storageKey(k) === this.storageKey(incoming)) continue;
      this.detach(handle);
      reaped.push(handle);
    }
    return reaped;
  }

  /**
   * HARD CAP: if live handles are at/over the cap, reap the OLDEST SAFE-to-kill handles until under
   * the cap. This is the machine protection - it GUARANTEES the live process count cannot run away.
   * If every live handle is unsafe (all running or chat) it reaps nothing and lets the cap be
   * temporarily exceeded rather than killing an in-flight turn (safety wins over the cap). Returns
   * the reaped handles to close. `cap` defaults to MAX_LIVE_OFFICIAL_APP_SERVERS.
   */
  reapForCap(
    cap: number = MAX_LIVE_OFFICIAL_APP_SERVERS,
    now: number = Date.now(),
  ): CodexRunHandle[] {
    const reaped: CodexRunHandle[] = [];
    // Snapshot live + safe handles oldest-first.
    const candidates = [...this.runs.values()]
      .filter(
        (h) => h.status !== 'closed' && h.status !== 'failed' && this.isReapSafe(h, now),
      )
      .sort((a, b) => this.ageStamp(a) - this.ageStamp(b));
    let idx = 0;
    while (this.liveCount() >= cap && idx < candidates.length) {
      const handle = candidates[idx++];
      this.detach(handle);
      reaped.push(handle);
    }
    if (reaped.length > 0) {
      logger.warn(
        { cap, reaped: reaped.length, liveAfter: this.liveCount() },
        'KI-2 cap: reaped oldest idle official app-server handle(s) to stay under cap',
      );
    }
    return reaped;
  }

  /**
   * IDLE REAPER (slow backstop): reap SAFE-to-kill handles whose status is not 'running' and whose
   * last activity is older than `idleMs`. A handle with no lastActivityAt falls back to createdAt;
   * with neither stamp it is treated as having no liveness data and is left to the cap (we do not
   * idle-reap an unstamped handle, to avoid surprising a legacy handle that never updates stamps).
   * Returns the reaped handles to close. `now` is injectable for tests.
   */
  reapIdle(
    idleMs: number = OFFICIAL_APP_SERVER_IDLE_REAP_MS,
    now: number = Date.now(),
  ): CodexRunHandle[] {
    const reaped: CodexRunHandle[] = [];
    for (const handle of [...this.runs.values()]) {
      if (handle.status === 'closed' || handle.status === 'failed') continue;
      if (!this.isReapSafe(handle, now)) continue;
      const last = handle.lastActivityAt ?? handle.createdAt;
      if (typeof last !== 'number') continue; // no liveness data => leave it to the cap
      if (now - last < idleMs) continue;
      this.detach(handle);
      reaped.push(handle);
    }
    if (reaped.length > 0) {
      logger.warn(
        { idleMs, reaped: reaped.length, liveAfter: this.liveCount() },
        'KI-2 idle reaper: reaped idle official app-server handle(s)',
      );
    }
    return reaped;
  }
}

/**
 * T14: leak verification via `thread/loaded/list`.
 *
 * Given the threads the App Server reports as still loaded and the set of threadIds the just-closed
 * scope owned, return whether any owned thread is still loaded beyond the grace window. The official
 * App Server keeps an unsubscribed thread loaded for up to 30 minutes; for ephemeral pipeline
 * threads we do NOT wait for that grace - any owned thread still present is treated as a leak so the
 * driver can `forceKillFallback` the dedicated process (process death reclaims the memory, not
 * unsubscribe). `graceWindowMs` (default 0 = no grace for pipeline) lets a caller allow a window.
 */
export function detectThreadLeak(
  loadedThreads: LoadedThread[],
  ownedThreadIds: string[],
  graceWindowMs = 0,
  now: number = Date.now(),
): LeakCheckResult {
  const owned = new Set(ownedThreadIds.filter(Boolean));
  const staleThreadIds: string[] = [];
  for (const t of loadedThreads) {
    if (!owned.has(t.threadId)) continue;
    if (graceWindowMs > 0 && typeof t.loadedSince === 'number') {
      if (now - t.loadedSince < graceWindowMs) continue;
    }
    staleThreadIds.push(t.threadId);
  }
  return { leaked: staleThreadIds.length > 0, staleThreadIds };
}
