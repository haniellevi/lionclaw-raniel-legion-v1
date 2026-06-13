import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  settings: {} as Record<string, string | undefined>,
  lionHome: '',
  lmStudioRequests: [] as Array<{ config: { baseUrl: string }; req: { model: string } }>,
  googleRequests: [] as Array<{ config: { apiKey?: string }; req: { model: string } }>,
  anthropicRequests: [] as Array<{ model: string }>,
  anthropicConstructed: 0,
  agentSdkRequests: [] as Array<{ model: string }>,
  oauthAvailable: false,
  fakeCliPath: '',
}));

const compactionJson = JSON.stringify({
  executive_summary: 'Resumo local',
  decisions: [],
  tasks_created: [],
  facts: [],
  semantic_chunks: [],
  user_profile_updates: [],
  working_memory_updates: {
    add: [],
    remove: [],
  },
});

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));

vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('../paths', () => ({
  getLionClawHome: () => state.lionHome,
}));

vi.mock('../db', () => ({
  getDb: vi.fn(() => ({
    prepare: vi.fn((sql: string) => ({
      all: vi.fn(() => {
        if (sql.includes('FROM messages')) {
          return [
            {
              role: 'user',
              content: 'precisamos compactar usando o modelo local',
              created_at: '2026-05-18T10:00:00.000Z',
              session_title: 'Teste local',
            },
          ];
        }
        return [];
      }),
      run: vi.fn(),
    })),
  })),
  getSessionMessages: vi.fn(),
  getSession: vi.fn(),
  getSetting: vi.fn((key: string) => state.settings[key]),
  insertChunkWithEmbedding: vi.fn(),
  insertChunkPlainWithFTS: vi.fn(),
  searchBM25: vi.fn(),
  searchVector: vi.fn(),
  setLastGateRunAt: vi.fn(),
}));

vi.mock('../embedding-provider', () => ({
  generateEmbedding: vi.fn(async () => null),
}));

vi.mock('../mgraph-engine', () => ({
  executeVaultOperation: vi.fn(),
  regenerateVaultIndex: vi.fn(),
  updateVaultHot: vi.fn(),
  appendVaultLog: vi.fn(),
  getExistingVaultFilesList: vi.fn(() => ''),
}));

vi.mock('../ollama-client', () => ({
  ollamaChat: vi.fn(async () => {
    throw new Error('legacy Ollama compaction should not be called');
  }),
}));

vi.mock('../secrets-vault', () => ({
  getApiKey: vi.fn(async () => 'anthropic-key'),
  getSecret: vi.fn(async () => 'compat-key'),
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn(function MockAnthropic() {
    state.anthropicConstructed += 1;
    return {
      messages: {
        create: vi.fn(async (req: { model: string }) => {
          state.anthropicRequests.push({ model: req.model });
          return { content: [{ type: 'text', text: compactionJson }] };
        }),
      },
    };
  }),
}));

// Auth bootstrap: hasClaudeOAuth controla qual caminho runClaudePrompt toma.
// Default false -> caminho legado (API key). True -> caminho Agent SDK (OAuth/Max).
vi.mock('../pipeline-shared/sdk-bootstrap', () => ({
  hasClaudeOAuth: vi.fn(() => state.oauthAvailable),
  ensureAuthForSDK: vi.fn(async () => {}),
  ensureNodeInPath: vi.fn(() => {}),
  getClaudeCodeExecutablePath: vi.fn(() => state.fakeCliPath),
}));

// Agent SDK query() one-shot: emite uma mensagem 'assistant' + 'result' com o JSON.
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn((args: { options: { model: string } }) => {
    state.agentSdkRequests.push({ model: args.options.model });
    return (async function* () {
      yield { type: 'assistant', message: { content: [{ type: 'text', text: compactionJson }] } };
      yield { type: 'result', result: compactionJson };
    })();
  }),
}));

vi.mock('../lion-sdk/adapters/ollama', () => ({
  createOllamaAdapter: vi.fn((config: { baseUrl: string }) => ({
    name: 'ollama',
    async *streamCompletion(req: { model: string }) {
      state.lmStudioRequests.push({ config, req });
      yield { type: 'text' as const, delta: compactionJson };
      yield { type: 'done' as const };
    },
  })),
}));

vi.mock('../lion-sdk/adapters/lmstudio', () => ({
  createLmStudioAdapter: vi.fn((config: { baseUrl: string }) => ({
    name: 'lmstudio',
    async *streamCompletion(req: { model: string }) {
      state.lmStudioRequests.push({ config, req });
      yield { type: 'text' as const, delta: compactionJson };
      yield { type: 'done' as const };
    },
  })),
}));

vi.mock('../lion-sdk/adapters/openai-compatible', () => ({
  createOpenAiCompatibleAdapter: vi.fn((config: { baseUrl: string }) => ({
    name: 'openai-compatible',
    async *streamCompletion(req: { model: string }) {
      state.lmStudioRequests.push({ config, req });
      yield { type: 'text' as const, delta: compactionJson };
      yield { type: 'done' as const };
    },
  })),
}));

