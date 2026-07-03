/**
 * SPEC-011 §5 / SPEC-009 §8 De/Para + §8.2 fallback - the SINGLE per-surface Codex session selector.
 *
 * Every executor-side Codex surface (agent-runtime, chat, one-shot, codex-agents-mcp standalone)
 * resolves its session through `resolveCodexSessionForRun`. It reads the codexOfficial* flag ONCE at
 * session-create time and returns EITHER the legacy bridge `CodexSession` (flag off / surface off,
 * byte-identical to today) OR the official App Server driver's SYNC-close `CodexSession`-compat
 * adapter (flag on for that surface). It NEVER mixes legacy and official within one returned session.
 *
 * Hard invariants (GROUND-TRUTH §0):
 *  - Flag OFF byte-identical: `!isSurfaceOfficial(surface, cfg)` => `createCodexSession(bridgeOptions)`
 *    with the EXACT options the caller passes today (incl. ownerKind/ownerId carried VERBATIM inside
 *    bridgeOptions - never lifted to top-level args, so the legacy `'pipeline'` default / explicit
 *    `'chat'` survives - BLOCKER FIX, SPRINT-S9 T2).
 *  - Sync close: the returned value is ALWAYS typed as `CodexSession` (codex-bridge L153-158) whose
 *    `close(): void` is SYNCHRONOUS. The pipeline / chat / one-shot finally blocks call close()
 *    without awaiting; an async close would leak. The official branch returns S8's sync-close adapter.
 *  - §8.2 fallback: on official creation failure, if `cfg.fallbackToBridge`, fall back to the bridge
 *    ONCE (sandbox carried verbatim) and log a TRUTHFUL `{ surface, implementation_original,
 *    implementation_used, reason }`; never hide a secret leak / sandbox divergence / cleanup failure.
 *    With fallbackToBridge off, the original error (CodexAuthError / CodexUnavailableError) rethrows.
 *
 * This helper lives in `agent-runtime/` (a NEW file, not a frozen path). It IMPORTS the S7 factory +
 * the S8 official driver's sync-close adapter; it does NOT edit the frozen `codex-runtime/` drivers,
 * the bridge, or the pipeline-engine.
 */

import { createCodexSession } from '../codex-bridge';
import type {
  CodexBridgeOptions,
  CodexSession,
} from '../codex-bridge';
import { createCodexDriver } from '../codex-runtime/factory';
import {
  readCodexOfficialConfig,
  isSurfaceOfficial,
  toFactorySettings,
} from '../codex-runtime/official-config';
import type {
  CodexOfficialConfig,
  CodexSelectableSurface,
} from '../codex-runtime/official-config';
import type {
  CodexDriver,
  CodexMcpProfile,
  CodexOwnerKind,
  CodexRunHandle,
  CodexRunOptions,
  CodexRunSessionKey,
  CodexSurface,
  LegacyCompatCodexSession,
} from '../codex-runtime/types';
import { createLogger } from '../logger';

const logger = createLogger('codex-session-factory');

/**
 * Process-level cache of the official driver, keyed by driver NAME (the `codexOfficialDriver`
 * value, e.g. `'official-app-server'`).
 *
 * WHY a singleton (MAJOR fix, validator finding 1): each `OfficialAppServerDriver` owns its OWN
 * private `CodexLifecycleRegistry` (official-app-server-driver.ts). If we constructed a fresh
 * driver on every `resolveCodexSessionForRun` call, the run would register into a registry that is
 * immediately orphaned when the factory returns only the sync-close adapter and discards the driver
 * reference. That made `closeScope` / `hasActiveRun` / `shutdown` unreachable in production (the
 * S8 lifecycle machinery would be dead code), so SPEC-009 §8.2 "rollback fecha runs oficiais ativos
 * por scope" and the idle/no-accumulation gate were NOT achievable as wired. Memoizing the driver
 * makes its registry persist across resolves, so the rollback hook (T-fix, ipc/settings.ts) can
 * close the SAME runs the resolves registered.
 *
 * `codex-runtime/factory.ts` is FROZEN (SPRINT-S9 §3.4), so the memoization lives HERE in the
 * non-frozen `agent-runtime/` helper, reusing the frozen `createCodexDriver(...)` exactly once per
 * driver name. The cache is in-RAM only (mirrors pipeline-shared/lock.ts: a process restart =
 * implicit reset); with the flag OFF (default) it is never populated.
 */
const officialDriverCache = new Map<string, CodexDriver>();

/**
 * Get (constructing once) the cached official driver for the active config. Returns the SAME
 * instance for the same driver name so its lifecycle registry persists across resolves.
 */
function getOfficialCodexDriver(cfg: CodexOfficialConfig): CodexDriver {
  const cached = officialDriverCache.get(cfg.driver);
  if (cached) return cached;
  const driver = createCodexDriver(toFactorySettings(cfg));
  officialDriverCache.set(cfg.driver, driver);
  return driver;
}

