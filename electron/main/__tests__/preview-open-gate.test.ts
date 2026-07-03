/**
 * preview-open-gate.test.ts
 *
 * SPEC drive-ux-pack, Sprint S5 (I8, gate EXPLICITO V3) — as DUAS camadas do
 * gate do `preview_open`:
 *
 *  1. Camada de permissao: 'preview_open' presente em PIPELINE_WRITE_ACTIONS
 *     (pipeline-control-core REAL, nao mockado) e
 *     isPipelineWriteAction('preview_open') === true. Sem essa entrada,
 *     gatePipelineWrite faria early-return SILENCIOSO e o ramo WRITE do
 *     permission-guard nunca trataria preview_open como alto risco.
 *
 *  2. Camada de caller no dispatch (jsonrpc-methods): subagente em curso ->
 *     { error }; sem chat ativo -> { error }; orquestrador -> sucesso, com o
 *     permission guard invocado com `mcp__pipeline-control__preview_open`
 *     (prova que o gate de WRITE NAO foi pulado).
 *
 * Padrao mock-DB (ABI-safe): db/coordinator/pipeline-create/preview-open
 * mockados; `pipeline-control-core` e `jsonrpc-methods` REAIS.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- Mock logger ----
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// ---- Mock electron (ipc-emitter usa BrowserWindow.getAllWindows) ----
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [],
  },
  shell: {
    openPath: vi.fn(async () => ''),
    openExternal: vi.fn(async () => undefined),
  },
}));

// ---- Mock db (tudo que jsonrpc-methods + pipeline-control-core usam) ----
const getActiveChatSessionMock = vi.fn<() => { id: string } | null>(() => ({
  id: 'chat-1',
}));
vi.mock('../db', () => ({
  getAllAgents: vi.fn(() => []),
  insertAuditEntry: vi.fn(),
  getAgent: vi.fn(() => undefined),
  getActiveChatSession: () => getActiveChatSessionMock(),
  getHarnessProject: vi.fn(() => undefined),
  listHarnessProjects: vi.fn(() => []),
  getPipelinePhaseMessagesAsChatHistory: vi.fn(() => []),
}));

vi.mock('../mcp-manager', () => ({ getAllMCPServers: vi.fn(() => []) }));
vi.mock('../secrets-vault', () => ({ getSecret: vi.fn(async () => null) }));
vi.mock('../skills', () => ({ listSkills: vi.fn(() => []), getSkill: vi.fn() }));
vi.mock('../ask-question', () => ({ sendAskQuestion: vi.fn() }));

// ---- Mock dependencias do pipeline-control-core REAL ----
vi.mock('../pipeline-create', () => ({ createPipelineProject: vi.fn() }));
vi.mock('../pipeline-drive-coordinator', () => ({
  getPipelineDriveCoordinator: vi.fn(() => null),
}));

// ---- Permission guard: spy com decisao controlavel ----
type GuardDecision = { behavior: 'allow' | 'deny'; message?: string };
const guardMock = vi.fn<
  (tool: string, input: Record<string, unknown>) => Promise<GuardDecision>
>(async () => ({ behavior: 'allow' }));
vi.mock('../permission-guard', () => ({
  createPermissionGuard: () => guardMock,
}));

// ---- Mock do core do preview (a validacao W5 tem teste proprio) ----
const previewOpenCoreMock = vi.fn(async (target: string) => ({
  ok: true as const,
  value: { opened: true, kind: 'file', target },
}));
vi.mock('../preview-open', () => ({
  previewOpenCore: (target: string) => previewOpenCoreMock(target),
}));

// ---- Subagente: controla a janela do dispatch re-entrante ----
const lionAgentDispatchMock = vi.fn(async () => ({ ok: true, summary: 'done' }));
vi.mock('../lion-sdk/tools/agent', () => ({
  lionAgentDispatch: (params: unknown) => lionAgentDispatchMock(params),
}));

// ---- Imports REAIS (depois dos mocks) ----
import { dispatch, handleCallAgent } from '../local-ipc/jsonrpc-methods';
import type { JsonRpcContext } from '../local-ipc/jsonrpc-methods';
import { PIPELINE_WRITE_ACTIONS, isPipelineWriteAction } from '../pipeline-control-core';

const ctx: JsonRpcContext = { getWindow: () => null };
const TARGET = '/Users/user/proj/dist/index.html';

beforeEach(() => {
  vi.clearAllMocks();
  getActiveChatSessionMock.mockReturnValue({ id: 'chat-1' });
  guardMock.mockResolvedValue({ behavior: 'allow' });
  previewOpenCoreMock.mockImplementation(async (target: string) => ({
    ok: true as const,
    value: { opened: true, kind: 'file', target },
  }));
  lionAgentDispatchMock.mockResolvedValue({ ok: true, summary: 'done' });
});

describe('I8 — camada 1: preview_open e WRITE action (pipeline-control-core REAL)', () => {
  it("PIPELINE_WRITE_ACTIONS contem 'preview_open'", () => {
    expect(PIPELINE_WRITE_ACTIONS.has('preview_open')).toBe(true);
  });

  it("isPipelineWriteAction('preview_open') === true (sem early-return silencioso)", () => {
    expect(isPipelineWriteAction('preview_open')).toBe(true);
  });
});

describe('I8 — camada 2: gates de caller e permissao no dispatch', () => {
  it('orquestrador (chat ativo, sem subagente): sucesso e guard chamado com mcp__pipeline-control__preview_open', async () => {
    const res = await dispatch(ctx, {
      method: 'preview_open',
      id: 1,
      params: { target: TARGET },
    });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({ opened: true, kind: 'file', target: TARGET });
    expect(previewOpenCoreMock).toHaveBeenCalledWith(TARGET);
    // O gate de WRITE rodou de verdade (isPipelineWriteAction REAL inclui
    // preview_open): o permission guard recebeu o tool name do ramo dedicado.
    expect(guardMock).toHaveBeenCalledWith('mcp__pipeline-control__preview_open', {
      target: TARGET,
    });
  });

  it('subagente em curso (call_agent re-entrante): { error }, core nunca alcancado', async () => {
    let innerRefused = false;
    lionAgentDispatchMock.mockImplementation(async () => {
      const inner = await dispatch(ctx, {
        method: 'preview_open',
        id: 10,
        params: { target: TARGET },
      });
      innerRefused = !!inner.error;
      return { ok: true, summary: 'done' };
    });

    await handleCallAgent(ctx, { agent_id: 'sub-1', task: 'abrir preview' });

    expect(innerRefused).toBe(true);
    expect(previewOpenCoreMock).not.toHaveBeenCalled();
  });

  it('sem sessao de chat ativa: { error }, core nunca alcancado', async () => {
    getActiveChatSessionMock.mockReturnValue(null);
    const res = await dispatch(ctx, {
      method: 'preview_open',
      id: 2,
      params: { target: TARGET },
    });
    expect(res.result).toBeUndefined();
    expect(res.error).toBeDefined();
    expect(res.error?.message).toMatch(/orquestrador/i);
    expect(previewOpenCoreMock).not.toHaveBeenCalled();
  });

  it('humano nega no permission guard: { error }, core nunca alcancado', async () => {
    guardMock.mockResolvedValue({ behavior: 'deny', message: 'negado pelo humano' });
    const res = await dispatch(ctx, {
      method: 'preview_open',
      id: 3,
      params: { target: TARGET },
    });
    expect(res.error).toBeDefined();
    expect(res.error?.message).toMatch(/negada pelo gate de permissao/i);
    expect(previewOpenCoreMock).not.toHaveBeenCalled();
  });

  it('gate liberado apos o subagente terminar (orquestrador volta a abrir preview)', async () => {
    await handleCallAgent(ctx, { agent_id: 'sub-1', task: 'algo' });
    const res = await dispatch(ctx, {
      method: 'preview_open',
      id: 4,
      params: { target: TARGET },
    });
    expect(res.error).toBeUndefined();
    expect(previewOpenCoreMock).toHaveBeenCalledTimes(1);
  });
});
