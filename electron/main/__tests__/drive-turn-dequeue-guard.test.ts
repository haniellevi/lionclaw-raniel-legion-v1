/**
 * drive-turn-dequeue-guard.test.ts
 *
 * SPEC estrada-fixes rev3, Sprint S3 — F7 (turnos de drive defasados/fora de
 * ordem, anomalias #3/#8/#9): o prompt do turno de drive e montado no ENQUEUE
 * mas executado minutos depois pela fila FIFO do chat; quando executa, a fase
 * real pode ja ter avancado. O turno viaja com identidade ESTRUTURADA
 * ({ driveProjectId, drivePhase } no QueryOptions/QueuedMessage.options — NADA
 * de regex sobre o texto) e o guard de dequeue do processQueue descarta turnos
 * com `drivePhase < fase real do DB`.
 *
 * Cobre:
 *  - F7-AC1: turno com drivePhase MENOR que a fase real e descartado (com log).
 *  - F7-AC2: turno com drivePhase IGUAL a fase real passa intacto.
 *  - F7-AC3: mensagens sem origin/driveProjectId (usuario, Telegram, scheduler)
 *    nunca entram no guard (getHarnessProject nem e consultado).
 *  - F7-AC4: executeQuery ignora os campos novos (turno com identidade fresca
 *    executa normalmente; comportamento fora do guard inalterado).
 *  - Fail-open: projeto inexistente / fase null / erro de DB deixam passar.
 *  - Nota de borda do reset: drivePhase MAIOR que a fase real (fase recuou
 *    pos-reset) PASSA — a comparacao so descarta defasagem para tras.
 *
 * Mock surface copiado do spec-001-smoke.test.ts (o router exige o grafo de
 * import inteiro satisfeito); message-queue e REAL para exercitar o caminho
 * submitMessage -> processQueue -> guard -> executeQuery de verdade.
 * ABI-safe: nao toca SQLite/node-pty.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// ---- Mocks (mesma superficie do spec-001-smoke.test.ts) ----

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

vi.mock('../orchestrator-selection', () => ({
  resolveOrchestratorSelection: vi.fn(),
  InvalidOrchestratorSelectionError: class extends Error {},
}));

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

// (F7) getHarnessProject e o UNICO acesso de DB do guard; o resto do mock so
// satisfaz o import-graph do orchestrator (mesma estrategia do smoke).
const getHarnessProjectMock = vi.fn<(id: string) => Record<string, unknown> | null>();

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
  getTurnIndexForUserMessage: vi.fn(() => 0),
  getLatestUserTurnIndex: vi.fn(() => 0),
  getHarnessProject: (id: string) => getHarnessProjectMock(id),
}));

vi.mock('../knowledge-state', () => ({ setActiveAgentId: vi.fn() }));
vi.mock('../onboarding', () => ({ extractAndProcessOnboardingData: vi.fn() }));
vi.mock('../pricing', () => ({ calculateCost: () => 0 }));
vi.mock('../secrets-vault', () => ({
  getApiKey: async () => null,
  getSecret: async () => null,
}));
vi.mock('../permission-guard', () => ({
  createPermissionGuard: () => vi.fn(),
  GUARD_GATED_TOOLS: [],
}));
vi.mock('../mcp-manager', () => ({ getMCPConfigForAgent: async () => ({}) }));
vi.mock('../agent-config-resolver', () => ({
  resolveAgentQueryConfig: async () => ({
    allowedTools: [],
    systemPrompt: '',
    mcpServers: [],
    maxTurns: 0,
  }),
  mergeRepoGraphAllowlist: (tools: string[]) => tools,
  buildRepoGraphMcpSpec: () => ({}),
  REPO_GRAPH_MCP_SERVER_ID: 'repo-graph',
}));
vi.mock('../mcp-discovery', () => ({ getDisabledSDKMcps: () => [] }));
vi.mock('../artifact-detector', () => ({
  captureToolUse: vi.fn(),
  captureToolResult: vi.fn(),
  resetArtifactDetector: vi.fn(),
}));
vi.mock('../prompt-builder', () => ({ buildSystemPrompt: async () => '' }));
vi.mock('../paths', () => ({
  getAgentCwd: () => '/tmp',
  getBackgroundCwd: () => '/tmp',
  getLionClawHome: () => '/tmp',
}));
vi.mock('../codex-agents-mcp', () => ({ getCodexAgentsServer: () => undefined }));
vi.mock('../title-generator', () => ({
  ensureInitialSessionTitle: vi.fn(),
  generateSessionTitle: vi.fn(),
}));

// ---- Imports after mocks (message-queue REAL) ----

import { resolveOrchestratorSelection } from '../orchestrator-selection';
import { shouldDiscardStaleDriveTurn, submitMessage, executeQuery } from '../orchestrator';
import type { QueryOptions } from '../orchestrator';
import { messageQueue } from '../message-queue';

const mockResolve = vi.mocked(resolveOrchestratorSelection);
const fakeGetWindow = () => null;

function project(phase: number | null): Record<string, unknown> {
  return {
    id: 'proj_a',
    name: 'Demo',
    pipelineType: 'development-v2',
    status: 'running',
    pipelineCurrentPhase: phase,
  };
}

/** Espera a fila REAL drenar (processQueue e fire-and-forget). */
async function waitQueueDrained(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (!messageQueue.isProcessing && messageQueue.length === 0) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('fila nao drenou a tempo');
}