/**
 * The non-chat official surfaces a rollback closes (SPEC-009 §6.9, §8.2): pipeline + one-shot +
 * standalone agent runs (lifecycle surface `codex-agents-mcp`). Chat is NEVER closed by a rollback
 * (the chat session is owned by `ownerKind:'chat'` and survives a pipeline-scoped reset, exactly
 * like the bridge's `resetCodexPool` leaving chat alive).
 */
const ROLLBACK_SCOPES: ReadonlyArray<{ surface: CodexSurface }> = [
  { surface: 'pipeline' },
  { surface: 'one-shot' },
  { surface: 'codex-agents-mcp' },
];

/**
 * Rollback hook (MAJOR fix). Called by `ipc/settings.ts` when `codexOfficialEnabled` flips
 * true -> false (SPEC-009 §8.2 "rollback fecha runs oficiais ativos por scope antes de voltar ao
 * bridge"; SPEC-011 §10 rollback without migration). Closes every ACTIVE official run on the
 * NON-CHAT surfaces (pipeline / one-shot / standalone agent) by scope.
 *
 * NEVER closes the chat scope: no `ownerKind:'chat'` or `surface:'chat'` scope is ever issued here,
 * and we deliberately do NOT call `driver.shutdown()` (which would close ALL runs including the live
 * chat session). The chat session keeps its existing lifetime exactly like the bridge's
 * `resetCodexPool` leaving chat alive. The singleton driver is intentionally KEPT (not cleared) so
 * (a) the still-active chat official run keeps working until the chat path closes it, and (b) a
 * later re-enable reuses the SAME driver/registry (continuity). New runs created while the flag is
 * off never reach this driver - they read the off flag and resolve to the bridge.
 *
 * A no-op when no official driver was ever constructed (flag was never on this process). After this
 * returns, the driver's registry reports zero active runs for the closed non-chat scopes (no
 * session/process accumulation past the rollback).
 */
export async function rollbackOfficialCodexSurfaces(reason: string): Promise<void> {
  if (officialDriverCache.size === 0) return; // flag was never on; nothing to close.
  for (const driver of officialDriverCache.values()) {
    for (const scope of ROLLBACK_SCOPES) {
      try {
        await driver.closeScope(scope, reason);
      } catch (err) {
        logger.warn(
          {
            reason,
            surface: scope.surface,
            err: err instanceof Error ? err.message : String(err),
          },
          'rollbackOfficialCodexSurfaces: closeScope failed for a pipeline scope (continuing)',
        );
      }
    }
  }
}

/** Test-only: clear the cached official driver(s) so a test starts from a clean singleton. */
export function __resetOfficialCodexDriverCacheForTests(): void {
  officialDriverCache.clear();
}

export interface ResolveCodexSessionArgs {
  /**
   * The surface axis the flag selects against (`chat` | `pipeline` | `one-shot` | `codex-agents-mcp`
   * | `agent-scoped`). `agent-scoped` is a standalone agent run (no pipeline-owned session).
   */
  surface: CodexSelectableSurface;
  /** The structural MCP profile the official driver applies for this surface (S8 mcp-profiles). */
  mcpProfile: CodexMcpProfile;
  /**
   * The EXACT options the surface passes to `createCodexSession` today. ownerKind/ownerId/projectId
   * live INSIDE here (CodexBridgeOptions carries them) so the legacy branch returns them VERBATIM.
   */
  bridgeOptions: CodexBridgeOptions;
  /**
   * Fase A (aditivo, default-OFF): quando `true`, a falha do driver oficial NAO cai no bridge - o
   * erro original (CodexAuthError / CodexUnavailableError) e re-lancado. So a surface do no do
   * workflow passa este flag. Undefined / false -> comportamento de fallback legado inalterado.
   */
  disableBridgeFallback?: boolean;
  /**
   * Fase A (aditivo, default-OFF): quando `true`, isola o MCP global do spawn oficial (CODEX_HOME
   * dedicado). So o no do workflow passa este flag. Undefined / false -> spawn byte-identico ao legado.
   */
  disableGlobalMcp?: boolean;
}

/**
 * A fixed runId per process boot for the official lifecycle key. The pipeline keys its own session
 * map by `${agentId}:${phaseNumber}`; the official driver only needs a stable, collision-free run
 * identity within the dedicated process scope (`ownerKind + mcpProfile + projectId` per S8 T7). Using
 * a per-resolve uuid keeps each resolved session a fresh run while staying scope-correct.
 */
