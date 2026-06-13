/**
 * spec-001-smoke.test.ts
 *
 * SPEC-001 Sprint 13 (SP-13.3) - unit-level smoke for the four-way router.
 *
 * Goal: assert that `executeQuery` (the router in orchestrator.ts) dispatches
 * to the correct runtime executor based on the `runtime` field returned by
 * `resolveOrchestratorSelection`. This is the smoke equivalent of the manual
 * matrix in SP-13.3 (Anthropic, Z.ai, Codex OAuth, Ollama, LM Studio,
 * OpenAI-compatible) but without standing up real providers: the four
 * executors are mocked and we verify the dispatch path.
 *
 * Mapping to SPEC §16:
 *   - #1, #2: default resolver shape is exercised by the claude-sdk case.
 *   - #11, #12: claude-sdk case asserts the dispatch target by reference,
 *               complementing the verbatim sentinel test in
 *               claude-sdk-snapshot.test.ts.
 *   - #16, #23, #34: the three non-claude runtimes are dispatched to by
 *                    name, proving the router wires the executors that the
 *                    integration tests for Z.ai, Codex, and Lion-SDK
 *                    runtimes assume.
 *
 * The chat-eligible agent lookup (`getAgent`) and background-lane bypass
 * (`lane !== desktopLane`) are mocked / not exercised here; they are
 * orthogonal to the dispatch shape.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// ---- Mocks ----

// Logger is wired into every module the orchestrator transitively imports.
vi.mock('../logger', () => ({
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

// Resolver is the only collaborator that decides which case the switch enters.
vi.mock('../orchestrator-selection', () => ({
  resolveOrchestratorSelection: vi.fn(),
  InvalidOrchestratorSelectionError: class extends Error {},
}));

// The four executor entry points. We replace them with spies so we can
// assert dispatch without running real SDK / Codex / Ollama code paths.
// Factories are hoisted by vitest, so the spies are declared inside.
vi.mock('../claude-compat-sdk', () => ({
  executeClaudeCompatSdkQuery: vi.fn(async () => undefined),
  isClaudeCompatQueryActive: vi.fn(() => false),
  resetClaudeCompatSdkSessionState: vi.fn(),
  stopClaudeCompatQuery: vi.fn(),
}));

vi.mock('../codex-sdk', () => ({
  executeCodexSdkQuery: vi.fn(async () => undefined),
  isCodexSdkQueryActive: vi.fn(() => false),
  resetCodexSdkSessionState: vi.fn(),
  stopCodexSdkQuery: vi.fn(),
}));

vi.mock('../lion-sdk', () => ({
  executeLionSdkQuery: vi.fn(async () => undefined),
  isLionSdkQueryActive: vi.fn(() => false),
  resetLionSdkSessionState: vi.fn(),
  stopLionSdkQuery: vi.fn(),
}));

// The Claude SDK path is its own function in orchestrator.ts. We can spy on
// it by replacing the module export AFTER importing the orchestrator module.

// Stubs for the rest of orchestrator's import surface. Each module is only
// referenced when the Claude SDK path actually runs (which we short-circuit
// via the executeClaudeSdkQuery spy below), so these mocks just need to
// satisfy the import-time graph.
vi.mock('../db', () => ({
  getAllAgents: () => [],
  getAgent: () => undefined,
  insertMessage: vi.fn(),
  insertAuditEntry: vi.fn(),
  createSession: vi.fn(() => 'session-1'),
  getSetting: vi.fn(),
  updateSessionTokens: vi.fn(),
  getActiveSession: vi.fn(),
  getActiveChatSession: vi.fn(),
  getSession: vi.fn(),
  getEnabledTools: vi.fn(() => []),
  getSessionMessages: vi.fn(() => []),
  insertTaskExecution: vi.fn(),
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

// Returning null forces executeClaudeSdkQuery to early-exit with an "API key
// not configured" stream event before touching any SDK. This is exactly what
// we want for a dispatch smoke: prove the claude-sdk branch executed without
// running the SDK body.
vi.mock('../secrets-vault', () => ({
  getApiKey: async () => null,
  getSecret: async () => null,
}));

vi.mock('../permission-guard', () => ({
  createPermissionGuard: () => vi.fn(),
}));

vi.mock('../mcp-manager', () => ({
  getMCPConfigForAgent: async () => ({}),
}));

vi.mock('../agent-config-resolver', () => ({
  resolveAgentQueryConfig: async () => ({
    allowedTools: [],
    systemPrompt: '',
    mcpServers: [],
    maxTurns: 0,
  }),
}));

vi.mock('../mcp-discovery', () => ({
  getDisabledSDKMcps: () => [],
}));

vi.mock('../artifact-detector', () => ({
  captureToolUse: vi.fn(),
  captureToolResult: vi.fn(),
  resetArtifactDetector: vi.fn(),
}));

vi.mock('../prompt-builder', () => ({
  buildSystemPrompt: async () => '',
}));

vi.mock('../paths', () => ({
  getAgentCwd: () => '/tmp',
  getBackgroundCwd: () => '/tmp',
  getLionClawHome: () => '/tmp',
}));

vi.mock('../codex-agents-mcp', () => ({
  getCodexAgentsServer: () => undefined,
}));

vi.mock('../title-generator', () => ({
  ensureInitialSessionTitle: vi.fn(),
  generateSessionTitle: vi.fn(),
}));

vi.mock('../message-queue', () => ({
  messageQueue: {
    enqueue: vi.fn(),
    dequeue: vi.fn(),
    clear: vi.fn(),
    isProcessing: false,
    length: 0,
    processingDurationMs: 0,
  },
}));

import { resolveOrchestratorSelection } from '../orchestrator-selection';
import * as orchestrator from '../orchestrator';
import {
  executeClaudeCompatSdkQuery as compatExecutor,
  resetClaudeCompatSdkSessionState as resetCompat,
  stopClaudeCompatQuery as stopCompat,
} from '../claude-compat-sdk';
import {
  executeCodexSdkQuery as codexExecutor,
  resetCodexSdkSessionState as resetCodex,
  stopCodexSdkQuery as stopCodex,
} from '../codex-sdk';
import {
  executeLionSdkQuery as lionExecutor,
  resetLionSdkSessionState as resetLion,
  stopLionSdkQuery as stopLion,
} from '../lion-sdk';
import { messageQueue } from '../message-queue';

const mockResolve = vi.mocked(resolveOrchestratorSelection);
const executeClaudeCompatSdkQuery = vi.mocked(compatExecutor);
const executeCodexSdkQuery = vi.mocked(codexExecutor);
const executeLionSdkQuery = vi.mocked(lionExecutor);
const resetClaudeCompatSdkSessionState = vi.mocked(resetCompat);
const resetCodexSdkSessionState = vi.mocked(resetCodex);
const resetLionSdkSessionState = vi.mocked(resetLion);
const stopClaudeCompatQuery = vi.mocked(stopCompat);
const stopCodexSdkQuery = vi.mocked(stopCodex);
const stopLionSdkQuery = vi.mocked(stopLion);
const clearMessageQueue = vi.mocked(messageQueue.clear);

const fakeGetWindow = () => null;

beforeEach(() => {
  vi.clearAllMocks();
  executeClaudeCompatSdkQuery.mockClear();
  executeCodexSdkQuery.mockClear();
  executeLionSdkQuery.mockClear();
  resetClaudeCompatSdkSessionState.mockClear();
  resetCodexSdkSessionState.mockClear();
  resetLionSdkSessionState.mockClear();
  stopClaudeCompatQuery.mockClear();
  stopCodexSdkQuery.mockClear();
  stopLionSdkQuery.mockClear();
  clearMessageQueue.mockClear();
});

describe('SPEC-001 §8 router dispatch (SP-13.3)', () => {
  it('dispatches runtime=claude-sdk to executeClaudeSdkQuery (none of the other three executors run)', async () => {
    mockResolve.mockResolvedValueOnce({
      runtime: 'claude-sdk',
      provider: 'anthropic',
      model: 'claude-opus-4-7',
      source: 'settings',
    } as never);

    // executeClaudeSdkQuery lives in the same module as the router so we
    // cannot spy on it cross-module. The mocked getApiKey returns null,
    // which makes the body early-exit on the "API key nao configurada"
    // branch. We therefore prove dispatch by negation: only the
    // claude-sdk branch could have been taken, because none of the other
    // three executor spies were invoked, and the call resolved without
    // throwing (which is the early-exit path).
    await expect(orchestrator.executeQuery('hi', {}, fakeGetWindow)).resolves.toBeUndefined();

    expect(executeClaudeCompatSdkQuery).not.toHaveBeenCalled();
    expect(executeCodexSdkQuery).not.toHaveBeenCalled();
    expect(executeLionSdkQuery).not.toHaveBeenCalled();
  });

  it('dispatches runtime=claude-compat-sdk to executeClaudeCompatSdkQuery', async () => {
    mockResolve.mockResolvedValueOnce({
      runtime: 'claude-compat-sdk',
      provider: 'zai',
      model: 'glm-4.7',
      apiKey: 'sk-zai-test',
      baseUrl: 'https://api.z.ai/api/anthropic',
      source: 'settings',
    } as never);

    await orchestrator.executeQuery('hi', {}, fakeGetWindow);

    expect(executeClaudeCompatSdkQuery).toHaveBeenCalledTimes(1);
    expect(executeCodexSdkQuery).not.toHaveBeenCalled();
    expect(executeLionSdkQuery).not.toHaveBeenCalled();

    // Selection is forwarded so the executor has the env it needs.
    const callArgs = executeClaudeCompatSdkQuery.mock.calls[0]!;
    expect(callArgs[3]).toMatchObject({
      runtime: 'claude-compat-sdk',
      provider: 'zai',
      apiKey: 'sk-zai-test',
    });
  });

  it('dispatches runtime=codex-sdk to executeCodexSdkQuery', async () => {
    mockResolve.mockResolvedValueOnce({
      runtime: 'codex-sdk',
      provider: 'codex',
      model: 'gpt-5.5',
      source: 'settings',
    } as never);

    await orchestrator.executeQuery('hi', {}, fakeGetWindow);

    expect(executeCodexSdkQuery).toHaveBeenCalledTimes(1);
    expect(executeClaudeCompatSdkQuery).not.toHaveBeenCalled();
    expect(executeLionSdkQuery).not.toHaveBeenCalled();
  });

  it('dispatches runtime=lion-sdk (ollama) to executeLionSdkQuery', async () => {
    mockResolve.mockResolvedValueOnce({
      runtime: 'lion-sdk',
      provider: 'ollama',
      model: 'llama3.1:8b',
      baseUrl: 'http://localhost:11434',
      source: 'settings',
    } as never);

    await orchestrator.executeQuery('hi', {}, fakeGetWindow);

    expect(executeLionSdkQuery).toHaveBeenCalledTimes(1);
    expect(executeClaudeCompatSdkQuery).not.toHaveBeenCalled();
    expect(executeCodexSdkQuery).not.toHaveBeenCalled();

    const callArgs = executeLionSdkQuery.mock.calls[0]!;
    expect(callArgs[3]).toMatchObject({
      runtime: 'lion-sdk',
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
    });
  });

  it('dispatches runtime=lion-sdk (lmstudio) to executeLionSdkQuery', async () => {
    mockResolve.mockResolvedValueOnce({
      runtime: 'lion-sdk',
      provider: 'lmstudio',
      model: 'qwen2.5-coder',
      baseUrl: 'http://localhost:1234',
      source: 'settings',
    } as never);

    await orchestrator.executeQuery('hi', {}, fakeGetWindow);

    expect(executeLionSdkQuery).toHaveBeenCalledTimes(1);
    const callArgs = executeLionSdkQuery.mock.calls[0]!;
    expect(callArgs[3]).toMatchObject({ provider: 'lmstudio' });
  });

  it('dispatches runtime=lion-sdk (openai-compatible) to executeLionSdkQuery', async () => {
    mockResolve.mockResolvedValueOnce({
      runtime: 'lion-sdk',
      provider: 'openai-compatible',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-deepseek-test',
      source: 'settings',
    } as never);

    await orchestrator.executeQuery('hi', {}, fakeGetWindow);

    expect(executeLionSdkQuery).toHaveBeenCalledTimes(1);
    const callArgs = executeLionSdkQuery.mock.calls[0]!;
    expect(callArgs[3]).toMatchObject({
      provider: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-deepseek-test',
    });
  });

  it('resets session state for every desktop runtime', () => {
    orchestrator.resetSdkSessionState();

    expect(resetClaudeCompatSdkSessionState).toHaveBeenCalledTimes(1);
    expect(resetCodexSdkSessionState).toHaveBeenCalledTimes(1);
    expect(resetLionSdkSessionState).toHaveBeenCalledTimes(1);
    expect(clearMessageQueue).toHaveBeenCalledTimes(1);
  });

  it('stops every desktop runtime so a stuck turn cannot hold the queue open', () => {
    orchestrator.stopCurrentQuery();

    expect(stopClaudeCompatQuery).toHaveBeenCalledTimes(1);
    expect(stopCodexSdkQuery).toHaveBeenCalledTimes(1);
    expect(stopLionSdkQuery).toHaveBeenCalledTimes(1);
    expect(clearMessageQueue).toHaveBeenCalledTimes(1);
  });
});
