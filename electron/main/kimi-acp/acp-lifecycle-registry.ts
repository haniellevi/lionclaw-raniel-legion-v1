/**
 * SPEC-011 / kimi-acp SPEC section 3.4 - In-RAM lifecycle registry for the Kimi ACP driver.
 *
 * Tracks active `kimi acp` runs by their strong `KimiAcpRunSessionKey`. NOT persisted (mirrors
 * pipeline-shared/lock.ts: a process restart = implicit reset). PURE bookkeeping: it does NOT
 * spawn, kill, or interrupt; the driver wires the registry to the real process lifecycle (S5).
 * Each live handle owns a dedicated `kimi acp` child process, so an unbounded count is exactly
 * the KI-2 PC-freeze the Codex official driver had (idle handles piling up). This registry is the
 * cap + idle + reap-on-register + young-grace backstop, complementary to the per-turn admission
 * control of `kimi-concurrency.ts` (the slot pool).
 *
 * MIRRORS `codex-runtime/lifecycle-registry.ts` (COPIED design, NOT imported - no codex-runtime
 * import here). The Kimi key is a SUBSET of the Codex key (no `phaseNumber`/`mcpProfile`/
 * `attemptId`/`sprintIndex`/`loopIteration`), so the scope match is over the fields that exist.
 *
 * DIFFERENCE FROM CODEX (documented): Kimi has NO `thread/loaded/list` leak check. ACP keeps no
 * detached threads - it is one process per session, killed on close. So `detectThreadLeak` and the
 * loaded-list round trip are OMITTED. This registry is purely cap + idle + reap-on-register +
 * young-grace. Everything else mirrors the Codex semantics so the reaper test transfers directly.
 */

import { createLogger } from '../logger';
import type { KimiAcpRunSessionKey, KimiAcpRegistrableHandle } from './types';

const logger = createLogger('kimi-acp:lifecycle-registry');

/**
 * KI-2 hard cap: the maximum number of LIVE (non-closed/non-failed) `kimi acp` handles the
 * registry keeps before it starts reaping the oldest SAFE-to-kill ones on register. Each live
 * handle owns a dedicated `kimi acp` child process, so an unbounded count is exactly what froze
 * the machine in the field for the Codex driver. SAFETY WINS OVER THE CAP: a burst of running
 * handles can legitimately sit above this number, and `reapForCap` reaps NOTHING when no handle is
 * safe to kill. The cap only ever trims OLDEST IDLE non-chat handles.
 */
export const MAX_LIVE_KIMI_ACP_PROCESSES = 6;

/**
 * KI-2 idle backstop: a handle that is NOT running and whose last activity is older than this is
 * eligible for the idle reaper. An idle dedicated process is pure overhead; 120s is well past any
 * normal inter-turn gap.
 */
export const KIMI_ACP_IDLE_REAP_MS = 120_000;

/**
 * KI-2 young-handle grace. A handle registers as status==='idle' at spawn and only flips to
 * 'running' synchronously INSIDE its first turn (`hasStartedTurn` goes true there). Between
 * register and that first turn there is a real gap (transport spawn + acp initialize + session/new
 * + session/prompt under machine load). During a cap-exceeding burst a just-spawned sibling is
 * idle-but-about-to-run, and the cap/idle reaper would otherwise see it as the "oldest safe"
 * handle and SIGKILL its transport before it ever sends, failing a legitimate agent on a dead
 * pipe. So a handle that has NOT started a turn is protected for this grace. After the grace a
 * still-not-started handle is an abandoned spawn (its agent died pre-send) and BECOMES reapable, so
 * this never reintroduces a leak. Far shorter than the idle threshold.
 */
export const KIMI_ACP_YOUNG_GRACE_MS = 30_000;

/** KI-2 idle reaper poll interval (lazy: started on first register, cleared on shutdown). */
export const KIMI_ACP_IDLE_SWEEP_MS = 60_000;

export class KimiAcpLifecycleRegistry {
  private readonly runs = new Map<string, KimiAcpRegistrableHandle>();

  /** Stable storage key for a run handle. runId is required on every key (types.ts). */
  private storageKey(key: KimiAcpRunSessionKey): string {
    return [
      key.surface,
      key.ownerKind,
      key.runId,
      key.projectId ?? '',
      key.agentId ?? '',
      key.ownerId ?? '',
    ].join('|');
  }

