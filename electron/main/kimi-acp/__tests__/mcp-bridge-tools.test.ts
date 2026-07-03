/**
 * mcp-bridge-tools.test.ts - B2 acceptance for the PURE KimiExternalTool -> MCP-wire adapter.
 *
 * No I/O, no native ABI, no kimi binary. Drives the two pure functions directly.
 *
 * Maps to AC-B2.1 (toListItem schema passthrough + empty fallback) and AC-B2.2 (callTool success-wrap +
 * throw-as-isError-never-rethrow, INCLUDING the REALISTIC throw-past-own-catch via the SDK's
 * createExternalTool .parse() running before the builder body).
 */

import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { callTool, toListItem } from '../mcp-bridge-tools';
import type { KimiExternalTool } from '../../agent-runtime/kimi-external-tools';

// ---- AC-B2.1: toListItem -------------------------------------------------

describe('toListItem (pure adapter, AC-B2.1)', () => {
  it('passes a populated parameters schema through as inputSchema verbatim', () => {
    const schema: Record<string, unknown> = {
      type: 'object',
      properties: { agentId: { type: 'string' }, prompt: { type: 'string' } },
      required: ['agentId', 'prompt'],
    };
    const tool: KimiExternalTool = {
      name: 'lion_run_subagent',
      description: 'run a subagent',
      parameters: schema,
      handler: vi.fn(async () => ({ output: 'x', message: 'ok' })),
    };
    const item = toListItem(tool);
    expect(item).toEqual({
      name: 'lion_run_subagent',
      description: 'run a subagent',
      inputSchema: schema,
    });
    // inputSchema is the SAME object (passed through verbatim, not cloned).
    expect(item.inputSchema).toBe(schema);
  });

  it('defaults inputSchema to an empty object schema when parameters is an empty object', () => {
    const tool: KimiExternalTool = {
      name: 'lion_noargs',
      description: 'no args',
      parameters: {},
      handler: vi.fn(async () => ({ output: 'x', message: 'ok' })),
    };
    expect(toListItem(tool).inputSchema).toEqual({ type: 'object', properties: {} });
  });

  it('preserves the materialized name verbatim, including a catalog mcp__server__tool name (DB4)', () => {
    const tool: KimiExternalTool = {
      name: 'mcp__google_calendar__list_events',
      description: 'list events',
      parameters: { type: 'object', properties: {} },
      handler: vi.fn(async () => ({ output: 'x', message: 'ok' })),
    };
    expect(toListItem(tool).name).toBe('mcp__google_calendar__list_events');
  });
});

// ---- AC-B2.2: callTool ---------------------------------------------------

describe('callTool (handler reuse + never-rethrow, AC-B2.2 / DB3)', () => {
  it('wraps a {output, message} return as {content:[{type:text,text:output}]} with isError unset', async () => {
    const tool: KimiExternalTool = {
      name: 'lion_run_subagent',
      description: 'run a subagent',
      parameters: { type: 'object', properties: {} },
      handler: vi.fn(async () => ({ output: 'the answer', message: 'ok' })),
    };
    const result = await callTool(tool, { agentId: 'x', prompt: 'y' });
    expect(result).toEqual({ content: [{ type: 'text', text: 'the answer' }] });
    expect(result.isError).toBeUndefined();
    // The args were passed straight through to the EXISTING handler (reuse, not re-validation).
    expect(tool.handler).toHaveBeenCalledTimes(1);
    expect(tool.handler).toHaveBeenCalledWith({ agentId: 'x', prompt: 'y' });
  });

  it('catches a hand-thrown handler error as isError:true and NEVER rethrows', async () => {
    const tool: KimiExternalTool = {
      name: 'lion_boom',
      description: 'boom',
      parameters: { type: 'object', properties: {} },
      handler: vi.fn(async () => {
        throw new Error('kaboom');
      }),
    };
    const result = await callTool(tool, {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/bridge tool error/);
    expect(result.content[0].text).toMatch(/kaboom/);
  });

  // The REALISTIC throw-past-own-catch path (SPEC section 3.0 notes): the SDK's createExternalTool
  // wraps the handler as `async (params) => definition.handler(definition.parameters.parse(params))`,
  // so `parameters.parse(params)` runs BEFORE the lion builder body. Schema-invalid args throw a zod
  // error PAST the builder's own internal try/catch (which sits inside definition.handler). This locks
  // the actual zod-parse-throws path, not just a hand-thrown vi.fn.
  it('catches the SDK .parse() throw on schema-invalid args (createExternalTool) as isError:true', async () => {
    const sdk = await import('@moonshot-ai/kimi-agent-sdk');
    // Build a tool exactly like the lion builders do: a zod schema + a body that has its OWN try/catch.
    const builderBodyRan = vi.fn();
    const tool = sdk.createExternalTool({
      name: 'lion_run_subagent',
      description: 'run a subagent',
      parameters: z.object({ agentId: z.string(), prompt: z.string() }),
      handler: async (params: { agentId: string; prompt: string }) => {
        // The builder's own try/catch lives HERE, AFTER .parse(). A schema-invalid call never reaches
        // it because .parse() throws first - which is exactly the path callTool must catch.
        try {
          builderBodyRan();
          return { output: params.agentId, message: 'ok' };
        } catch {
          return { output: 'inner-caught', message: 'failed' };
        }
      },
    }) as unknown as KimiExternalTool;

    // Missing required agentId / prompt -> z.parse() throws inside the SDK wrapper, past the body's catch.
    const result = await callTool(tool, {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/bridge tool error/);
    // The builder body never ran (the throw was at .parse(), before definition.handler executed).
    expect(builderBodyRan).not.toHaveBeenCalled();
  });
});
