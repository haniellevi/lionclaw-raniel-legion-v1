/**
 * zai-env-injection.test.ts
 *
 * SPEC-001 Sprint 10 (SP-10.4): unit test for the env-injection contract
 * in `executeClaudeCompatSdkQuery` (SPEC §10.4 / §10.5).
 *
 * Asserts:
 *   - The options passed to `@anthropic-ai/claude-agent-sdk` `query()` include
 *     `env.ANTHROPIC_BASE_URL='https://api.z.ai/api/anthropic'` AND
 *     `env.ANTHROPIC_AUTH_TOKEN=<vault value>` AND
 *     `env.API_TIMEOUT_MS='3000000'`.
 *   - The `model` passed to query() is the selection.model (e.g. 'glm-4.7'),
 *     forwarded to Z.ai as-is.
 *
 * The test mocks the SDK module so no real network call happens. All
 * collaborators (vault, db, mcp-manager, paths, prompt-builder, etc.) are
 * stubbed so the test never touches keychain, disk, or DB.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// ----------------------------------------------------------------------------
// Module mocks. All of these are hoisted by vi.mock before module imports.
// ----------------------------------------------------------------------------

const capturedQueryCalls: Array<{
  prompt: string;
  options: Record<string, unknown>;
}> = [];
const capturedToggleCalls: Array<{ name: string; enabled: boolean }> = [];
let nextIteratorError: Error | null = null;
let nextIteratorMessages: Array<Record<string, unknown>> | null = null;

vi.mock('@anthropic-ai/claude-agent-sdk', () => {
  return {
    query: vi.fn(
      (args: { prompt: string; options: Record<string, unknown> }) => {
        capturedQueryCalls.push({ prompt: args.prompt, options: args.options });
        // Return an object that:
        //   - is async-iterable (for the `for await (...)` loop in the SUT)
        //   - exposes toggleMcpServer (the SUT calls it for disabled SDK MCPs)
        //
        // We emit a single `result` chunk and stop, which makes the SUT close
        // out cleanly without exercising the streaming branches.
        const iterator = {
          [Symbol.asyncIterator]() {
            const messages = nextIteratorMessages ?? [{ type: 'result' }];
            let index = 0;
            return {
              async next() {
                if (nextIteratorError) {
                  const err = nextIteratorError;
                  nextIteratorError = null;
                  throw err;
                }
                if (index >= messages.length)
                  return { value: undefined, done: true };
                const value = messages[index];
                index += 1;
                return { value, done: false };
              },
            };
          },
          toggleMcpServer: vi.fn(async (name: string, enabled: boolean) => {
            capturedToggleCalls.push({ name, enabled });
          }),
        };
        return iterator;
      },
    ),
  };
});

vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  }),
  rootLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  },
}));

vi.mock('../../db', () => ({
  getAllAgents: vi.fn(() => []),
  getAgent: vi.fn(() => undefined),
  insertMessage: vi.fn(),
  insertAuditEntry: vi.fn(),
  createSession: vi.fn(),
  getSetting: vi.fn((key: string) => {
    if (key === 'onboarding_completed') return 'true';
    if (key === 'default_model') return undefined;
    return undefined;
  }),
  updateSessionTokens: vi.fn(),
  getActiveChatSession: vi.fn(() => undefined),
  getSession: vi.fn(() => undefined),
  getEnabledTools: vi.fn(() => ['Read', 'Edit', 'Bash']),
  getSessionMessages: vi.fn(() => []),
  insertTaskExecution: vi.fn(),
}));

vi.mock('../../knowledge-state', () => ({
  setActiveAgentId: vi.fn(),
}));

vi.mock('../../onboarding', () => ({
  extractAndProcessOnboardingData: vi.fn(() => null),
}));

vi.mock('../../pricing', () => ({
  calculateCost: vi.fn(() => 0),
}));

vi.mock('../../secrets-vault', () => ({
  getSecret: vi.fn(async (key: string) => {
    if (key === 'orchestratorZaiApiKeyRef') return 'sk-zai-vault-stored-token';
    return null;
  }),
}));

vi.mock('../../permission-guard', () => ({
  createPermissionGuard: vi.fn(() => () => ({ behavior: 'allow' })),
  GUARD_GATED_TOOLS: ['Bash', 'Write', 'Edit'],
}));

vi.mock('../../mcp-manager', () => ({
  getMCPConfigForAgent: vi.fn(async () => null),
}));

vi.mock('../../agent-config-resolver', () => ({
  resolveAgentQueryConfig: vi.fn(async () => ({
    allowedTools: [],
    systemPrompt: '',
    maxTurns: 0,
    mcpServers: [],
  })),
}));

vi.mock('../../mcp-discovery', () => ({
  getDisabledSDKMcps: vi.fn(() => []),
  getCachedSDKMcpServers: vi.fn(() => []),
}));

vi.mock('../../artifact-detector', () => ({
  captureToolUse: vi.fn(() => null),
  captureToolResult: vi.fn(() => null),
  resetArtifactDetector: vi.fn(),
}));

vi.mock('../../prompt-builder', () => ({
  buildSystemPrompt: vi.fn(() => 'TEST SYSTEM PROMPT'),
}));

vi.mock('../../pipeline-shared/sdk-bootstrap', () => ({
  ensureNodeInPath: vi.fn(),
  getClaudeCodeExecutablePath: vi.fn(() => '/tmp/claude-agent-sdk-cli.js'),
}));

vi.mock('../../paths', () => ({
  getAgentCwd: vi.fn(() => '/tmp/lionclaw-test-cwd'),
  getLionClawHome: vi.fn(() => '/tmp/lionclaw-test-home'),
}));

vi.mock('../../codex-agents-mcp', () => ({
  getCodexAgentsServer: vi.fn(async () => ({
    type: 'sdk',
    name: 'codex-agents',
    instance: {},
  })),
}));

vi.mock('../../title-generator', () => ({
  ensureInitialSessionTitle: vi.fn(),
  generateSessionTitle: vi.fn(async () => {}),
}));

// ----------------------------------------------------------------------------
// SUT import (after all mocks are declared).
// ----------------------------------------------------------------------------

import { executeClaudeCompatSdkQuery } from '../index';
import type { OrchestratorSelection } from '../../orchestrator-selection';
import { makeScopedSdkSessionId } from '../../sdk-session-id';

beforeEach(() => {
  capturedQueryCalls.length = 0;
  capturedToggleCalls.length = 0;
  nextIteratorError = null;
  nextIteratorMessages = null;
  vi.clearAllMocks();
});

function makeSelection(
  overrides: Partial<OrchestratorSelection> = {},
): OrchestratorSelection {
  return {
    runtime: 'claude-compat-sdk',
    provider: 'zai',
    model: 'glm-4.7',
    baseUrl: 'https://api.z.ai/api/anthropic',
    apiKey: undefined,
    source: 'settings',
    ...overrides,
  };
}

function makeGetWindow() {
  // Return a BrowserWindow stub whose webContents.send is a no-op so the
  // streaming branches do not throw when we exercise them.
  const win = {
    isDestroyed: () => false,
    webContents: { send: vi.fn() },
  };
  return () => win as unknown as Electron.BrowserWindow;
}

describe('executeClaudeCompatSdkQuery: env injection (SP-10.4)', () => {
  it('passes env.ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN and API_TIMEOUT_MS to query()', async () => {
    const previousPath = process.env.PATH;
    process.env.PATH = previousPath || '/usr/bin';
    try {
      const selection = makeSelection();
      await executeClaudeCompatSdkQuery(
        'oi',
        { sessionId: 'test-session-001' },
        makeGetWindow(),
        selection,
      );

      expect(capturedQueryCalls.length).toBe(1);
      const env = (
        capturedQueryCalls[0].options as { env?: Record<string, string> }
      ).env;

      expect(env).toBeDefined();
      expect(env!.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic');
      expect(env!.ANTHROPIC_AUTH_TOKEN).toBe('sk-zai-vault-stored-token');
      expect(env!.API_TIMEOUT_MS).toBe('3000000');
      expect(env!.PATH).toBe(process.env.PATH);
      expect(capturedQueryCalls[0].options.pathToClaudeCodeExecutable).toBe(
        '/tmp/claude-agent-sdk-cli.js',
      );
    } finally {
      process.env.PATH = previousPath;
    }
  });

  it('forwards selection.model (e.g. "glm-4.7") to query() options.model as-is', async () => {
    const selection = makeSelection({ model: 'glm-4.7' });
    await executeClaudeCompatSdkQuery(
      'oi',
      { sessionId: 'test-session-002' },
      makeGetWindow(),
      selection,
    );

    expect(capturedQueryCalls[0].options.model).toBe('glm-4.7');
  });

  it('sets a compat maxTurns guardrail on the SDK query', async () => {
    const selection = makeSelection({ model: 'glm-5-turbo' });
    await executeClaudeCompatSdkQuery(
      'oi',
      { sessionId: 'test-session-max-turns' },
      makeGetWindow(),
      selection,
    );

    expect(capturedQueryCalls[0].options.maxTurns).toBe(30);
  });

  it('scopes the SDK transcript session id away from the LionClaw DB session id', async () => {
    const selection = makeSelection({ provider: 'zai' });
    await executeClaudeCompatSdkQuery(
      'oi',
      { sessionId: 'test-session-scoped-sdk-id' },
      makeGetWindow(),
      selection,
    );

    expect(capturedQueryCalls[0].options.sessionId).toBe(
      makeScopedSdkSessionId(
        'claude-compat-sdk:zai',
        'test-session-scoped-sdk-id',
      ),
    );
  });

  it('appends the active compat runtime and selected GLM model to the system prompt', async () => {
    const selection = makeSelection({ model: 'glm-5-turbo' });
    await executeClaudeCompatSdkQuery(
      'oi',
      { sessionId: 'test-session-runtime-section' },
      makeGetWindow(),
      selection,
    );

    const systemPrompt = capturedQueryCalls[0].options.systemPrompt as {
      type: 'preset';
      append: string;
    };

    expect(systemPrompt.append).toContain('# Runtime ativo do orquestrador');
    expect(systemPrompt.append).toContain('- Runtime: claude-compat-sdk');
    expect(systemPrompt.append).toContain('- Provider: Z.ai (zai)');
    expect(systemPrompt.append).toContain('- Modelo selecionado: glm-5-turbo');
    expect(systemPrompt.append).toContain('Nao use ferramentas server-side');
  });

  it('disables cached claude.ai SDK MCPs for Z.ai compat only', async () => {
    const { getCachedSDKMcpServers } = await import('../../mcp-discovery');
    (
      getCachedSDKMcpServers as unknown as ReturnType<typeof vi.fn>
    ).mockReturnValueOnce([
      { name: 'claude.ai Notion', status: 'connected' },
      { name: 'claude.ai Excalidraw', status: 'connected' },
      { name: 'local-other', status: 'connected' },
    ]);

    await executeClaudeCompatSdkQuery(
      'oi',
      { sessionId: 'test-session-sdk-mcp-disable' },
      makeGetWindow(),
      makeSelection(),
    );

    expect(capturedToggleCalls).toEqual(
      expect.arrayContaining([
        { name: 'claude.ai Notion', enabled: false },
        { name: 'claude_ai_Notion', enabled: false },
        { name: 'claude.ai Excalidraw', enabled: false },
        { name: 'claude_ai_Excalidraw', enabled: false },
      ]),
    );
    expect(capturedToggleCalls).not.toContainEqual({
      name: 'local-other',
      enabled: false,
    });
  });

  it('uses the apiKey from selection when present and skips the vault read', async () => {
    const { getSecret } = await import('../../secrets-vault');
    const selection = makeSelection({ apiKey: 'sk-from-selection' });
    await executeClaudeCompatSdkQuery(
      'oi',
      { sessionId: 'test-session-003' },
      makeGetWindow(),
      selection,
    );

    const env = (
      capturedQueryCalls[0].options as { env?: Record<string, string> }
    ).env;
    expect(env!.ANTHROPIC_AUTH_TOKEN).toBe('sk-from-selection');
    expect(getSecret).not.toHaveBeenCalled();
  });

  it('passes a different GLM slug through unchanged (no model rewriting)', async () => {
    const selection = makeSelection({ model: 'glm-5.1' });
    await executeClaudeCompatSdkQuery(
      'oi',
      { sessionId: 'test-session-004' },
      makeGetWindow(),
      selection,
    );

    expect(capturedQueryCalls[0].options.model).toBe('glm-5.1');
  });

  it('retries once with a fresh SDK session when resume fails', async () => {
    const { getSessionMessages } = await import('../../db');
    (
      getSessionMessages as unknown as ReturnType<typeof vi.fn>
    ).mockReturnValueOnce([
      { id: 1, role: 'user', content: 'mensagem anterior' },
    ]);
    nextIteratorError = Object.assign(
      new Error('resume subprocess pipe closed'),
      {
        code: 'EPIPE',
      },
    );

    const selection = makeSelection();
    await executeClaudeCompatSdkQuery(
      'oi',
      { sessionId: 'test-session-006' },
      makeGetWindow(),
      selection,
    );

    expect(capturedQueryCalls.length).toBe(2);
    const scopedSessionId = makeScopedSdkSessionId(
      'claude-compat-sdk:zai',
      'test-session-006',
    );

    expect(capturedQueryCalls[0].options.resume).toBe(scopedSessionId);
    expect(capturedQueryCalls[0].options.sessionId).toBeUndefined();
    expect(capturedQueryCalls[1].options.sessionId).toBe(scopedSessionId);
    expect(capturedQueryCalls[1].options.resume).toBeUndefined();
    expect(capturedQueryCalls[1].options.continue).toBeUndefined();
  });

  it('audits server_tool_use blocks with tool name and compact input', async () => {
    const { insertAuditEntry } = await import('../../db');
    nextIteratorMessages = [
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          content_block: {
            type: 'server_tool_use',
            id: 'srv-web-1',
            name: 'web_search',
            input: { query: 'noticia IA hoje' },
          },
        },
      },
      {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'server_tool_use',
              id: 'srv-web-1',
              name: 'web_search',
              input: { query: 'noticia IA hoje' },
            },
            { type: 'text', text: 'resultado' },
          ],
        },
      },
      { type: 'result' },
    ];

    await executeClaudeCompatSdkQuery(
      'oi',
      { sessionId: 'test-session-server-tool' },
      makeGetWindow(),
      makeSelection(),
    );

    expect(insertAuditEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'test-session-server-tool',
        eventType: 'tool_call',
        toolName: 'server:web_search',
        input: JSON.stringify({ query: 'noticia IA hoje' }),
      }),
    );
  });

  it('aborts repeated Z.ai webReader server-tool loops with a clear error', async () => {
    const sentChunks: unknown[] = [];
    const win = {
      isDestroyed: () => false,
      webContents: {
        send: vi.fn((_channel: string, chunk: unknown) =>
          sentChunks.push(chunk),
        ),
      },
    };
    nextIteratorMessages = [
      ...Array.from({ length: 4 }, (_, index) => ({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'server_tool_use',
              id: `srv-web-${index}`,
              name: 'webReader',
              input: { url: `https://example.com/${index}` },
            },
          ],
        },
      })),
      { type: 'result' },
    ];

    await executeClaudeCompatSdkQuery(
      'oi',
      { sessionId: 'test-session-webreader-loop' },
      () => win as unknown as Electron.BrowserWindow,
      makeSelection(),
    );

    expect(sentChunks).toContainEqual(
      expect.objectContaining({
        type: 'error',
        error: expect.stringContaining('webReader'),
      }),
    );
  });

  it('does NOT inject env when no apiKey is resolvable (early error path)', async () => {
    const { getSecret } = await import('../../secrets-vault');
    (getSecret as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      null,
    );

    const selection = makeSelection({ apiKey: undefined });
    await executeClaudeCompatSdkQuery(
      'oi',
      { sessionId: 'test-session-005' },
      makeGetWindow(),
      selection,
    );

    // The function should have errored out before calling query(); the SDK
    // mock must not have been invoked.
    expect(capturedQueryCalls.length).toBe(0);
  });
});
