// SPEC-008 §5.4 / §5.5 (F3): one-shot subscription invoker for LionClaw's own
// compaction & dreaming.
//
// LionClaw's compaction/dreaming used to fall back to the raw Anthropic REST API
// (`@anthropic-ai/sdk` + API key) whenever the orchestrator was not Lion-SDK.
// SPEC-008 migrates those one-shot prompts to run on the SAME subscription /
// credential the chat already uses (the orchestrator's OAuth / Vault token),
// demoting the Anthropic API key to a last-resort fallback (Sonnet 4.6).
//
// This module is intentionally SEPARATE from memory-pipeline.ts (decision D1) so
// the heavy `@anthropic-ai/claude-agent-sdk` / codex imports stay lazy and the
// pipeline file stays lean.
//
// Dispatch by `selection.runtime`:
//   - claude-sdk        -> OAuth env via the Agent SDK `query()`
//   - claude-compat-sdk -> sanitized env override via `query()` (Z.ai / MiniMax)
//   - codex-sdk         -> one-shot Codex session (sandbox read-only)
//   - lion-sdk          -> NEVER reaches here (resolved as kind:'lion-sdk')
//
// CRITICAL (§5.4a/b): for claude-sdk AND compat one-shots we pass `tools: []`.
// That is what actually DISABLES tool use in the Agent SDK; `allowedTools: []`
// alone only controls auto-allow and does NOT turn tools off. We also pass
// `settingSources: []` (do NOT read project/user CLAUDE.md), a controlled `cwd`
// (getBackgroundCwd — not the repo root), and the same node/cli bootstrap the
// chat path does, otherwise the SDK may fail to find node/cli.js.

import { createLogger } from '../logger';
import type { OrchestratorSelection } from '../orchestrator-selection';
import { CLAUDE_MODELS } from '../../../src/constants/claude-models';
import { CODEX_MODELS } from '../../../src/constants/codex-models';
import { CLAUDE_COMPAT_PRESETS } from '../../../src/constants/claude-compat-presets';
import { KIMI_MODELS } from '../../../src/constants/kimi-models';

const logger = createLogger('oneshot-subscription');

// Minimal system prompt (decision D6): compaction/dreaming do not need the
// agent's full rule set — just a JSON-summarizer instruction.
const MINIMAL_SYSTEM_PROMPT =
  'You are a JSON summarizer. Respond only with the requested output.';

/**
 * Strip a leading/trailing markdown code fence, mirroring runClaudePrompt /
 * runLionSdkPrompt so all backends return comparable raw text.
 */
function stripFence(raw: string): string {
  let text = raw.trim();
  if (text.startsWith('```')) {
    text = text.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
  }
  return text;
}

/**
 * Drains an Agent SDK `query()` async iterator, accumulating the `text` blocks
 * of assistant messages and stopping at the terminal `result` message.
 */
async function drainAgentSdkQuery(q: AsyncIterable<unknown>): Promise<string> {
  let text = '';
  for await (const sdkMessage of q as AsyncIterable<Record<string, unknown>>) {
    if (sdkMessage.type === 'assistant') {
      const message = sdkMessage.message as { content?: Array<Record<string, unknown>> } | undefined;
      const blocks = message?.content ?? [];
      for (const block of blocks) {
        if (block.type === 'text' && typeof block.text === 'string') {
          text += block.text;
        }
      }
    } else if (sdkMessage.type === 'result') {
      break;
    }
  }
  return text;
}

/**
 * Runs a one-shot prompt against the orchestrator's subscription/credential.
 *
 * Returns raw text (no JSON parsing — callers parse), with any markdown fence
 * stripped (mirrors runClaudePrompt/runLionSdkPrompt).
 *
 * @throws if `selection.runtime === 'lion-sdk'` (invariant: Lion is handled by
 *         the existing kind:'lion-sdk' path, never the subscription invoker).
 */