vi.mock('../lion-sdk/adapters/google-genai', () => ({
  createGoogleGenAiAdapter: vi.fn((config: { apiKey?: string }) => ({
    name: 'vertex-ai',
    async *streamCompletion(req: { model: string }) {
      state.googleRequests.push({ config, req });
      yield { type: 'text' as const, delta: compactionJson };
      yield { type: 'done' as const };
    },
  })),
}));

import { runCompaction } from '../memory-pipeline';

describe('memory pipeline Lion-SDK compaction routing', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    state.lmStudioRequests = [];
    state.googleRequests = [];
    state.anthropicRequests = [];
    state.anthropicConstructed = 0;
    state.agentSdkRequests = [];
    state.oauthAvailable = false;
    state.lionHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lion-memory-pipeline-'));
    // cli.js fake real para o fs.existsSync de runClaudePromptViaSDK passar.
    state.fakeCliPath = path.join(state.lionHome, 'cli.js');
    await fs.writeFile(state.fakeCliPath, '// fake cli');
    state.settings = {
      orchestrator_runtime: 'lion-sdk',
      orchestrator_provider: 'lmstudio',
      orchestrator_model: 'qwen/qwen3.6-27b',
      orchestrator_lmstudio_base_url: 'http://localhost:1234',
      orchestrator_compaction_provider: '',
      orchestrator_compaction_model: '',
      mgraph_mode: 'false',
    };
  });

  afterEach(async () => {
    if (state.lionHome) {
      await fs.rm(state.lionHome, { recursive: true, force: true });
    }
  });

  it('uses the current Lion-SDK chat provider/model when compaction is Auto(chat)', async () => {
    await runCompaction(
      new Date('2026-05-18T00:00:00.000Z'),
      new Date('2026-05-18T10:30:00.000Z'),
      'session-1',
    );

    expect(state.lmStudioRequests).toHaveLength(1);
    expect(state.lmStudioRequests[0].config.baseUrl).toBe('http://localhost:1234');
    expect(state.lmStudioRequests[0].req.model).toBe('qwen/qwen3.6-27b');
    expect(state.anthropicConstructed).toBe(0);
  });

  it('uses Vertex Gemini when Auto(chat) points at vertex-ai', async () => {
    state.settings = {
      ...state.settings,
      orchestrator_provider: 'vertex-ai',
      orchestrator_model: 'gemini-3.1-pro-preview',
      orchestrator_vertex_api_key_ref: 'ORCHESTRATOR_VERTEX_API_KEY',
    };

    await runCompaction(
      new Date('2026-05-18T00:00:00.000Z'),
      new Date('2026-05-18T10:30:00.000Z'),
      'session-1',
    );

    expect(state.googleRequests).toHaveLength(1);
    expect(state.googleRequests[0].config.apiKey).toBe('compat-key');
    expect(state.googleRequests[0].req.model).toBe('gemini-3.1-pro-preview');
    expect(state.lmStudioRequests).toHaveLength(0);
    expect(state.anthropicConstructed).toBe(0);
  });

  it('uses the Anthropic API key (no OAuth) with the chat model when Claude SDK compaction is Auto(chat)', async () => {
    state.oauthAvailable = false;
    state.settings = {
      ...state.settings,
      orchestrator_runtime: 'claude-sdk',
      orchestrator_provider: 'anthropic',
      orchestrator_model: 'claude-opus-4-8',
      orchestrator_compaction_provider: '',
      orchestrator_compaction_model: '',
    };

    await runCompaction(
      new Date('2026-05-18T00:00:00.000Z'),
      new Date('2026-05-18T10:30:00.000Z'),
      'session-1',
    );

    expect(state.anthropicRequests).toHaveLength(1);
    expect(state.anthropicRequests[0].model).toBe('claude-opus-4-8');
    expect(state.agentSdkRequests).toHaveLength(0);
    expect(state.lmStudioRequests).toHaveLength(0);
    expect(state.googleRequests).toHaveLength(0);
  });

  it('uses the Claude subscription (OAuth via Agent SDK) with the chat model when ~/.claude exists', async () => {
    state.oauthAvailable = true;
    state.settings = {
      ...state.settings,
      orchestrator_runtime: 'claude-sdk',
      orchestrator_provider: 'anthropic',
      orchestrator_model: 'claude-opus-4-8',
      orchestrator_compaction_provider: '',
      orchestrator_compaction_model: '',
    };

    await runCompaction(
      new Date('2026-05-18T00:00:00.000Z'),
      new Date('2026-05-18T10:30:00.000Z'),
      'session-1',
    );

    // Compactacao usa o Agent SDK (assinatura Max) com o modelo do chat,
    // e NAO o cliente HTTP da API key paga.
    expect(state.agentSdkRequests).toHaveLength(1);
    expect(state.agentSdkRequests[0].model).toBe('claude-opus-4-8');
    expect(state.anthropicConstructed).toBe(0);
    expect(state.anthropicRequests).toHaveLength(0);
    expect(state.lmStudioRequests).toHaveLength(0);
    expect(state.googleRequests).toHaveLength(0);
  });
});
