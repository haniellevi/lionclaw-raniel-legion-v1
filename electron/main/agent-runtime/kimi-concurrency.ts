/**
 * kimi-concurrency.ts
 *
 * Runtime-wide bounded-concurrency pool + FIFO queue for the native Kimi runtime,
 * plus the quota-degradation error/classifier.
 *
 * WHY: each `createSession` spawns its own external `kimi` subprocess
 * (GROUND-TRUTH §1.1), so parallel phases (security-audit runs up to 3 agents at
 * once; harness loops) can spawn several Kimi processes simultaneously. This
 * module bounds that runtime-wide via a single module-level singleton so two
 * phases running Kimi at the same time still SHARE the cap.
 *
 * Semantics (SPEC-011 §6.8 G-08, §17 Risk 1):
 *  - Bound: at most KIMI_MAX_CONCURRENCY slots in flight (default 3, kept well
 *    under Moonshot's 30-concurrent ceiling).
 *  - Ceiling => QUEUE (await a slot, FIFO), NOT a hard fail.
 *  - Slot always released on success / throw / cancel (a crashed run never
 *    permanently shrinks the pool).
 *  - Quota exhaustion => the run fails fast with a clear KimiQuotaError, the slot
 *    is released, and the pool never deadlocks.
 *
 * ISOLATION: this is a NEW isolated module. It COPIES the proven "fill slots,
 * release decrements, hand to next FIFO waiter" semantics of
 * security-audit-runner.ts:runWithConcurrencyLimit (module-private there, on the
 * frozen gate) adapted into a standalone acquire/release pool, because Kimi runs
 * arrive one `executeAgent` call at a time, not as a pre-built queue array. It
 * does NOT import from or edit security-audit-runner.ts.
 *
 * SPEC-011 §6.8 G-08, §17 Risk 1; GROUND-TRUTH §0, §1.1.
 */

import { createLogger } from '../logger';

const logger = createLogger('kimi-concurrency');

/**
 * Runtime-wide cap on concurrent Kimi sessions. Default 3; a single module-level
 * value (NOT per-phase) so all concurrent Kimi sessions share the bound. Kept
 * well below Moonshot's 30-concurrent ceiling; a future setting could raise it
 * but it must stay under 30.
 */
export let KIMI_MAX_CONCURRENCY = 3;

/**
 * Raised when a Kimi run hits a Moonshot quota / rate-limit ceiling. Carries a
 * clear, user-facing message and an optional retry hint. Quota = degrade with a
 * defined error, NEVER a hang and NEVER a silent $0 (SPEC-011 §6.8).
 */
export class KimiQuotaError extends Error {
  readonly retryAfterMs?: number;
  constructor(message: string, options?: { cause?: unknown; retryAfterMs?: number }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'KimiQuotaError';
    if (options?.retryAfterMs !== undefined) {
      this.retryAfterMs = options.retryAfterMs;
    }
  }
}

/**
 * Default user-facing message for a quota / rate-limit hit.
 */
export const KIMI_QUOTA_MESSAGE =
  'Cota Kimi esgotada ou rate limit atingido; tente de novo apos a janela de quota renovar.';

/**
 * Conservative classifier: does this error look like a Moonshot quota / rate-limit
 * signal? Detects HTTP 429 and messages/codes containing rate limit / quota /
 * too many requests (case-insensitive). Only these signals classify as quota;
 * everything else stays a generic failure.
 */
export function isKimiQuotaFailure(err: unknown): boolean {
  if (err === null || err === undefined) return false;

  // Numeric / object status codes (e.g. { status: 429 } or { statusCode: 429 }).
  if (typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    const status = obj['status'] ?? obj['statusCode'] ?? obj['code'];
    if (status === 429 || status === '429') return true;
  }

  const haystack = (() => {
    if (typeof err === 'string') return err;
    if (err instanceof Error) return `${err.name} ${err.message}`;
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  })().toLowerCase();

  return (
    haystack.includes('429') ||
    haystack.includes('rate limit') ||
    haystack.includes('rate_limit') ||
    haystack.includes('ratelimit') ||
    haystack.includes('too many requests') ||
    haystack.includes('quota')
  );
}

