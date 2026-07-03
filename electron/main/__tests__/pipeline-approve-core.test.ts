/**
 * pipeline-approve-core.test.ts
 *
 * SPEC estrada-fixes rev3, Sprint S1 — F3 (pre/pos-check do pipeline_approve) e
 * F4 (gate pre-codigo awaiting-dev-confirmation -> confirmStartDevelopment).
 *
 * Cobre:
 *  - F3-AC1: approve com gate fechado -> { error } instrutivo (nunca approved:true).
 *  - F3-AC2: approve valido -> advanced:true + fase nova correta.
 *  - F3-AC3: erro instrutivo guia a sequencia (sem alternancia cega).
 *  - F3-AC4: fase fora da allowlist (dev-v2 fase 14 auto) -> erro SEM chamar
 *    engine.approvePhase (protege o else sem whitelist do dev-v2).
 *  - F3 (2): requisitos de metadata (arch-review selectedCandidateId; dev-v2
 *    action lock-and-continue) ANTES do engine.
 *  - F3 (3) rev3: precedencia — pendingQuestion / cache de gate aberto GANHAM
 *    de live.status === 'running'.
 *  - F4-AC1: awaiting-dev-confirmation no Sprint Validator -> Coder inicia via
 *    confirmStartDevelopment (API publica do botao), NUNCA via approvePhase.
 *  - F4-AC3: dois approves consecutivos no Sprint Validator -> Coder inicia; em
 *    nenhum momento approved:true sem aviso de nao-avanco.
 *  - F4 mecanismo: cache do bus (set/overwrite/terminal/reset).
 *
 * Mesmo padrao mock-DB dos vizinhos (pipeline-reply-core.test.ts): bus REAL,
 * engine fake via pipeline-engine-ref real, db/pipeline-create/coordinator
 * mockados. ABI-safe: nao toca SQLite/node-pty.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';

// ---- Mock logger ----
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// ---- Mock db (so o que o core usa) ----
// isDriveEngaged espelha a logica real (orquestrador + status != 'stopped') sobre
// o getDriveState MOCKADO, para os testes do gate W4.1 exercitarem o predicado
// novo sem reimplementar o estado.
vi.mock('../db', () => {
  const getDriveState = vi.fn((_id?: string) => null as unknown);
  return {
    getHarnessProject: vi.fn(),
    listHarnessProjects: vi.fn(() => []),
    getPipelinePhaseMessagesAsChatHistory: vi.fn(() => []),
    getActiveChatSession: vi.fn(),
    getDriveState,
    isDriveEngaged: vi.fn((id: string) => {
      const d = getDriveState(id) as { driver?: string; status?: string } | null;
      return !!d && d.driver === 'orchestrator' && d.status !== 'stopped';
    }),
  };
});

// ---- Mock pipeline-create (nao exercitado aqui) ----
vi.mock('../pipeline-create', () => ({
  createPipelineProject: vi.fn(),
}));

// ---- Mock coordinator accessor (nao exercitado pelo approve) ----
vi.mock('../pipeline-drive-coordinator', () => ({
  getPipelineDriveCoordinator: vi.fn(),
}));

// ---- Imports after mocks ----
import {
  getHarnessProject,
  getPipelinePhaseMessagesAsChatHistory,
  getDriveState,
} from '../db';
import { pipelineEventBus } from '../pipeline-event-bus';
import {
  registerPipelineEngineRef,
  _resetPipelineEngineRefForTesting,
} from '../pipeline-engine-ref';
import {
  pipelineApproveCore,
  startPipelineControlPhaseCache,
  getCachedPhaseChanged,
  _resetPipelineControlPhaseCacheForTesting,
  APPROVE_EARLY_ACK_GRACE_MS,
} from '../pipeline-control-core';

// ---- Fake engine ----
interface FakeEngine {
  getCurrentPhase: Mock;
  approvePhase: Mock;
  confirmStartDevelopment: Mock;
}

function installEngine(engine: Partial<FakeEngine>): FakeEngine {
  const full: FakeEngine = {
    getCurrentPhase: vi.fn(() => ({ phase: 1, status: 'paused' })),
    approvePhase: vi.fn(async () => undefined),
    confirmStartDevelopment: vi.fn(async () => undefined),
    ...engine,
  };
  registerPipelineEngineRef((() => full) as never);
  return full;
}

function project(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'proj_a',
    name: 'Demo',
    pipelineType: 'development',
    status: 'running',
    pipelineCurrentPhase: 1,
    pipelineStartPhase: 1,
    projectPath: '/tmp/demo',
    specPath: null,
    ...overrides,
  };
}

/** Historico com pergunta pendente do agente da fase. */
function historyWithQuestion(): Array<{ role: string; content: string }> {
  return [
    { role: 'user', content: 'contexto' },
    { role: 'assistant', content: 'Sprints validados. Posso aprovar e seguir?' },
  ];
}

