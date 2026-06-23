// SPEC-011 §6.2, §6.5, §7: chat-owned Kimi session.
//
// S6: the chat lane drives the ACP driver (getKimiAcpDriver().createRun -> handle),
// the SAME singleton the pipeline + one-shot lanes use (shared KI-2 cap, §6.4). The
// driver owns the `kimi acp` subprocess, the initialize/session/new handshake, the
// permission auto-reply (Field B bypass, §4.1), the KI-3 termination contract, and the
// surgical async close. The chat surface defaults it carries:
//   workDir:    getAgentCwd(isOnboarding)
//   env:        sanitized base env (minus ANTHROPIC_*); Kimi is FULL SUBSCRIPTION
//               and rides the CLI /login session (no api-key env)
//   runId:      the chat sessionId (lifecycle scope, surface/ownerKind:'chat')
//
// The agentic CLI takes its instructions from the prompt content, so chat
// instructions ride the FIRST turn as a leading "## Instrucoes do agente" block
// (same approach as kimi-executor). The system prompt comes from
// `buildSystemPrompt(agentId)` so the agent inherits global rules, memory, and
// per-agent overrides exactly like the Claude / Codex chat lanes.
//
// Tool surface (SPEC-BRIDGE §5.1, DB5/DB7): the chat lane's `externalTools`
// (lion_run_subagent + lion_ask_user_question + the core MCP catalog) are exposed to
// `kimi acp` via the localhost HTTP-MCP bridge - a dep-free loopback MCP server
// (kimi-acp/mcp-http-bridge.ts) started for the materialized tool set and torn down on
// close(). The single bridge entry rides `session/new mcpServers`, so the session REALLY
// has the tools; the HONESTY-RECONCILED prompt from buildKimiSessionTools therefore
// ANNOUNCES them (materializedNames is non-empty and matches; N6 / DB7 un-strip). An
// empty tool set (no catalog, no subagent) stays no-bridge / `mcpServers: []`.
//
// IMPORTANT (SPEC-011 §6.8 / §7): we do NOT relocate the Kimi home / shareDir.
// Auth lives in the CLI home (~/.kimi); a relocated empty home would break
// `isLoggedIn()`. We never pass `shareDir`.

import { getAgentCwd } from "../paths";
import { buildSystemPrompt, loadGeneratedAgentContext } from "../prompt-builder";
import { createLogger } from "../logger";
import { getKimiAcpDriver } from "../kimi-acp/acp-driver";
import { startKimiMcpBridge, type KimiMcpBridge } from "../kimi-acp/mcp-http-bridge";
import { buildKimiSessionTools } from "../agent-runtime/kimi-session-config";
import {
  isKimiAvailable,
  resolveKimiBinary,
  KimiUnavailableError,
} from "../agent-runtime/kimi-availability";
import type { AgentQueryConfig } from "../agent-config-resolver";
import type { CliAgenticResponse, CliStreamCallbacks } from "../agent-runtime/cli-agentic/contract";

const logger = createLogger("kimi-sdk-session");

/**
 * Subscription model id (uses the CLI /login session, no metered API). The
 * NAMESPACED id the CLI 0.15.0 accepts; the short 'kimi-for-coding' is rejected
 * ("Model not configured in config.toml").
 */
const KIMI_SUBSCRIPTION_MODEL = "kimi-code/kimi-for-coding";

export interface CreateChatKimiSessionOptions {
  /** Active chat sessionId. Used for diagnostics only. */
  sessionId: string;
  /** Selected model slug. Resolved from OrchestratorSelection. */
  model: string;
  /** Optional agentId. When present, agent-specific RULES.md is included. */
  agentId?: string;
  /** True for the onboarding flow; controls getAgentCwd and read-only behavior. */
  isOnboarding?: boolean;
}

export interface ChatKimiSession {
  /**
   * Drive one chat turn through the Kimi session, translating wire events to the
   * supplied CliStreamCallbacks. The system prompt is injected as a leading
   * block ONLY on the first send of the session.
   */
  send(
    prompt: string,
    callbacks: CliStreamCallbacks,
    abortSignal: AbortSignal,
  ): Promise<CliAgenticResponse>;
  /** ASYNC teardown of the underlying subprocess (awaited in the run's finally). */
  close(): Promise<void>;
}

