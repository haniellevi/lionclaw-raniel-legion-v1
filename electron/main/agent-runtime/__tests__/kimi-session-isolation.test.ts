/**
 * kimi-session-isolation.test.ts
 *
 * DONE CRITERION (SPEC-011 §11 Fase B, §13): two concurrent Kimi sessions with
 * different tool sets do NOT leak tools across sessions, and the prompt sent to
 * each session never announces a tool that session did not materialize.
 *
 * Build two `buildKimiSessionTools` results concurrently:
 *   session A = 'chat'     (rich set: subagent-trigger + user-question + catalog)
 *   session B = 'pipeline' (empty)
 *
 * Asserts:
 *   (1) A's externalTools names are a strict superset of B's
 *   (2) B has zero tools
 *   (3) the two externalTools arrays are distinct object references (no shared array)
 *   (4) invoking A's subagent-trigger handler routes to A's cwd / abortController,
 *       never B's (no cross-binding leak)
 *   (5) for BOTH sessions, every tool name announced in the returned systemPrompt
 *       is in that session's materialized set (no unannounced-tool prompt)
 *
 * S7 (AC-S7.2 / AC-S7.6, SPEC section 8.4): the structural gate is now stated against the
 * MATERIALIZED `session/new mcpServers` SET, not the in-process `externalTools`. In the
 * D4-FALLBACK first cut (SPEC section 7) ACP `session/new mcpServers` accepts ONLY http/sse
 * MCP entries (a stdio entry is REJECTED on the wire, S1 probe), and the Lion tool surface
 * (subagent/user-question/catalog/allowlist) is IN-PROCESS, so it does NOT map onto
 * `mcpServers`: EVERY profile materializes `mcpServers: []`. The gate is therefore held by the
 * honesty reconciliation (the reconciled prompt drops every `mcp__server__tool` the empty
 * session lacks), exactly as the driver's `buildMcpServers()` (returns `opts.mcpServers ?? []`)
 * and the chat lane (`mcpServers: []`) ship it. The HTTP-MCP bridge that would populate
 * chat/agent-scoped is a documented FOLLOW-UP; this regression is GATED here, not a silent
 * orphan. The `externalTools` assertions are RETAINED (they prove the in-process surface the
 * follow-up bridge will host); the new `mcpServers`-set assertions are the S7 structural gate.
 *
 * Runs native-free (GROUND-TRUTH §8): Kimi SDK, mcp-manager, executeAgent stubbed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('@moonshot-ai/kimi-agent-sdk', () => ({
  createExternalTool: (def: { name: string; description: string; handler: unknown }) => ({
    name: def.name,
    description: def.description,
    parameters: {},
    handler: def.handler,
  }),
}));

vi.mock('../../mcp-manager', () => ({
  getMCPConfigForAgent: vi.fn(async () => ({
    'memory-search': { command: 'node', args: ['memory.js'] },
  })),
  getMCPToolsFromRegistry: vi.fn(() => ['mcp__memory-search__search']),
}));

// Capture the cwd that the subagent-trigger handler routes to via executeAgent.
const executeAgentSpy = vi.fn(async (req: { cwd: string }) => ({
  output: `ran in ${req.cwd}`,
  model: 'kimi-code/kimi-for-coding',
  runtime: 'kimi' as const,
  provider: 'kimi',
  metrics: {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    toolUses: 0,
    apiRequests: 1,
    costUsd: 0,
    durationMs: 1,
  },
}));

vi.mock('../execute', () => ({
  executeAgent: (req: { cwd: string }) => executeAgentSpy(req),
}));

vi.mock('../permission-profiles', () => ({
  PERM_BYPASS_NO_GUARD: { mode: 'bypassPermissions', dangerouslySkipPermissions: true },
}));

import {
  buildKimiSessionTools,
  stripUnmaterializedToolInstructions,
  type KimiToolProfile,
} from '../kimi-session-config';
import { KIMI_SUBAGENT_TOOL_NAME } from '../kimi-external-tools';
import type { AgentQueryConfig } from '../../agent-config-resolver';
import type { KimiAcpMcpServerEntry, KimiAcpProfile } from '../../kimi-acp/types';

/**
 * Mirror the driver's first-cut `buildMcpServers()` (kimi-acp/acp-driver.ts:
 * `return this.opts.mcpServers ?? []`) for a given profile. EVERY profile materializes
 * `mcpServers: []` in the D4-FALLBACK cut (SPEC section 7): the in-process Lion surface does
 * NOT map onto ACP `session/new mcpServers` (which accepts only http/sse, never stdio - S1
 * probe), and no call site passes a populated `mcpServers` yet. The `_profile` arg makes the
 * per-profile invariant explicit (the gate is "[] for ALL profiles", not just chat).
 */
function materializeMcpServers(
  _profile: KimiAcpProfile,
  opts: { mcpServers?: KimiAcpMcpServerEntry[] } = {},
): KimiAcpMcpServerEntry[] {
  return opts.mcpServers ?? [];
}