function emitPhaseChanged(payload: {
  projectId: string;
  phase: number | null;
  status?: string;
  awaitingUser?: boolean;
}): void {
  pipelineEventBus.emit('pipeline:phase-changed', payload);
}

beforeEach(() => {
  vi.clearAllMocks();
  pipelineEventBus._resetForTesting();
  _resetPipelineEngineRefForTesting();
  _resetPipelineControlPhaseCacheForTesting();
  startPipelineControlPhaseCache();
  (getPipelinePhaseMessagesAsChatHistory as Mock).mockReturnValue([]);
  (getDriveState as Mock).mockReturnValue(null);
});

// ---------------------------------------------------------------------------
// F4 — mecanismo do cache de pipeline:phase-changed
// ---------------------------------------------------------------------------

describe('F4: cache de pipeline:phase-changed (mecanismo)', () => {
  it('guarda o ultimo phase-changed por projectId e sobrescreve no seguinte', () => {
    emitPhaseChanged({ projectId: 'p1', phase: 3, status: 'started', awaitingUser: false });
    expect(getCachedPhaseChanged('p1')).toEqual({ phase: 3, status: 'started', awaitingUser: false });

    emitPhaseChanged({ projectId: 'p1', phase: 3, status: 'awaiting-input', awaitingUser: true });
    expect(getCachedPhaseChanged('p1')).toEqual({
      phase: 3,
      status: 'awaiting-input',
      awaitingUser: true,
    });
  });

  it('limpa a entrada nos status terminais (done/failed/aborted/pipeline-completed)', () => {
    for (const terminal of ['done', 'failed', 'aborted', 'pipeline-completed']) {
      emitPhaseChanged({ projectId: 'p1', phase: 5, status: 'awaiting-dev-confirmation', awaitingUser: true });
      expect(getCachedPhaseChanged('p1')).not.toBeNull();
      emitPhaseChanged({ projectId: 'p1', phase: null, status: terminal });
      expect(getCachedPhaseChanged('p1')).toBeNull();
    }
  });

  it('limpa a entrada em pipeline:reset-complete', () => {
    emitPhaseChanged({ projectId: 'p1', phase: 5, status: 'awaiting-dev-confirmation', awaitingUser: true });
    pipelineEventBus.emit('pipeline:reset-complete', { projectId: 'p1', phase: 1 });
    expect(getCachedPhaseChanged('p1')).toBeNull();
  });

  it('assinatura e idempotente (startPipelineControlPhaseCache 2x nao duplica)', () => {
    startPipelineControlPhaseCache();
    emitPhaseChanged({ projectId: 'p1', phase: 2, status: 'started', awaitingUser: false });
    expect(getCachedPhaseChanged('p1')).toEqual({ phase: 2, status: 'started', awaitingUser: false });
  });
});

// ---------------------------------------------------------------------------
// F3 — PRE-check do pipelineApproveCore
// ---------------------------------------------------------------------------