/**
 * Build a sanitized child env (mirror kimi-executor.buildKimiEnv): copy the base
 * env minus ANTHROPIC_*. Kimi is FULL SUBSCRIPTION and rides the CLI /login
 * session, so no api-key env is injected.
 */
function buildKimiEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("ANTHROPIC_")) continue;
    env[key] = value;
  }
  return env;
}

export async function createChatKimiSession(
  opts: CreateChatKimiSessionOptions,
): Promise<ChatKimiSession> {
  // Auth resolution (full subscription, no api-key fallback). No login =>
  // KimiUnavailableError (never a silent no-op chat lane).
  const availability = await isKimiAvailable();
  if (availability.authMode === "none") {
    throw new KimiUnavailableError(
      "Kimi nao esta autenticado. Rode `/login` na CLI do Kimi (assinatura) antes de selecionar Kimi como orquestrador.",
    );
  }

  const binary = await resolveKimiBinary();
  const isOnboarding = opts.isOnboarding ?? false;
  const workDir = getAgentCwd(isOnboarding);
  // Thinking is taken from the ACP `session/new` config default (server-side); the
  // driver does not override it. The boolean below is kept only for contract parity
  // (the driver ignores it, SPEC §6.2). Chat has no per-agent preference.
  const thinking = false;

  // System prompt for the chat lane. Built once at session creation; it is the
  // SAME prompt the Claude / Codex chat lanes inherit (global rules + memory +
  // per-agent overrides), and it is the input to the honesty reconciliation.
  const lionPrompt = buildSystemPrompt(opts.agentId, {
    isOnboarding,
    model: opts.model,
  });
  // Identity parity (owner directive): the Claude Agent SDK auto-reads ~/.lionclaw/CLAUDE.md (the
  // consolidated SOUL+RULES+USER+MEMORY persona) from the CWD; the Kimi CLI does NOT, so prepend the
  // SAME generated context here. Read fresh each session (watcher keeps it current). Onboarding
  // excludes it. The combined prompt then flows through honesty reconciliation + the first turn.
  const agentContext = isOnboarding ? "" : loadGeneratedAgentContext();
  const chatSystemPrompt = agentContext ? `${agentContext}\n\n${lionPrompt}` : lionPrompt;

  // SPEC-011 §9: materialize the FULL Lion surface for the chat profile
  // (lion_run_subagent + lion_ask_user_question + the core MCP catalog) and get
  // the honesty-reconciled prompt back. The chat orchestrator is not a DB seed
  // agent, so we build a minimal chat AgentQueryConfig directly from lionPrompt
  // instead of resolveAgentQueryConfig (which requires an existing agent). The
  // chat MCP catalog comes from the chat surface inside buildCoreMcpCatalogTools,
  // not from config.allowedTools, so an empty allowlist here is correct.
  //
  // Tool handlers (subagent / MCP) bind to a session-lifetime AbortController so
  // a session close cancels any in-flight tool work; close() aborts it.
  const toolAbortController = new AbortController();
  const chatConfig: AgentQueryConfig = {
    model: opts.model,
    systemPrompt: chatSystemPrompt,
    allowedTools: [],
    mcpServers: [],
    maxTurns: undefined,
    effort: "medium",
    thinking: thinking ? "enabled" : "disabled",
    thinkingBudget: undefined,
    runtime: "kimi",
  };
  const sessionTools = await buildKimiSessionTools({
    profile: "chat",
    config: chatConfig,
    cwd: workDir,
    abortController: toolAbortController,
    // No projectId for the main-chat lane (the chat surface, not a pipeline run).
  });

  // Start a bridge for the materialized chat tools (SPEC-BRIDGE DB5). Chat ALWAYS
  // materializes tools (subagent + user-question + catalog), so the bridge is expected;
  // an empty set (no MCP catalog, no subagent) is still valid -> no bridge, mcpServers
  // stays []. The bridge is a localhost HTTP-MCP server exposing the SAME externalTools;
  // it is stopped in close() alongside the handle (nested-in-handle lifetime, DB5).
  let bridge: KimiMcpBridge | null = null;
  if (sessionTools.externalTools.length > 0) {
    bridge = await startKimiMcpBridge({
      tools: sessionTools.externalTools,
      serverName: "LionClaw Bridge",
    });
  }

  // The chat externalTools are now exposed via the localhost HTTP-MCP bridge
  // (SPEC-BRIDGE); the reconciled prompt ANNOUNCES them because the session has them
  // (DB7 un-strip). `reconciledPrompt` is sessionTools.systemPrompt UNCHANGED: it was
  // reconciled against a NON-EMPTY materialized set, so stripUnmaterializedToolInstructions
  // KEPT the skills block + catalog tokens. Any token NOT materialized is still stripped.
  const reconciledPrompt = sessionTools.systemPrompt;

  // Create the ACP run via the SAME singleton driver as the pipeline + one-shot lanes
  // (shared KI-2 cap, SPEC §6.4). The driver owns the kimi acp subprocess, the
  // initialize/session/new handshake, the permission auto-reply, the KI-3 termination
  // contract, and the surgical async close. No shareDir relocation (§6.8 / §7).
  const driver = getKimiAcpDriver();
  const handle = await driver.createRun({
    workDir,
    // Pass model THROUGH unchanged: subscription supplies the configured id (uses the
    // /login session). The driver does not override the model; hardcoding the metered
    // id would route to the paid API and destroy inheritance (SPEC-011 §1 decision 4,
    // §6.4).
    model: opts.model,
    // Kept for contract parity only (the driver ignores it; see above).
    thinking,
    // The chat lane composes the leading prompt itself (below); the driver passes the
    // prompt straight through as the `prompt:[{type:'text'}]` block.
    systemPrompt: "",
    ...(binary ? { executable: binary } : {}),
    env: buildKimiEnv(),
    // Chat lifecycle scope (KimiAcpRunOptions extras, kimi-acp/types.ts).
    profile: "chat",
    surface: "chat",
    ownerKind: "chat",
    runId: opts.sessionId,
    // The single HTTP-MCP bridge entry (SPEC-BRIDGE §5.1). An empty tool set leaves the
    // session with no bridge and mcpServers: [].
    mcpServers: bridge ? [bridge.mcpServerEntry] : [],
  });

  // System prompt rides the FIRST turn as a leading block. Use the HONESTY-RECONCILED
  // prompt (any announcement of a non-materialized tool stripped) instead of the raw
  // buildSystemPrompt output (SPEC-011 §9 last bullet, N6). Consumed on first send.
  let firstSend = true;

  return {
    async send(
      prompt: string,
      callbacks: CliStreamCallbacks,
      abortSignal: AbortSignal,
    ): Promise<CliAgenticResponse> {
      const leadingPrompt =
        firstSend && reconciledPrompt.trim().length > 0
          ? `## Instrucoes do agente\n\n${reconciledPrompt}\n\n## Tarefa\n\n${prompt}`
          : prompt;
      firstSend = false;

      // The driver owns abort internally: the `abortSignal` it receives wires
      // session/cancel + finish('cancelled'), so a stop RESOLVES status:'cancelled'
      // (index.ts L323 short-circuit dependency). No manual interrupt/close here.
      return handle.send(
        leadingPrompt,
        {
          onText: callbacks.onText,
          onThinking: callbacks.onThinking,
          onToolUse: callbacks.onToolUse,
          onToolUseComplete: callbacks.onToolUseComplete,
          onActivity: callbacks.onActivity,
        },
        abortSignal,
      );
    },
    async close(): Promise<void> {
      // Cancel any in-flight tool work (subagent / MCP handlers) bound to the
      // session-lifetime controller, then tear down the subprocess (the driver's
      // async close kills the `kimi acp` process and unregisters the handle).
      try {
        toolAbortController.abort();
      } catch {
        /* abort best-effort */
      }
      try {
        await handle.close();
      } catch (err) {
        logger.warn({ err, sessionId: opts.sessionId }, "kimi chat handle.close() failed");
      }
      // Stop the localhost HTTP-MCP bridge in the SAME teardown as handle.close() so it is
      // never leaked (nested-in-handle lifetime, SPEC-BRIDGE DB5). Best-effort: a stop()
      // rejection is logged, never thrown, and never blocks close() from resolving.
      if (bridge) {
        try {
          await bridge.stop();
        } catch (err) {
          logger.warn({ err, sessionId: opts.sessionId }, "kimi chat bridge.stop() failed");
        }
      }
    },
  };
}

export { KIMI_SUBSCRIPTION_MODEL };