beforeEach(() => {
  vi.clearAllMocks();
  messageQueue.clear();
  // claude-sdk + getApiKey null => executeQuery early-exit inofensivo (mesma
  // estrategia do spec-001-smoke: prova que o dispatch rodou sem rodar o SDK).
  mockResolve.mockResolvedValue({
    runtime: 'claude-sdk',
    provider: 'anthropic',
    model: 'claude-test',
    source: 'settings',
  } as never);
});

// ---------------------------------------------------------------------------
// Unit do guard (F7-AC1/AC2/AC3 + fail-open + borda do reset)
// ---------------------------------------------------------------------------

describe('shouldDiscardStaleDriveTurn (F7)', () => {
  it('F7-AC1: drivePhase MENOR que a fase real -> descarta (true)', () => {
    getHarnessProjectMock.mockReturnValue(project(5));
    const opts: QueryOptions = {
      sessionId: 's1',
      origin: 'system-event',
      driveProjectId: 'proj_a',
      drivePhase: 2,
    };
    expect(shouldDiscardStaleDriveTurn(opts)).toBe(true);
  });

  it('F7-AC2: drivePhase IGUAL a fase real -> passa (false)', () => {
    getHarnessProjectMock.mockReturnValue(project(5));
    const opts: QueryOptions = {
      sessionId: 's1',
      origin: 'system-event',
      driveProjectId: 'proj_a',
      drivePhase: 5,
    };
    expect(shouldDiscardStaleDriveTurn(opts)).toBe(false);
  });

  it('borda do reset (documentada): drivePhase MAIOR que a fase real (recuo pos-reset) -> passa', () => {
    getHarnessProjectMock.mockReturnValue(project(3));
    const opts: QueryOptions = {
      sessionId: 's1',
      origin: 'system-event',
      driveProjectId: 'proj_a',
      drivePhase: 7,
    };
    expect(shouldDiscardStaleDriveTurn(opts)).toBe(false);
  });

  it('F7-AC3: mensagem de usuario (sem origin) nunca entra no guard', () => {
    expect(shouldDiscardStaleDriveTurn({ sessionId: 's1' })).toBe(false);
    expect(getHarnessProjectMock).not.toHaveBeenCalled();
  });

  it('F7-AC3: origin system-event SEM driveProjectId (Telegram/scheduler) nao entra no guard', () => {
    expect(shouldDiscardStaleDriveTurn({ sessionId: 's1', origin: 'system-event' })).toBe(false);
    expect(getHarnessProjectMock).not.toHaveBeenCalled();
  });

  it('origin user COM driveProjectId (nao acontece em producao): guard nao age', () => {
    expect(
      shouldDiscardStaleDriveTurn({
        sessionId: 's1',
        origin: 'user',
        driveProjectId: 'proj_a',
        drivePhase: 1,
      }),
    ).toBe(false);
    expect(getHarnessProjectMock).not.toHaveBeenCalled();
  });

  it('fail-open: projeto inexistente -> passa', () => {
    getHarnessProjectMock.mockReturnValue(null);
    expect(
      shouldDiscardStaleDriveTurn({
        sessionId: 's1',
        origin: 'system-event',
        driveProjectId: 'proj_x',
        drivePhase: 1,
      }),
    ).toBe(false);
  });

  it('fail-open: pipelineCurrentPhase null -> passa', () => {
    getHarnessProjectMock.mockReturnValue(project(null));
    expect(
      shouldDiscardStaleDriveTurn({
        sessionId: 's1',
        origin: 'system-event',
        driveProjectId: 'proj_a',
        drivePhase: 1,
      }),
    ).toBe(false);
  });

  it('fail-open: getHarnessProject LANCA -> passa (nunca bloqueia o chat)', () => {
    getHarnessProjectMock.mockImplementation(() => {
      throw new Error('db indisponivel');
    });
    expect(
      shouldDiscardStaleDriveTurn({
        sessionId: 's1',
        origin: 'system-event',
        driveProjectId: 'proj_a',
        drivePhase: 1,
      }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Integracao do dequeue (submitMessage -> processQueue real -> guard)
// ---------------------------------------------------------------------------

describe('processQueue + guard (integracao com a fila real)', () => {
  it('F7-AC1: turno de drive DEFASADO e descartado SEM executeQuery (resolver nunca roda)', async () => {
    getHarnessProjectMock.mockReturnValue(project(9));
    submitMessage(
      '[DRIVE DE PIPELINE] prompt defasado (fase 2)',
      { sessionId: 's1', origin: 'system-event', driveProjectId: 'proj_a', drivePhase: 2 },
      fakeGetWindow,
    );
    await waitQueueDrained();
    expect(mockResolve).not.toHaveBeenCalled();
  });

  it('F7-AC2/AC4: turno de drive FRESCO executa (resolver roda; campos novos ignorados pelo executor)', async () => {
    getHarnessProjectMock.mockReturnValue(project(9));
    submitMessage(
      '[DRIVE DE PIPELINE] prompt fresco (fase 9)',
      { sessionId: 's1', origin: 'system-event', driveProjectId: 'proj_a', drivePhase: 9 },
      fakeGetWindow,
    );
    await waitQueueDrained();
    expect(mockResolve).toHaveBeenCalledTimes(1);
  });

  it('F7-AC3: mensagem de usuario na fila nunca consulta o projeto e executa normal', async () => {
    submitMessage('oi, tudo bem?', { sessionId: 's1' }, fakeGetWindow);
    await waitQueueDrained();
    expect(getHarnessProjectMock).not.toHaveBeenCalled();
    expect(mockResolve).toHaveBeenCalledTimes(1);
  });

  it('F7-AC4: executeQuery chamado direto com os campos novos resolve sem efeito colateral', async () => {
    await expect(
      executeQuery(
        'turno qualquer',
        { sessionId: 's1', origin: 'system-event', driveProjectId: 'proj_a', drivePhase: 3 },
        fakeGetWindow,
      ),
    ).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// (W4-AC3 - SPEC drive-webhooks-od) Descarte do turno DEFASADO da fase ODS
// emitido pelo Design Lock. O lock humano (dev-v2 fase 5, Open Design Studio)
// tambem emite phase-changed { phase: 5, status: 'completed' }, que cai no
// evaluate e semearia um turno DEFASADO da fase ODS (drivePhase=5). Quando esse
// turno chega ao dequeue, a fase real do DB ja avancou (engine encadeou as fases
// auto pos-lock); o guard F7 o DESCARTA - ele NUNCA executa. Garantido por
// CONTRATO (drivePhase vs fase real), nao por timing.
// ---------------------------------------------------------------------------

describe('W4-AC3: descarte do turno defasado da fase ODS pos-lock (guard real)', () => {
  const ODS_PHASE = 5; // dev-v2 Open Design Studio (onde o lock acontece)
  const FIRST_ACTIONABLE_AFTER_LOCK = 8; // dev-v2 Database (1o ponto acionavel)

  it('turno da ODS (drivePhase=5) com a fase real ja em 8 (pos-lock) e DESCARTADO', () => {
    getHarnessProjectMock.mockReturnValue(project(FIRST_ACTIONABLE_AFTER_LOCK));
    const staleOdsTurn: QueryOptions = {
      sessionId: 's1',
      origin: 'system-event',
      driveProjectId: 'proj_a',
      drivePhase: ODS_PHASE,
    };
    expect(shouldDiscardStaleDriveTurn(staleOdsTurn)).toBe(true);
  });

  it('nenhum turno semeado durante o encadeamento auto do lock executa: 5/6/7 descartados, 8 passa', () => {
    getHarnessProjectMock.mockReturnValue(project(FIRST_ACTIONABLE_AFTER_LOCK));
    for (const stalePhase of [ODS_PHASE, 6, 7]) {
      expect(
        shouldDiscardStaleDriveTurn({
          sessionId: 's1',
          origin: 'system-event',
          driveProjectId: 'proj_a',
          drivePhase: stalePhase,
        }),
      ).toBe(true);
    }
    // O turno RETOMADO no ponto acionavel (fase 8) NAO e descartado.
    expect(
      shouldDiscardStaleDriveTurn({
        sessionId: 's1',
        origin: 'system-event',
        driveProjectId: 'proj_a',
        drivePhase: FIRST_ACTIONABLE_AFTER_LOCK,
      }),
    ).toBe(false);
  });

  it('integracao na fila: turno DEFASADO da ODS e descartado SEM executeQuery (resolver nunca roda)', async () => {
    getHarnessProjectMock.mockReturnValue(project(FIRST_ACTIONABLE_AFTER_LOCK));
    submitMessage(
      '[DRIVE DE PIPELINE] turno defasado da fase ODS (5), emitido no lock',
      { sessionId: 's1', origin: 'system-event', driveProjectId: 'proj_a', drivePhase: ODS_PHASE },
      fakeGetWindow,
    );
    await waitQueueDrained();
    expect(mockResolve).not.toHaveBeenCalled();
  });
});