  /**
   * Does a registered run key satisfy a (partial) scope? A field present on the scope must equal
   * the key's value; absent scope fields are wildcards. The Kimi key fields are
   * surface/ownerKind/runId/projectId/agentId/ownerId.
   */
  private keyMatchesScope(
    key: KimiAcpRunSessionKey,
    scope: Partial<KimiAcpRunSessionKey>,
  ): boolean {
    const fields: Array<keyof KimiAcpRunSessionKey> = [
      'surface',
      'ownerKind',
      'runId',
      'projectId',
      'agentId',
      'ownerId',
    ];
    for (const field of fields) {
      const scopeVal = scope[field];
      if (scopeVal === undefined) continue;
      if (key[field] !== scopeVal) return false;
    }
    return true;
  }

  register(key: KimiAcpRunSessionKey, handle: KimiAcpRegistrableHandle): void {
    if (!key.runId) {
      throw new Error('register: KimiAcpRunSessionKey.runId is required');
    }
    this.runs.set(this.storageKey(key), handle);
    logger.debug({ runId: key.runId, surface: key.surface }, 'kimi acp run registered');
  }

  get(key: KimiAcpRunSessionKey): KimiAcpRegistrableHandle | undefined {
    return this.runs.get(this.storageKey(key));
  }

  /** All registered handles whose key matches the scope. */
  matching(scope: Partial<KimiAcpRunSessionKey>): KimiAcpRegistrableHandle[] {
    const out: KimiAcpRegistrableHandle[] = [];
    for (const handle of this.runs.values()) {
      if (this.keyMatchesScope(handle.key, scope)) out.push(handle);
    }
    return out;
  }

  /**
   * Is there an active (non-closed, non-failed) run matching the scope? Used to guard a process
   * force-kill: only kill the dedicated process when no out-of-scope handle lives in it.
   */
  hasActiveRun(scope: Partial<KimiAcpRunSessionKey>): boolean {
    for (const handle of this.runs.values()) {
      if (!this.keyMatchesScope(handle.key, scope)) continue;
      if (handle.status === 'closed' || handle.status === 'failed') continue;
      return true;
    }
    return false;
  }

  /**
   * Are there ACTIVE handles registered that do NOT belong to the given scope (live siblings)? The
   * driver consults this before killing a shared process: a kill is only safe when this is false
   * (never kill parallel siblings out of scope).
   */
  hasActiveRunsOutsideScope(scope: Partial<KimiAcpRunSessionKey>): boolean {
    for (const handle of this.runs.values()) {
      if (handle.status === 'closed' || handle.status === 'failed') continue;
      if (!this.keyMatchesScope(handle.key, scope)) return true;
    }
    return false;
  }