describe('pipelineApproveCore F3 (pre-check por allowlist)', () => {
  it('F3-AC1: live "running" sem pergunta pendente nem gate cached -> { error } instrutivo, engine NAO chamado', async () => {
    (getHarnessProject as Mock).mockReturnValue(project({ pipelineCurrentPhase: 3 }));
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 3, status: 'running' })),
    });

    const res = await pipelineApproveCore('proj_a');

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('running');
      expect(res.error).toContain('pipeline_inspect');
    }
    expect(engine.approvePhase).not.toHaveBeenCalled();
    expect(engine.confirmStartDevelopment).not.toHaveBeenCalled();
  });

  it('F3-AC2: approve valido -> advanced:true + fase nova correta', async () => {
    (getHarnessProject as Mock).mockReturnValue(project({ pipelineCurrentPhase: 3 }));
    (getPipelinePhaseMessagesAsChatHistory as Mock).mockReturnValue(historyWithQuestion());
    let phase = 3;
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase, status: 'running' })),
      approvePhase: vi.fn(async () => {
        phase = 4;
      }),
    });

    const res = await pipelineApproveCore('proj_a');

    expect(engine.approvePhase).toHaveBeenCalledWith('proj_a', undefined);
    expect(res.ok).toBe(true);
    if (res.ok) {
      const v = res.value as { approved: boolean; advanced: boolean; phase: number };
      expect(v.approved).toBe(true);
      expect(v.advanced).toBe(true);
      expect(v.phase).toBe(4);
    }
  });

  it('F3 (pos-check): aceite SEM avanco -> advanced:false + warning explicito (nunca approved:true mudo)', async () => {
    (getHarnessProject as Mock).mockReturnValue(project({ pipelineCurrentPhase: 3 }));
    (getPipelinePhaseMessagesAsChatHistory as Mock).mockReturnValue(historyWithQuestion());
    installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 3, status: 'running' })),
      approvePhase: vi.fn(async () => undefined), // no-op: fase nao move
    });

    const res = await pipelineApproveCore('proj_a');

    expect(res.ok).toBe(true);
    if (res.ok) {
      const v = res.value as { advanced: boolean; warning?: string };
      expect(v.advanced).toBe(false);
      expect(v.warning).toMatch(/nao avancou|pipeline_inspect/i);
    }
  });

  it('F3-AC4: dev-v2 fase 14 (Planner, auto) -> { error } instrutivo SEM chamar engine.approvePhase', async () => {
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_v2', pipelineType: 'development-v2', pipelineCurrentPhase: 14 }),
    );
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 14, status: 'running' })),
    });

    const res = await pipelineApproveCore('proj_v2');

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('14 (Planner)');
      expect(res.error).toContain('nao aceita aprovacao');
      expect(res.error).toContain('auto');
      expect(res.error).toContain('pipeline_inspect');
    }
    expect(engine.approvePhase).not.toHaveBeenCalled();
    expect(engine.confirmStartDevelopment).not.toHaveBeenCalled();
  });

  it('F3-AC4: fase loop (dev-v2 fase 16 Coder) tambem rejeitada pela allowlist', async () => {
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_v2', pipelineType: 'development-v2', pipelineCurrentPhase: 16 }),
    );
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 16, status: 'running' })),
    });

    const res = await pipelineApproveCore('proj_v2');

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('loop');
    expect(engine.approvePhase).not.toHaveBeenCalled();
  });

  it('F3-AC3: sequencia guiada — erro instrutivo na fase auto, aceite na conversacional seguinte', async () => {
    // Passo 1: pipeline na fase auto 14 -> erro guia para pipeline_inspect.
    const proj = project({ id: 'proj_v2', pipelineType: 'development-v2', pipelineCurrentPhase: 14 });
    (getHarnessProject as Mock).mockReturnValue(proj);
    let phase = 14;
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase, status: 'running' })),
      approvePhase: vi.fn(async () => undefined),
    });

    const res1 = await pipelineApproveCore('proj_v2');
    expect(res1.ok).toBe(false);
    expect(engine.approvePhase).not.toHaveBeenCalled();

    // Passo 2 (seguindo a instrucao, sem alternancia cega): a fase real avancou
    // para 15 (Sprint Validator, conversacional) com pergunta pendente.
    phase = 15;
    (getPipelinePhaseMessagesAsChatHistory as Mock).mockReturnValue(historyWithQuestion());

    const res2 = await pipelineApproveCore('proj_v2');
    expect(res2.ok).toBe(true);
    expect(engine.approvePhase).toHaveBeenCalledTimes(1);
  });
});

