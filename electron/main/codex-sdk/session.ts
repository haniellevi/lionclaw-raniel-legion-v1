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
// systemPrompt is the LITERAL CODEX_SDK_SYSTEM_PROMPT_V2 (I6: V1 menos o bloco
// duplicado de anuncio das tools pipeline_*; o anuncio canonico vem de
// buildPipelineControlSection() via buildSystemPrompt full-mode) concatenated
// with the LionClaw runtime preamble produced by `buildSystemPrompt(agentId)`
// so the agent inherits global rules, memory, and per-agent overrides exactly
// like the Claude SDK path does.

import { type CodexSession } from '../codex-bridge';
import { resolveCodexSessionForRun } from '../agent-runtime/codex-session-factory';
import { getAllMCPServers, getPermissionBypass } from '../db';
import { getAgentCwd } from '../paths';
import { buildSystemPrompt, loadGeneratedAgentContext } from '../prompt-builder';
// (A2/A3) secao condicional do repo ativo do turno ('' sem repo, AC-1; setada
// pelo hook F6 do orchestrator). No codex a secao entra no systemPrompt da
// CRIACAO da sessao de chat com a variante 'codex' (FINDING-1/10.4): referencia
// o CONTEXTO PRECOMPUTADO injetado no turno em vez de anunciar as 7 tools MCP
// (indisponiveis no codex ate o smoke da A4 validar MCP direto).
import { appendRepoGraphSection } from '../prompt-builder-repo-graph';
import { CODEX_SDK_SYSTEM_PROMPT_V2, buildCodexMcpCatalogPrompt } from './prompt';

export interface CreateChatCodexSessionOptions {
  /** Active chat sessionId. Stored on the slot as ownerId for diagnostics. */
  sessionId: string;
  /** Selected model slug (e.g. gpt-5.5). Resolved from OrchestratorSelection. */
  model: string;
  /** Optional agentId. When present, agent-specific RULES.md is included. */
  agentId?: string;
  /** True for the onboarding flow; controls getAgentCwd. */
  isOnboarding?: boolean;
  /**
   * (A3, FINDING-1/Y3) cwd EXPLICITO da sessao de chat repo-aware: canonical
   * root do repo ativo VALIDADO (13.2) pelo caller (executeCodexSdkQuery).
   * Vai pelo `opts.cwd` JA EXISTENTE do bridge — `getAgentCwd()` permanece
   * intocado; sem override o comportamento atual e byte-identico.
   */
  cwdOverride?: string;
}

export async function createChatCodexSession(
  opts: CreateChatCodexSessionOptions,
): Promise<CodexSession> {
  const cwd = opts.cwdOverride ?? getAgentCwd(opts.isOnboarding ?? false);
  const lionPrompt = buildSystemPrompt(opts.agentId, { isOnboarding: opts.isOnboarding ?? false, model: opts.model });
  const mcpServers = getAllMCPServers().filter(s => s.isActive);
  const mcpCatalog = buildCodexMcpCatalogPrompt(mcpServers.map(s => ({
    id: s.id, description: s.description,
  })));
  // Identity parity (owner directive): the Claude Agent SDK auto-reads ~/.lionclaw/CLAUDE.md (the
  // consolidated SOUL+RULES+USER+MEMORY persona) from the CWD; the Codex CLI does NOT (its
  // convention is AGENTS.md), so inject the SAME generated context here. Read fresh each session so
  // watcher-regenerated edits are reflected. Onboarding excludes it (no persona during setup).
  const agentContext = opts.isOnboarding ? '' : loadGeneratedAgentContext();
  const systemPrompt = opts.isOnboarding
    ? lionPrompt
    : appendRepoGraphSection(
        [
          CODEX_SDK_SYSTEM_PROMPT_V2,
          agentContext,
          lionPrompt,
          mcpCatalog,
        ]
          .filter(Boolean)
          .join('\n\n'),
        'codex',
      );

  // SPEC-011 S9: chat surface goes through the single per-surface factory. Flag OFF (default) =>
  // byte-identical legacy createCodexSession with these EXACT options. ownerKind:'chat' + ownerId
  // ride INSIDE bridgeOptions so the legacy branch carries them VERBATIM and the chat slot keeps its
  // protection from resetCodexPool (NOT downgraded to the 'pipeline' default - BLOCKER FIX T4).
  return resolveCodexSessionForRun({
    surface: 'chat',
    mcpProfile: 'chat',
    bridgeOptions: {
      cwd,
      model: opts.model,
      systemPrompt,
      approvalPolicy: 'never',
      // LionClaw bypass (permission:bypass, default ON) is the user's explicit consent to full
      // autonomy on their own machine. In bypass, Codex chat runs danger-full-access (full FS +
      // network) so the app-server NEVER escalates an approval/permission request - it just acts
      // (write ~/Downloads, fetch URLs, run commands), matching the "acesso completo" vision. With
      // bypass OFF it stays workspace-write. Applies to BOTH bridge and official chat (shared).
      sandbox: opts.isOnboarding
        ? 'read-only'
        : getPermissionBypass()
          ? 'danger-full-access'
          : 'workspace-write',
      reasoningEffort: 'high',
      ownerKind: 'chat',
      ownerId: opts.sessionId,
    },
  });
}
