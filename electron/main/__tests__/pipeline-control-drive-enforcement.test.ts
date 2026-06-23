/**
 * Enforcement do STOP/Assumir nas tools de conducao (bug: "cliquei Parar/
 * Assumir e o orquestrador continuou dirigindo").
 *
 * driveConductBlocked (pipeline-control-core.ts) e chamado por pipelineReplyCore/
 * ApproveCore/AbortCore/PauseCore ANTES de despachar ao engine:
 *  - driver 'human' (Assumir)  -> bloqueia com instrucao de stand-down;
 *  - status 'stopped' (Parar)  -> bloqueia;
 *  - 'awaiting-human'          -> NAO bloqueia (escalacao do semi: o orquestrador
 *                                 age legitimamente apos o OK do humano no chat);
 *  - sem DriveState            -> NAO bloqueia (uso ad-hoc preservado).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const getDriveStateMock = vi.fn();

vi.mock('../db', () => ({
  getHarnessProject: vi.fn(),
  listHarnessProjects: vi.fn(() => []),
  getPipelinePhaseMessagesAsChatHistory: vi.fn(() => []),
  getActiveChatSession: vi.fn(() => null),
  getDriveState: (projectId: string) => getDriveStateMock(projectId),
  // isDriveEngaged espelha a logica real sobre o getDriveState MOCKADO.
  isDriveEngaged: (projectId: string) => {
    const d = getDriveStateMock(projectId) as { driver?: string; status?: string } | null;
    return !!d && d.driver === 'orchestrator' && d.status !== 'stopped';
  },
}));
vi.mock('../pipeline-create', () => ({ createPipelineProject: vi.fn() }));
vi.mock('../pipeline-engine-ref', () => ({ getPipelineEngineRef: vi.fn(() => null) }));
vi.mock('../pipeline-drive-coordinator', () => ({ getPipelineDriveCoordinator: vi.fn(() => null) }));
vi.mock('../pipeline-event-bus', () => ({ pipelineEventBus: { on: vi.fn(), emit: vi.fn() } }));
vi.mock('../pipeline-shared/ipc-emitter', () => ({ emitIPC: vi.fn() }));

import { driveConductBlocked } from '../pipeline-control-core';

function drive(partial: Record<string, unknown>) {
  return {
    driver: 'orchestrator',
    status: 'driving',
    mode: 'semi',
    handoff: 'none',
    sessionId: 's1',
    requiresHumanPhases: [],
    ...partial,
  };
}

describe('driveConductBlocked (enforcement Parar/Assumir)', () => {
  beforeEach(() => {
    getDriveStateMock.mockReset();
  });

  it('sem DriveState: nao bloqueia (uso ad-hoc preservado)', () => {
    getDriveStateMock.mockReturnValue(null);
    expect(driveConductBlocked('p1')).toBeNull();
  });

  it('driving (orquestrador no volante): nao bloqueia', () => {
    getDriveStateMock.mockReturnValue(drive({ status: 'driving' }));
    expect(driveConductBlocked('p1')).toBeNull();
  });

  it('awaiting-human (escalacao do semi): nao bloqueia', () => {
    getDriveStateMock.mockReturnValue(drive({ status: 'awaiting-human' }));
    expect(driveConductBlocked('p1')).toBeNull();
  });

  it('Parar (status stopped): bloqueia com instrucao de stand-down', () => {
    getDriveStateMock.mockReturnValue(drive({ status: 'stopped' }));
    const msg = driveConductBlocked('p1');
    expect(msg).toBeTruthy();
    expect(msg).toContain('PARADO');
    expect(msg).toContain('NAO re-engaje');
  });

  it('Assumir (driver human): bloqueia mesmo com status nao-stopped', () => {
    getDriveStateMock.mockReturnValue(drive({ driver: 'human', status: 'stopped', handoff: 'permanent' }));
    const msg = driveConductBlocked('p1');
    expect(msg).toBeTruthy();
    expect(msg).toContain('ASSUMIU');
  });
});

// (A4) O gate W3.2 (designPromptCore) e a tool design_prompt foram REMOVIDOS:
// o orquestrador nao tem mais a tool design_prompt, entao nao ha caixa-preta a
// testar aqui. O enforcement de Parar/Assumir (driveConductBlocked) acima segue
// intacto, cobrindo as tools de conducao que permanecem.