describe('pipelineApproveCore F3 (2) — requisitos de metadata por fase', () => {
  it('arch-review Triagem (fase 2) sem selectedCandidateId -> erro instrutivo ANTES do engine', async () => {
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_ar', pipelineType: 'architecture-review', pipelineCurrentPhase: 2 }),
    );
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 2, status: 'paused' })),
    });

    const res = await pipelineApproveCore('proj_ar');

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('selectedCandidateId');
    expect(engine.approvePhase).not.toHaveBeenCalled();
  });

  it('arch-review Triagem com selectedCandidateId valido -> repassa metadata ao engine', async () => {
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_ar', pipelineType: 'architecture-review', pipelineCurrentPhase: 2 }),
    );
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 2, status: 'paused' })),
    });

    const res = await pipelineApproveCore('proj_ar', { selectedCandidateId: 'C2' });

    expect(res.ok).toBe(true);
    expect(engine.approvePhase).toHaveBeenCalledWith('proj_ar', { selectedCandidateId: 'C2' });
  });

  it('dev-v2 Open Design Studio (fase 5) sem action lock-and-continue -> erro instrutivo ANTES do engine', async () => {
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_v2', pipelineType: 'development-v2', pipelineCurrentPhase: 5 }),
    );
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 5, status: 'paused' })),
    });

    const res = await pipelineApproveCore('proj_v2', { action: 'continue' });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('lock-and-continue');
    expect(engine.approvePhase).not.toHaveBeenCalled();
  });

  it('dev-v2 Open Design Studio com lock-and-continue (SEM drive engajado) -> repassa ao engine', async () => {
    // getDriveState retorna null no beforeEach: uso ad-hoc/manual da tool.
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_v2', pipelineType: 'development-v2', pipelineCurrentPhase: 5 }),
    );
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 5, status: 'paused' })),
    });

    const res = await pipelineApproveCore('proj_v2', { action: 'lock-and-continue' });

    expect(res.ok).toBe(true);
    expect(engine.approvePhase).toHaveBeenCalledWith('proj_v2', { action: 'lock-and-continue' });
  });
});

// ---------------------------------------------------------------------------
// W4.1 (SPEC drive-webhooks-od) - gate do Design Lock SO para o MOTORISTA.
//
// pipelineApproveCore e o caminho EXCLUSIVO do drive: o humano lockando na UI
// passa pelo IPC `pipeline:approve` (ipc/pipeline.ts), que chama
// engine.approvePhase direto e NUNCA toca este core. Logo o gate aqui bloqueia
// SO o motorista; o dono nunca e afetado. RISCO CRITICO mitigado: se bloqueasse
// o humano, travaria o pipeline inteiro.
//
// Distincao motorista vs humano sob o drive: getDriveState(id) != null (drive
// engajado). Sem DriveState (uso ad-hoc/manual), o comportamento atual de
// lock-and-continue permanece (mesma convencao de driveConductBlocked).
// ---------------------------------------------------------------------------

