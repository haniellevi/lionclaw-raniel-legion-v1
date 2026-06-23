/**
 * kimi-executor.ts
 *
 * Real RuntimeExecutor for `runtime: 'kimi'` (SPEC-011 §6.1, §6.2, §6.3).
 *
 * S6: drives the ACP driver (kimi-acp/acp-driver.ts) end to end:
 *   acquireKimiSlot -> getKimiAcpDriver().createRun({...}) -> handle.send(...) ->
 *   CliAgenticResponse -> handle.close() -> releaseSlot.
 *
 * The driver streams the live `kimi acp` events to LionClaw's canonical
 * agent-runtime callbacks (onText / onThinking / onToolUse / onToolUseComplete /
 * onActivity); the executor computes cost internally via calculateCost (D6 - cost
 * lives inside the executor) and sets `runtime: 'kimi'` + `provider: 'kimi'` on the
 * result. The legacy SDK-shaped event mapper and its local wire types were
 * retired in the S10 dead-code pass; event mapping now lives in the ACP
 * translator + its golden test (kimi-acp/__tests__/acp-translator.golden.test.ts).
 *
 * Auth (SPEC-011 §1 decision 9b, §7): Kimi is FULL SUBSCRIPTION (login present),
 * with PAYG-equivalent cost flagged `subscription-equivalent-payg` (like MiniMax
 * TokenPlan). There is no api-key fallback. No login => KimiUnavailableError,
 * never a silent $0.
 *
 * Concurrency (SPEC-011 §6.8): a runtime-wide bounded pool caps concurrent Kimi
 * subprocesses; the slot is acquired BEFORE createSession and released in
 * `finally` AFTER session.close(). A 429/quota failure degrades the run with a
 * clear KimiQuotaError while the rest of the pool proceeds.
 *
 * Does NOT import from pipeline-engine, harness-engine, or security-audit-runner.
 * Does NOT read `req.permission` (bypass is structural: yoloMode auto-approves and
 * PERM_BYPASS_NO_GUARD means canUseTool is never invoked - mirrors codex-executor).
 */

import { createLogger } from '../logger';
import { calculateCost } from '../pricing';
import {
  isKimiAvailable,
  resolveKimiBinary,
  KimiUnavailableError,
  type KimiAuthMode,
} from './kimi-availability';
import {
  acquireKimiSlot,
  isKimiQuotaFailure,
  KimiQuotaError,
  KIMI_QUOTA_MESSAGE,
} from './kimi-concurrency';
import {
  buildKimiSessionTools,
  type KimiToolProfile,
} from './kimi-session-config';
import { getKimiAcpDriver } from '../kimi-acp/acp-driver';
import { startKimiMcpBridge, type KimiMcpBridge } from '../kimi-acp/mcp-http-bridge';
import type { KimiAcpProfile } from '../kimi-acp/types';
import type { CliRunHandle } from './cli-agentic/contract';
import type { AgentQueryConfig } from '../agent-config-resolver';
import type {
  RuntimeExecutor,
  AgentExecutionRequest,
  AgentExecutionResult,
} from './types';

// Re-export so callers/tests keep a single import point for the Kimi errors.
export { KimiUnavailableError } from './kimi-availability';
export { KimiQuotaError } from './kimi-concurrency';

const logger = createLogger('kimi-executor');

/**
 * Subscription model id supplied by the configured agent. In subscription mode
 * `config.model` is this id and the spawned `kimi` CLI uses the existing /login
 * session. This is the NAMESPACED id the CLI 0.15.0 accepts; the short
 * 'kimi-for-coding' is rejected ("Model not configured in config.toml").
 * Pricing remaps it to 'kimi-k2.7-code' for the cost call only (the SAME entry
 * feeds the subscription PAYG estimate - SPEC-011 decision 8).
 */
const KIMI_SUBSCRIPTION_MODEL = 'kimi-code/kimi-for-coding';
const KIMI_PRICING_MODEL = 'kimi-k2.7-code';

const PROVIDER = 'kimi';

/**
 * Apply a small "## Runtime Atual" block to the system prompt (same shape as
 * appendMinimaxTpRuntimeContext) so the agent can honestly report its runtime.
 */
function appendKimiRuntimeContext(systemPrompt: string, model: string): string {
  const runtimeBlock = [
    '',
    '',
    '## Runtime Atual',
    '',
    '- Runtime: kimi',
    '- Provider: Kimi (Moonshot) via CLI nativo',
    `- Modelo selecionado: ${model}`,
    '- Use esta informacao quando o usuario perguntar qual modelo ou runtime esta executando este agente.',
  ].join('\n');
  return `${systemPrompt || ''}${runtimeBlock}`;
}

