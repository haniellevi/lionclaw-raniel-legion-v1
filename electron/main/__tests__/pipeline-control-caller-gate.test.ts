/**
 * FX3 / TOOLS-2 — gate de CALLER das tools pipeline_* no bridge JSON-RPC (Codex).
 *
 * Diferente de Claude/Lion (que isolam pipeline_* no TRANSPORTE), o bridge
 * JSON-RPC do Codex e COMPARTILHADO: a sessao de chat do orquestrador E as
 * sessoes de subagente (spawnadas por call_agent) conectam no MESMO socket. Sem
 * gate, um subagente Codex conseguiria dirigir/inspecionar pipelines.
 *
 * Cobre o `dispatch()` de `local-ipc/jsonrpc-methods.ts`:
 *   - com sessao de chat ativa e SEM subagente em curso: pipeline_* atendido;
 *   - SEM sessao de chat ativa: recusado (inclusive READ list/inspect);
 *   - com um dispatch de subagente EM CURSO (call_agent re-entrante): recusado.
 *
 * Mocka `pipeline-control-core` (no-op sucesso), `db` (getActiveChatSession),
 * `permission-guard` (auto-allow) e `lion-sdk/tools/agent` (controla o ciclo do
 * subagente). ABI-safe: nao toca SQLite/node-pty.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// getActiveChatSession controla a presenca de orquestrador.
const getActiveChatSessionMock = vi.fn<() => { id: string } | null>(() => ({
  id: 'chat-1',
}));
vi.mock('../db', () => ({
  getAllAgents: vi.fn(() => []),
  insertAuditEntry: vi.fn(),
  getAgent: vi.fn(() => undefined),
  getActiveChatSession: () => getActiveChatSessionMock(),
}));

vi.mock('../mcp-manager', () => ({ getAllMCPServers: vi.fn(() => []) }));
vi.mock('../secrets-vault', () => ({ getSecret: vi.fn(async () => null) }));
vi.mock('../skills', () => ({ listSkills: vi.fn(() => []), getSkill: vi.fn() }));
vi.mock('../ask-question', () => ({ sendAskQuestion: vi.fn() }));

// Gate de permissao: auto-allow (foco e o gate de CALLER, nao o de permissao).
vi.mock('../permission-guard', () => ({
  createPermissionGuard: () => vi.fn(async () => ({ behavior: 'allow' })),
}));

// Core: todas as ops retornam sucesso trivial; queremos saber se CHEGAM la.
const pipelineListCore = vi.fn(() => ({ ok: true, value: ['ok'] }));
const pipelineInspectCore = vi.fn(() => ({ ok: true, value: { id: 'p1' } }));
const pipelineReplyCore = vi.fn(async () => ({ ok: true, value: { id: 'p1' } }));
const pipelineEscalateCore = vi.fn(() => ({ ok: true, value: { id: 'p1' } }));
vi.mock('../pipeline-control-core', () => ({
  isPipelineWriteAction: (a: string) =>
    new Set([
      'pipeline_create',
      'pipeline_drive',
      'pipeline_reply',
      'pipeline_approve',
      'pipeline_escalate',
      'pipeline_abort',
      'pipeline_pause',
    ]).has(a),
  pipelineListCore: () => pipelineListCore(),
  pipelineInspectCore: () => pipelineInspectCore(),
  pipelineCreateCore: vi.fn(async () => ({ ok: true, value: {} })),
  pipelineDriveCore: vi.fn(() => ({ ok: true, value: {} })),
  pipelineReplyCore: () => pipelineReplyCore(),
  pipelineApproveCore: vi.fn(async () => ({ ok: true, value: {} })),
  pipelineEscalateCore: () => pipelineEscalateCore(),
  pipelineAbortCore: vi.fn(() => ({ ok: true, value: {} })),
  pipelinePauseCore: vi.fn(() => ({ ok: true, value: {} })),
}));

// Subagente: o dispatch de call_agent passa por aqui. Controlamos a duracao para
// poder observar `isSubagentDispatchInFlight()` durante a janela.
const lionAgentDispatchMock = vi.fn(async () => ({ ok: true, summary: 'done' }));
vi.mock('../lion-sdk/tools/agent', () => ({
  lionAgentDispatch: (params: unknown) => lionAgentDispatchMock(params),
}));

// ---- Imports (AFTER mocks) ----
import { dispatch, handleCallAgent } from '../local-ipc/jsonrpc-methods';
import type { JsonRpcContext } from '../local-ipc/jsonrpc-methods';

const ctx: JsonRpcContext = { getWindow: () => null };

beforeEach(() => {
  vi.clearAllMocks();
  getActiveChatSessionMock.mockReturnValue({ id: 'chat-1' });
  lionAgentDispatchMock.mockResolvedValue({ ok: true, summary: 'done' });
});

describe('FX3 / TOOLS-2 — gate de caller (orquestrador-only)', () => {
  it('atende pipeline_list quando ha chat ativo e nenhum subagente em curso', async () => {
    const res = await dispatch(ctx, { method: 'pipeline_list', id: 1 });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual(['ok']);
    expect(pipelineListCore).toHaveBeenCalledTimes(1);
  });

  it('atende pipeline_reply (WRITE) quando ha chat ativo e nenhum subagente em curso (I6-AC5)', async () => {
    const res = await dispatch(ctx, {
      method: 'pipeline_reply',
      id: 6,
      params: { id: 'p1', message: 'segue' },
    });
    expect(res.error).toBeUndefined();
    expect(pipelineReplyCore).toHaveBeenCalledTimes(1);
  });

  it('atende pipeline_escalate (WRITE) quando ha chat ativo e nenhum subagente em curso (C-02)', async () => {
    const res = await dispatch(ctx, {
      method: 'pipeline_escalate',
      id: 7,
      params: { id: 'p1', message: 'preciso do seu OK no PRD' },
    });
    expect(res.error).toBeUndefined();
    expect(pipelineEscalateCore).toHaveBeenCalledTimes(1);
  });

  it('recusa pipeline_escalate (WRITE) quando NAO ha sessao de chat ativa (subagente) - C-02', async () => {
    getActiveChatSessionMock.mockReturnValue(null);
    const res = await dispatch(ctx, {
      method: 'pipeline_escalate',
      id: 8,
      params: { id: 'p1', message: 'sub tentou escalar' },
    });
    expect(res.result).toBeUndefined();
    expect(res.error).toBeDefined();
    expect(res.error?.message).toMatch(/orquestrador/i);
    expect(pipelineEscalateCore).not.toHaveBeenCalled();
  });

  it('atende pipeline_inspect (READ) quando ha chat ativo', async () => {
    const res = await dispatch(ctx, {
      method: 'pipeline_inspect',
      id: 2,
      params: { id: 'p1' },
    });
    expect(res.error).toBeUndefined();
    expect(pipelineInspectCore).toHaveBeenCalledTimes(1);
  });

  it('recusa pipeline_list (READ) quando NAO ha sessao de chat ativa', async () => {
    getActiveChatSessionMock.mockReturnValue(null);
    const res = await dispatch(ctx, { method: 'pipeline_list', id: 3 });
    expect(res.result).toBeUndefined();
    expect(res.error).toBeDefined();
    expect(res.error?.message).toMatch(/orquestrador/i);
    expect(pipelineListCore).not.toHaveBeenCalled();
  });

  it('recusa pipeline_reply (WRITE) quando NAO ha sessao de chat ativa', async () => {
    getActiveChatSessionMock.mockReturnValue(null);
    const res = await dispatch(ctx, {
      method: 'pipeline_reply',
      id: 4,
      params: { id: 'p1', message: 'oi' },
    });
    expect(res.error).toBeDefined();
    expect(pipelineReplyCore).not.toHaveBeenCalled();
  });

  it('recusa pipeline_* (read E write) enquanto ha um dispatch de subagente EM CURSO', async () => {
    // O subagente, durante seu dispatch, tenta chamar pipeline_list e
    // pipeline_reply pelo MESMO bridge. Ambos devem ser recusados.
    const innerResults: Array<{ method: string; refused: boolean }> = [];
    lionAgentDispatchMock.mockImplementation(async () => {
      const listRes = await dispatch(ctx, { method: 'pipeline_list', id: 10 });
      innerResults.push({ method: 'pipeline_list', refused: !!listRes.error });
      const replyRes = await dispatch(ctx, {
        method: 'pipeline_reply',
        id: 11,
        params: { id: 'p1', message: 'sub tentou' },
      });
      innerResults.push({ method: 'pipeline_reply', refused: !!replyRes.error });
      return { ok: true, summary: 'done' };
    });

    await handleCallAgent(ctx, { agent_id: 'sub-1', task: 'algo' });

    expect(innerResults).toEqual([
      { method: 'pipeline_list', refused: true },
      { method: 'pipeline_reply', refused: true },
    ]);
    // O subagente nunca alcancou o core das tools.
    expect(pipelineListCore).not.toHaveBeenCalled();
    expect(pipelineReplyCore).not.toHaveBeenCalled();
  });

  it('libera o gate apos o subagente terminar (orquestrador volta a poder dirigir)', async () => {
    await handleCallAgent(ctx, { agent_id: 'sub-1', task: 'algo' });
    // Pos-dispatch: sem subagente em curso, o orquestrador e atendido normalmente.
    const res = await dispatch(ctx, { method: 'pipeline_list', id: 20 });
    expect(res.error).toBeUndefined();
    expect(pipelineListCore).toHaveBeenCalledTimes(1);
  });
});