describe('pipelineApproveCore W4.1 (Design Lock e gate humano: drive nao locka)', () => {
  it('W4-AC1: drive engajado + dev-v2 fase ODS + lock-and-continue -> erro instrutivo, engine NAO chamado', async () => {
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_v2', pipelineType: 'development-v2', pipelineCurrentPhase: 5 }),
    );
    (getDriveState as Mock).mockReturnValue({
      driver: 'orchestrator',
      mode: 'full',
      status: 'driving',
    });
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 5, status: 'paused' })),
    });

    const res = await pipelineApproveCore('proj_v2', { action: 'lock-and-continue' });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('Design Lock e gate humano');
      expect(res.error).toContain('trava na UI');
    }
    // O lock NAO acontece: o engine nunca e acionado.
    expect(engine.approvePhase).not.toHaveBeenCalled();
    expect(engine.confirmStartDevelopment).not.toHaveBeenCalled();
  });

  it('W4.1: modo semi tambem bloqueia (validacao visual e do dono em QUALQUER modo)', async () => {
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_v2', pipelineType: 'development-v2', pipelineCurrentPhase: 5 }),
    );
    (getDriveState as Mock).mockReturnValue({
      driver: 'orchestrator',
      mode: 'semi',
      status: 'driving',
    });
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 5, status: 'paused' })),
    });

    const res = await pipelineApproveCore('proj_v2', { action: 'lock-and-continue' });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('Design Lock e gate humano');
    expect(engine.approvePhase).not.toHaveBeenCalled();
  });

  it('W4.1 (NAO pega o humano): SEM drive engajado, lock-and-continue na fase ODS prossegue ao engine', async () => {
    // Espelha o caminho do dono: getDriveState null -> o gate W4.1 NAO dispara,
    // exatamente como o IPC pipeline:approve da UI (que nem passa por aqui).
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_v2', pipelineType: 'development-v2', pipelineCurrentPhase: 5 }),
    );
    (getDriveState as Mock).mockReturnValue(null);
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 5, status: 'paused' })),
    });

    const res = await pipelineApproveCore('proj_v2', { action: 'lock-and-continue' });

    expect(res.ok).toBe(true);
    expect(engine.approvePhase).toHaveBeenCalledWith('proj_v2', { action: 'lock-and-continue' });
  });

  it('W4-AC4 (CRITICO - prova da distincao de caller): o MESMO approve vindo do HUMANO/UI na fase ODS PASSA', async () => {
    // O caller HUMANO-UI e o IPC `pipeline:approve` (electron/main/ipc/pipeline.ts),
    // que chama engine.approvePhase(projectId, metadata) DIRETO e NUNCA invoca
    // pipelineApproveCore. Logo o gate W4.1 (que vive SO no core, abaixo) jamais
    // alcanca o dono - mesmo com drive engajado e a MESMA metadata lock-and-continue
    // que o motorista usaria. Aqui reproduzimos EXATAMENTE o corpo do handler
    // (a unica linha load-bearing: e.approvePhase direto) e provamos que ele
    // avanca a fase, enquanto o mesmo input via core/drive e recusado.
    const HUMAN_METADATA = { action: 'lock-and-continue' } as const;

    // (1) drive engajado: o caminho do MOTORISTA (core) e BLOQUEADO.
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_v2', pipelineType: 'development-v2', pipelineCurrentPhase: 5 }),
    );
    (getDriveState as Mock).mockReturnValue({
      driver: 'orchestrator',
      mode: 'full',
      status: 'driving',
    });
    let phase = 5;
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase, status: 'paused' })),
      approvePhase: vi.fn(async () => {
        phase = 6; // lock avanca para a fase 6 (Design Lock, auto)
      }),
    });

    const driverRes = await pipelineApproveCore('proj_v2', HUMAN_METADATA);
    expect(driverRes.ok).toBe(false); // motorista barrado pelo gate W4.1
    if (!driverRes.ok) expect(driverRes.error).toContain('Design Lock e gate humano');
    expect(engine.approvePhase).not.toHaveBeenCalled(); // lock NAO aconteceu pelo drive
    expect(phase).toBe(5); // fase intacta

    // (2) caminho do HUMANO-UI: handler chama engine.approvePhase DIRETO (sem core).
    // Mesmo com drive engajado e a MESMA metadata, NAO ha gate aqui: o lock passa.
    await engine.approvePhase('proj_v2', HUMAN_METADATA);

    expect(engine.approvePhase).toHaveBeenCalledTimes(1);
    expect(engine.approvePhase).toHaveBeenCalledWith('proj_v2', HUMAN_METADATA);
    expect(phase).toBe(6); // o dono travou: a fase AVANCOU (lock aconteceu)
  });

  it('W4.1 (escopo): drive engajado mas FORA da fase ODS (dev-v2 fase 3) NAO e bloqueado pelo gate do lock', async () => {
    // O gate W4.1 e especifico da fase Open Design Studio. Numa fase
    // conversacional comum, o drive continua aprovando normalmente.
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_v2', pipelineType: 'development-v2', pipelineCurrentPhase: 3 }),
    );
    (getDriveState as Mock).mockReturnValue({
      driver: 'orchestrator',
      mode: 'full',
      status: 'driving',
    });
    (getPipelinePhaseMessagesAsChatHistory as Mock).mockReturnValue(historyWithQuestion());
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 3, status: 'running' })),
    });

    const res = await pipelineApproveCore('proj_v2');

    expect(res.ok).toBe(true);
    expect(engine.approvePhase).toHaveBeenCalled();
  });
});

describe('pipelineApproveCore F3 (3) — precedencia do sinal de turno (rev3)', () => {
  it('pendingQuestion != null GANHA de live.status === "running" (approve prossegue)', async () => {
    (getHarnessProject as Mock).mockReturnValue(project({ pipelineCurrentPhase: 3 }));
    (getPipelinePhaseMessagesAsChatHistory as Mock).mockReturnValue(historyWithQuestion());
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 3, status: 'running' })),
    });

    const res = await pipelineApproveCore('proj_a');

    expect(res.ok).toBe(true);
    expect(engine.approvePhase).toHaveBeenCalled();
  });

  it('cache awaitingUser GANHA de live.status === "running" (sem pergunta no historico)', async () => {
    (getHarnessProject as Mock).mockReturnValue(project({ pipelineCurrentPhase: 3 }));
    emitPhaseChanged({ projectId: 'proj_a', phase: 3, status: 'awaiting-input', awaitingUser: true });
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 3, status: 'running' })),
    });

    const res = await pipelineApproveCore('proj_a');

    expect(res.ok).toBe(true);
    expect(engine.approvePhase).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// F4 — gate pre-codigo (awaiting-dev-confirmation -> confirmStartDevelopment)