/**
 * T2 (S6): derive the per-session Kimi tool profile from the request fields the
 * pipeline ALREADY injects - NO new pipeline code, NO frozen-path edit
 * (GROUND-TRUTH §0 invariant 2). Decision table (SPEC-011 §9):
 *
 *   pipeline-injection signal present
 *     (req.onCodexSessionCreated / req.codexSession / req.projectId)  => 'pipeline'
 *   agent with a non-empty own resolved allowlist, run standalone     => 'agent-scoped'
 *   otherwise                                                          => 'one-shot'
 *
 * The `chat` profile is NOT reachable from this agent-runtime path (the chat
 * lane is executeKimiSdkQuery in kimi-sdk/*, S5); the generator still SUPPORTS
 * `chat` and it is exercised directly by the S6 tests.
 */
function deriveKimiToolProfile(
  req: AgentExecutionRequest,
  config: AgentQueryConfig,
): KimiToolProfile {
  // Pipeline-injection signals (agent-runtime/types.ts L64/L71/L79).
  if (req.onCodexSessionCreated || req.codexSession || req.projectId) {
    return 'pipeline';
  }
  // Standalone agent run with its own resolved allowlist => agent-scoped.
  if (config.allowedTools.length > 0) {
    return 'agent-scoped';
  }
  return 'one-shot';
}

/**
 * Build a sanitized child env: copy the base env minus ANTHROPIC_* (this is not a
 * Claude-compat path). Kimi is FULL SUBSCRIPTION: it rides the CLI /login session,
 * so no api-key env is injected.
 */
function buildKimiEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.startsWith('ANTHROPIC_')) continue;
    env[key] = value;
  }
  return env;
}

