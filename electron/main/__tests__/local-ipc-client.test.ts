/**
 * local-ipc-client.test.ts
 *
 * SPEC-001 Sprint 7 (SP-7.6 acceptance) - end-to-end test for the shared
 * local-ipc-client used by the three helper MCPs.
 *
 * Strategy:
 *  - Spawn the local IPC server from S6 (same mock pattern as
 *    local-ipc-cross-platform.test.ts).
 *  - Wire the client at the test sandbox path via `lionclawHome`.
 *  - Round-trip a `list_skills` call through the shared client.
 *  - Assert the result has the expected shape.
 *
 * Scope: list/load/ask + skills + call_agent JSON-RPC forwarding.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

// ---- Sandbox + mocks (mirrors local-ipc-cross-platform.test.ts) ----

let SANDBOX = '';
const agentDispatchMock = vi.hoisted(() => vi.fn());

vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('../paths', () => ({
  getLionClawHome: () => SANDBOX,
  getAgentCwd: () => SANDBOX,
  getBackgroundCwd: () => path.join(SANDBOX, 'background'),
}));

const auditEntries: Array<Record<string, unknown>> = [];
const agents: Array<Record<string, unknown>> = [];

vi.mock('../db', () => ({
  getAllAgents: () => agents,
  getAgent: (id: string) => agents.find((a) => a.id === id),
  getActiveChatSession: () => null,
  insertAuditEntry: (entry: Record<string, unknown>) => {
    auditEntries.push({ ...entry, createdAt: new Date().toISOString() });
  },
}));

const mcpServers: Array<Record<string, unknown>> = [];

vi.mock('../mcp-manager', () => ({
  getAllMCPServers: () => mcpServers,
}));

const secrets = new Map<string, string>();

vi.mock('../secrets-vault', () => ({
  getSecret: async (key: string) => secrets.get(key) ?? null,
}));

vi.mock('../ask-question', () => ({
  sendAskQuestion: async () => ({ id: 'unused', answers: [] }),
}));

vi.mock('../lion-sdk/tools/agent', () => ({
  lionAgentDispatch: agentDispatchMock,
}));

const skillEntries: Array<{
  name: string;
  description: string;
  category?: string;
  content: string;
  allowedTools?: string[];
}> = [];

vi.mock('../skills', () => ({
  listSkills: () =>
    skillEntries.map((s) => ({
      name: s.name,
      description: s.description,
      category: s.category,
      allowedTools: s.allowedTools,
      disableModelInvocation: false,
      userInvocable: true,
      content: s.content,
      rawContent: s.content,
      path: '/fake/' + s.name,
      hasAuxFiles: false,
    })),
  getSkill: (name: string) => {
    const s = skillEntries.find((x) => x.name === name);
    if (!s) return null;
    return {
      name: s.name,
      description: s.description,
      category: s.category,
      allowedTools: s.allowedTools,
      disableModelInvocation: false,
      userInvocable: true,
      content: s.content,
      rawContent: s.content,
      path: '/fake/' + s.name,
      hasAuxFiles: false,
    };
  },
}));

// ---- Import server + shared client AFTER mocks ----

import {
  startLocalIpcServer,
  stopLocalIpcServer,
  getCurrentEndpoint,
} from '../local-ipc';
import {
  LocalIpcClient,
  readEndpoint,
  endpointFileExists,
} from '../../../mcp-servers/_shared/local-ipc-client';

const IS_POSIX = process.platform !== 'win32';

beforeEach(async () => {
  const shortRoot = IS_POSIX ? '/tmp' : os.tmpdir();
  SANDBOX = await fs.promises.mkdtemp(path.join(shortRoot, 'lc-mcp-'));
  auditEntries.length = 0;
  agents.length = 0;
  mcpServers.length = 0;
  skillEntries.length = 0;
  secrets.clear();
  agentDispatchMock.mockReset();
});

afterEach(async () => {
  try {
    await stopLocalIpcServer();
  } catch {
    // ignore
  }
  try {
    await fs.promises.rm(SANDBOX, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

describe('local-ipc-client (SP-7.6 E2E)', () => {
  it('reads the endpoint config and round-trips list_skills via callMethod', async () => {
    skillEntries.push({
      name: 'pdf',
      description: 'PDF skill',
      category: 'document',
      content: '# PDF body',
    });
    skillEntries.push({
      name: 'xlsx',
      description: 'Spreadsheet skill',
      category: 'document',
      content: '# XLSX body',
    });

    await startLocalIpcServer();
    const endpoint = getCurrentEndpoint();
    expect(endpoint).not.toBeNull();
    if (!endpoint) return;

    // Endpoint file must be present at the sandbox path.
    expect(endpointFileExists(SANDBOX)).toBe(true);
    const parsed = readEndpoint(SANDBOX);
    expect(parsed.address).toBe(endpoint.address);
    expect(parsed.transport).toBe(IS_POSIX ? 'unix' : 'pipe');

    const client = new LocalIpcClient({
      lionclawHome: SANDBOX,
      maxRetries: 2,
      baseBackoffMs: 50,
      maxBackoffMs: 500,
      callTimeoutMs: 5000,
    });

    try {
      const result = (await client.callMethod('list_skills', {})) as Array<{
        name: string;
        description: string;
        category?: string;
      }>;
      expect(Array.isArray(result)).toBe(true);
      expect(result).toHaveLength(2);
      const names = result.map((r) => r.name).sort();
      expect(names).toEqual(['pdf', 'xlsx']);
      const pdf = result.find((r) => r.name === 'pdf');
      expect(pdf?.description).toBe('PDF skill');
      expect(pdf?.category).toBe('document');
    } finally {
      client.close();
    }
  });

  it('round-trips load_skill (returns body + frontmatter)', async () => {
    skillEntries.push({
      name: 'pdf',
      description: 'PDF skill',
      category: 'document',
      content: '# PDF body content',
      allowedTools: ['Read', 'Bash'],
    });

    await startLocalIpcServer();

    const client = new LocalIpcClient({
      lionclawHome: SANDBOX,
      maxRetries: 2,
      baseBackoffMs: 50,
      maxBackoffMs: 500,
      callTimeoutMs: 5000,
    });

    try {
      const result = (await client.callMethod('load_skill', {
        skill_name: 'pdf',
      })) as { body: string; frontmatter: Record<string, unknown> };
      expect(typeof result.body).toBe('string');
      expect(result.body).toContain('PDF body');
      expect(result.frontmatter).toBeDefined();
      expect(result.frontmatter['name']).toBe('pdf');
      expect(result.frontmatter['description']).toBe('PDF skill');
      expect(result.frontmatter['category']).toBe('document');
    } finally {
      client.close();
    }
  });

  it('round-trips call_agent to the shared Lion-SDK agent dispatcher', async () => {
    agentDispatchMock.mockResolvedValueOnce({
      ok: true,
      summary: 'agent=researcher runtime=cloud model=claude-sonnet tokens=42 cost=$0.001000',
      output: 'LangGraph e um runtime para workflows com estado em grafo.',
      usage: {
        inputTokens: 30,
        outputTokens: 12,
      },
    });

    await startLocalIpcServer();

    const client = new LocalIpcClient({
      lionclawHome: SANDBOX,
      maxRetries: 2,
      baseBackoffMs: 50,
      maxBackoffMs: 500,
      callTimeoutMs: 5000,
    });

    try {
      const params = {
        agent_id: 'researcher',
        task: 'Explique LangGraph em PT-BR.',
        context: { source: 'chat' },
        expected_output: 'resumo curto',
      };
      const result = await client.callMethod('call_agent', params);

      expect(agentDispatchMock).toHaveBeenCalledWith(params);
      expect(result).toEqual({
        ok: true,
        summary: 'agent=researcher runtime=cloud model=claude-sonnet tokens=42 cost=$0.001000',
        output: 'LangGraph e um runtime para workflows com estado em grafo.',
        usage: {
          inputTokens: 30,
          outputTokens: 12,
        },
      });
    } finally {
      client.close();
    }
  });

  it('surfaces JSON-RPC errors as rejected promises', async () => {
    await startLocalIpcServer();

    const client = new LocalIpcClient({
      lionclawHome: SANDBOX,
      maxRetries: 1,
      baseBackoffMs: 50,
      maxBackoffMs: 200,
      callTimeoutMs: 3000,
    });

    try {
      await expect(
        client.callMethod('load_skill', { skill_name: 'does-not-exist' }),
      ).rejects.toThrow(/Skill not found/);
    } finally {
      client.close();
    }
  });

  it('rejects unknown methods with -32601 Method not found', async () => {
    await startLocalIpcServer();
    const client = new LocalIpcClient({
      lionclawHome: SANDBOX,
      maxRetries: 1,
      baseBackoffMs: 50,
      maxBackoffMs: 200,
      callTimeoutMs: 3000,
    });

    try {
      await expect(
        client.callMethod('not_a_real_method', {}),
      ).rejects.toThrow(/Method not found/);
    } finally {
      client.close();
    }
  });

  it('throws a descriptive error when the endpoint file is missing', async () => {
    // No server started, no endpoint file. `readEndpoint` must throw.
    expect(endpointFileExists(SANDBOX)).toBe(false);
    expect(() => readEndpoint(SANDBOX)).toThrow(/Failed to read IPC endpoint config/);
  });
});