  /** Remove a handle from the registry by its key. */
  remove(key: KimiAcpRunSessionKey): void {
    this.runs.delete(this.storageKey(key));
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
  // Each handle owns a dedicated `kimi acp` child process; without a backstop they accumulate
  // until the machine freezes. The reaper NEVER kills a handle that is mid-turn
  // (status==='running') NOR the active chat handle - chat closes itself per turn and must keep
  // working mid-conversation. "Reaping" = remove the handle from the registry (so the live count
  // drops immediately, synchronously); the methods RETURN the reaped handles so the driver can
  // run their async close()/kill; the registry stays pure of process management.

  /**
   * Is this handle SAFE for the cap/idle reaper to kill? Three invariants: never reap an in-flight
   * turn, never reap the active chat handle, and never reap a just-spawned handle that has not yet
   * sent its first turn (the burst window - see KIMI_ACP_YOUNG_GRACE_MS) as a time-bounded GRACE so
   * an abandoned never-started spawn still becomes reapable afterwards (no leak). A handle already
   * closed/failed is not "live" and is harmless to drop. `now` is injectable so the cap/idle paths
   * share one clock (tests included).
   */
  private isReapSafe(handle: KimiAcpRegistrableHandle, now: number = Date.now()): boolean {
    if (handle.status === 'running') return false; // in-flight turn
    if (handle.key.ownerKind === 'chat') return false; // active chat handle (closes itself per turn)
    if (handle.hasStartedTurn === false) {
      // Freshly spawned, has not sent its first turn yet. Protect it for the grace so a burst
      // cannot SIGKILL a sibling that is about to run; after the grace it is an abandoned spawn.
      const born = handle.createdAt;
      if (typeof born !== 'number' || now - born < KIMI_ACP_YOUNG_GRACE_MS) return false;
    }
    return true;
  }

  /** Liveness sort key: prefer createdAt, then lastActivityAt; missing stamps sort as oldest. */
  private ageStamp(handle: KimiAcpRegistrableHandle): number {
    return handle.createdAt ?? handle.lastActivityAt ?? 0;
  }

  /**
   * Remove a handle from the registry map immediately (so liveCount() reflects it at once) and
   * return it for the caller to close(). Idempotent: a handle already gone is a no-op.
   */
  private detach(handle: KimiAcpRegistrableHandle): void {
    this.remove(handle.key);
  }

  /**
   * REAP-ON-REGISTER (same scope): before a new run for an existing scope registers, close the
   * prior live handle(s) for that scope. This covers the re-spawn overwrite leak where the old
   * handle was dropped from the consumer's map but its dedicated process kept running.
   *
   * SCOPE: for a chat incoming, match the same `ownerId` (keep the newest chat handle for an owner,
   * reap the older idle ones). For a non-chat incoming, match `surface + projectId + ownerKind +
   * ownerId`.
   *
   * SAFETY: a prior handle still mid-turn (status==='running') is NEVER reaped; a freshly-spawned
   * sibling that has NOT started its first turn (`hasStartedTurn === false`) is the idle-window
   * guard and is NEVER reaped (the concurrent-sibling race). An UNDEFINED flag is treated as
   * "started" so the overwrite-leak target (a prior handle that already ran a turn) is still
   * trimmed. The exact same key we are about to (re-)register is never reaped (storageKey collision
   * replaces). Returns the reaped handles to close.
   */
  reapSameScope(incoming: KimiAcpRunSessionKey): KimiAcpRegistrableHandle[] {
    const reaped: KimiAcpRegistrableHandle[] = [];
    for (const handle of this.runs.values()) {
      const k = handle.key;
      if (handle.status === 'closed' || handle.status === 'failed') continue;
      if (handle.status === 'running') continue; // never kill an in-flight turn
      if (handle.hasStartedTurn === false) continue; // freshly-spawned sibling, not yet sent
      const sameScope =
        incoming.ownerKind === 'chat'
          ? k.ownerKind === 'chat' && !!incoming.ownerId && k.ownerId === incoming.ownerId
          : k.ownerKind !== 'chat' &&
            k.surface === incoming.surface &&
            k.projectId === incoming.projectId &&
            k.ownerKind === incoming.ownerKind &&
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
   * If every live handle is unsafe (all running or chat) it reaps NOTHING and lets the cap be
   * temporarily exceeded rather than killing an in-flight turn (safety wins over the cap). Returns
   * the reaped handles to close. `cap` defaults to MAX_LIVE_KIMI_ACP_PROCESSES.
   */
  reapForCap(
    cap: number = MAX_LIVE_KIMI_ACP_PROCESSES,
    now: number = Date.now(),
  ): KimiAcpRegistrableHandle[] {
    const reaped: KimiAcpRegistrableHandle[] = [];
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
        'KI-2 cap: reaped oldest idle kimi acp handle(s) to stay under cap',
      );
    }
    return reaped;
  }

  /**
   * IDLE REAPER (slow backstop): reap SAFE-to-kill handles whose status is not 'running' and whose
   * last activity is older than `idleMs`. A handle with no lastActivityAt falls back to createdAt;
   * with neither stamp it is treated as having no liveness data and is left to the cap. Returns the
   * reaped handles to close. `now` is injectable for tests.
   */
  reapIdle(
    idleMs: number = KIMI_ACP_IDLE_REAP_MS,
    now: number = Date.now(),
  ): KimiAcpRegistrableHandle[] {
    const reaped: KimiAcpRegistrableHandle[] = [];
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
        'KI-2 idle reaper: reaped idle kimi acp handle(s)',
      );
    }
    return reaped;
  }
}
