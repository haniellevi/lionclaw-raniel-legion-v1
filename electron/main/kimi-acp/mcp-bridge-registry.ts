/**
 * mcp-bridge-registry.ts - process-singleton registry of LIVE Kimi MCP bridges (SPEC-BRIDGE section 3.2).
 *
 * The leak-safety net for the HTTP bridge, the analogue of the KI-2 process reaper
 * (`acp-lifecycle-registry.ts`): a bridge is a process-holding resource (an open `http.Server` plus a
 * kept-alive idle SSE socket), so a leaked bridge is the SAME class of resource leak as a leaked
 * `kimi acp` child process. A `KimiAcpRunHandle` close stops its own bridge (the nested-in-handle net,
 * DB5); this registry is the BACKSTOP so a bridge whose owning caller was torn down abnormally can
 * still be reaped at app quit via `stopAll()`.
 *
 * MIRRORS `KimiAcpLifecycleRegistry`: a keyed `Map`, NEVER persisted (a process restart = implicit
 * reset, so a leaked idle server dies with the main process and there is no cross-restart leak).
 * PURE bookkeeping plus a best-effort async `stopAll()`. It does NOT auto-reap a live bridge on the
 * cap: a live bridge backs a live run, so reaping it would break an in-flight tool call; the cap is a
 * DIAGNOSTIC ceiling, not a killer.
 *
 * NEW isolated module (additive). Touches no frozen path; never imports from codex-runtime/ or
 * pipeline-engine/. Relative imports only, TypeScript strict, no `any`.
 */

import type { KimiMcpBridge } from './mcp-http-bridge';
import { createLogger } from '../logger';

const logger = createLogger('kimi-acp:mcp-bridge-registry');

/**
 * Diagnostic ceiling (KI-2 mirror). One above worst-case reality: the live-PROCESS cap is
 * `MAX_LIVE_KIMI_ACP_PROCESSES = 6` (`acp-lifecycle-registry.ts`), NOT the `KIMI_MAX_CONCURRENCY = 3`
 * slot pool, so the worst case is up to 6 agent-scoped handles plus 1 chat handle = 7 concurrent
 * tool-bearing bridges; `8` sits one above with headroom. A bridge-per-tool-bearing-run never
 * approaches this; exceeding it signals a leak to investigate. The cap does NOT auto-reap (a live
 * bridge backs a live run; reaping it would break an in-flight tool call).
 */
export const MAX_LIVE_BRIDGES = 8;

export class KimiBridgeRegistry {
  private readonly bridges = new Map<string, KimiMcpBridge>();

  /**
   * Register a live bridge under its `bridgeId`. Warns (does NOT reap) if the live count is already
   * at the diagnostic cap - a leak signal, not a kill trigger.
   */
  register(bridge: KimiMcpBridge): void {
    if (this.bridges.size >= MAX_LIVE_BRIDGES) {
      logger.warn(
        { live: this.bridges.size, cap: MAX_LIVE_BRIDGES, bridgeId: bridge.bridgeId },
        'KI-2 bridge cap: live bridge count at/over the diagnostic ceiling (no auto-reap; investigate a possible leak)',
      );
    }
    this.bridges.set(bridge.bridgeId, bridge);
    logger.debug({ bridgeId: bridge.bridgeId, live: this.bridges.size }, 'kimi mcp bridge registered');
  }

  /**
   * Remove a bridge by id (called by the bridge's own `stop()` so a normal stop deregisters and
   * `stopAll()` is idempotent against it). A bridge already gone is a no-op.
   */
  remove(bridgeId: string): void {
    this.bridges.delete(bridgeId);
  }

  /** Count of live bridges (diagnostics + the cap guard). */
  size(): number {
    return this.bridges.size;
  }

  /**
   * Stop + remove every live bridge (the driver-shutdown / app-quit forced-reap backstop).
   * Best-effort: a snapshot of the values is awaited one at a time inside a try/catch so one
   * `stop()` rejecting never aborts the rest, then the map is cleared. Never throws.
   */
  async stopAll(): Promise<void> {
    const snapshot = [...this.bridges.values()];
    for (const bridge of snapshot) {
      try {
        await bridge.stop();
      } catch (err) {
        logger.warn({ err, bridgeId: bridge.bridgeId }, 'kimi mcp bridge stopAll(): a stop() rejected (ignored)');
      }
    }
    this.bridges.clear();
  }
}

// ---- module singleton (mirrors getKimiAcpDriver()) ----

let cachedRegistry: KimiBridgeRegistry | null = null;

/**
 * The lazily-constructed process singleton. `startKimiMcpBridge` registers into this; the
 * `before-quit` hook (and the optional `KimiAcpDriver.shutdown()`) call its `stopAll()`.
 */
export function getKimiBridgeRegistry(): KimiBridgeRegistry {
  if (!cachedRegistry) {
    cachedRegistry = new KimiBridgeRegistry();
  }
  return cachedRegistry;
}
