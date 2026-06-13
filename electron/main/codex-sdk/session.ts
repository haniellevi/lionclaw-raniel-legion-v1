// SPEC-001 §11.2 (SP-9.2): chat-owned Codex session.
//
// Thin wrapper around `createCodexSession` from `codex-bridge.ts` that
// injects the chat surface defaults required by §11.2:
//   approval-policy:  'never'
//   sandbox:          'workspace-write'
//   reasoningEffort:  'high'
//   ownerKind:        'chat'   (Rule #2 invariant #1 - chat protected from
//                                pipeline phase resets)
//   ownerId:          <sessionId>
//
// systemPrompt is the LITERAL CODEX_SDK_SYSTEM_PROMPT_V1 (SPEC §11.4)
// concatenated with the LionClaw runtime preamble produced by
// `buildSystemPrompt(agentId)` so the agent inherits global rules, memory,
// and per-agent overrides exactly like the Claude SDK path does.

import { createCodexSession, type CodexSession } from '../codex-bridge';
import { getAllMCPServers } from '../db';
import { getAgentCwd } from '../paths';
import { buildSystemPrompt } from '../prompt-builder';
import { CODEX_SDK_SYSTEM_PROMPT_V1, buildCodexMcpCatalogPrompt } from './prompt';

export interface CreateChatCodexSessionOptions {
  /** Active chat sessionId. Stored on the slot as ownerId for diagnostics. */
  sessionId: string;
  /** Selected model slug (e.g. gpt-5.5). Resolved from OrchestratorSelection. */
  model: string;
  /** Optional agentId. When present, agent-specific RULES.md is included. */
  agentId?: string;
  /** True for the onboarding flow; controls getAgentCwd. */
  isOnboarding?: boolean;
}

export async function createChatCodexSession(
  opts: CreateChatCodexSessionOptions,
): Promise<CodexSession> {
  const cwd = getAgentCwd(opts.isOnboarding ?? false);
  const lionPrompt = buildSystemPrompt(opts.agentId, { isOnboarding: opts.isOnboarding ?? false, model: opts.model });
  const mcpServers = getAllMCPServers().filter(s => s.isActive);
  const mcpCatalog = buildCodexMcpCatalogPrompt(mcpServers.map(s => ({
    id: s.id, description: s.description,
  })));
  const systemPrompt = opts.isOnboarding
    ? lionPrompt
    : [
        CODEX_SDK_SYSTEM_PROMPT_V1,
        lionPrompt,
        mcpCatalog,
      ].join('\n\n');

  return createCodexSession({
    cwd,
    model: opts.model,
    systemPrompt,
    approvalPolicy: 'never',
    sandbox: opts.isOnboarding ? 'read-only' : 'workspace-write',
    reasoningEffort: 'high',
    ownerKind: 'chat',
    ownerId: opts.sessionId,
  });
}