async function run(
  req: AgentExecutionRequest,
  config: AgentQueryConfig,
): Promise<AgentExecutionResult> {
  // Early-out: never spawn if already aborted.
  if (req.abortController.signal.aborted) {
    throw new KimiUnavailableError('kimi run aborted before start');
  }

  const startedAt = Date.now();

  // --- T4: auth/cost mode resolution (full subscription, no api-key fallback) ---
  const availability = await isKimiAvailable();
  const authMode: KimiAuthMode = availability.authMode;

  if (authMode === 'none') {
    throw new KimiUnavailableError(
      'Kimi nao esta autenticado. Rode `/login` na CLI do Kimi (assinatura) antes de usar subagents runtime=kimi.',
    );
  }

  // --- T15: acquire a slot BEFORE spawning so a queued run holds no subprocess ---
  let releaseSlot: () => void;
  try {
    releaseSlot = await acquireKimiSlot(req.abortController.signal);
  } catch {
    // Abort while queued -> cancel path, no spawn.
    throw new KimiUnavailableError('kimi run aborted while waiting for a concurrency slot');
  }

  const binary = await resolveKimiBinary();

  // --- T5: thinking ---
  // The ACP `session/new` config default carries the model's thinking mode
  // (K2.7 Code is forced-on server-side); the driver does NOT override it. The
  // boolean below is kept only for contract parity (CliRunOptions.thinking) and is
  // ignored by the driver until a probe proves session/new accepts a thinking
  // param (GROUND-TRUTH §2, SPEC §6.1). Derive it from the agent preference so the
  // value is honest, without the removed SDK helper.
  const thinking = config.thinking === 'enabled';

  // --- T8 (S6): per-session tool gate ---
  // Derive the profile from the request fields the pipeline already injects and
  // reconcile the system prompt so it never announces a tool absent from the live
  // session (SPEC-011 §9, N6). Tool-bearing profiles (chat, agent-scoped) expose their
  // materialized `externalTools` to `kimi acp` via the localhost HTTP-MCP bridge
  // (SPEC-BRIDGE): a dep-free loopback MCP server started for the materialized tool set
  // and torn down in the `finally`. pipeline / one-shot materialize zero tools and stay
  // `mcpServers: []` (no bridge). `sessionTools.systemPrompt` is the honesty-reconciled
  // prompt the leading block uses; the agent-scoped allowlist announcements are KEPT
  // because the session REALLY has the tools (DB7 un-strip).
  const kimiProfile = deriveKimiToolProfile(req, config);
  const sessionTools = await buildKimiSessionTools({
    profile: kimiProfile,
    config,
    cwd: req.cwd,
    abortController: req.abortController,
    ...(req.projectId ? { projectId: req.projectId } : {}),
  });

  // Bridge + handle declared BEFORE the try so the single `finally` (slot release) ALSO
  // covers a bridge-start / createRun throw: the bridge is started and the ACP run created
  // INSIDE the try, so any throw there still hits the `finally` bridge-stop + releaseSlot
  // (no port leak, no slot leak on the error path, SPEC-BRIDGE §5.2 / DB5). The slot is
  // already acquired ABOVE (before the bridge); it is released AFTER handle.close() +
  // bridge.stop() at the end (unchanged ordering).
  let bridge: KimiMcpBridge | null = null;
  let handle: CliRunHandle | undefined;

  // --- T10: cancellation wiring ---
  // The driver owns abort internally (it wires `abortSignal` -> `session/cancel`
  // NOTIFICATION + finish('cancelled') inside its runTurn). We RELY on that and do
  // NOT call handle.interrupt() here, so abort sends exactly ONE session/cancel
  // notification (SPEC §6.1 deferral #5). We KEEP setting the `aborted` flag so the
  // catch classifies a cancel ahead of the quota substring match.
  let aborted = false;
  const onAbort = (): void => {
    aborted = true;
  };
  if (req.abortController.signal.aborted) {
    onAbort();
  } else {
    req.abortController.signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    // Start a bridge ONLY when the profile materialized tools (SPEC-BRIDGE §5.2, DB5). The
    // deriveKimiToolProfile table makes this true ONLY for `agent-scoped` (a standalone run
    // with a non-empty Lion allowlist); `pipeline` and `one-shot` materialize zero tools
    // (kimi-session-config.ts), so the guard skips the bridge and the run stays
    // `mcpServers: []`. Started inside the try so a bridge-start / createRun throw still hits
    // the `finally` bridge-stop (nested-in-handle lifetime, no port leak).
    if (sessionTools.externalTools.length > 0) {
      bridge = await startKimiMcpBridge({
        tools: sessionTools.externalTools,
        serverName: 'LionClaw Bridge',
      });
    }

    // --- T6: create the ACP run (the SAME singleton across chat + pipeline + one-shot
    // so the KI-2 cap is shared, SPEC §6.4). The driver owns the kimi acp subprocess,
    // the initialize/session/new handshake, the permission auto-reply, the KI-3
    // termination contract, and the surgical async close. `mcpServers` carries the single
    // HTTP-MCP bridge entry for the agent-scoped profile (SPEC-BRIDGE §5.2); pipeline /
    // one-shot stay `mcpServers: []` (no bridge). ---
    const driver = getKimiAcpDriver();
    const acpProfile: KimiAcpProfile = kimiProfile;
    handle = await driver.createRun({
      workDir: req.cwd,
      // Pass config.model THROUGH unchanged: subscription supplies the configured id
      // (uses the /login session). The driver does not override the model; hardcoding
      // the metered id would route to the paid API and destroy inheritance (SPEC-011
      // §1 decision 4, §6.4).
      model: config.model,
      // Kept for contract parity only (the driver ignores it; see T5 above).
      thinking,
      // The executor composes the leading prompt itself (below); the driver passes the
      // prompt straight through as the `prompt:[{type:'text'}]` block.
      systemPrompt: '',
      ...(binary ? { executable: binary } : {}),
      env: buildKimiEnv(),
      abortSignal: req.abortController.signal,
      // Profile + lifecycle scope (KimiAcpRunOptions extras, kimi-acp/types.ts).
      profile: acpProfile,
      surface: req.projectId ? 'pipeline' : 'agent',
      ownerKind: req.projectId ? 'pipeline' : 'agent',
      runId: req.projectId ? `${req.projectId}:${req.agentId ?? 'agent'}` : `kimi-${Date.now()}`,
      ...(req.projectId ? { projectId: req.projectId } : {}),
      ...(req.agentId ? { agentId: req.agentId } : {}),
      // The single HTTP-MCP bridge entry (SPEC-BRIDGE §5.2). An empty tool set
      // (pipeline / one-shot) leaves the session with no bridge and `mcpServers: []`.
      mcpServers: bridge ? [bridge.mcpServerEntry] : [],
    });

    // Inject Kimi runtime context into the system prompt (same shape as
    // appendMinimaxTpRuntimeContext). The agentic CLI takes its instructions from the
    // prompt content: we prepend the resolved system prompt + runtime context as a
    // leading "## Instrucoes do agente" block to the user prompt for the first turn.
    //
    // S6: use the HONESTY-RECONCILED prompt (sessionTools.systemPrompt), which has
    // any announcement of a non-materialized tool stripped, instead of the raw
    // config.systemPrompt (SPEC-011 §9 last bullet).
    const systemPromptWithContext = appendKimiRuntimeContext(sessionTools.systemPrompt, config.model);
    const leadingPrompt = systemPromptWithContext.trim().length > 0
      ? `## Instrucoes do agente\n\n${systemPromptWithContext}\n\n## Tarefa\n\n${req.prompt}`
      : req.prompt;

    // --- T7: drive the turn ---
    const cliResponse = await handle.send(
      leadingPrompt,
      {
        onText: req.onText,
        onThinking: req.onThinking,
        onToolUse: req.onToolUse,
        onToolUseComplete: req.onToolUseComplete,
        onActivity: req.onActivity,
      },
      req.abortController.signal,
    );

    const durationMs = Date.now() - startedAt;

    // --- T8: cost ---
    // Kimi is FULL SUBSCRIPTION: every run is the PAYG-equivalent estimate
    // (flagged `subscription-equivalent-payg`, like MiniMax TokenPlan).
    const usageReported = cliResponse.usage.inputTokens > 0 || cliResponse.usage.outputTokens > 0;
    const pricingModel = config.model === KIMI_SUBSCRIPTION_MODEL ? KIMI_PRICING_MODEL : config.model;

    // Defensive subscription path: text produced but zero usage reported.
    if (!usageReported && cliResponse.content.length > 0) {
      logger.warn(
        { agentId: req.agentId, model: config.model },
        'kimi (subscription): produced text but zero tokens - marking usage as unreported',
      );
      return {
        output: cliResponse.content,
        metrics: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          toolUses: cliResponse.toolUses,
          apiRequests: 1,
          costUsd: 0,
          durationMs,
          costStatus: 'unknown',
          tokenStatus: 'not_reported',
          costUnknownReason: 'no-usage-reported',
        },
        model: config.model,
        runtime: 'kimi',
        provider: PROVIDER,
        metadata: {
          costEstimationKind: 'subscription-equivalent-payg',
        },
      };
    }

    const costUsd = calculateCost(
      pricingModel,
      cliResponse.usage.inputTokens,
      cliResponse.usage.outputTokens,
      cliResponse.usage.cacheReadTokens,
      cliResponse.usage.cacheCreationTokens,
    );

    logger.info(
      {
        agentId: req.agentId,
        model: config.model,
        authMode,
        inputTokens: cliResponse.usage.inputTokens,
        outputTokens: cliResponse.usage.outputTokens,
        costUsd,
        durationMs,
        toolUses: cliResponse.toolUses,
        status: cliResponse.status,
      },
      'kimi executor finished',
    );

    // --- T9: build and return the result ---
    return {
      output: cliResponse.content,
      metrics: {
        inputTokens: cliResponse.usage.inputTokens,
        outputTokens: cliResponse.usage.outputTokens,
        cacheReadTokens: cliResponse.usage.cacheReadTokens,
        cacheCreationTokens: cliResponse.usage.cacheCreationTokens,
        toolUses: cliResponse.toolUses,
        apiRequests: 1,
        costUsd,
        durationMs,
      },
      model: config.model,
      runtime: 'kimi',
      provider: PROVIDER,
      metadata: { costEstimationKind: 'subscription-equivalent-payg' as const },
    };
  } catch (err) {
    // An explicit abort always wins over substring-based quota classification:
    // an abort-driven SDK error could incidentally carry "429"/"quota" wording,
    // so we check `aborted` BEFORE isKimiQuotaFailure to keep the clean cancel path.
    if (aborted) {
      throw new KimiUnavailableError('kimi run cancelled');
    }
    // --- T15: quota classification ---
    if (isKimiQuotaFailure(err)) {
      logger.warn({ agentId: req.agentId, err }, 'kimi run hit quota / rate limit');
      throw new KimiQuotaError(KIMI_QUOTA_MESSAGE, { cause: err });
    }
    throw err;
  } finally {
    req.abortController.signal.removeEventListener('abort', onAbort);
    // Always tear the subprocess down (the kimi run is self-owned; there is NO
    // pipeline-injected session for kimi - SPEC-011 §4.2 P1), THEN release the slot.
    // The driver's async close() kills the `kimi acp` process and unregisters the
    // lifecycle handle (same order as before: close THEN releaseSlot). `handle` may be
    // undefined if createRun threw before assigning it (the bridge-stop still runs).
    if (handle) {
      try {
        await handle.close();
      } catch (closeErr) {
        logger.warn({ agentId: req.agentId, closeErr }, 'kimi acp handle.close() failed');
      }
    }
    // Stop the localhost HTTP-MCP bridge in the SAME teardown as handle.close() so it is
    // never leaked (nested-in-handle lifetime, SPEC-BRIDGE DB5). Best-effort: a stop()
    // rejection is logged, never thrown, and never masks the original error.
    if (bridge) {
      try {
        await bridge.stop();
      } catch (bridgeErr) {
        logger.warn({ agentId: req.agentId, bridgeErr }, 'kimi acp bridge.stop() failed');
      }
    }
    releaseSlot();
  }
}

export const kimiExecutor: RuntimeExecutor = { run };