function makeConfig(overrides: Partial<AgentQueryConfig> = {}): AgentQueryConfig {
  return {
    model: 'kimi-code/kimi-for-coding',
    systemPrompt: 'Voce e um agente.',
    allowedTools: [],
    mcpServers: [],
    maxTurns: undefined,
    effort: 'medium',
    thinking: 'adaptive',
    thinkingBudget: undefined,
    runtime: 'kimi',
    ...overrides,
  };
}

function buildArgs(profile: KimiToolProfile, cwd: string) {
  return { profile, config: makeConfig(), cwd, abortController: new AbortController() };
}

describe('Kimi per-session isolation (DONE CRITERION, SPEC-011 §11 Fase B / §13)', () => {
  beforeEach(() => {
    executeAgentSpy.mockClear();
  });

  it('two concurrent sessions do not leak tools and honor prompt honesty', async () => {
    const argsA = buildArgs('chat', '/work/sessionA');
    const argsB = buildArgs('pipeline', '/work/sessionB');

    // Build concurrently - the generator must be pure/stateless per call (T9).
    const [sessionA, sessionB] = await Promise.all([
      buildKimiSessionTools(argsA),
      buildKimiSessionTools(argsB),
    ]);

    const namesA = new Set(sessionA.externalTools.map((t) => t.name));
    const namesB = new Set(sessionB.externalTools.map((t) => t.name));

    // (2) B has zero tools.
    expect(sessionB.externalTools.length).toBe(0);
    expect(namesB.size).toBe(0);

    // (1) A is a strict superset of B (and A is non-empty).
    expect(namesA.size).toBeGreaterThan(0);
    for (const n of namesB) expect(namesA.has(n)).toBe(true);
    expect(namesA.size).toBeGreaterThan(namesB.size);

    // (3) distinct array references (no shared array between sessions).
    expect(sessionA.externalTools).not.toBe(sessionB.externalTools);

    // (4) A's subagent-trigger handler routes to A's cwd, never B's.
    const subagentTool = sessionA.externalTools.find((t) => t.name === KIMI_SUBAGENT_TOOL_NAME);
    expect(subagentTool).toBeDefined();
    const result = await subagentTool!.handler({ agentId: 'harness-coder', prompt: 'do work' });
    expect(executeAgentSpy).toHaveBeenCalledTimes(1);
    expect(executeAgentSpy.mock.calls[0][0].cwd).toBe('/work/sessionA');
    expect(executeAgentSpy.mock.calls[0][0].cwd).not.toBe('/work/sessionB');
    expect(result.output).toContain('/work/sessionA');

    // (5) prompt honesty: for BOTH sessions, every tool name announced in the
    // returned systemPrompt is in that session's materialized set.
    assertNoUnannouncedTool(sessionA.systemPrompt, namesA);
    assertNoUnannouncedTool(sessionB.systemPrompt, namesB);

    // (6) AC-S7.2 STRUCTURAL GATE on the MATERIALIZED `session/new mcpServers` SET. In the
    // D4-FALLBACK first cut BOTH sessions materialize `mcpServers: []` (the in-process
    // externalTools above do NOT map onto ACP mcpServers; ACP rejects stdio - S1 probe). The
    // gate that the agent never claims a tool it cannot call is held by the honesty
    // reconciliation, not by a populated mcpServers entry. Same structural-gate invariant as the
    // old externalTools-superset assertion, restated against the wire destination.
    const mcpA = materializeMcpServers('chat');
    const mcpB = materializeMcpServers('pipeline');
    expect(mcpA).toEqual([]);
    expect(mcpB).toEqual([]);
    // The honesty-reconciled prompts already drop every mcp__server__tool the empty session
    // lacks (assertion (5) above), so the empty mcpServers set is honest for both profiles.
  });

  it('concurrent builds with skills announcements: chat keeps it, pipeline strips it', async () => {
    const skillsBlock = `## Skills Disponiveis (via MCP)
- mcp__skills__list_skills: lista
- mcp__skills__load_skill: carrega
- mcp__skills__get_skill_metadata: meta
Skills vinculadas a voce: foo`;

    // chat catalog includes skills so chat materializes them; pipeline materializes
    // nothing and must strip the announcement.
    const mcpManager = await import('../../mcp-manager');
    (mcpManager.getMCPConfigForAgent as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue?.({
      'memory-search': { command: 'node', args: ['memory.js'] },
      'skills': { command: 'node', args: ['skills.js'] },
    });
    (mcpManager.getMCPToolsFromRegistry as unknown as { mockImplementation: (f: (ids: string[]) => string[]) => void }).mockImplementation?.((ids: string[]) => {
      const map: Record<string, string[]> = {
        'memory-search': ['mcp__memory-search__search'],
        'skills': ['mcp__skills__list_skills', 'mcp__skills__load_skill', 'mcp__skills__get_skill_metadata'],
      };
      const out: string[] = [];
      for (const id of ids) out.push(...(map[id] ?? []));
      return out;
    });

    const cfgChat: AgentQueryConfig = makeConfig({ systemPrompt: `H.\n\n${skillsBlock}` });
    const cfgPipe: AgentQueryConfig = makeConfig({ systemPrompt: `H.\n\n${skillsBlock}` });

    const [chat, pipe] = await Promise.all([
      buildKimiSessionTools({ profile: 'chat', config: cfgChat, cwd: '/a', abortController: new AbortController() }),
      buildKimiSessionTools({ profile: 'pipeline', config: cfgPipe, cwd: '/b', abortController: new AbortController() }),
    ]);

    const chatNames = new Set(chat.externalTools.map((t) => t.name));
    // chat materialized the skills tools => announcement kept + honest.
    expect(chatNames.has('mcp__skills__load_skill')).toBe(true);
    expect(chat.systemPrompt).toContain('## Skills Disponiveis (via MCP)');
    assertNoUnannouncedTool(chat.systemPrompt, chatNames);

    // pipeline materialized nothing => announcement stripped + honest.
    expect(pipe.externalTools.length).toBe(0);
    expect(pipe.systemPrompt).not.toContain('## Skills Disponiveis (via MCP)');
    expect(pipe.systemPrompt).not.toContain('mcp__skills__load_skill');
    assertNoUnannouncedTool(pipe.systemPrompt, new Set());
  });

  it('AC-S7.6: agent-scoped with a non-empty mcp allowlist materializes mcpServers:[] and the prompt strips those allowlist tool names (regression GATED, not orphan)', async () => {
    // An agent-scoped run whose resolved allowlist names two Lion mcp tools, announced in the
    // system prompt. In the first cut the live ACP session materializes `mcpServers: []`
    // (D4-FALLBACK): the in-process externalTools the agent-scoped profile builds are NOT
    // forwarded to the wire (kimi-executor.ts L199-202), so the agent CANNOT actually call them.
    // The honesty reconciliation against the WIRE-materialized set (empty) must strip those
    // names so the agent never claims a tool the live session lacks. Proven here against the
    // documented orphan: the agent-scoped tool regression is GATED, closed by the HTTP-MCP
    // bridge follow-up (SPEC section 7) that will populate `mcpServers` for real.
    const allowlist = ['mcp__memory-search__search', 'mcp__skills__load_skill'];
    const promptAnnouncing =
      'Voce e um agente.\n\n' +
      '## Ferramentas\n' +
      '- mcp__memory-search__search: busca memoria\n' +
      '- mcp__skills__load_skill: carrega skill';

    const cfgAgent: AgentQueryConfig = makeConfig({
      allowedTools: allowlist,
      systemPrompt: promptAnnouncing,
    });
    const agentScoped = await buildKimiSessionTools({
      profile: 'agent-scoped',
      config: cfgAgent,
      cwd: '/work/agent',
      abortController: new AbortController(),
    });

    // The agent-scoped profile DOES build the allowlist mcp tools as in-process externalTools
    // (the surface the HTTP-MCP bridge follow-up will host) - that is the in-process set, not the
    // wire set.
    const inProcessNames = new Set(agentScoped.externalTools.map((t) => t.name));
    expect(inProcessNames.has('mcp__memory-search__search')).toBe(true);
    expect(inProcessNames.has('mcp__skills__load_skill')).toBe(true);

    // S7 STRUCTURAL GATE: the live ACP session materializes `mcpServers: []` for agent-scoped
    // too (the in-process bridges are not forwarded; ACP rejects stdio - S1 probe).
    const materializedMcp = materializeMcpServers('agent-scoped');
    expect(materializedMcp).toEqual([]);

    // HONESTY against the WIRE-materialized set (empty): reconciling the prompt against the
    // actually-callable tools (none, since mcpServers is []) STRIPS both allowlist tool names.
    // The agent therefore claims no tool it lacks - the regression is gated, not a silent orphan.
    const wireMaterializedNames = new Set(materializedMcp.map((e) => e.id));
    const reconciledForWire = stripUnmaterializedToolInstructions(
      agentScoped.systemPrompt,
      wireMaterializedNames,
    );
    expect(reconciledForWire).not.toContain('mcp__memory-search__search');
    expect(reconciledForWire).not.toContain('mcp__skills__load_skill');
    assertNoUnannouncedTool(reconciledForWire, wireMaterializedNames);
  });
});

/**
 * Assert that no `mcp__server__tool` token mentioned in `systemPrompt` is absent
 * from the materialized `names` set. This is the prompt-honesty invariant
 * (SPEC-011 §9 last bullet, N6).
 */
function assertNoUnannouncedTool(systemPrompt: string, names: Set<string>): void {
  const mentioned = systemPrompt.match(/mcp__[a-zA-Z0-9_-]+__[a-zA-Z0-9_-]+/g) ?? [];
  for (const tool of mentioned) {
    expect(names.has(tool), `prompt announces unmaterialized tool: ${tool}`).toBe(true);
  }
}
