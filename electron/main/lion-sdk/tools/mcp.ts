// SPEC-001 §12.6 (SP-11.3e): Lion-SDK mcp_call tool.
//
// Builds the prefixed name `mcp__<server_id>__<tool>` and delegates to
// `callMCPTool(client, prefixedName, args)` from mcp-tool-bridge.ts. There is
// EXACTLY one stdout listener per MCP child process - the one inside
// mcp-tool-bridge.ts. This file MUST NOT spawn its own MCP processes nor
// reimplement JSON-RPC; that would create a parallel stdout reader and race
// per `mcp-tool-bridge.ts:90` comment.

import { callMCPTool, type McpSessionClient } from '../../mcp-tool-bridge';
import { createLogger } from '../../logger';

const logger = createLogger('lion-sdk-mcp');

export interface McpCallInput {
  server_id: string;
  tool: string;
  args?: Record<string, unknown>;
}

export interface McpCallResult {
  ok: boolean;
  /** Prefixed tool name actually invoked, useful for audit/telemetry. */
  prefixedName?: string;
  /** Stringified server response. */
  content?: string;
  error?: string;
}

/**
 * Compose the prefixed tool name expected by `callMCPTool`.
 * Format: `mcp__<server_id>__<tool>`. Matches the convention defined at
 * `mcp-tool-bridge.ts:199-219` (mcpToolToOpenAISchema name).
 */
export function buildPrefixedMcpName(serverId: string, tool: string): string {
  return `mcp__${serverId}__${tool}`;
}

function stringifyContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  // MCP responses often look like { content: [{ type: 'text', text: '...' }] }.
  // Normalize to a single string so the LLM never receives raw JSON envelopes.
  try {
    const v = value as { content?: Array<{ type?: string; text?: string }> } & Record<string, unknown>;
    if (Array.isArray(v.content)) {
      const parts = v.content
        .map((c) => (c && typeof c.text === 'string' ? c.text : ''))
        .filter((s) => s.length > 0);
      if (parts.length > 0) return parts.join('\n');
    }
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export async function lionMcpCall(
  client: McpSessionClient,
  input: McpCallInput,
): Promise<McpCallResult> {
  if (!input || typeof input.server_id !== 'string' || input.server_id.length === 0) {
    return { ok: false, error: 'mcp_call: server_id obrigatorio.' };
  }
  if (typeof input.tool !== 'string' || input.tool.length === 0) {
    return { ok: false, error: 'mcp_call: tool obrigatorio.' };
  }
  const prefixedName = buildPrefixedMcpName(input.server_id, input.tool);

  // Verify the server is in this session's MCP client. The bridge throws if not
  // found; we surface the error more clearly here without re-implementing the
  // lookup logic.
  const hasConnection = client.connections.some((c) => c.serverId === input.server_id);
  if (!hasConnection) {
    return {
      ok: false,
      prefixedName,
      error: `mcp_call: nenhum MCP ativo com server_id=${input.server_id}`,
    };
  }

  try {
    const result = await callMCPTool(client, prefixedName, input.args ?? {});
    return {
      ok: true,
      prefixedName,
      content: stringifyContent(result),
    };
  } catch (e) {
    logger.warn({ err: e, prefixedName }, 'mcp_call falhou');
    return {
      ok: false,
      prefixedName,
      error: `mcp_call falhou: ${(e as Error).message}`,
    };
  }
}
