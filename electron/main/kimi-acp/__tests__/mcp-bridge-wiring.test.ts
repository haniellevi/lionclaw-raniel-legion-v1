/**
 * mcp-bridge-wiring.test.ts - B4 + B5 acceptance for the CHAT-lane and AGENT-SCOPED-lane
 * wiring of the HTTP-MCP bridge (SPEC-BRIDGE sections 5.1 / 5.2, DB5 / DB7).
 *
 * Native-free (no Electron, no `kimi` binary, no native ABI): drives `createChatKimiSession`
 * (B4) and `kimiExecutor.run` (B5) against a FAKE `KimiAcpDriver` (capturing the `createRun`
 * opts) with `buildKimiSessionTools` MOCKED and `startKimiMcpBridge` STUBBED to return a fake
 * `KimiMcpBridge` with a canned `mcpServerEntry`. No real bridge server is started here (the
 * REAL server is exercised by mcp-http-bridge.test.ts over loopback); this file proves the
 * WIRING contract. `isKimiAvailable` / `acquireKimiSlot` are mocked so no real process spawns.
 *
 * Maps (B4) to AC-B4.1 (chat carries the entry + bridge started with the chat tools),
 * AC-B4.2 (empty chat = no bridge, mcpServers []), AC-B4.3 (stop on close, rejection caught),
 * AC-B4.4 (DB7 un-strip: the skills block survives into the leading prompt).
 *
 * Maps (B5) to AC-B5.1 (agent-scoped carries the entry + bridge started), AC-B5.2 (pipeline =
 * no bridge), AC-B5.3 (one-shot = no bridge), AC-B5.4 (stop in finally on success AND on a
 * thrown createRun / handle.send).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KimiExternalTool } from '../../agent-runtime/kimi-external-tools';
import type { KimiAcpMcpServerEntry } from '../types';
import type { KimiMcpBridgeConfig } from '../mcp-http-bridge';
import type {
  CliAgenticResponse,
  CliRunHandle,
  CliStreamCallbacks,
} from '../../agent-runtime/cli-agentic/contract';
import type { AgentQueryConfig } from '../../agent-config-resolver';
import type { AgentExecutionRequest } from '../../agent-runtime/types';

// ---- module mocks (no Electron, no native ABI) ----------------------------

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../../paths', () => ({
  getAgentCwd: () => '/work/chat',
}));

vi.mock('../../prompt-builder', () => ({
  buildSystemPrompt: () => 'Voce e o orquestrador.',
  loadGeneratedAgentContext: () => '',
}));

vi.mock('../../agent-runtime/kimi-availability', () => ({
  isKimiAvailable: vi.fn(async () => ({
    installed: true,
    authenticated: true,
    authMode: 'subscription' as const,
  })),
  resolveKimiBinary: vi.fn(async () => '/usr/local/bin/kimi'),
  KimiUnavailableError: class KimiUnavailableError extends Error {},
}));

// kimi-concurrency: acquireKimiSlot returns a release fn so the executor never touches the real
// bounded pool / no subprocess. The release spy lets B5.4 assert release happens AFTER the bridge
// stop (mirroring the production finally order: handle.close() -> bridge.stop() -> releaseSlot()).
const releaseSlotMock = vi.fn();
vi.mock('../../agent-runtime/kimi-concurrency', () => ({
  acquireKimiSlot: vi.fn(async () => releaseSlotMock),
  isKimiQuotaFailure: vi.fn(() => false),
  KimiQuotaError: class KimiQuotaError extends Error {},
  KIMI_QUOTA_MESSAGE: 'quota',
}));

// pricing: calculateCost is irrelevant to the wiring; stub a constant so no real pricing table loads.
vi.mock('../../pricing', () => ({
  calculateCost: vi.fn(() => 0),
}));

// buildKimiSessionTools is the seam: the test controls the materialized externalTools +
// the (already reconciled) systemPrompt per case.
const buildKimiSessionToolsMock = vi.fn();
vi.mock('../../agent-runtime/kimi-session-config', () => ({
  buildKimiSessionTools: (args: unknown) => buildKimiSessionToolsMock(args),
}));

// startKimiMcpBridge is stubbed: it returns a fake bridge with a canned entry + a spied stop().
const startKimiMcpBridgeMock = vi.fn();
vi.mock('../mcp-http-bridge', () => ({
  startKimiMcpBridge: (config: KimiMcpBridgeConfig) => startKimiMcpBridgeMock(config),
}));

// The fake driver: getKimiAcpDriver() returns an object whose createRun captures its opts and
// returns a fake handle. No real subprocess, no real ACP.
interface CapturedCreateRun {
  mcpServers?: KimiAcpMcpServerEntry[];
  [key: string]: unknown;
}
let lastCreateRunOpts: CapturedCreateRun | null = null;
const handleSendMock = vi.fn(
  async (
    _prompt: string,
    _cb?: CliStreamCallbacks,
    _abortSignal?: AbortSignal,
  ): Promise<CliAgenticResponse> => ({
    content: 'ok',
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    toolUses: 0,
    status: 'finished',
  }),
);
const handleCloseMock = vi.fn(async () => undefined);
function makeFakeHandle(): CliRunHandle {
  return {
    send: (prompt: string, cb?: CliStreamCallbacks, abortSignal?: AbortSignal) =>
      handleSendMock(prompt, cb, abortSignal),
    reply: async () => ({
      content: '',
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
      toolUses: 0,
      status: 'finished' as const,
    }),
    interrupt: async () => undefined,
    close: () => handleCloseMock(),
    forceKillFallback: async () => undefined,
  };
}
// createRun delegates to a swappable impl so a single test (AC-B5.4 throw path) can make it reject
// without disturbing the happy path. Default: capture opts + return a fresh fake handle.
let createRunImpl: (opts: CapturedCreateRun) => Promise<CliRunHandle> = async (opts) => {
  lastCreateRunOpts = opts;
  return makeFakeHandle();
};
vi.mock('../acp-driver', () => ({
  getKimiAcpDriver: () => ({
    createRun: (opts: CapturedCreateRun) => createRunImpl(opts),
  }),
}));

import { createChatKimiSession } from '../../kimi-sdk/session';
import { kimiExecutor } from '../../agent-runtime/kimi-executor';

// ---- helpers ---------------------------------------------------------------

function fakeTool(name: string): KimiExternalTool {
  return {
    name,
    description: 'fake ' + name,
    parameters: { type: 'object', properties: {} },
    handler: vi.fn(async () => ({ output: 'unused', message: 'ok' })),
  };
}

const CANNED_ENTRY: KimiAcpMcpServerEntry = {
  id: 'lionbridge',
  name: 'LionClaw Bridge',
  type: 'http',
  url: 'http://127.0.0.1:54123/mcp',
  headers: [{ name: 'Authorization', value: 'Bearer deadbeef' }],
  env: [],
};

interface FakeBridge {
  url: string;
  token: string;
  mcpServerEntry: KimiAcpMcpServerEntry;
  bridgeId: string;
  stop: ReturnType<typeof vi.fn>;
}

function makeFakeBridge(stop?: () => Promise<void>): FakeBridge {
  return {
    url: CANNED_ENTRY.url,
    token: 'deadbeef',
    mcpServerEntry: CANNED_ENTRY,
    bridgeId: 'fake-bridge-id',
    stop: vi.fn(stop ?? (async () => undefined)),
  };
}

beforeEach(() => {
  lastCreateRunOpts = null;
  buildKimiSessionToolsMock.mockReset();
  startKimiMcpBridgeMock.mockReset();
  handleSendMock.mockClear();
  handleCloseMock.mockClear();
  releaseSlotMock.mockClear();
  // Restore the happy-path createRun for every test (a single test swaps it for a throw).
  createRunImpl = async (opts) => {
    lastCreateRunOpts = opts;
    return makeFakeHandle();
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('B4: chat-lane HTTP-MCP bridge wiring (SPEC-BRIDGE section 5.1)', () => {
  it('AC-B4.1: a non-empty chat externalTools carries the bridge entry + starts the bridge with the SAME tools', async () => {
    const tools = [fakeTool('lion_run_subagent'), fakeTool('lion_ask_user_question')];
    buildKimiSessionToolsMock.mockResolvedValue({
      externalTools: tools,
      systemPrompt: 'Voce e o orquestrador.',
    });
    const fakeBridge = makeFakeBridge();
    startKimiMcpBridgeMock.mockResolvedValue(fakeBridge);

    await createChatKimiSession({ sessionId: 's1', model: 'kimi-code/kimi-for-coding' });

    // The bridge was started with the chat externalTools (SAME array reference).
    expect(startKimiMcpBridgeMock).toHaveBeenCalledTimes(1);
    const bridgeConfig = startKimiMcpBridgeMock.mock.calls[0][0] as KimiMcpBridgeConfig;
    expect(bridgeConfig.tools).toBe(tools);
    expect(bridgeConfig.serverName).toBe('LionClaw Bridge');

    // createRun received mcpServers:[bridge.mcpServerEntry] (NOT []).
    expect(lastCreateRunOpts).not.toBeNull();
    expect(lastCreateRunOpts?.mcpServers).toEqual([CANNED_ENTRY]);
  });

  it('AC-B4.2: an EMPTY chat externalTools starts NO bridge and createRun receives mcpServers:[]', async () => {
    buildKimiSessionToolsMock.mockResolvedValue({
      externalTools: [],
      systemPrompt: 'Voce e o orquestrador.',
    });

    await createChatKimiSession({ sessionId: 's2', model: 'kimi-code/kimi-for-coding' });

    expect(startKimiMcpBridgeMock).not.toHaveBeenCalled();
    expect(lastCreateRunOpts?.mcpServers).toEqual([]);
  });

  it('AC-B4.3: close() stops the bridge exactly once (alongside handle.close()); a stop() rejection is caught and close() still resolves', async () => {
    const tools = [fakeTool('lion_run_subagent')];
    buildKimiSessionToolsMock.mockResolvedValue({
      externalTools: tools,
      systemPrompt: 'Voce e o orquestrador.',
    });
    const rejectingBridge = makeFakeBridge(async () => {
      throw new Error('boom on stop');
    });
    startKimiMcpBridgeMock.mockResolvedValue(rejectingBridge);

    const session = await createChatKimiSession({ sessionId: 's3', model: 'kimi-code/kimi-for-coding' });

    // close() must RESOLVE even though bridge.stop() rejects (best-effort, logged not thrown).
    await expect(session.close()).resolves.toBeUndefined();
    expect(handleCloseMock).toHaveBeenCalledTimes(1);
    expect(rejectingBridge.stop).toHaveBeenCalledTimes(1);
  });

  it('AC-B4.3: with no bridge (empty tools), close() does not attempt a stop()', async () => {
    buildKimiSessionToolsMock.mockResolvedValue({
      externalTools: [],
      systemPrompt: 'Voce e o orquestrador.',
    });

    const session = await createChatKimiSession({ sessionId: 's4', model: 'kimi-code/kimi-for-coding' });
    await expect(session.close()).resolves.toBeUndefined();
    expect(handleCloseMock).toHaveBeenCalledTimes(1);
    expect(startKimiMcpBridgeMock).not.toHaveBeenCalled();
  });

  it('AC-B4.4: DB7 un-strip - the skills block in the reconciled systemPrompt survives into the FIRST-turn leading prompt because the session has the tools', async () => {
    const skillsBlock = `## Skills Disponiveis (via MCP)
- mcp__skills__list_skills: lista
- mcp__skills__load_skill: carrega
- mcp__skills__get_skill_metadata: meta`;
    // buildKimiSessionTools is mocked to return the ALREADY-reconciled prompt (un-stripped because
    // the materialized set covered the skills tokens) + the materialized skills tools.
    const tools = [
      fakeTool('mcp__skills__list_skills'),
      fakeTool('mcp__skills__load_skill'),
      fakeTool('mcp__skills__get_skill_metadata'),
    ];
    buildKimiSessionToolsMock.mockResolvedValue({
      externalTools: tools,
      systemPrompt: `Voce e o orquestrador.\n\n${skillsBlock}`,
    });
    startKimiMcpBridgeMock.mockResolvedValue(makeFakeBridge());

    const session = await createChatKimiSession({ sessionId: 's5', model: 'kimi-code/kimi-for-coding' });

    // Drive the FIRST turn; the leading block carries the reconciled prompt.
    await session.send('faca algo', {}, new AbortController().signal);

    expect(handleSendMock).toHaveBeenCalledTimes(1);
    const leadingPrompt = handleSendMock.mock.calls[0][0] as string;
    expect(leadingPrompt).toContain('## Skills Disponiveis (via MCP)');
    expect(leadingPrompt).toContain('mcp__skills__load_skill');
    // The bridge carried the entry too (the tools are real).
    expect(lastCreateRunOpts?.mcpServers).toEqual([CANNED_ENTRY]);
  });
});

// ---- B5: agent-scoped-lane wiring (SPEC-BRIDGE section 5.2) -----------------

/** A minimal valid AgentQueryConfig for the executor (the executor reads model/allowedTools/etc). */
function fakeConfig(over: Partial<AgentQueryConfig> = {}): AgentQueryConfig {
  return {
    model: 'kimi-code/kimi-for-coding',
    systemPrompt: 'Voce e um subagente.',
    allowedTools: [],
    mcpServers: [],
    maxTurns: undefined,
    effort: 'medium',
    thinking: 'disabled',
    thinkingBudget: undefined,
    runtime: 'kimi',
    ...over,
  };
}

