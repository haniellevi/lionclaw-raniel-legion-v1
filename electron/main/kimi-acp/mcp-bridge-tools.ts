/**
 * mcp-bridge-tools.ts - the PURE shape adapter between a KimiExternalTool and the MCP wire
 * (SPEC-BRIDGE section 3.0, DB3 / DB4). No I/O, golden-testable.
 *
 * Two pure functions:
 *   - toListItem(tool): a KimiExternalTool -> its tools/list item {name, description, inputSchema}
 *     (GROUND-TRUTH-BRIDGE section 1 step 4). inputSchema = the tool's JSON-Schema `parameters` with an
 *     empty-object-schema fallback so kimi never sees a malformed schema.
 *   - callTool(tool, args): invoke ONE tool's EXISTING in-process handler (DB3 reuse, NOT a
 *     reimplementation) and wrap the {output, message} return as the MCP content result
 *     (GROUND-TRUTH-BRIDGE section 1 step 5). A throw PAST the handler's own try/catch is caught here
 *     and returned as { content, isError:true } so the bridge never 500s and never hangs.
 *
 * NEW isolated module (additive). Touches no frozen path; imports only the EXISTING KimiExternalTool
 * shape (kimi-external-tools.ts is NOT frozen but is also NOT edited - the bridge consumes it).
 * Relative imports only, TypeScript strict, no `any`.
 */

import type { KimiExternalTool } from '../agent-runtime/kimi-external-tools';

/** The MCP tools/list item shape kimi reads (GROUND-TRUTH-BRIDGE section 1 step 4). */
export interface McpToolListItem {
  name: string;
  description: string;
  /**
   * The tool's JSON Schema. KimiExternalTool.parameters is the JSON-Schema form `createExternalTool`
   * stores (kimi-external-tools.ts L46); pass it through as inputSchema, with an empty-object-schema
   * fallback when it is empty/absent.
   */
  inputSchema: Record<string, unknown>;
}

/** The MCP tools/call result content (GROUND-TRUTH-BRIDGE section 1 step 5). */
export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

/** The fallback schema when a tool's `parameters` is empty/absent (kimi never sees a malformed schema). */
const EMPTY_OBJECT_SCHEMA: Record<string, unknown> = { type: 'object', properties: {} };

/**
 * PURE: a KimiExternalTool -> its tools/list item (AC-B2.1). `inputSchema` is the tool's `parameters`
 * JSON Schema, passed through verbatim; if it is missing or an empty object it defaults to
 * `{type:'object', properties:{}}` so kimi never sees a malformed schema. DB4: the `name` passes
 * through unchanged (the catalog's `mcp__server__tool` names + the `lion_*` names).
 */
export function toListItem(tool: KimiExternalTool): McpToolListItem {
  const params = tool.parameters;
  const hasSchema =
    params !== null && typeof params === 'object' && Object.keys(params).length > 0;
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: hasSchema ? params : EMPTY_OBJECT_SCHEMA,
  };
}

/**
 * Invoke ONE tool's EXISTING in-process handler (DB3 reuse) and wrap the `{output, message}` return as
 * the MCP content result (AC-B2.2). Does NOT re-validate `args` against the schema - the handler does
 * its own coercion (the SDK's `createExternalTool` runs `parameters.parse(params)` before the builder
 * body), so `args` is passed straight through.
 *
 * The builders in kimi-external-tools.ts already catch their own failures and return an error
 * `{output, message}`, so a NORMAL failure is a normal content result (the model reads the error text).
 * A throw PAST the handler's own try/catch (e.g. the SDK's `parameters.parse(params)` throwing a zod
 * error on schema-invalid `args`, which runs BEFORE the builder's internal try/catch) is caught here and
 * returned as `{ content, isError:true }` so the bridge never 500s and never hangs. `callTool` NEVER
 * rethrows.
 */
export async function callTool(
  tool: KimiExternalTool,
  args: Record<string, unknown>,
): Promise<McpToolCallResult> {
  try {
    const result = await tool.handler(args);
    return { content: [{ type: 'text', text: result.output }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { content: [{ type: 'text', text: 'bridge tool error: ' + msg }], isError: true };
  }
}
