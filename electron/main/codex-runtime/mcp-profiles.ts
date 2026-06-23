/**
 * SPEC-011 §9 / SPEC-009 §7 - Structural MCP profile resolution for the official Codex driver.
 *
 * PURE resolution: given a `CodexMcpProfile` (+ allowlist for agent-scoped), return a structural
 * spawn config (dedicated CODEX_HOME/profile, MCP allowlist, sandbox). The gate is STRUCTURAL -
 * the tool is absent from the App Server session unless it is in the resolved profile - never a
 * prompt-level instruction (SPEC-011 §9, SPEC-009 §7.1/§7.2/§7.3).
 *
 * This module does NOT write the global managed TOML block - that stays with the frozen
 * `syncCodexMcpConfig` writer (SPEC-009 §7.6). It only RESOLVES what a profile should look like, so
 * the driver (S8) and the executor wiring (S9) can spawn a process with the right isolation.
 *
 * The four profiles (SPEC-009 §7.1):
 *  - chat        : user Codex config + LionClaw block (catalog + Lion helpers). sandbox workspace/RO.
 *  - pipeline    : dedicated CODEX_HOME/profile, ZERO global MCP. sandbox workspace-write.
 *  - agent-scoped: profile containing ONLY the agent's allowlist. sandbox workspace-write.
 *  - one-shot    : profile with NO MCP, read-only.
 */

import { createLogger } from '../logger';
import type { CodexMcpProfile, CodexSurface } from './types';

const logger = createLogger('codex-runtime:mcp-profiles');

/** The Lion helper MCP servers available in the chat profile (SPEC-009 §7.1/§7.3). */
export const CHAT_LION_HELPERS = [
  'lionclaw-agents',
  'lionclaw-skills',
  'lionclaw-user-question',
  'pipeline-control',
  'repo-graph',
] as const;

export interface McpProfileInput {
  profile: CodexMcpProfile;
  surface: CodexSurface;
  projectId?: string;
  /** agent-scoped only: the MCP server ids the agent declares (becomes the entire allowlist). */
  allowedMcpServerIds?: string[];
  /** agent-scoped only: the MCP tool names the agent declares. */
  allowedMcpToolNames?: string[];
  /**
   * Chat-only inputs: the user's active MCP servers + whether codex-lion-only MCPs are included.
   * For non-chat profiles these are IGNORED (structural gate) so chat MCP can never leak.
   */
  chatActiveMcpServerIds?: string[];
  /** Chat-only: ids of servers whose visible_to is "codex-lion-only" (resolved only in chat). */
  codexLionOnlyServerIds?: string[];
}

export interface ResolvedMcpProfile {
  profile: CodexMcpProfile;
  /** Whether this profile uses the user's normal Codex config (chat) or a dedicated profile. */
  useUserCodexConfig: boolean;
  /** A dedicated CODEX_HOME/profile name for isolation. undefined => use the user's home (chat). */
  dedicatedProfile?: string;
  /** The MCP server ids structurally available in the session. Empty => zero MCP. */
  mcpServerIds: string[];
  /** The MCP tool names structurally available (agent-scoped). Empty => not tool-restricted. */
  mcpToolNames: string[];
  /** Whether the Lion helper MCPs are included (chat only). */
  includeLionHelpers: boolean;
  /** Whether codex-lion-only MCPs are resolved (chat only). */
  includeCodexLionOnly: boolean;
  /** Default sandbox for the profile (callers may still override per run, validated separately). */
  sandbox: 'workspace-write' | 'read-only';
  /** Structured warnings (e.g. agent-scoped with an empty allowlist). */
  warnings: string[];
}

function dedicatedProfileName(profile: CodexMcpProfile, projectId?: string): string {
  // A stable, filesystem-safe profile name keyed by profile + project. The actual CODEX_HOME path
  // is the driver's concern; this is the logical profile/home identity for isolation.
  const proj = projectId ? projectId.replace(/[^a-zA-Z0-9_-]/g, '_') : 'noproject';
  return `lionclaw-${profile}-${proj}`;
}

/**
 * T15: resolve a profile structurally. No I/O, no TOML writes.
 */
export function resolveMcpProfile(input: McpProfileInput): ResolvedMcpProfile {
  const warnings: string[] = [];

  switch (input.profile) {
    case 'chat': {
      // chat = user Codex config + LionClaw block: catalog (active MCPs) + Lion helpers, including
      // codex-lion-only MCPs (SPEC-009 §7.3). Uses the user's normal Codex home.
      const mcpServerIds = [
        ...(input.chatActiveMcpServerIds ?? []),
        ...(input.codexLionOnlyServerIds ?? []),
      ];
      return {
        profile: 'chat',
        useUserCodexConfig: true,
        dedicatedProfile: undefined,
        mcpServerIds,
        mcpToolNames: [],
        includeLionHelpers: true,
        includeCodexLionOnly: true,
        sandbox: 'workspace-write',
        warnings,
      };
    }

    case 'pipeline': {
      // pipeline = dedicated profile, ZERO global MCP regardless of visible_to (SPEC-009 §7.3).
      return {
        profile: 'pipeline',
        useUserCodexConfig: false,
        dedicatedProfile: dedicatedProfileName('pipeline', input.projectId),
        mcpServerIds: [],
        mcpToolNames: [],
        includeLionHelpers: false,
        includeCodexLionOnly: false,
        sandbox: 'workspace-write',
        warnings,
      };
    }

    case 'agent-scoped': {
      // agent-scoped = profile containing ONLY the agent's allowlist. Empty allowlist => no MCP +
      // a structured warning (SPEC-009 §7.5). Chat catalog NEVER leaks here.
      const serverIds = input.allowedMcpServerIds ?? [];
      const toolNames = input.allowedMcpToolNames ?? [];
      if (serverIds.length === 0 && toolNames.length === 0) {
        const msg =
          'agent-scoped profile resolved with an empty allowlist; run continues with ZERO MCP';
        warnings.push(msg);
        logger.warn(
          { surface: input.surface, projectId: input.projectId },
          msg,
        );
      }
      return {
        profile: 'agent-scoped',
        useUserCodexConfig: false,
        dedicatedProfile: dedicatedProfileName('agent-scoped', input.projectId),
        mcpServerIds: [...serverIds],
        mcpToolNames: [...toolNames],
        includeLionHelpers: false,
        includeCodexLionOnly: false,
        sandbox: 'workspace-write',
        warnings,
      };
    }

    case 'one-shot': {
      // one-shot = no MCP, read-only (SPEC-009 §7.1).
      return {
        profile: 'one-shot',
        useUserCodexConfig: false,
        dedicatedProfile: dedicatedProfileName('one-shot', input.projectId),
        mcpServerIds: [],
        mcpToolNames: [],
        includeLionHelpers: false,
        includeCodexLionOnly: false,
        sandbox: 'read-only',
        warnings,
      };
    }

    default: {
      // Exhaustiveness guard: a new CodexMcpProfile must be handled explicitly.
      const _never: never = input.profile;
      throw new Error(`unhandled MCP profile: ${String(_never)}`);
    }
  }
}