// ---------------------------------------------------------------------------
// Bounded-concurrency pool (module-level singleton)
// ---------------------------------------------------------------------------

interface QueuedWaiter {
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  /** Listener cleanup for the optional abort signal of a queued waiter. */
  onAbort?: () => void;
  signal?: AbortSignal;
}

let activeSlots = 0;
const waiters: QueuedWaiter[] = [];

/**
 * Build the idempotent release thunk for one acquired slot. Double-release is a
 * no-op; on release it hands the freed slot to the next FIFO waiter (if any).
 */
function makeRelease(): () => void {
  let released = false;
  return () => {
    if (released) return; // idempotent
    released = true;
    activeSlots--;
    handOffToNextWaiter();
  };
}

/**
 * If there is a free slot and a queued waiter, dequeue the head (FIFO) and grant
 * it a fresh slot. Skips waiters that were already aborted/removed.
 */
function handOffToNextWaiter(): void {
  while (activeSlots < KIMI_MAX_CONCURRENCY && waiters.length > 0) {
    const next = waiters.shift();
    if (!next) return;
    // Detach the abort listener; this waiter is being granted a slot.
    if (next.signal && next.onAbort) {
      next.signal.removeEventListener('abort', next.onAbort);
    }
    activeSlots++;
    next.resolve(makeRelease());
  }
}

/**
 * Acquire a Kimi concurrency slot. Resolves with a `release` thunk when a slot is
 * free. If all slots are busy the request is ENQUEUED (FIFO) and awaits a slot;
 * it does NOT hard-fail. If `abortSignal` aborts while still queued, the wait
 * rejects (clean cancel) and the queued entry is removed so it never consumes a
 * slot later.
 *
 * SPEC-011 §6.8 ("ao bater o teto, fila - nao falha dura").
 */
export function acquireKimiSlot(abortSignal?: AbortSignal): Promise<() => void> {
  if (abortSignal?.aborted) {
    return Promise.reject(new Error('kimi slot acquisition aborted'));
  }

  if (activeSlots < KIMI_MAX_CONCURRENCY) {
    activeSlots++;
    return Promise.resolve(makeRelease());
  }

  // Ceiling reached: enqueue (FIFO).
  return new Promise<() => void>((resolve, reject) => {
    const waiter: QueuedWaiter = { resolve, reject };
    if (abortSignal) {
      const onAbort = (): void => {
        const idx = waiters.indexOf(waiter);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error('kimi slot acquisition aborted'));
      };
      waiter.onAbort = onAbort;
      waiter.signal = abortSignal;
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }
    waiters.push(waiter);
    logger.debug(
      { activeSlots, queued: waiters.length, cap: KIMI_MAX_CONCURRENCY },
      'kimi slot queued (pool at ceiling)',
    );
  });
}

/**
 * Test-only: reset the singleton (slots + queue) between vitest cases, and
 * optionally override the cap for deterministic assertions. Rejects any queued
 * waiters so no leaked promises linger.
 */
export function _resetKimiPoolForTests(maxConcurrency?: number): void {
  for (const w of waiters.splice(0)) {
    if (w.signal && w.onAbort) w.signal.removeEventListener('abort', w.onAbort);
    w.reject(new Error('kimi pool reset'));
  }
  activeSlots = 0;
  if (maxConcurrency !== undefined) {
    KIMI_MAX_CONCURRENCY = maxConcurrency;
  }
}

/**
 * Test-only: introspect pool state.
 */
export function _kimiPoolStateForTests(): { active: number; queued: number; cap: number } {
  return { active: activeSlots, queued: waiters.length, cap: KIMI_MAX_CONCURRENCY };
}