/** A minimal valid AgentExecutionRequest (the executor ignores `permission`; bypass is structural). */
function fakeRequest(over: Partial<AgentExecutionRequest> = {}): AgentExecutionRequest {
  return {
    agentId: 'sub-agent',
    prompt: 'faca a tarefa',
    cwd: '/work/agent',
    abortController: new AbortController(),
    permission: { mode: 'bypassPermissions', dangerouslySkipPermissions: true },
    ...over,
  };
}

describe('B5: agent-scoped-lane HTTP-MCP bridge wiring (SPEC-BRIDGE section 5.2)', () => {
  it('AC-B5.1: agent-scoped (no projectId, non-empty allowlist) carries the bridge entry + starts the bridge with the agent-scoped tools', async () => {
    const tools = [fakeTool('mcp__google_calendar__list_events')];
    buildKimiSessionToolsMock.mockResolvedValue({
      externalTools: tools,
      systemPrompt: 'Voce e um subagente.',
    });
    const fakeBridge = makeFakeBridge();
    startKimiMcpBridgeMock.mockResolvedValue(fakeBridge);

    await kimiExecutor.run(
      fakeRequest(),
      fakeConfig({ allowedTools: ['mcp__google_calendar__list_events'] }),
    );

    // The bridge was started with the agent-scoped externalTools (SAME array reference).
    expect(startKimiMcpBridgeMock).toHaveBeenCalledTimes(1);
    const bridgeConfig = startKimiMcpBridgeMock.mock.calls[0][0] as KimiMcpBridgeConfig;
    expect(bridgeConfig.tools).toBe(tools);
    expect(bridgeConfig.serverName).toBe('LionClaw Bridge');

    // createRun received mcpServers:[bridge.mcpServerEntry] (NOT []).
    expect(lastCreateRunOpts).not.toBeNull();
    expect(lastCreateRunOpts?.mcpServers).toEqual([CANNED_ENTRY]);
  });

  it('AC-B5.2: pipeline (projectId set => empty externalTools) starts NO bridge and createRun receives mcpServers:[]', async () => {
    buildKimiSessionToolsMock.mockResolvedValue({
      externalTools: [],
      systemPrompt: 'Voce e um subagente.',
    });

    await kimiExecutor.run(
      fakeRequest({ projectId: 'proj-1' }),
      fakeConfig({ allowedTools: ['Read', 'Write'] }),
    );

    expect(startKimiMcpBridgeMock).not.toHaveBeenCalled();
    expect(lastCreateRunOpts?.mcpServers).toEqual([]);
  });

  it('AC-B5.3: one-shot (no projectId, empty allowlist => empty externalTools) starts NO bridge and createRun receives mcpServers:[]', async () => {
    buildKimiSessionToolsMock.mockResolvedValue({
      externalTools: [],
      systemPrompt: 'Voce e um subagente.',
    });

    await kimiExecutor.run(fakeRequest(), fakeConfig({ allowedTools: [] }));

    expect(startKimiMcpBridgeMock).not.toHaveBeenCalled();
    expect(lastCreateRunOpts?.mcpServers).toEqual([]);
  });

  it('AC-B5.4: on a normal agent-scoped run, bridge.stop() is called once in the finally (after handle.close(), before releaseSlot())', async () => {
    const tools = [fakeTool('mcp__google_calendar__list_events')];
    buildKimiSessionToolsMock.mockResolvedValue({
      externalTools: tools,
      systemPrompt: 'Voce e um subagente.',
    });
    const fakeBridge = makeFakeBridge();
    startKimiMcpBridgeMock.mockResolvedValue(fakeBridge);

    await kimiExecutor.run(
      fakeRequest(),
      fakeConfig({ allowedTools: ['mcp__google_calendar__list_events'] }),
    );

    expect(handleCloseMock).toHaveBeenCalledTimes(1);
    expect(fakeBridge.stop).toHaveBeenCalledTimes(1);
    expect(releaseSlotMock).toHaveBeenCalledTimes(1);
    // Order: handle.close() -> bridge.stop() -> releaseSlot() (the production finally order).
    const closeOrder = handleCloseMock.mock.invocationCallOrder[0];
    const stopOrder = fakeBridge.stop.mock.invocationCallOrder[0];
    const releaseOrder = releaseSlotMock.mock.invocationCallOrder[0];
    expect(closeOrder).toBeLessThan(stopOrder);
    expect(stopOrder).toBeLessThan(releaseOrder);
  });

  it('AC-B5.4: on a THROWN createRun, the finally still stops the bridge (no leak on the error path) and releases the slot', async () => {
    const tools = [fakeTool('mcp__google_calendar__list_events')];
    buildKimiSessionToolsMock.mockResolvedValue({
      externalTools: tools,
      systemPrompt: 'Voce e um subagente.',
    });
    const fakeBridge = makeFakeBridge();
    startKimiMcpBridgeMock.mockResolvedValue(fakeBridge);
    // The bridge is started BEFORE createRun, so a createRun throw must still hit the finally
    // bridge-stop (the SPEC requires `let bridge` declared before the try block).
    createRunImpl = async () => {
      throw new Error('createRun blew up');
    };

    await expect(
      kimiExecutor.run(
        fakeRequest(),
        fakeConfig({ allowedTools: ['mcp__google_calendar__list_events'] }),
      ),
    ).rejects.toThrow('createRun blew up');

    // The bridge was started, then stopped on the error path; the slot was released.
    expect(startKimiMcpBridgeMock).toHaveBeenCalledTimes(1);
    expect(fakeBridge.stop).toHaveBeenCalledTimes(1);
    expect(releaseSlotMock).toHaveBeenCalledTimes(1);
  });

  it('AC-B5.4: a bridge.stop() rejection is caught/logged and does not mask the original handle.send error', async () => {
    const tools = [fakeTool('mcp__google_calendar__list_events')];
    buildKimiSessionToolsMock.mockResolvedValue({
      externalTools: tools,
      systemPrompt: 'Voce e um subagente.',
    });
    const rejectingBridge = makeFakeBridge(async () => {
      throw new Error('boom on stop');
    });
    startKimiMcpBridgeMock.mockResolvedValue(rejectingBridge);
    // handle.send throws; the original error must surface, NOT the bridge.stop() rejection.
    handleSendMock.mockRejectedValueOnce(new Error('send blew up'));

    await expect(
      kimiExecutor.run(
        fakeRequest(),
        fakeConfig({ allowedTools: ['mcp__google_calendar__list_events'] }),
      ),
    ).rejects.toThrow('send blew up');

    expect(rejectingBridge.stop).toHaveBeenCalledTimes(1);
    expect(releaseSlotMock).toHaveBeenCalledTimes(1);
  });
});