export async function runSubscriptionPrompt(
  selection: OrchestratorSelection,
  prompt: string,
  // Accepted for symmetry with runLionSdkPrompt/runClaudePrompt; the Agent-SDK
  // and Codex one-shots expose no output-token cap, so it is not consumed here.
  _opts?: { maxTokens?: number },
): Promise<string> {
  switch (selection.runtime) {
    case 'claude-sdk':
      return runClaudeSdkOneShot(selection, prompt);
    case 'claude-compat-sdk':
      return runClaudeCompatOneShot(selection, prompt);
    case 'codex-sdk':
      return runCodexOneShot(selection, prompt);
    case 'kimi-sdk':
      return runKimiSdkOneShot(selection, prompt);
    case 'lion-sdk':
      throw new Error(
        'runSubscriptionPrompt: lion-sdk must not reach the subscription invoker ' +
          '(resolveCompactionSelection returns kind:"lion-sdk" for Lion providers).',
      );
    default: {
      const _exhaustive: never = selection.runtime;
      throw new Error(`runSubscriptionPrompt: unhandled runtime ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/**
 * (a) claude-sdk — OAuth via the user's Claude subscription (~/.claude). No API
 * key injected when OAuth is present (ensureAuthForSDK is OAuth-first).
 */
async function runClaudeSdkOneShot(
  selection: OrchestratorSelection,
  prompt: string,
): Promise<string> {
  const { ensureAuthForSDK, ensureNodeInPath, getClaudeCodeExecutablePath } = await import(
    '../pipeline-shared/sdk-bootstrap'
  );
  const { getBackgroundCwd } = await import('../paths');
  await ensureAuthForSDK();
  ensureNodeInPath();
  const { query } = await import('@anthropic-ai/claude-agent-sdk');

  logger.info({ runtime: 'claude-sdk', model: selection.model }, 'runSubscriptionPrompt: claude-sdk one-shot');

  const q = query({
    prompt,
    options: {
      model: selection.model,
      maxTurns: 1,
      // ⚠️ tools:[] is what disables tools in the Agent SDK; allowedTools:[]
      // alone does NOT. See SPEC-008 §5.4a.
      tools: [],
      allowedTools: [],
      settingSources: [],
      includePartialMessages: false,
      systemPrompt: MINIMAL_SYSTEM_PROMPT,
      cwd: getBackgroundCwd(),
      pathToClaudeCodeExecutable: getClaudeCodeExecutablePath(),
    } as Record<string, unknown>,
  });

  return stripFence(await drainAgentSdkQuery(q));
}

/**
 * (b) claude-compat-sdk (Z.ai / MiniMax) — env override + the same bootstrap as
 * (a). Consumes the shared SANITIZED `buildCompatEnv` (F4): inherited
 * `ANTHROPIC_*` and `API_TIMEOUT_MS` are stripped before the subscription's
 * compat env is injected, so a stray ANTHROPIC_API_KEY in process.env cannot
 * leak in and override the subscription's ANTHROPIC_AUTH_TOKEN.
 */
async function runClaudeCompatOneShot(
  selection: OrchestratorSelection,
  prompt: string,
): Promise<string> {
  const { ensureNodeInPath, getClaudeCodeExecutablePath } = await import(
    '../pipeline-shared/sdk-bootstrap'
  );
  const { getBackgroundCwd } = await import('../paths');
  const { buildCompatEnv } = await import('../claude-compat-sdk');
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  ensureNodeInPath();
  const compatEnv = buildCompatEnv(selection);

  logger.info(
    { runtime: 'claude-compat-sdk', provider: selection.provider, model: selection.model },
    'runSubscriptionPrompt: claude-compat-sdk one-shot',
  );

  const q = query({
    prompt,
    options: {
      model: selection.model, // verbatim slug — no slug rewrite
      maxTurns: 1,
      tools: [], // disables tools (same as (a))
      allowedTools: [],
      settingSources: [],
      includePartialMessages: false,
      systemPrompt: MINIMAL_SYSTEM_PROMPT,
      cwd: getBackgroundCwd(),
      pathToClaudeCodeExecutable: getClaudeCodeExecutablePath(),
      env: compatEnv,
    } as Record<string, unknown>,
  });

  return stripFence(await drainAgentSdkQuery(q));
}

/**
 * (c) codex-sdk — one-shot Codex session, drained via `send()`.
 *
 * Containment (§10, point 9): codex-bridge exposes no tools:[]/allowedTools:[]
 * toggle; non-execution is guaranteed by (i) sandbox:'read-only' (no disk
 * writes) and (ii) a minimal prompt — we do NOT call createChatCodexSession,
 * so the chat session's MCP catalog + Lion tools are never attached.
 *
 * ownerKind:'chat' makes the slot inherit protection from pipeline phase resets;
 * the distinct synthetic ownerId ('lionclaw-compaction') avoids any collision
 * with the user's active chat session (decision D4).
 */
async function runCodexOneShot(
  selection: OrchestratorSelection,
  prompt: string,
): Promise<string> {
  // SPEC-011 S9: one-shot surface goes through the single per-surface factory (lazy-imported to keep
  // the existing lazy-load discipline and avoid an import cycle with agent-runtime/execute.ts). Flag
  // OFF (default) => byte-identical legacy createCodexSession with these EXACT options. ownerKind:
  // 'chat' + ownerId ride INSIDE bridgeOptions so the legacy branch carries them VERBATIM and the
  // compaction slot keeps its protection from resetCodexPool (BLOCKER FIX T5). sandbox:'read-only'
  // is carried verbatim into the legacy, official, AND fallback bridge calls (read-only containment).
  const { resolveCodexSessionForRun } = await import('../agent-runtime/codex-session-factory');
  const { getBackgroundCwd } = await import('../paths');

  logger.info({ runtime: 'codex-sdk', model: selection.model }, 'runSubscriptionPrompt: codex one-shot');

  const session = await resolveCodexSessionForRun({
    surface: 'one-shot',
    mcpProfile: 'one-shot',
    bridgeOptions: {
      cwd: getBackgroundCwd(),
      model: selection.model,
      systemPrompt: MINIMAL_SYSTEM_PROMPT,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      reasoningEffort: 'low',
      ownerKind: 'chat',
      ownerId: 'lionclaw-compaction',
    },
  });
  try {
    const res = await session.send(prompt);
    return stripFence(res.content);
  } finally {
    session.close();
  }
}

/**
 * (d) kimi-sdk - one-shot Kimi session on the SAME subscription the chat uses
 * (the CLI /login session). Kimi is FULL SUBSCRIPTION; no api-key fallback.
 *
 * Containment (mirrors runCodexOneShot): the one-shot profile materializes NO
 * tools (SPEC-011 §9 "one-shot => Vazio" -> `mcpServers: []`), the prompt is a
 * minimal JSON summarizer instruction, and the driver's permission auto-reply only
 * fires for a server-initiated request (none is expected for a summarizer). We never
 * call createChatKimiSession, so the chat session's MCP catalog / subagent /
 * user-question gate is never attached. The handle is always torn down in the finally
 * (the kimi run is self-owned; there is no pipeline-injected session - SPEC-011 §4.2 P1).
 *
 * If Kimi is not authenticated, isKimiAvailable() reports authMode:'none' and we
 * throw KimiUnavailableError, which runSubscriptionPromptWithFallback catches and
 * degrades to the Sonnet API key (decision: a Kimi-only user with no Anthropic
 * key still gets a clear failure surfaced through the fallback path, not a $0
 * silent no-op).
 */
async function runKimiSdkOneShot(
  selection: OrchestratorSelection,
  prompt: string,
): Promise<string> {
  const {
    isKimiAvailable,
    resolveKimiBinary,
    KimiUnavailableError,
  } = await import('../agent-runtime/kimi-availability');
  const { getKimiAcpDriver } = await import('../kimi-acp/acp-driver');
  const { getBackgroundCwd } = await import('../paths');

  const availability = await isKimiAvailable();
  if (availability.authMode === 'none') {
    throw new KimiUnavailableError(
      'Kimi nao esta autenticado para compactacao one-shot (faca login no CLI por assinatura).',
    );
  }

  // Sanitized child env: copy the base env minus ANTHROPIC_* (not a Claude-compat
  // path). Kimi is FULL SUBSCRIPTION and rides the CLI /login session (no api-key env).
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith('ANTHROPIC_')) continue;
    env[key] = value;
  }

  const binary = await resolveKimiBinary();

  logger.info({ runtime: 'kimi-sdk', model: selection.model }, 'runSubscriptionPrompt: kimi one-shot');

  // Create the ACP run via the SAME singleton driver as the chat + pipeline lanes
  // (shared KI-2 cap, SPEC §6.4). The driver owns the kimi acp subprocess, the
  // handshake, the KI-3 termination contract, and the surgical async close.
  const driver = getKimiAcpDriver();
  const handle = await driver.createRun({
    workDir: getBackgroundCwd(),
    // Pass the model THROUGH unchanged: subscription supplies the configured id
    // (uses the /login session). The driver does not override the model; hardcoding
    // the metered id would route to the paid API and destroy inheritance
    // (SPEC-011 §1 decision 4, §6.4).
    model: selection.model,
    // Kept for contract parity only (the driver ignores it; thinking comes from the
    // ACP session/new default, SPEC §6.3).
    thinking: false,
    // The one-shot lane composes the leading prompt itself (below).
    systemPrompt: '',
    ...(binary ? { executable: binary } : {}),
    env,
    // One-shot lifecycle scope (KimiAcpRunOptions extras, kimi-acp/types.ts).
    profile: 'one-shot',
    surface: 'oneshot',
    ownerKind: 'oneshot',
    runId: 'kimi-oneshot-' + Date.now(),
    // one-shot profile => NO tools materialized (SPEC-011 §9; mcpServers empty).
    mcpServers: [],
  });

  // The minimal summarizer instruction rides the first turn as a leading block (same
  // approach as the chat lane).
  const leadingPrompt = `## Instrucoes\n\n${MINIMAL_SYSTEM_PROMPT}\n\n## Tarefa\n\n${prompt}`;

  try {
    const res = await handle.send(leadingPrompt, {});
    return stripFence(res.content);
  } finally {
    try {
      await handle.close();
    } catch (err) {
      logger.warn({ err }, 'kimi one-shot handle.close() failed');
    }
  }
}

// ---------------------------------------------------------------------------
// Fallback wrapper (§5.5) — subscription first, Sonnet 4.6 (API key) last.
// ---------------------------------------------------------------------------

export interface SubscriptionRunResult {
  /** Raw text of the model that actually answered (fence-stripped). */
  text: string;
  /** Humanized label of the model that DE FACTO responded (for the badge). */
  actualModelLabel: string;
  /** true when the subscription failed and we degraded to Sonnet (API key). */
  fallbackUsed: boolean;
}

/**
 * Humanize a selection's model slug into a display label for the badge (§8.6).
 * Resolves via the curated catalogs (Claude / Codex / compat presets) and falls
 * back to the raw slug when unknown.
 */
export function humanizeModelLabel(selection: OrchestratorSelection): string {
  const slug = selection.model;

  const claude = CLAUDE_MODELS.find((m) => m.id === slug);
  if (claude) return claude.displayName;

  const compat = CLAUDE_COMPAT_PRESETS.flatMap((p) => p.models).find((m) => m.id === slug);
  if (compat) return compat.displayName;

  const codex = CODEX_MODELS.find((m) => m.slug === slug);
  if (codex) return `Codex ${codex.label}`;

  const kimi = KIMI_MODELS.find((m) => m.slug === slug);
  if (kimi) return kimi.label;

  return slug || selection.provider;
}

/**
 * Runs the prompt on the subscription, degrading to the Anthropic API key
 * (Sonnet 4.6 via `runClaudePrompt`) only when the subscription throws.
 *
 * Returns `{ text, actualModelLabel, fallbackUsed }` so the compaction badge
 * (§8) can reflect the model that REALLY answered — including the fallback.
 *
 * The Sonnet fallback is injected lazily to avoid a static import cycle with
 * memory-pipeline.ts; in tests it can be mocked at that module boundary.
 */
export async function runSubscriptionPromptWithFallback(
  sel: OrchestratorSelection,
  prompt: string,
  opts?: { maxTokens?: number },
): Promise<SubscriptionRunResult> {
  try {
    const text = await runSubscriptionPrompt(sel, prompt, opts);
    return { text, actualModelLabel: humanizeModelLabel(sel), fallbackUsed: false };
  } catch (err) {
    logger.warn(
      { err, runtime: sel.runtime },
      'subscription compaction failed, falling back to Sonnet API key',
    );
    const { runClaudePrompt } = await import('../memory-pipeline');
    const text = await runClaudePrompt(prompt, {
      model: 'claude-sonnet-4-6',
      maxTokens: opts?.maxTokens,
    });
    return { text, actualModelLabel: 'Sonnet 4.6 (fallback)', fallbackUsed: true };
  }
}
