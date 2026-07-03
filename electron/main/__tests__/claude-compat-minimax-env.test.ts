/**
 * SPEC-004 Sprint 3 — claude-compat MiniMax: env override + subagent model override.
 *
 * Goal: validate that the 4 cirurgical edits in
 * `electron/main/claude-compat-sdk/index.ts` apply ONLY for
 * `provider === 'minimax'` and DO NOT regress Z.ai.
 *
 * Strategy:
 *   - Mock `@anthropic-ai/claude-agent-sdk` to capture the `options` passed to
 *     `query()` without running any real SDK / network code.
 *   - Mock the heavy DB / vault / MCP collaborators with no-ops or fixtures so
 *     the executor module-graph loads cleanly.
 *   - Test 1+2: env override is present for MiniMax and absent for Z.ai.
 *   - Test 3+4: `buildAgentDefinitions(provider)` zeroes subagent `model` for
 *     MiniMax and preserves it for Z.ai.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- Capture argument passed to query() ----
const capturedQueryArgs: Array<{
  prompt: string;
  options: Record<string, unknown>;
}> = [];

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (args: { prompt: string; options: Record<string, unknown> }) => {
    capturedQueryArgs.push({ prompt: args.prompt, options: args.options });
    // Return an async-iterable that immediately ends, plus a no-op
    // toggleMcpServer (called by the executor for disabled MCPs).
    const iter = (async function* () {
      // empty: no SDK messages
    })();
    return Object.assign(iter, {
      toggleMcpServer: vi.fn(async () => undefined),
    });
  },
}));

// ---- Logger ----
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  }),
}));

// ---- DB layer ----
// We override `getAllAgents` per-test via `vi.mocked(...)` below.
vi.mock('../db', () => ({
  getAllAgents: vi.fn(() => [] as unknown[]),
  getAgent: vi.fn(() => undefined),
  insertMessage: vi.fn(),
  insertAuditEntry: vi.fn(),
  createSession: vi.fn(),
  getSetting: vi.fn((key: string) => {
    if (key === 'onboarding_completed') return 'true';
    return undefined;
  }),
  updateSessionTokens: vi.fn(),
  getActiveChatSession: vi.fn(() => null),
  getSession: vi.fn(() => null),
  getEnabledTools: vi.fn(() => []),
  getSessionMessages: vi.fn(() => []),
  insertTaskExecution: vi.fn(),
  // K1/R3 (pipe-control): a logica de turnIndex semeado adicionada ao caminho
  // compat usa estes dois; sem eles o executor quebra antes de chegar ao query().
  getTurnIndexForUserMessage: vi.fn(() => 0),
  getLatestUserTurnIndex: vi.fn(() => 0),
}));

vi.mock('../knowledge-state', () => ({
  setActiveAgentId: vi.fn(),
}));

vi.mock('../onboarding', () => ({
  extractAndProcessOnboardingData: vi.fn(),
}));

vi.mock('../pricing', () => ({
  calculateCost: () => 0,
}));

vi.mock('../secrets-vault', () => ({
  getSecret: vi.fn(async () => 'fake-api-key'),
  getApiKey: vi.fn(async () => null),
}));

vi.mock('../permission-guard', () => ({
  createPermissionGuard: () => vi.fn(),
}));

vi.mock('../mcp-manager', () => ({
  getMCPConfigForAgent: vi.fn(async () => ({})),
}));

vi.mock('../agent-config-resolver', () => ({
  resolveAgentQueryConfig: vi.fn(async () => ({
    allowedTools: [],
    systemPrompt: '',
    mcpServers: [],
    maxTurns: 0,
  })),
}));

vi.mock('../mcp-discovery', () => ({
  getDisabledSDKMcps: () => [],
  getCachedSDKMcpServers: () => [],
}));

vi.mock('../artifact-detector', () => ({
  captureToolUse: vi.fn(),
  captureToolResult: vi.fn(),
  resetArtifactDetector: vi.fn(),
}));

vi.mock('../prompt-builder', () => ({
  buildSystemPrompt: () => '',
}));

vi.mock('../paths', () => ({
  getAgentCwd: () => '/tmp',
  getBackgroundCwd: () => '/tmp',
  getLionClawHome: () => '/tmp',
}));

vi.mock('../codex-agents-mcp', () => ({
  getCodexAgentsServer: () => undefined,
}));

vi.mock('../dreaming-turn-engine', () => ({
  recordCompletedMainChatTurn: vi.fn(),
}));

vi.mock('../pipeline-shared/sdk-bootstrap', () => ({
  ensureNodeInPath: vi.fn(),
  getClaudeCodeExecutablePath: () => '/tmp/claude-cli.js',
}));

vi.mock('../title-generator', () => ({
  ensureInitialSessionTitle: vi.fn(),
  generateSessionTitle: vi.fn(),
}));

vi.mock('../sdk-session-id', () => ({
  makeScopedSdkSessionId: (scope: string, sessionId: string) =>
    `${scope}:${sessionId}`,
}));

// ---- Imports (must come AFTER vi.mock declarations) ----
import {
  buildAgentDefinitions,
  buildCompatEnv,
  executeClaudeCompatSdkQuery,
} from '../claude-compat-sdk';
import { getAllAgents } from '../db';
import type { OrchestratorSelection } from '../orchestrator-selection';
import type { QueryOptions } from '../orchestrator';
import type { AgentConfig } from '../../../src/types';

const noopGetWindow = () => null;

function makeSelection(
  overrides: Partial<OrchestratorSelection> = {},
): OrchestratorSelection {
  return {
    runtime: 'claude-compat-sdk',
    provider: 'zai',
    model: 'glm-4.7',
    source: 'settings',
    apiKey: 'fake-api-key',
    ...overrides,
  };
}

function makeQueryOptions(
  overrides: Partial<QueryOptions> = {},
): QueryOptions {
  return {
    sessionId: 'test-session-1',
    silent: true,
    _forceNewSession: false,
    ...overrides,
  };
}

beforeEach(() => {
  capturedQueryArgs.length = 0;
  vi.clearAllMocks();
});

describe('SPEC-004 §5.6.1 — env override is scoped to MiniMax', () => {
  it('applies the MiniMax env block when selection.provider === "minimax"', async () => {
    await executeClaudeCompatSdkQuery(
      'hello',
      makeQueryOptions({ sessionId: 'minimax-env-1' }),
      noopGetWindow,
      makeSelection({ provider: 'minimax', model: 'MiniMax-M2.7' }),
    );

    expect(capturedQueryArgs).toHaveLength(1);
    const env = capturedQueryArgs[0].options.env as Record<string, string>;
    expect(env.ANTHROPIC_MODEL).toBe('MiniMax-M2.7');
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('MiniMax-M2.7');
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('MiniMax-M2.7');
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('MiniMax-M2.7');
    // Base envs must remain in place.
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.minimax.io/anthropic');
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('fake-api-key');
    expect(env.API_TIMEOUT_MS).toBe('3000000');
  });

  it('does NOT apply the MiniMax env block when selection.provider === "zai"', async () => {
    await executeClaudeCompatSdkQuery(
      'hello',
      makeQueryOptions({ sessionId: 'zai-env-1' }),
      noopGetWindow,
      makeSelection({ provider: 'zai', model: 'glm-4.7' }),
    );

    expect(capturedQueryArgs).toHaveLength(1);
    const env = capturedQueryArgs[0].options.env as Record<string, string>;
    expect(env.ANTHROPIC_MODEL).toBeUndefined();
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
    // Base envs must still be present (regression guard).
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic');
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('fake-api-key');
    expect(env.API_TIMEOUT_MS).toBe('3000000');
  });
});

describe('SPEC-004 §5.6.4 — buildAgentDefinitions subagent model override', () => {
  function mockOneCloudAgent(agentModel: string) {
    const seed: Partial<AgentConfig> = {
      id: 'subagent-1',
      name: 'Subagent 1',
      description: 'fixture',
      model: agentModel,
      isActive: true,
      runtime: 'cloud',
    };
    vi.mocked(getAllAgents).mockReturnValue([seed as AgentConfig]);
  }

  it('forces model: undefined for ALL subagents when provider === "minimax"', async () => {
    mockOneCloudAgent('claude-sonnet-4-6');

    const defs = await buildAgentDefinitions('minimax');

    expect(Object.keys(defs)).toEqual(['subagent-1']);
    expect(defs['subagent-1'].model).toBeUndefined();
  });

  it('preserves the seed agent.model when provider === "zai"', async () => {
    mockOneCloudAgent('claude-sonnet-4-6');

    const defs = await buildAgentDefinitions('zai');

    expect(Object.keys(defs)).toEqual(['subagent-1']);
    expect(defs['subagent-1'].model).toBe('claude-sonnet-4-6');
  });
});

describe('SPEC-008 §13.2 — buildCompatEnv sanitizes inherited Anthropic env', () => {
  it('strips inherited ANTHROPIC_* and API_TIMEOUT_MS, re-injecting the subscription token', () => {
    const selection = makeSelection({
      provider: 'zai',
      apiKey: 'subscription-token',
    });

    const env = buildCompatEnv(selection, {
      ANTHROPIC_API_KEY: 'leak',
      ANTHROPIC_AUTH_TOKEN: 'stale',
      ANTHROPIC_BASE_URL: 'https://leak.example/anthropic',
      API_TIMEOUT_MS: '999',
      PATH: '/usr/bin',
    } as NodeJS.ProcessEnv);

    // Inherited Anthropic auth/config is stripped...
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    // ...and replaced by the subscription's own values.
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('subscription-token');
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic');
    expect(env.API_TIMEOUT_MS).toBe('3000000');
    // Non-Anthropic runtime env survives sanitization.
    expect(env.PATH).toBe('/usr/bin');
  });

  it('strips a leaked ANTHROPIC_API_KEY even for MiniMax (regression guard)', () => {
    const selection = makeSelection({
      provider: 'minimax',
      model: 'MiniMax-M2.7',
      apiKey: 'minimax-subscription',
    });

    const env = buildCompatEnv(selection, {
      ANTHROPIC_API_KEY: 'leak',
      ANTHROPIC_MODEL: 'inherited-should-be-dropped',
      PATH: '/usr/bin',
    } as NodeJS.ProcessEnv);

    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('minimax-subscription');
    // MiniMax re-injects its router keys from selection.model, not the env.
    expect(env.ANTHROPIC_MODEL).toBe('MiniMax-M2.7');
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.minimax.io/anthropic');
  });
});