function freshRunId(): string {
  return `s9-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Map the factory's selectable surface to the S8 lifecycle `CodexSurface`. `'agent-scoped'` is a
 * profile, not a lifecycle surface; a standalone agent run is scoped as a `codex-agents-mcp` surface
 * (SPEC-009 §8.1: standalone agent runs are owned like the codex-agents-mcp delegation path).
 */
function toLifecycleSurface(surface: CodexSelectableSurface): CodexSurface {
  return surface === 'agent-scoped' ? 'codex-agents-mcp' : surface;
}

/**
 * Narrow a `CodexDriver` to one exposing the `toLegacyCodexSession(handle)` sync-close adapter. Both
 * S7/S8 drivers expose it; it is intentionally NOT on the `CodexDriver` interface (the interface is a
 * frozen S7/S8 type we do not edit), so we detect it structurally instead of widening the type.
 */
interface DriverWithLegacyAdapter extends CodexDriver {
  toLegacyCodexSession(handle: CodexRunHandle): LegacyCompatCodexSession;
}

function hasLegacyAdapter(driver: CodexDriver): driver is DriverWithLegacyAdapter {
  return (
    typeof (driver as Partial<DriverWithLegacyAdapter>).toLegacyCodexSession === 'function'
  );
}

/**
 * Build the official run key from the bridge options + surface/profile. ownerKind/ownerId come from
 * `bridgeOptions` (absent ownerKind => the bridge's legacy `'pipeline'` default, mirrored here so the
 * official scope keys consistently with what the legacy branch would have used).
 */
function buildRunKey(args: ResolveCodexSessionArgs): CodexRunSessionKey {
  const ownerKind: CodexOwnerKind =
    args.bridgeOptions.ownerKind === 'chat' ? 'chat' : 'pipeline';
  return {
    surface: toLifecycleSurface(args.surface),
    projectId: args.bridgeOptions.projectId,
    runId: freshRunId(),
    ownerKind,
    ownerId: args.bridgeOptions.ownerId,
    mcpProfile: args.mcpProfile,
  };
}

function buildRunOptions(args: ResolveCodexSessionArgs): CodexRunOptions {
  const b = args.bridgeOptions;
  return {
    key: buildRunKey(args),
    model: b.model,
    cwd: b.cwd,
    systemPrompt: b.systemPrompt,
    approvalPolicy: b.approvalPolicy ?? 'never',
    sandbox: b.sandbox ?? 'workspace-write',
    reasoningEffort: b.reasoningEffort,
    timeoutMs: b.timeoutMs,
    idleTimeoutMs: b.idleTimeoutMs,
    // Fase A passthrough (aditivo, default-undefined): so o no do workflow os repassa. Quando
    // undefined, as run options ficam byte-identicas as de hoje.
    disableBridgeFallback: args.disableBridgeFallback,
    disableGlobalMcp: args.disableGlobalMcp,
  };
}

/**
 * Resolve the Codex session for a run. Returns a `CodexSession`-typed value with SYNC close().
 * NEVER mixes legacy + official within one session.
 */
export async function resolveCodexSessionForRun(
  args: ResolveCodexSessionArgs,
): Promise<CodexSession> {
  const cfg = readCodexOfficialConfig();

  // Flag off (or this surface off): the IDENTICAL legacy path, byte-identical to today. bridgeOptions
  // already carries ownerKind/ownerId/projectId, so this is the exact call each surface makes today.
  if (!isSurfaceOfficial(args.surface, cfg)) {
    return createCodexSession(args.bridgeOptions);
  }

  // Official path. Resolve the CACHED driver (singleton per driver name) so its lifecycle registry
  // persists across resolves and the rollback hook can close the SAME runs (MAJOR fix). Then create
  // a run.
  try {
    const driver = getOfficialCodexDriver(cfg);
    const handle = await driver.createRun(buildRunOptions(args));
    if (!hasLegacyAdapter(driver)) {
      // Defensive: a driver without the sync-close adapter cannot satisfy the pipeline contract.
      throw new Error(
        `codex driver '${driver.implementation}' does not expose toLegacyCodexSession()`,
      );
    }
    // The adapter is structurally a CodexSession (threadId + send + reply + sync close(): void).
    return driver.toLegacyCodexSession(handle) as CodexSession;
  } catch (err) {
    // Fase A (aditivo, default-OFF): so a surface do no opta por sair do fallback. Quando
    // `disableBridgeFallback` e undefined/false, a condicao e identica a original
    // (`cfg.fallbackToBridge && true` === `cfg.fallbackToBridge`) -> byte-identico para os demais.
    if (cfg.fallbackToBridge && !args.disableBridgeFallback) {
      const reason = err instanceof Error ? err.message : String(err);
      // SPEC-009 §8.2 structured fallback log. runId is omitted (AgentExecutionRequest carries none -
      // GROUND-TRUTH §2). The reason is TRUTHFUL; a CodexAuthError message is surfaced here, never
      // swallowed silently. sandbox parity is preserved because bridgeOptions.sandbox is carried
      // verbatim into the bridge fallback call below.
      logger.warn(
        {
          surface: args.surface,
          implementation_original: cfg.driver,
          implementation_used: 'legacy-bridge',
          reason,
        },
        'codex official session create failed; falling back to legacy bridge (SPEC-009 §8.2)',
      );
      return createCodexSession(args.bridgeOptions);
    }
    // No fallback: rethrow the original error unchanged (CodexAuthError/CodexUnavailableError
    // propagate so the caller's existing error handling fires).
    throw err;
  }
}
