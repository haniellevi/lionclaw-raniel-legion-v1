/**
 * SPEC-010 S15 - gates drive-style das tools `dynamic_workflow_*` do orquestrador.
 *
 * Espelha `pipeline-control-caller-gate.test.ts` (gate de CALLER no dispatch
 * JSON-RPC) e `pipeline-control-drive-enforcement.test.ts` (regras do core), agora
 * para o dynamic-workflow:
 *  - caller gate: subagente em curso (call_agent) NAO invoca dynamic_workflow_*;
 *    sem sessao de chat ativa = recusado (read E write);
 *  - confirmacao em write no modo semi: a WRITE action passa pelo gate de permissao;
 *    com o bypass DESLIGADO, `gateDynamicWorkflowWrite` impoe confirmacao humana
 *    (sendAskQuestion) por conta propria - o guard generico nao reconhece o prefixo
 *    `mcp__dynamic-workflows__` e auto-aprovaria (AC-21, gate de WRITE de verdade);
 *  - idempotencia: start de run ja `running` = no-op com aviso;
 *  - anti-runaway: estourado o teto de conducao por run, recusa e escala;
 *  - one-in-flight: segunda acao concorrente no mesmo run e rejeitada;
 *  - descarte de comando defasado: targetNodeId que nao bate com o node corrente
 *    e recusado com o snapshot atual;
 *  - chat-bound (R4-F1/AC-13): generate / generate_and_start repassam o
 *    chatSessionId da sessao ativa ao workflow-create.
 *
 * ABI-safe: mocka `../db`, `./workflow-create`, `./workflow-runner` e
 * `./workflow-snapshot`. NAO toca SQLite/node-pty/SDK.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// ---- DB mock (getActiveChatSession + CRUD do dominio usadas pelas cores) ----
const getActiveChatSessionMock = vi.fn<() => { id: string } | null>(() => ({ id: 'chat-1' }));
const getDynamicWorkflowRunMock = vi.fn<(id: string) => unknown>(() => ({
  id: 'run-1',
  definitionId: 'def-1',
  status: 'created',
  currentPhaseId: null,
  currentNodeId: null,
  totalCostUsd: 0,
  createdBy: 'orchestrator',
}));

// Manifest com gates de modos distintos: o approve core resolve o `mode` do gate
// alvo DESTE manifest (contrato 11.1/22.3) para barrar gate `human` e deixar
// passar gate `orchestrator`. `gate-final` = human (default do primeiro template);
// `gate-orch` = orchestrator (baixo risco delegavel ao drive).
function manifestWithGates(): string {
  return JSON.stringify({
    version: 1,
    name: 'wf',
    phases: [],
    nodes: [],
    parallelism: { maxConcurrentAgents: 1, parallelWritersAllowed: false },
    gates: [
      { id: 'gate-final', mode: 'human', blocks: [] },
      { id: 'gate-orch', mode: 'orchestrator', blocks: [] },
    ],
    estimate: { minUsd: 0, maxUsd: 0, unknownCostNodes: [] },
  });
}
const getDynamicWorkflowDefinitionMock = vi.fn<(id: string) => unknown>(() => ({
  id: 'def-1',
  manifestJson: manifestWithGates(),
}));
// permission bypass: default LIGADO (production default = true). Os testes do
// gate de WRITE no modo semi desligam via getPermissionBypassMock.mockReturnValue.
const getPermissionBypassMock = vi.fn<() => boolean>(() => true);
vi.mock('../db', () => ({
  // catalogo (loadAgentCatalogSnapshot) + caller (getActiveChatSession)
  getAllAgents: vi.fn(() => []),
  insertAuditEntry: vi.fn(),
  getAgent: vi.fn(() => undefined),
  getActiveChatSession: () => getActiveChatSessionMock(),
  getPermissionBypass: () => getPermissionBypassMock(),
  // CRUD do dominio (control-core importa estaticamente; so getRun e usada na logica)
  getDynamicWorkflowRun: (id: string) => getDynamicWorkflowRunMock(id),
  listDynamicWorkflowRuns: vi.fn(() => []),
  getDynamicWorkflowDefinition: (id: string) => getDynamicWorkflowDefinitionMock(id),
  createDynamicWorkflowDefinition: vi.fn(),
  createDynamicWorkflowRun: vi.fn(),
  listDynamicWorkflowRunsByStatus: vi.fn(() => []),
  setDynamicWorkflowRunStatus: vi.fn(),
  updateDynamicWorkflowRun: vi.fn(),
  upsertDynamicWorkflowNodeRun: vi.fn(),
  updateDynamicWorkflowNodeRun: vi.fn(),
  listDynamicWorkflowNodeRuns: vi.fn(() => []),
  insertDynamicWorkflowEvent: vi.fn(),
  listDynamicWorkflowRecentEvents: vi.fn(() => []),
  insertDynamicWorkflowGateDecision: vi.fn(),
  insertDynamicWorkflowArtifact: vi.fn(),
  insertDynamicWorkflowMessage: vi.fn(),
  listDynamicWorkflowMessages: vi.fn(() => []),
  getDynamicWorkflowRunCostAggregate: vi.fn(() => ({})),
  // SPEC-010 redesign sec 5.1: CRUD de runtime (buildRunnerCrud as consome).
  createDynamicWorkflowNode: vi.fn(() => ({})),
  getDynamicWorkflowNodeByKey: vi.fn(() => null),
  updateDynamicWorkflowNodeSprintMeta: vi.fn(),
  updateDynamicWorkflowDefinition: vi.fn(),
  upsertDynamicWorkflowSprint: vi.fn(() => ({})),
  // F5b: estado de worktree/merge por sprint (buildRunnerCrud updateSprintMerge/listSprints).
  updateDynamicWorkflowSprint: vi.fn(),
  listDynamicWorkflowSprints: vi.fn(() => []),
  // FIX-F1: materializacao transacional + hidratacao do resume (buildRunnerCrud).
  materializeDynamicWorkflowSprintPlan: vi.fn(),
  getDynamicWorkflowPriorMaterialization: vi.fn(() => null),
  appendDynamicWorkflowJournalEntry: vi.fn(),
  listDynamicWorkflowJournalEntries: vi.fn(() => []),
  truncateDynamicWorkflowJournalFrom: vi.fn(),
  // F4b: reaponte do run usado por workflow-runner-deps (createDefaultRunnerDeps).
  repointDynamicWorkflowRunDefinition: vi.fn(),
}));

vi.mock('../pipeline-shared/ipc-emitter', () => ({ emitIPC: vi.fn() }));

// ---- workflow-create mock: captura o input (chatSessionId) e devolve sucesso ----
// Assinatura com 1 param para o typecheck enxergar o argumento (mock.calls vira
// tupla [input] em vez de tupla vazia): sem isso, vi.fn() infere () => ... e
// `createWorkflowMock.mock.calls[0]?.[0]` quebra com TS2493 (R0 fix S15).
const createWorkflowMock = vi.fn<(input: unknown) => Promise<unknown>>(async () => ({
  ok: true,
  runId: 'run-1',
  definitionId: 'def-1',
  report: { ok: true, issues: [], checkedAt: 'now' },
  runDir: '/tmp/run-1',
}));
vi.mock('../dynamic-workflows/workflow-create', () => ({
  createWorkflow: (input: unknown) => createWorkflowMock(input),
}));

// ---- runner mock (import dinamico): start/abort/intervene/approveGate/getSnapshot ----
const startMock = vi.fn(async () => ({ ok: true }));
const abortMock = vi.fn(async () => ({ ok: true }));
const interveneMock = vi.fn(async () => ({ ok: true }));
const approveGateMock = vi.fn(async () => ({ ok: true }));
const resumeMock = vi.fn(async () => ({ ok: true }));
// F4b: editCoordinator do runner mockado. Default = sucesso (nova revisao). Os
// testes que provam a recusa de quiescence/validacao sobrescrevem o retorno.
const editCoordinatorMock = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
  ok: true,
  newDefinitionId: 'def-2',
  revisionId: 'rev-abc',
  manifestHash: 'mh-rev-abc',
}));
const getSnapshotMock = vi.fn<(id: string) => unknown>(() => ({
  runId: 'run-1',
  repoPath: '/tmp',
  status: 'running',
  currentNodeId: 'coder',
  recentEvents: [],
  cost: { actualUsd: 0 },
}));
vi.mock('../dynamic-workflows/workflow-runner', () => ({
  getWorkflowRunner: () => ({
    start: startMock,
    abort: abortMock,
    intervene: interveneMock,
    approveGate: approveGateMock,
    resume: resumeMock,
    editCoordinator: (...args: unknown[]) => editCoordinatorMock(...args),
    getSnapshot: (id: string) => getSnapshotMock(id),
  }),
  recoverInterruptedRuns: vi.fn(() => ({ recovered: 0 })),
}));

// ---- jsonrpc deps mocks (para o teste do dispatch / caller gate) ----
vi.mock('../mcp-manager', () => ({ getAllMCPServers: vi.fn(() => []) }));
vi.mock('../secrets-vault', () => ({ getSecret: vi.fn(async () => null) }));
vi.mock('../skills', () => ({ listSkills: vi.fn(() => []), getSkill: vi.fn() }));
// sendAskQuestion: round-trip humano da confirmacao do modo semi (bypass off).
// Assinatura explicita (window + questions) e retorno AskQuestionResponse para o
// typecheck; default = humano aprova ("Aprovar"). Os testes do gate semi controlam
// a resposta (aprovar/recusar/timeout) via sendAskQuestionMock.
const sendAskQuestionMock = vi.fn<
  (
    getWindow: () => unknown,
    questions: Array<{ question: string; header: string; options: Array<{ label: string }> }>,
  ) => Promise<{ id: string; answers: Record<string, string | string[]> }>
>(async () => ({ id: 'q-1', answers: { '0': 'Aprovar' } }));
vi.mock('../ask-question', () => ({
  sendAskQuestion: (getWindow: () => unknown, questions: unknown) =>
    sendAskQuestionMock(getWindow, questions as never),
}));

// Gate de permissao: capturamos as chamadas para provar a confirmacao em WRITE.
// Assinatura explicita (tool + input) e retorno largo (allow|deny) para o
// typecheck: o tipo estreito so-'allow' rejeitava mockResolvedValueOnce('deny')
// (TS2322) e mock.calls[0] sem args virava tupla vazia (TS2493) (R0 fix S15).
const permissionGuardMock = vi.fn<
  (tool: string, input: Record<string, unknown>) => Promise<{ behavior: 'allow' | 'deny'; message?: string }>
>(async () => ({ behavior: 'allow' }));
vi.mock('../permission-guard', () => ({
  createPermissionGuard: () => permissionGuardMock,
}));

// pipeline-control-core: o dispatch importa varias coisas; stub leve.
vi.mock('../pipeline-control-core', () => ({
  isPipelineWriteAction: () => false,
  pipelineListCore: vi.fn(() => ({ ok: true, value: [] })),
  pipelineInspectCore: vi.fn(() => ({ ok: true, value: {} })),
  pipelineCreateCore: vi.fn(async () => ({ ok: true, value: {} })),
  pipelineDriveCore: vi.fn(() => ({ ok: true, value: {} })),
  pipelineReplyCore: vi.fn(async () => ({ ok: true, value: {} })),
  pipelineApproveCore: vi.fn(async () => ({ ok: true, value: {} })),
  pipelineAbortCore: vi.fn(() => ({ ok: true, value: {} })),
  pipelinePauseCore: vi.fn(() => ({ ok: true, value: {} })),
  designSessionConfigCore: vi.fn(async () => ({ ok: true, value: {} })),
  normalizeApproveMetadata: (m: unknown) => m,
}));
vi.mock('../preview-open', () => ({ previewOpenCore: vi.fn(async () => ({ ok: true, value: {} })) }));
vi.mock('../repo-graph/turn-context', () => ({
  resolveRepoGraphSessionId: vi.fn(() => null),
  getRepoGraphTurnSession: vi.fn(() => null),
  getRepoGraphTurnRuntime: vi.fn(() => 'cloud'),
}));

// subagente: controla a janela de re-entrancy do caller gate.
// Assinatura com 1 param para o typecheck aceitar a chamada com `params` (TS2554).
const lionAgentDispatchMock = vi.fn<(params: unknown) => Promise<{ ok: boolean; summary: string }>>(
  async () => ({ ok: true, summary: 'done' }),
);
vi.mock('../lion-sdk/tools/agent', () => ({
  lionAgentDispatch: (params: unknown) => lionAgentDispatchMock(params),
}));

// ---- imports (AFTER mocks) ----
import {
  dynamicWorkflowGenerateCore,
  dynamicWorkflowGenerateAndStartCore,
  dynamicWorkflowStartCore,
  dynamicWorkflowReplyCore,
  dynamicWorkflowApproveCore,
  dynamicWorkflowInterveneCore,
  dynamicWorkflowAbortCore,
  dynamicWorkflowEditCoordinatorCore,
  isDynamicWorkflowWriteAction,
  MAX_CONDUCT_CALLS_PER_RUN,
  MAESTRO_AGENT_ID,
  _resetWorkflowControlStateForTesting,
} from '../dynamic-workflows/workflow-control-core';
import { DYNAMIC_WORKFLOW_MAESTRO_ID } from '../seed-agents/dynamic-workflow-builder';
import { dispatch, handleCallAgent } from '../local-ipc/jsonrpc-methods';
import type { JsonRpcContext } from '../local-ipc/jsonrpc-methods';

const ctx: JsonRpcContext = { getWindow: () => null };

beforeEach(() => {
  vi.clearAllMocks();
  _resetWorkflowControlStateForTesting();
  getActiveChatSessionMock.mockReturnValue({ id: 'chat-1' });
  getDynamicWorkflowRunMock.mockReturnValue({
    id: 'run-1',
    definitionId: 'def-1',
    status: 'created',
    currentPhaseId: null,
    currentNodeId: null,
    totalCostUsd: 0,
    createdBy: 'orchestrator',
  });
  getDynamicWorkflowDefinitionMock.mockReturnValue({
    id: 'def-1',
    manifestJson: manifestWithGates(),
  });
  getSnapshotMock.mockReturnValue({
    runId: 'run-1',
    repoPath: '/tmp',
    status: 'running',
    currentNodeId: 'coder',
    recentEvents: [],
    cost: { actualUsd: 0 },
  });
  startMock.mockResolvedValue({ ok: true });
  abortMock.mockResolvedValue({ ok: true });
  interveneMock.mockResolvedValue({ ok: true });
  approveGateMock.mockResolvedValue({ ok: true });
  lionAgentDispatchMock.mockResolvedValue({ ok: true, summary: 'done' });
  // bypass LIGADO por default (production default) e humano APROVA por default;
  // os testes do gate semi (bypass off) sobrescrevem ponto a ponto.
  getPermissionBypassMock.mockReturnValue(true);
  sendAskQuestionMock.mockResolvedValue({ id: 'q-1', answers: { '0': 'Aprovar' } });
});

// ---------------------------------------------------------------------------
// Caller gate (dispatch JSON-RPC) - espelho do pipeline-control-caller-gate.
// ---------------------------------------------------------------------------

describe('caller gate (orquestrador-only)', () => {
  it('atende dynamic_workflow_inspect (READ) quando ha chat ativo e nenhum subagente', async () => {
    const res = await dispatch(ctx, {
      method: 'dynamic_workflow_inspect',
      id: 1,
      params: { runId: 'run-1' },
    });
    expect(res.error).toBeUndefined();
    expect(res.result).toBeDefined();
  });

  it('recusa dynamic_workflow_inspect (READ) quando NAO ha sessao de chat ativa', async () => {
    getActiveChatSessionMock.mockReturnValue(null);
    const res = await dispatch(ctx, {
      method: 'dynamic_workflow_inspect',
      id: 2,
      params: { runId: 'run-1' },
    });
    expect(res.result).toBeUndefined();
    expect(res.error?.message).toMatch(/orquestrador/i);
  });

  it('recusa dynamic_workflow_start (WRITE) quando NAO ha sessao de chat ativa', async () => {
    getActiveChatSessionMock.mockReturnValue(null);
    const res = await dispatch(ctx, {
      method: 'dynamic_workflow_start',
      id: 3,
      params: { runId: 'run-1' },
    });
    expect(res.error).toBeDefined();
    expect(startMock).not.toHaveBeenCalled();
  });

  it('recusa dynamic_workflow_* (read E write) enquanto ha um subagente em curso', async () => {
    const inner: Array<{ method: string; refused: boolean }> = [];
    lionAgentDispatchMock.mockImplementation(async () => {
      const ins = await dispatch(ctx, {
        method: 'dynamic_workflow_inspect',
        id: 10,
        params: { runId: 'run-1' },
      });
      inner.push({ method: 'dynamic_workflow_inspect', refused: !!ins.error });
      const st = await dispatch(ctx, {
        method: 'dynamic_workflow_start',
        id: 11,
        params: { runId: 'run-1' },
      });
      inner.push({ method: 'dynamic_workflow_start', refused: !!st.error });
      return { ok: true, summary: 'done' };
    });
    await handleCallAgent(ctx, { agent_id: 'sub-1', task: 'algo' });
    expect(inner).toEqual([
      { method: 'dynamic_workflow_inspect', refused: true },
      { method: 'dynamic_workflow_start', refused: true },
    ]);
    expect(startMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Confirmacao em WRITE (gate de permissao) - modo semi.
// ---------------------------------------------------------------------------

describe('gate de permissao das WRITE actions', () => {
  it('isDynamicWorkflowWriteAction separa write de read', () => {
    expect(isDynamicWorkflowWriteAction('dynamic_workflow_start')).toBe(true);
    expect(isDynamicWorkflowWriteAction('dynamic_workflow_abort')).toBe(true);
    expect(isDynamicWorkflowWriteAction('dynamic_workflow_inspect')).toBe(false);
  });

  it('chama o permission guard em dynamic_workflow_start (WRITE)', async () => {
    await dispatch(ctx, {
      method: 'dynamic_workflow_start',
      id: 20,
      params: { runId: 'run-1' },
    });
    expect(permissionGuardMock).toHaveBeenCalledTimes(1);
    expect(permissionGuardMock.mock.calls[0]?.[0]).toBe('mcp__dynamic-workflows__dynamic_workflow_start');
  });

  it('NAO chama o permission guard em dynamic_workflow_inspect (READ)', async () => {
    await dispatch(ctx, {
      method: 'dynamic_workflow_inspect',
      id: 21,
      params: { runId: 'run-1' },
    });
    expect(permissionGuardMock).not.toHaveBeenCalled();
  });

  it('recusa o start quando o humano nega no guard (modo semi)', async () => {
    permissionGuardMock.mockResolvedValueOnce({ behavior: 'deny' as const });
    const res = await dispatch(ctx, {
      method: 'dynamic_workflow_start',
      id: 22,
      params: { runId: 'run-1' },
    });
    expect(res.error).toBeDefined();
    expect(startMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Confirmacao do modo semi com o BYPASS DESLIGADO (AC-21, gate 2 de verdade).
//
// Estes testes NAO dependem do guard mockado retornar deny: o guard generico
// segue auto-aprovando o prefixo `mcp__dynamic-workflows__` (e o que o
// permission-guard REAL faria, pois nao tem ramo dedicado para esse prefixo e a
// zona e protegida). O que provamos e que `gateDynamicWorkflowWrite` impoe a
// confirmacao humana POR CONTA PROPRIA quando o bypass esta off - fechando o gap
// em que pipeline_* de WRITE pediam confirmacao mas dynamic_workflow_* nao.
// ---------------------------------------------------------------------------

describe('confirmacao do modo semi com bypass desligado (AC-21)', () => {
  it('bypass LIGADO (default): WRITE nao pede confirmacao humana e despacha', async () => {
    getPermissionBypassMock.mockReturnValue(true);
    const res = await dispatch(ctx, {
      method: 'dynamic_workflow_start',
      id: 30,
      params: { runId: 'run-1' },
    });
    expect(res.error).toBeUndefined();
    expect(sendAskQuestionMock).not.toHaveBeenCalled();
    expect(startMock).toHaveBeenCalledTimes(1);
  });

  it('bypass DESLIGADO + humano APROVA: pede confirmacao e despacha', async () => {
    getPermissionBypassMock.mockReturnValue(false);
    sendAskQuestionMock.mockResolvedValueOnce({ id: 'q', answers: { '0': 'Aprovar' } });
    const res = await dispatch(ctx, {
      method: 'dynamic_workflow_start',
      id: 31,
      params: { runId: 'run-1' },
    });
    expect(res.error).toBeUndefined();
    expect(sendAskQuestionMock).toHaveBeenCalledTimes(1);
    expect(startMock).toHaveBeenCalledTimes(1);
  });

  it('bypass DESLIGADO + humano RECUSA: recusa a acao e NAO despacha ao runner', async () => {
    getPermissionBypassMock.mockReturnValue(false);
    sendAskQuestionMock.mockResolvedValueOnce({ id: 'q', answers: { '0': 'Recusar' } });
    const res = await dispatch(ctx, {
      method: 'dynamic_workflow_start',
      id: 32,
      params: { runId: 'run-1' },
    });
    expect(res.error).toBeDefined();
    expect(sendAskQuestionMock).toHaveBeenCalledTimes(1);
    expect(startMock).not.toHaveBeenCalled();
  });

  it('bypass DESLIGADO + round-trip falha (sem janela/timeout): fail-closed, NAO despacha', async () => {
    getPermissionBypassMock.mockReturnValue(false);
    sendAskQuestionMock.mockRejectedValueOnce(new Error('Janela nao disponivel para pergunta'));
    const res = await dispatch(ctx, {
      method: 'dynamic_workflow_start',
      id: 33,
      params: { runId: 'run-1' },
    });
    expect(res.error).toBeDefined();
    expect(startMock).not.toHaveBeenCalled();
  });

  it('bypass DESLIGADO: READ (inspect) NAO pede confirmacao humana', async () => {
    getPermissionBypassMock.mockReturnValue(false);
    const res = await dispatch(ctx, {
      method: 'dynamic_workflow_inspect',
      id: 34,
      params: { runId: 'run-1' },
    });
    expect(res.error).toBeUndefined();
    expect(sendAskQuestionMock).not.toHaveBeenCalled();
  });

  it('bypass DESLIGADO: a confirmacao cobre toda WRITE (abort tambem pede)', async () => {
    getPermissionBypassMock.mockReturnValue(false);
    sendAskQuestionMock.mockResolvedValueOnce({ id: 'q', answers: { '0': 'Recusar' } });
    const res = await dispatch(ctx, {
      method: 'dynamic_workflow_abort',
      id: 35,
      params: { runId: 'run-1' },
    });
    expect(res.error).toBeDefined();
    expect(sendAskQuestionMock).toHaveBeenCalledTimes(1);
    expect(abortMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Idempotencia / one-in-flight / anti-runaway / defasado (cores diretas).
// ---------------------------------------------------------------------------

describe('idempotencia do start', () => {
  it('start de run ja running = no-op com aviso (nao chama runner.start)', async () => {
    getDynamicWorkflowRunMock.mockReturnValue({
      id: 'run-1',
      status: 'running',
      currentPhaseId: null,
      currentNodeId: null,
      totalCostUsd: 0,
      createdBy: 'orchestrator',
    });
    const res = await dynamicWorkflowStartCore('run-1');
    expect(res.ok).toBe(true);
    expect(startMock).not.toHaveBeenCalled();
    if (res.ok) {
      expect((res.value as { alreadyRunning?: boolean }).alreadyRunning).toBe(true);
    }
  });

  it('start de run terminal = recusa', async () => {
    getDynamicWorkflowRunMock.mockReturnValue({
      id: 'run-1',
      status: 'completed',
      currentPhaseId: null,
      currentNodeId: null,
      totalCostUsd: 0,
      createdBy: 'orchestrator',
    });
    const res = await dynamicWorkflowStartCore('run-1');
    expect(res.ok).toBe(false);
  });
});

describe('one-in-flight', () => {
  it('segunda acao concorrente no mesmo run e rejeitada', async () => {
    // start fica pendente; uma segunda chamada concorrente deve ser rejeitada.
    // O lock (inFlight.add) acontece sincronamente ao invocar a primeira chamada;
    // a Promise pendente do startMock mantem o run "em voo" ate liberarmos.
    // Holder em vez de variavel solta: `release` so e atribuida dentro do
    // callback, entao o TS estreitava o tipo da var para `undefined` no ponto
    // de uso e `release?.()` quebrava com TS2349 "not callable". O holder evita
    // o narrowing por closure sem mudar o comportamento (R0 fix S15).
    const releaseHolder: { fn?: () => void } = {};
    const reached = new Promise<void>((resolveReached) => {
      startMock.mockImplementation(
        () =>
          new Promise((resolve) => {
            releaseHolder.fn = () => resolve({ ok: true });
            resolveReached();
          }),
      );
    });
    const first = dynamicWorkflowStartCore('run-1');
    // Espera a primeira chamada ENTRAR no runner.start (lock ja adquirido).
    await reached;
    // segunda enquanto a primeira esta em voo -> rejeitada pelo one-in-flight.
    const second = await dynamicWorkflowStartCore('run-1');
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error).toMatch(/one-in-flight/i);
    expect(releaseHolder.fn).toBeTypeOf('function');
    releaseHolder.fn?.();
    const firstRes = await first;
    expect(firstRes.ok).toBe(true);
  });
});

describe('anti-runaway', () => {
  it('estourado o teto de conducao por run, recusa e escala', async () => {
    // Consome o teto com aborts (rapidos, idempotentes). O run permanece
    // nao-terminal para que cada chamada incremente o contador.
    for (let i = 0; i < MAX_CONDUCT_CALLS_PER_RUN; i++) {
      const r = await dynamicWorkflowAbortCore('run-1');
      expect(r.ok).toBe(true);
    }
    const over = await dynamicWorkflowAbortCore('run-1');
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error).toMatch(/anti-runaway/i);
  });
});

describe('descarte de comando defasado', () => {
  it('reply com targetNodeId que nao bate com o node corrente e recusado com snapshot', async () => {
    getSnapshotMock.mockReturnValue({
      runId: 'run-1',
      repoPath: '/tmp',
      status: 'running',
      currentNodeId: 'coder', // node corrente
      recentEvents: [],
      cost: { actualUsd: 0 },
    });
    const res = await dynamicWorkflowReplyCore('run-1', 'oi', 'scout'); // mira node antigo
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/defasad/i);
    expect(interveneMock).not.toHaveBeenCalled();
  });

  it('reply com targetNodeId correto despacha ao runner', async () => {
    getSnapshotMock.mockReturnValue({
      runId: 'run-1',
      repoPath: '/tmp',
      status: 'running',
      currentNodeId: 'coder',
      recentEvents: [],
      cost: { actualUsd: 0 },
    });
    const res = await dynamicWorkflowReplyCore('run-1', 'segue', 'coder');
    expect(res.ok).toBe(true);
    expect(interveneMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// SM-31: orquestrador/Maestro aprova QUALQUER gate por comando do humano (incl.
// entrega/merge); set-autonomy nunca eleva para full (acao humana). (budget e
// metrica, sec 7: nao ha gate de budget nem budget-override por aqui.)
// ---------------------------------------------------------------------------

describe('orquestrador aprova gate human por comando do humano (SM-31) / nunca eleva autonomia para full', () => {
  it('approve de gate de modo orchestrator (baixo risco) despacha ao runner com source orchestrator', async () => {
    const res = await dynamicWorkflowApproveCore('run-1', 'gate-orch', { decision: 'approve' });
    expect(res.ok).toBe(true);
    expect(approveGateMock).toHaveBeenCalledWith(
      'run-1',
      'gate-orch',
      { decision: 'approve', reason: undefined },
      'orchestrator',
    );
  });

  it('SM-31: approve de gate de modo human (ex: gate-final) DESPACHA ao runner (humano deu o aval por chat)', async () => {
    // SM-31: a palavra do humano no chat E a decisao do gate. O Maestro/orquestrador
    // EXECUTA approve de QUALQUER gate, incl. entrega/merge (gate-final = human).
    // Seguranca por construcao: gate human so existe em autonomia semi (humano no
    // loop); o merge e git LOCAL sem push. O core despacha com source orchestrator.
    const res = await dynamicWorkflowApproveCore('run-1', 'gate-final', { decision: 'approve' });
    expect(res.ok).toBe(true);
    expect(approveGateMock).toHaveBeenCalledWith(
      'run-1',
      'gate-final',
      { decision: 'approve', reason: undefined },
      'orchestrator',
    );
  });

  it('SM-31: intervene approve-gate de gate human tambem DESPACHA (delega ao approve core)', async () => {
    // A rota approve-gate via intervene reusa o approve core, entao herda o SM-31:
    // aprova o gate human e despacha ao runner.
    const res = await dynamicWorkflowInterveneCore('run-1', {
      type: 'approve-gate',
      gateId: 'gate-final',
      decision: 'approve',
    });
    expect(res.ok).toBe(true);
    expect(approveGateMock).toHaveBeenCalledWith(
      'run-1',
      'gate-final',
      { decision: 'approve' },
      'orchestrator',
    );
  });

  it('intervene set-autonomy full e recusado (full e humano)', async () => {
    const res = await dynamicWorkflowInterveneCore('run-1', { type: 'set-autonomy', mode: 'full' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/full/i);
    expect(interveneMock).not.toHaveBeenCalled();
  });

  it('intervene set-autonomy semi e aceito (orquestrador pode rebaixar)', async () => {
    const res = await dynamicWorkflowInterveneCore('run-1', { type: 'set-autonomy', mode: 'semi' });
    expect(res.ok).toBe(true);
    expect(interveneMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// SPEC-010 redesign sec 6 (FASE 4b-D2) + SM-31: gates de ENTREGA por autonomia.
// O template plan-driven PREDECLARA tres gates no manifest:
//   gate-delivery-orchestrator (mode:'orchestrator') -> aprovavel pelo drive (full)
//   gate-delivery-human        (mode:'human')        -> aprovavel por comando humano
//   gate-plan-review           (mode:'human')        -> aprovavel por comando humano
// SM-31: a palavra do humano no chat E a decisao; o orquestrador/Maestro despacha
// approve/reject de qualquer gate. Seguranca por construcao: gate `human` so existe
// em autonomia 'semi' (humano no loop); em 'full' a entrega vira 'orchestrator'.
// ---------------------------------------------------------------------------

describe('gates de entrega por autonomia (template plan-driven, sec 6)', () => {
  // Manifest com os DOIS gates de entrega predeclarados + o plan-review, como o
  // template adversarial-feature-delivery os declara.
  function manifestWithDeliveryGates(): string {
    return JSON.stringify({
      version: 1,
      name: 'adversarial-feature-delivery',
      phases: [],
      nodes: [],
      parallelism: { maxConcurrentAgents: 3, parallelWritersAllowed: false },
      gates: [
        { id: 'gate-plan-review', mode: 'human', kind: 'plan-review', blocks: [] },
        { id: 'gate-delivery-human', mode: 'human', kind: 'delivery', blocks: [] },
        { id: 'gate-delivery-orchestrator', mode: 'orchestrator', kind: 'delivery', blocks: [] },
      ],
      estimate: { minUsd: 0, maxUsd: 0, unknownCostNodes: [] },
    });
  }

  beforeEach(() => {
    getDynamicWorkflowDefinitionMock.mockReturnValue({
      id: 'def-1',
      manifestJson: manifestWithDeliveryGates(),
    });
  });

  it('gate-delivery-orchestrator (mode orchestrator) E aprovavel pelo drive (autonomia full)', async () => {
    const res = await dynamicWorkflowApproveCore('run-1', 'gate-delivery-orchestrator', {
      decision: 'approve',
    });
    expect(res.ok).toBe(true);
    // Registrado em gate_decisions pelo runner com source orchestrator.
    expect(approveGateMock).toHaveBeenCalledWith(
      'run-1',
      'gate-delivery-orchestrator',
      { decision: 'approve', reason: undefined },
      'orchestrator',
    );
  });

  it('SM-31: gate-delivery-human (mode human) E aprovado por comando do humano (despacha ao runner)', async () => {
    // SM-31: o humano disse "aprova a entrega" no chat; o Maestro EXECUTA. O merge
    // e git LOCAL sem push; gate human so existe em autonomia semi (humano no loop).
    const res = await dynamicWorkflowApproveCore('run-1', 'gate-delivery-human', {
      decision: 'approve',
    });
    expect(res.ok).toBe(true);
    expect(approveGateMock).toHaveBeenCalledWith(
      'run-1',
      'gate-delivery-human',
      { decision: 'approve', reason: undefined },
      'orchestrator',
    );
  });

  it('SM-31: gate-plan-review (mode human) "aprova" AS-IS segue pro dev (despacha ao runner)', async () => {
    // "aprova o plano" sem replan = aceitar o plano e seguir pro dev. O core
    // despacha; o runner resolve como approve (o .js avanca para a fase de dev).
    const res = await dynamicWorkflowApproveCore('run-1', 'gate-plan-review', {
      decision: 'approve',
    });
    expect(res.ok).toBe(true);
    expect(approveGateMock).toHaveBeenCalledWith(
      'run-1',
      'gate-plan-review',
      { decision: 'approve', reason: undefined },
      'orchestrator',
    );
  });

  it('SM-31: intervene approve-gate de gate-delivery-human tambem despacha (delega ao approve core)', async () => {
    const res = await dynamicWorkflowInterveneCore('run-1', {
      type: 'approve-gate',
      gateId: 'gate-delivery-human',
      decision: 'approve',
    });
    expect(res.ok).toBe(true);
    expect(approveGateMock).toHaveBeenCalledWith(
      'run-1',
      'gate-delivery-human',
      { decision: 'approve' },
      'orchestrator',
    );
    expect(interveneMock).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // SM-2 + SM-20 (gate de PLANO): pedir "voltar pro planner" (payload
  // { action: 'replan' } ou reject num plan-review) despacha ao runner, que o
  // converte em replan (volta ao planner com os findings, NUNCA mata o run). Com
  // SM-31 o "aprova AS-IS" tambem despacha (segue pro dev) - coberto acima; aqui
  // garantimos que o PAYLOAD de replan continua chegando ao runner intacto.
  // -------------------------------------------------------------------------

  it('SM-2: orquestrador PODE pedir re-plan no gate-plan-review (payload action replan) - despacha ao runner', async () => {
    const res = await dynamicWorkflowApproveCore('run-1', 'gate-plan-review', {
      decision: 'approve',
      payload: { action: 'replan' },
    });
    expect(res.ok).toBe(true);
    // O payload de replan chega ao runner (que o devolve ao .js como decisionPayload).
    expect(approveGateMock).toHaveBeenCalledWith(
      'run-1',
      'gate-plan-review',
      { decision: 'approve', payload: { action: 'replan' } },
      'orchestrator',
    );
  });

  it('SM-20: REJEITAR um gate-plan-review e reject-com-replan: despacha ao runner (volta ao planner, NAO trava)', async () => {
    // ANTES (bug SM-20): reject num plan-review era barrado pelo core e, se passasse,
    // o host-api lancava gate-rejected e o run virava failed (planner-r{n+1} nunca
    // nascia). AGORA o reject num gate de PLANO e tratado como "voltar pro planner":
    // o core o despacha ao runner, que o converte em replan (approve + action:replan).
    const res = await dynamicWorkflowApproveCore('run-1', 'gate-plan-review', {
      decision: 'reject',
      payload: { action: 'replan' },
    });
    expect(res.ok).toBe(true);
    expect(approveGateMock).toHaveBeenCalledWith(
      'run-1',
      'gate-plan-review',
      { decision: 'reject', payload: { action: 'replan' } },
      'orchestrator',
    );
  });

  it('SM-20: REJEITAR um gate-plan-review SEM payload tambem volta ao planner (reject = replan no plano)', async () => {
    const res = await dynamicWorkflowApproveCore('run-1', 'gate-plan-review', {
      decision: 'reject',
    });
    expect(res.ok).toBe(true);
    expect(approveGateMock).toHaveBeenCalledWith(
      'run-1',
      'gate-plan-review',
      { decision: 'reject' },
      'orchestrator',
    );
  });

  it('SM-31: REJEITAR um gate de ENTREGA humano por comando do humano despacha ao runner (recuperavel, REGRA MAXIMA)', async () => {
    // SM-31: o humano pode rejeitar a entrega pelo chat; o core despacha ao runner.
    // O runner trata delivery reject como "entrega nao aceita", recuperavel (nada
    // perde trabalho - REGRA MAXIMA). Nao e mais barrado "so na UI".
    const res = await dynamicWorkflowApproveCore('run-1', 'gate-delivery-human', {
      decision: 'reject',
    });
    expect(res.ok).toBe(true);
    expect(approveGateMock).toHaveBeenCalledWith(
      'run-1',
      'gate-delivery-human',
      { decision: 'reject' },
      'orchestrator',
    );
  });

  it('SM-2: re-plan via intervene approve-gate (payload) tambem destrava o gate-plan-review', async () => {
    const res = await dynamicWorkflowInterveneCore('run-1', {
      type: 'approve-gate',
      gateId: 'gate-plan-review',
      decision: 'approve',
      payload: { action: 'replan' },
    });
    expect(res.ok).toBe(true);
    expect(approveGateMock).toHaveBeenCalledWith(
      'run-1',
      'gate-plan-review',
      { decision: 'approve', payload: { action: 'replan' } },
      'orchestrator',
    );
  });
});

// ---------------------------------------------------------------------------
// Chat-bound (R4-F1/AC-13): generate / generate_and_start repassam chatSessionId.
// ---------------------------------------------------------------------------

describe('vinculo chat-bound (R4-F1/AC-13)', () => {
  it('generate repassa o chatSessionId da sessao ativa ao create', async () => {
    getActiveChatSessionMock.mockReturnValue({ id: 'chat-XYZ' });
    const res = await dynamicWorkflowGenerateCore({
      projectPath: '/abs/proj',
      specText: 'spec',
    });
    expect(res.ok).toBe(true);
    expect(createWorkflowMock).toHaveBeenCalledTimes(1);
    const input = createWorkflowMock.mock.calls[0]?.[0] as { chatSessionId?: string; origin?: string };
    expect(input.chatSessionId).toBe('chat-XYZ');
    expect(input.origin).toBe('orchestrator');
  });

  it('generate_and_start repassa o chatSessionId e marca pendingStart', async () => {
    getActiveChatSessionMock.mockReturnValue({ id: 'chat-ABC' });
    const res = await dynamicWorkflowGenerateAndStartCore({
      projectPath: '/abs/proj',
      specText: 'spec',
    });
    expect(res.ok).toBe(true);
    const input = createWorkflowMock.mock.calls[0]?.[0] as {
      chatSessionId?: string;
      pendingStart?: boolean;
    };
    expect(input.chatSessionId).toBe('chat-ABC');
    expect(input.pendingStart).toBe(true);
  });

  it('generate_and_start (caminho do orquestrador) CRIA definition+run E dispara runner.start (Parte C)', async () => {
    getActiveChatSessionMock.mockReturnValue({ id: 'chat-ABC' });
    const res = await dynamicWorkflowGenerateAndStartCore({
      projectPath: '/abs/proj',
      specText: 'spec',
    });
    expect(res.ok).toBe(true);
    // create (definition + run + nodes) foi chamado com origin orchestrator.
    expect(createWorkflowMock).toHaveBeenCalledTimes(1);
    const input = createWorkflowMock.mock.calls[0]?.[0] as { origin?: string };
    expect(input.origin).toBe('orchestrator');
    // O start roda em background (void IIFE); flush de microtasks para o
    // ensureWorkflowRunner()/runner.start() resolverem.
    await new Promise((r) => setTimeout(r, 0));
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(startMock).toHaveBeenCalledWith('run-1');
  });

  it('orquestrador via dispatch JSON-RPC: dynamic_workflow_generate_and_start dispara o start (Parte C, end-to-end)', async () => {
    getActiveChatSessionMock.mockReturnValue({ id: 'chat-ABC' });
    const res = await dispatch(ctx, {
      method: 'dynamic_workflow_generate_and_start',
      params: { projectPath: '/abs/proj', specText: 'spec' },
    } as never);
    expect((res as { ok?: boolean }).ok ?? true).not.toBe(false);
    expect(createWorkflowMock).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(startMock).toHaveBeenCalledWith('run-1');
  });

  it('generate sem sessao ativa deixa chatSessionId undefined (criacao via menu)', async () => {
    getActiveChatSessionMock.mockReturnValue(null);
    const res = await dynamicWorkflowGenerateCore({ projectPath: '/abs/proj', specText: 'spec' });
    expect(res.ok).toBe(true);
    const input = createWorkflowMock.mock.calls[0]?.[0] as { chatSessionId?: string };
    expect(input.chatSessionId).toBeUndefined();
  });

  it('generate sem SPEC (nem specPath nem specText) e recusado', async () => {
    const res = await dynamicWorkflowGenerateCore({ projectPath: '/abs/proj' });
    expect(res.ok).toBe(false);
    expect(createWorkflowMock).not.toHaveBeenCalled();
  });
});

// ---- F4a: id canonico do Maestro re-exportado pelo control-core ----
describe('Maestro id canonico (F4a, sec 4.1/D-4/D-5)', () => {
  it('control-core re-exporta o id do seed do Maestro', () => {
    expect(MAESTRO_AGENT_ID).toBe(DYNAMIC_WORKFLOW_MAESTRO_ID);
    expect(MAESTRO_AGENT_ID).toBe('dynamic-workflow-maestro');
  });
});

// ---------------------------------------------------------------------------
// F4b: tool transacional dynamic_workflow_edit_coordinator (sec 4.3 / D-6/D-9).
// O core delega a quiescence/compile/validate/reaponte ao runner.editCoordinator;
// aqui provamos os gates do core + a delegacao + o resume opcional + a allowlist.
// ---------------------------------------------------------------------------

describe('dynamic_workflow_edit_coordinator (F4b core)', () => {
  it('edit_coordinator e WRITE (passa pela allowlist)', () => {
    expect(isDynamicWorkflowWriteAction('dynamic_workflow_edit_coordinator')).toBe(true);
  });

  it('edicao valida -> delega ao runner, devolve a nova revisao auditavel', async () => {
    getDynamicWorkflowRunMock.mockReturnValue({
      id: 'run-1',
      definitionId: 'def-1',
      status: 'paused',
      currentPhaseId: 'Implementar',
      currentNodeId: 'coder',
      totalCostUsd: 0,
      createdBy: 'orchestrator',
    });
    const res = await dynamicWorkflowEditCoordinatorCore({
      runId: 'run-1',
      workflowJsSource: "export const meta={name:'x',phases:['P']}; export default async function run(ctx){ return {}; }",
      reason: 'reescreve a fase de fix',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const value = res.value as { edited: boolean; newDefinitionId: string; revisionId: string; resumed: boolean };
    expect(value.edited).toBe(true);
    expect(value.newDefinitionId).toBe('def-2');
    expect(value.revisionId).toBe('rev-abc');
    expect(value.resumed).toBe(false);
    expect(editCoordinatorMock).toHaveBeenCalledTimes(1);
    // Sem resume por default (o Maestro decide quando retomar).
    expect(resumeMock).not.toHaveBeenCalled();
  });

  it('resume:true -> dispara o resume APOS a edicao valida', async () => {
    getDynamicWorkflowRunMock.mockReturnValue({
      id: 'run-1',
      definitionId: 'def-1',
      status: 'paused',
      currentNodeId: 'coder',
      totalCostUsd: 0,
      createdBy: 'orchestrator',
    });
    const res = await dynamicWorkflowEditCoordinatorCore({
      runId: 'run-1',
      workflowJsSource: 'export const meta={name:"x",phases:[]}; export default async function run(ctx){ return {}; }',
      reason: 'edita e retoma',
      resume: true,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect((res.value as { resumed: boolean }).resumed).toBe(true);
    expect(resumeMock).toHaveBeenCalledWith('run-1');
  });

  it('recusa de quiescence do runner sobe como erro REAL (run nao mutado)', async () => {
    getDynamicWorkflowRunMock.mockReturnValue({
      id: 'run-1',
      definitionId: 'def-1',
      status: 'running',
      currentNodeId: 'coder',
      totalCostUsd: 0,
      createdBy: 'orchestrator',
    });
    editCoordinatorMock.mockResolvedValueOnce({
      ok: false,
      error: 'quiescence: o run "run-1" ainda esta em execucao. Pause-o antes.',
    });
    const res = await dynamicWorkflowEditCoordinatorCore({
      runId: 'run-1',
      workflowJsSource: 'export const meta={name:"x",phases:[]}; export default async function run(ctx){ return {}; }',
      reason: 'editar rodando',
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toMatch(/quiescence|execucao/i);
    // Nao tenta retomar quando a edicao falhou.
    expect(resumeMock).not.toHaveBeenCalled();
  });

  it('falha de validacao (schemaRef no writer) sobe o motivo REAL da secao 15', async () => {
    getDynamicWorkflowRunMock.mockReturnValue({
      id: 'run-1',
      definitionId: 'def-1',
      status: 'paused',
      currentNodeId: 'coder',
      totalCostUsd: 0,
      createdBy: 'orchestrator',
    });
    editCoordinatorMock.mockResolvedValueOnce({
      ok: false,
      error: "pacote editado invalido (secao 15): node writer 'coder' (workspace-write) NUNCA pode declarar schemaRef",
    });
    const res = await dynamicWorkflowEditCoordinatorCore({
      runId: 'run-1',
      workflowJsSource: 'export const meta={name:"x",phases:[]}; export default async function run(ctx){ return {}; }',
      reason: 'reintroduz schema no coder',
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toMatch(/secao 15|schemaRef|writer/i);
  });

  it('exige runId / workflowJsSource / reason', async () => {
    const noRun = await dynamicWorkflowEditCoordinatorCore({
      runId: '',
      workflowJsSource: 'x',
      reason: 'r',
    });
    expect(noRun.ok).toBe(false);
    const noJs = await dynamicWorkflowEditCoordinatorCore({
      runId: 'run-1',
      workflowJsSource: '',
      reason: 'r',
    });
    expect(noJs.ok).toBe(false);
    const noReason = await dynamicWorkflowEditCoordinatorCore({
      runId: 'run-1',
      workflowJsSource: 'x',
      reason: '   ',
    });
    expect(noReason.ok).toBe(false);
  });

  it('dispatch JSON-RPC: caller gate + permission guard na WRITE', async () => {
    getDynamicWorkflowRunMock.mockReturnValue({
      id: 'run-1',
      definitionId: 'def-1',
      status: 'paused',
      currentNodeId: 'coder',
      totalCostUsd: 0,
      createdBy: 'orchestrator',
    });
    await dispatch(ctx, {
      method: 'dynamic_workflow_edit_coordinator',
      id: 99,
      params: {
        runId: 'run-1',
        workflowJsSource: 'export const meta={name:"x",phases:[]}; export default async function run(ctx){ return {}; }',
        reason: 'edita via rpc',
      },
    });
    expect(permissionGuardMock).toHaveBeenCalledTimes(1);
    expect(permissionGuardMock.mock.calls[0]?.[0]).toBe(
      'mcp__dynamic-workflows__dynamic_workflow_edit_coordinator',
    );
  });
});