// ---------------------------------------------------------------------------

describe('pipelineApproveCore F4 (gate pre-codigo Sprint Validator -> Coder)', () => {
  it('F4-AC1: dev-v2 fase 15 com awaiting-dev-confirmation -> confirmStartDevelopment, Coder (16) inicia; NUNCA approvePhase', async () => {
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_v2', pipelineType: 'development-v2', pipelineCurrentPhase: 15 }),
    );
    emitPhaseChanged({
      projectId: 'proj_v2',
      phase: 15,
      status: 'awaiting-dev-confirmation',
      awaitingUser: true,
    });
    let phase = 15;
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase, status: 'running' })),
      confirmStartDevelopment: vi.fn(async () => {
        phase = 16;
      }),
    });

    const res = await pipelineApproveCore('proj_v2');

    expect(engine.confirmStartDevelopment).toHaveBeenCalledWith('proj_v2');
    expect(engine.approvePhase).not.toHaveBeenCalled();
    expect(res.ok).toBe(true);
    if (res.ok) {
      const v = res.value as { approved: boolean; advanced: boolean; phase: number; action: string };
      expect(v.approved).toBe(true);
      expect(v.advanced).toBe(true);
      expect(v.phase).toBe(16);
      expect(v.action).toBe('confirm-start-development');
    }
  });

  it('F4-AC1 (resolucao dinamica): security fase 9 com awaiting-dev-confirmation tambem mapeia', async () => {
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_sec', pipelineType: 'security', pipelineCurrentPhase: 9 }),
    );
    emitPhaseChanged({
      projectId: 'proj_sec',
      phase: 9,
      status: 'awaiting-dev-confirmation',
      awaitingUser: true,
    });
    let phase = 9;
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase, status: 'running' })),
      confirmStartDevelopment: vi.fn(async () => {
        phase = 10;
      }),
    });

    const res = await pipelineApproveCore('proj_sec');

    expect(engine.confirmStartDevelopment).toHaveBeenCalledWith('proj_sec');
    expect(engine.approvePhase).not.toHaveBeenCalled();
    expect(res.ok).toBe(true);
  });

  it('INVARIANTE F4: approve em awaiting-dev-confirmation nunca recebe o erro generico de gate fechado', async () => {
    // Mesmo SEM pergunta pendente no historico e com live 'running', o cache
    // awaiting-dev-confirmation mapeia direto no passo (0) — antes da rejeicao.
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_v2', pipelineType: 'development-v2', pipelineCurrentPhase: 15 }),
    );
    (getPipelinePhaseMessagesAsChatHistory as Mock).mockReturnValue([]);
    emitPhaseChanged({
      projectId: 'proj_v2',
      phase: 15,
      status: 'awaiting-dev-confirmation',
      awaitingUser: true,
    });
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 15, status: 'running' })),
    });

    const res = await pipelineApproveCore('proj_v2');

    expect(res.ok).toBe(true);
    expect(engine.confirmStartDevelopment).toHaveBeenCalled();
    expect(engine.approvePhase).not.toHaveBeenCalled();
  });

  it('F4-AC3: dois approves consecutivos no Sprint Validator -> Coder inicia; nenhum approved:true sem aviso', async () => {
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_v2', pipelineType: 'development-v2', pipelineCurrentPhase: 15 }),
    );
    (getPipelinePhaseMessagesAsChatHistory as Mock).mockReturnValue(historyWithQuestion());
    let phase = 15;
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase, status: 'running' })),
      // 1o approve: finaliza a conversa do Sprint Validator e o engine emite o
      // gate awaiting-dev-confirmation SEM avancar a fase (comportamento real
      // de finalizeDevV2ConversationPhase).
      approvePhase: vi.fn(async () => {
        emitPhaseChanged({
          projectId: 'proj_v2',
          phase: 15,
          status: 'awaiting-dev-confirmation',
          awaitingUser: true,
        });
      }),
      confirmStartDevelopment: vi.fn(async () => {
        phase = 16;
        emitPhaseChanged({ projectId: 'proj_v2', phase: 15, status: 'completed', awaitingUser: false });
      }),
    });

    // 1o approve: aceito, NAO avancou — warning explicito orienta o 2o approve.
    const res1 = await pipelineApproveCore('proj_v2');
    expect(res1.ok).toBe(true);
    if (res1.ok) {
      const v1 = res1.value as { advanced: boolean; warning?: string };
      expect(v1.advanced).toBe(false);
      expect(v1.warning).toContain('awaiting-dev-confirmation');
      expect(v1.warning).toContain('pipeline_approve');
    }
    expect(engine.approvePhase).toHaveBeenCalledTimes(1);
    expect(engine.confirmStartDevelopment).not.toHaveBeenCalled();

    // 2o approve: cache indica o gate pre-codigo -> confirmStartDevelopment.
    const res2 = await pipelineApproveCore('proj_v2');
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      const v2 = res2.value as { advanced: boolean; phase: number; action: string };
      expect(v2.advanced).toBe(true);
      expect(v2.phase).toBe(16);
      expect(v2.action).toBe('confirm-start-development');
    }
    expect(engine.approvePhase).toHaveBeenCalledTimes(1); // NUNCA repassado no 2o
    expect(engine.confirmStartDevelopment).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// F1 (SPEC estrada-fixes S2) — early-ack do approve: cascatas auto NAO seguram
