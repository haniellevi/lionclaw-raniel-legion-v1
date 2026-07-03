/**
 * oneshot-subscription.test.ts
 *
 * SPEC-008 §13.2 — unit tests for the one-shot subscription invoker
 * (memory-pipeline/oneshot-subscription.ts).
 *
 * Asserts the Agent-SDK `query()` options that actually disable tools and
 * sandbox the call (`tools:[]`, `allowedTools:[]`, `settingSources:[]`,
 * controlled `cwd`, `pathToClaudeCodeExecutable`), the compat env wiring +
 * sanitization (F4), the codex one-shot containment, and the Sonnet fallback
 * metadata. All lazy imports inside the module are mocked, so nothing touches
 * the network, keychain, Electron, or the real SDKs.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { OrchestratorSelection } from '../orchestrator-selection';

// ---- hoisted spies for the lazily-imported collaborators ----
const h = vi.hoisted(() => ({
  queryCalls: [] as Array<Record<string, unknown>>,
  queryText: 'RESULT_TEXT',
  ensureAuthForSDK: vi.fn(async () => {}),
  ensureNodeInPath: vi.fn(() => {}),
  getClaudeCodeExecutablePath: vi.fn(() => '/path/to/cli.js'),
  getBackgroundCwd: vi.fn(() => '/bg/cwd'),
  buildCompatEnv: vi.fn((_sel: OrchestratorSelection) => ({
    PATH: '/usr/bin',
    ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
    ANTHROPIC_AUTH_TOKEN: 'subscription-token',
  })),
  createCodexSession: vi.fn(),
  codexSend: vi.fn(async () => ({ content: 'CODEX_OUT' })),
  codexClose: vi.fn(),
  runClaudePrompt: vi.fn(async () => 'SONNET_FALLBACK_TEXT'),
}));

// Async iterator that yields one assistant text block then a terminal result.
function makeQueryIterable(text: string): AsyncIterable<unknown> {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'assistant', message: { content: [{ type: 'text', text }] } };
      yield { type: 'result' };
    },
  };
}

vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn((opts: Record<string, unknown>) => {
    h.queryCalls.push(opts);
    return makeQueryIterable(h.queryText);
  }),
}));

vi.mock('../pipeline-shared/sdk-bootstrap', () => ({
  ensureAuthForSDK: h.ensureAuthForSDK,
  ensureNodeInPath: h.ensureNodeInPath,
  getClaudeCodeExecutablePath: h.getClaudeCodeExecutablePath,
}));

vi.mock('../paths', () => ({
  getBackgroundCwd: h.getBackgroundCwd,
}));

vi.mock('../claude-compat-sdk', () => ({
  buildCompatEnv: h.buildCompatEnv,
}));

vi.mock('../codex-bridge', () => ({
  createCodexSession: h.createCodexSession,
}));

// The codex one-shot path resolves through resolveCodexSessionForRun ->
// readCodexOfficialConfig -> getSetting('codex_official_enabled') (SPEC-011 official-config
// seam). Returning undefined = flag-off, so the resolver takes the byte-identical legacy
// createCodexSession path mocked above instead of hitting the real (uninitialized) DB.
vi.mock('../db', () => ({
  getSetting: vi.fn(() => undefined),
}));

// memory-pipeline is imported lazily ONLY by the fallback path.
vi.mock('../memory-pipeline', () => ({
  runClaudePrompt: h.runClaudePrompt,
}));

import {
  runSubscriptionPrompt,
  runSubscriptionPromptWithFallback,
  humanizeModelLabel,
} from '../memory-pipeline/oneshot-subscription';

beforeEach(() => {
  vi.clearAllMocks();
  h.queryCalls = [];
  h.queryText = 'RESULT_TEXT';
  h.createCodexSession.mockResolvedValue({ send: h.codexSend, close: h.codexClose });
  h.codexSend.mockResolvedValue({ content: 'CODEX_OUT' });
});

describe('runSubscriptionPrompt — claude-sdk', () => {
  const sel: OrchestratorSelection = {
    runtime: 'claude-sdk',
    provider: 'anthropic',
    model: 'claude-opus-4-7',
    source: 'settings',
  };

  it('passes tools:[], allowedTools:[], settingSources:[], cwd, pathToClaudeCodeExecutable + model', async () => {
    const out = await runSubscriptionPrompt(sel, 'hello');

    expect(out).toBe('RESULT_TEXT');
    expect(h.ensureAuthForSDK).toHaveBeenCalledTimes(1);
    expect(h.ensureNodeInPath).toHaveBeenCalledTimes(1);
    expect(h.queryCalls).toHaveLength(1);

    const opts = h.queryCalls[0].options as Record<string, unknown>;
    expect(opts.tools).toEqual([]);
    expect(opts.allowedTools).toEqual([]);
    expect(opts.settingSources).toEqual([]);
    expect(opts.maxTurns).toBe(1);
    expect(opts.model).toBe('claude-opus-4-7');
    expect(opts.cwd).toBe('/bg/cwd');
    expect(opts.pathToClaudeCodeExecutable).toBe('/path/to/cli.js');
    // claude-sdk path must NOT inject a compat env.
    expect(opts.env).toBeUndefined();
  });

  it('does NOT use the raw @anthropic-ai/sdk fallback (no runClaudePrompt)', async () => {
    await runSubscriptionPrompt(sel, 'hello');
    expect(h.runClaudePrompt).not.toHaveBeenCalled();
  });

  it('strips a leading/trailing markdown fence from the drained text', async () => {
    h.queryText = '```json\n{"a":1}\n```';
    const out = await runSubscriptionPrompt(sel, 'hello');
    expect(out).toBe('{"a":1}');
  });
});

describe('runSubscriptionPrompt — claude-compat-sdk (Z.ai / MiniMax)', () => {
  const sel: OrchestratorSelection = {
    runtime: 'claude-compat-sdk',
    provider: 'zai',
    model: 'glm-4.7',
    baseUrl: 'https://api.z.ai/api/anthropic',
    apiKey: 'subscription-token',
    source: 'settings',
  };

  it('passes tools:[], cwd, pathToClaudeCodeExecutable, ensureNodeInPath called, env from buildCompatEnv, model verbatim', async () => {
    const out = await runSubscriptionPrompt(sel, 'hi');

    expect(out).toBe('RESULT_TEXT');
    expect(h.ensureNodeInPath).toHaveBeenCalledTimes(1);
    // compat path is OAuth-agnostic: ensureAuthForSDK must NOT be called.
    expect(h.ensureAuthForSDK).not.toHaveBeenCalled();
    expect(h.buildCompatEnv).toHaveBeenCalledWith(sel);

    const opts = h.queryCalls[0].options as Record<string, unknown>;
    expect(opts.tools).toEqual([]);
    expect(opts.allowedTools).toEqual([]);
    expect(opts.settingSources).toEqual([]);
    expect(opts.cwd).toBe('/bg/cwd');
    expect(opts.pathToClaudeCodeExecutable).toBe('/path/to/cli.js');
    expect(opts.model).toBe('glm-4.7'); // verbatim slug, no rewrite
    const env = opts.env as Record<string, string>;
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic');
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('subscription-token');
  });
});

describe('runSubscriptionPrompt — codex-sdk', () => {
  const sel: OrchestratorSelection = {
    runtime: 'codex-sdk',
    provider: 'codex',
    model: 'gpt-5.5',
    source: 'settings',
  };

  it('creates a read-only one-shot session, sends the prompt, returns content, closes in finally', async () => {
    const out = await runSubscriptionPrompt(sel, 'summarize');

    expect(out).toBe('CODEX_OUT');
    expect(h.createCodexSession).toHaveBeenCalledTimes(1);
    const opts = h.createCodexSession.mock.calls[0][0] as Record<string, unknown>;
    expect(opts.sandbox).toBe('read-only');
    expect(opts.approvalPolicy).toBe('never');
    expect(opts.reasoningEffort).toBe('low');
    expect(opts.cwd).toBe('/bg/cwd');
    expect(opts.model).toBe('gpt-5.5');
    expect(opts.ownerKind).toBe('chat');
    expect(opts.ownerId).toBe('lionclaw-compaction');
    expect(h.codexSend).toHaveBeenCalledWith('summarize');
    expect(h.codexClose).toHaveBeenCalledTimes(1);
  });

  it('still closes the session when send throws (E8)', async () => {
    h.codexSend.mockRejectedValueOnce(new Error('boom'));
    await expect(runSubscriptionPrompt(sel, 'summarize')).rejects.toThrow('boom');
    expect(h.codexClose).toHaveBeenCalledTimes(1);
  });
});

describe('runSubscriptionPrompt — lion-sdk invariant', () => {
  it('throws (Lion is handled by the existing kind:lion-sdk path, never here)', async () => {
    const sel: OrchestratorSelection = {
      runtime: 'lion-sdk',
      provider: 'ollama',
      model: 'qwen3:8b',
      source: 'settings',
    };
    await expect(runSubscriptionPrompt(sel, 'x')).rejects.toThrow(/lion-sdk must not reach/);
  });
});

describe('runSubscriptionPromptWithFallback — Sonnet metadata', () => {
  it('subscription success -> { fallbackUsed:false, actualModelLabel:humanized }', async () => {
    const sel: OrchestratorSelection = {
      runtime: 'claude-sdk',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      source: 'settings',
    };
    const r = await runSubscriptionPromptWithFallback(sel, 'p');
    expect(r.fallbackUsed).toBe(false);
    expect(r.text).toBe('RESULT_TEXT');
    expect(r.actualModelLabel).toBe('Claude Sonnet 4.6');
    expect(h.runClaudePrompt).not.toHaveBeenCalled();
  });

  it('subscription throws -> falls back to runClaudePrompt(Sonnet) with fallback metadata', async () => {
    // codex path will throw because createCodexSession rejects.
    h.createCodexSession.mockRejectedValueOnce(new Error('codex down'));
    const sel: OrchestratorSelection = {
      runtime: 'codex-sdk',
      provider: 'codex',
      model: 'gpt-5.5',
      source: 'settings',
    };

    const r = await runSubscriptionPromptWithFallback(sel, 'p', { maxTokens: 1234 });

    expect(r.fallbackUsed).toBe(true);
    expect(r.actualModelLabel).toBe('Sonnet 4.6 (fallback)');
    expect(r.text).toBe('SONNET_FALLBACK_TEXT');
    expect(h.runClaudePrompt).toHaveBeenCalledWith('p', {
      model: 'claude-sonnet-4-6',
      maxTokens: 1234,
    });
  });
});

describe('humanizeModelLabel', () => {
  it('resolves Claude, GLM compat, and Codex slugs; falls back to the raw slug', () => {
    expect(
      humanizeModelLabel({ runtime: 'claude-sdk', provider: 'anthropic', model: 'claude-sonnet-4-6', source: 'settings' }),
    ).toBe('Claude Sonnet 4.6');
    expect(
      humanizeModelLabel({ runtime: 'claude-compat-sdk', provider: 'zai', model: 'glm-4.7', source: 'settings' }),
    ).toBe('GLM-4.7');
    expect(
      humanizeModelLabel({ runtime: 'codex-sdk', provider: 'codex', model: 'gpt-5.5', source: 'settings' }),
    ).toBe('Codex GPT-5.5');
    expect(
      humanizeModelLabel({ runtime: 'lion-sdk', provider: 'ollama', model: 'qwen3:8b', source: 'settings' }),
    ).toBe('qwen3:8b');
  });
});