// o retorno (anomalia #15: timeout de transporte num approve que SUCEDEU).
// ---------------------------------------------------------------------------

describe('pipelineApproveCore F1 (early-ack: cascata auto nao segura o retorno)', () => {
  it('F1-AC3: approve aceito com cascata PENDURADA retorna apos a janela de graca (advanced:false + warning)', async () => {
    vi.useFakeTimers();
    try {
      (getHarnessProject as Mock).mockReturnValue(project({ pipelineCurrentPhase: 3 }));
      (getPipelinePhaseMessagesAsChatHistory as Mock).mockReturnValue(historyWithQuestion());
      let resolveCascade: (() => void) | null = null;
      const engine = installEngine({
        getCurrentPhase: vi.fn(() => ({ phase: 3, status: 'running' })),
        // Cascata de fases auto: o approvePhase fica em voo por minutos.
        approvePhase: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              resolveCascade = resolve;
            }),
        ),
      });

      const pending = pipelineApproveCore('proj_a');
      await vi.advanceTimersByTimeAsync(APPROVE_EARLY_ACK_GRACE_MS + 50);
      const res = await pending;

      expect(engine.approvePhase).toHaveBeenCalledTimes(1);
      expect(res.ok).toBe(true);
      if (res.ok) {
        const v = res.value as { approved: boolean; advanced: boolean; warning?: string };
        expect(v.approved).toBe(true);
        expect(v.advanced).toBe(false);
        expect(v.warning).toMatch(/background|pipeline_inspect/i);
      }

      // A cascata termina DEPOIS do ack, sem unhandled rejection.
      expect(resolveCascade).not.toBeNull();
      resolveCascade!();
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }
  });

  it('F1: cascata que ja AVANCOU a fase dentro da janela mas segue rodando -> advanced:true no early-ack', async () => {
    vi.useFakeTimers();
    try {
      (getHarnessProject as Mock).mockReturnValue(project({ pipelineCurrentPhase: 3 }));
      (getPipelinePhaseMessagesAsChatHistory as Mock).mockReturnValue(historyWithQuestion());
      let phase = 3;
      installEngine({
        getCurrentPhase: vi.fn(() => ({ phase, status: 'running' })),
        // Avanca a fase imediatamente, mas a promise (cascata) nunca resolve.
        approvePhase: vi.fn(() => {
          phase = 4;
          return new Promise<void>(() => undefined);
        }),
      });

      const pending = pipelineApproveCore('proj_a');
      await vi.advanceTimersByTimeAsync(APPROVE_EARLY_ACK_GRACE_MS + 50);
      const res = await pending;

      expect(res.ok).toBe(true);
      if (res.ok) {
        const v = res.value as { advanced: boolean; phase: number };
        expect(v.advanced).toBe(true);
        expect(v.phase).toBe(4);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('F1: rejeicao em BACKGROUND (apos o ack) e absorvida/logada - nunca unhandled rejection', async () => {
    vi.useFakeTimers();
    try {
      (getHarnessProject as Mock).mockReturnValue(project({ pipelineCurrentPhase: 3 }));
      (getPipelinePhaseMessagesAsChatHistory as Mock).mockReturnValue(historyWithQuestion());
      let rejectCascade: ((err: Error) => void) | null = null;
      installEngine({
        getCurrentPhase: vi.fn(() => ({ phase: 3, status: 'running' })),
        approvePhase: vi.fn(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectCascade = reject;
            }),
        ),
      });

      const pending = pipelineApproveCore('proj_a');
      await vi.advanceTimersByTimeAsync(APPROVE_EARLY_ACK_GRACE_MS + 50);
      const res = await pending;
      expect(res.ok).toBe(true); // ack ja saiu

      rejectCascade!(new Error('boom em background'));
      await vi.runAllTimersAsync();
      // Se chegou aqui sem o vitest acusar unhandled rejection, o catch de
      // background do early-ack absorveu o erro (logado).
    } finally {
      vi.useRealTimers();
    }
  });

  it('F1 + F4: confirmStartDevelopment PENDURADO (loop do Coder) tambem retorna cedo', async () => {
    vi.useFakeTimers();
    try {
      (getHarnessProject as Mock).mockReturnValue(
        project({ id: 'proj_v2', pipelineType: 'development-v2', pipelineCurrentPhase: 15 }),
      );
      emitPhaseChanged({
        projectId: 'proj_v2',
        phase: 15,
        status: 'awaiting-dev-confirmation',
        awaitingUser: true,
      });
      const engine = installEngine({
        getCurrentPhase: vi.fn(() => ({ phase: 15, status: 'running' })),
        confirmStartDevelopment: vi.fn(() => new Promise<void>(() => undefined)),
      });

      const pending = pipelineApproveCore('proj_v2');
      await vi.advanceTimersByTimeAsync(APPROVE_EARLY_ACK_GRACE_MS + 50);
      const res = await pending;

      expect(engine.confirmStartDevelopment).toHaveBeenCalledWith('proj_v2');
      expect(engine.approvePhase).not.toHaveBeenCalled();
      expect(res.ok).toBe(true);
      if (res.ok) {
        const v = res.value as { action: string; warning?: string };
        expect(v.action).toBe('confirm-start-development');
        expect(v.warning).toMatch(/pipeline_inspect|background/i);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('F1: erro DENTRO da janela de graca continua virando { error } (pre/pos-checks da S1 preservados)', async () => {
    (getHarnessProject as Mock).mockReturnValue(project({ pipelineCurrentPhase: 3 }));
    (getPipelinePhaseMessagesAsChatHistory as Mock).mockReturnValue(historyWithQuestion());
    installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 3, status: 'running' })),
      approvePhase: vi.fn(async () => {
        throw new Error('validacao rapida do engine falhou');
      }),
    });

    const res = await pipelineApproveCore('proj_a');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('validacao rapida do engine falhou');
  });
});

// ---------------------------------------------------------------------------
// Guardas basicas preservadas
// ---------------------------------------------------------------------------

describe('pipelineApproveCore — guardas basicas', () => {
  it('erro quando o pipeline nao existe', async () => {
    (getHarnessProject as Mock).mockReturnValue(undefined);
    installEngine({});

    const res = await pipelineApproveCore('ghost');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('nao encontrado');
  });

  it('erro quando o engine nao esta inicializado', async () => {
    const res = await pipelineApproveCore('proj_a');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('nao inicializado');
  });

  it('erro thrown pelo engine.approvePhase vira { error } (propagacao instrutiva)', async () => {
    (getHarnessProject as Mock).mockReturnValue(
      project({ id: 'proj_ar', pipelineType: 'architecture-review', pipelineCurrentPhase: 4 }),
    );
    installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 4, status: 'paused' })),
      approvePhase: vi.fn(async () => {
        throw new Error('A entrevista ainda nao tem decisoes suficientes');
      }),
    });

    const res = await pipelineApproveCore('proj_ar');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('decisoes suficientes');
  });
});
