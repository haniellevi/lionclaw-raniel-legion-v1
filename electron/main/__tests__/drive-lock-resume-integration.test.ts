/**
 * drive-lock-resume-integration.test.ts
 *
 * SPEC drive-webhooks-od rev5, Sprint S2 - W4.3 (retomada pos-lock no PRIMEIRO
 * PONTO ACIONAVEL) + descarte do turno DEFASADO da fase ODS pelo guard F7.
 *
 * Cenario de integracao (W4-AC2/AC3):
 *   0. (C-03) Na entrada da fase OD (dev-v2 fase 5, Open Design Studio) o motorista
 *      NAO semeia turno algum: a fase do design e a FAIXA SILENCIOSA, 100% do dono
 *      na UI (ele escolhe provider/modelo, inicia a geracao e trava o layout). NAO
 *      cede o volante (handoffTemporary): o drive segue 'driving' e apenas dorme.
 *   1. O dono valida e TRAVA o Design Lock na UI. O engine encadeia as fases AUTO
 *      seguintes (6 Design Lock, 7 PRD Completo) SEM nenhum turno de drive.
 *   2. O drive (ainda driving) age no primeiro ponto ACIONAVEL pos-lock (fase 8,
 *      Database, conversacional) via o phase-changed EXISTENTE - zero mecanismo
 *      novo.
 *   3. EFEITO COLATERAL do lock: ele tambem emite phase-changed
 *      { phase: 5 (ODS), status: 'completed' }, que cai no evaluate e semearia um
 *      turno DEFASADO da fase do ODS. O guard F7 (drivePhase < fase real do DB)
 *      DESCARTA esse turno no dequeue: ele NUNCA executa. O teste garante o
 *      DESCARTE POR CONTRATO (identidade estruturada drivePhase vs fase real),
 *      nao por timing.
 *
 * Mock surface = pipeline-drive-coordinator.test.ts (db em RAM, chat-push,
 * activity-log, submitMessage, resolvePendingQuestion). O bus de eventos e as
 * tabelas de fases sao REAIS. O DESCARTE F7 do turno defasado da ODS e provado
 * por CONTRATO aqui (drivePhase que o coordinator semeou nas options vs fase real
 * do DB) e exercitado contra o guard REAL em drive-turn-dequeue-guard.test.ts
 * (W4-AC3, mesma SPEC), que ja importa shouldDiscardStaleDriveTurn com o
 * import-graph do orchestrator satisfeito. ABI-safe: nao toca SQLite/node-pty.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import type { DriveState } from '../../../src/types';

/**
 * (F7) Identidade ESTRUTURADA do turno de drive na fila - o subset de QueryOptions
 * que o guard de dequeue consome. Espelha os campos que o coordinator propaga em
 * runOrchestratorTurn (driveProjectId/drivePhase). Tipado localmente para nao
 * importar o orchestrator (cujo import-graph e pesado e ja coberto pelo guard
 * REAL no teste irmao).
 */
interface DriveTurnOptions {
  sessionId: string;
  origin?: string;
  driveProjectId?: string;
  drivePhase?: number;
  driveTurnId?: string;
}

// ---- Mock logger ----
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// ---- Mock electron ----
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
}));

// ---- Mock db: estado em RAM (espelha o merge real do DriveState) ----
interface FakeProject {
  id: string;
  name: string;
  pipelineType?: string;
  status: string;
  pipelineCurrentPhase?: number | null;
  pipelineStartPhase?: number | null;
  config: { drive?: DriveState };
}

const projects = new Map<string, FakeProject>();

function fakeSetDriveState(projectId: string, patch: Partial<DriveState>): DriveState {
  const project = projects.get(projectId);
  if (!project) throw new Error(`setDriveState: project not found: ${projectId}`);
  const existing = project.config.drive;
  const merged: DriveState = {
    driver: patch.driver ?? existing?.driver ?? 'orchestrator',
    status: patch.status ?? existing?.status ?? 'driving',
    handoff: patch.handoff ?? existing?.handoff ?? 'none',
    mode: patch.mode ?? existing?.mode ?? 'semi',
    sessionId: patch.sessionId !== undefined ? patch.sessionId : existing?.sessionId,
    requiresHumanPhases: patch.requiresHumanPhases ?? existing?.requiresHumanPhases ?? [],
  };
  project.config.drive = merged;
  return merged;
}

vi.mock('../db', () => ({
  getHarnessProject: vi.fn((id: string) => projects.get(id)),
  listHarnessProjects: vi.fn(() => [...projects.values()]),
  getDriveState: vi.fn((id: string) => projects.get(id)?.config.drive ?? null),
  setDriveState: vi.fn((id: string, patch: Partial<DriveState>) => fakeSetDriveState(id, patch)),
  getLatestUserTurnIndex: vi.fn(() => 0),
}));

// ---- Mock chat-push / activity-log / orchestrator / core ----
vi.mock('../chat-push', () => ({ pushAssistantMessage: vi.fn(() => 1) }));
vi.mock('../activity-log', () => ({ recordActivity: vi.fn() }));
vi.mock('../orchestrator', () => ({ submitMessage: vi.fn() }));
vi.mock('../pipeline-control-core', () => ({
  resolvePendingQuestion: vi.fn(() => 'O agente da fase perguntou algo.'),
  // (Parte D) O snapshot de ociosidade do tick le o gate de phase-changed daqui.
  getCachedPhaseChanged: vi.fn(() => null),
}));

// ---- Imports after mocks ----
import { submitMessage } from '../orchestrator';
import { pipelineEventBus } from '../pipeline-event-bus';
import { _resetDriveLockForTesting, activeDriveProjectId } from '../drive-lock';
import { PipelineDriveCoordinator } from '../pipeline-drive-coordinator';

const submitMock = submitMessage as Mock;

// dev-v2 phase map (renumeracao-safe; valores conferidos em src/types/pipeline):
// 5 = Open Design Studio (conversation; C-03: faixa silenciosa, zero turno, NAO requiresHuman) <- lock do dono
// 6 = Design Lock (auto) | 7 = PRD Completo (auto)
// 8 = Database (conversation) <- primeiro ponto ACIONAVEL pos-lock
const ODS_PHASE = 5;
const FIRST_ACTIONABLE_AFTER_LOCK = 8;

function seedDevV2(currentPhase: number): FakeProject {
  const p: FakeProject = {
    id: 'proj_v2',
    name: 'Multichat',
    pipelineType: 'development-v2',
    status: 'running',
    pipelineCurrentPhase: currentPhase,
    pipelineStartPhase: 1,
    config: {},
  };
  projects.set(p.id, p);
  return p;
}

/**
 * (F7) Contrato EXATO do guard de dequeue do orchestrator
 * (shouldDiscardStaleDriveTurn, testado de verdade no teste irmao): um turno de
 * drive e descartado SE for system-event com driveProjectId e drivePhase NUMERICO
 * MENOR que a fase real do DB. Aqui aplicamos o MESMO predicado a uma chamada de
 * submitMessage capturada, com a fase real lida do estado RAM - provando o
 * descarte do turno defasado da ODS por CONTRATO (nao por timing).
 */
function discardsByF7Contract(opts: DriveTurnOptions): boolean {
  if (opts.origin !== 'system-event' || !opts.driveProjectId) return false;
  if (typeof opts.drivePhase !== 'number') return false;
  const realPhase = projects.get(opts.driveProjectId)?.pipelineCurrentPhase;
  if (typeof realPhase !== 'number') return false; // fail-open
  return opts.drivePhase < realPhase;
}

/** Options (com identidade F7) da N-esima chamada de submitMessage. */
function optsOfCall(n: number): DriveTurnOptions {
  return submitMock.mock.calls[n]?.[1] as DriveTurnOptions;
}

describe('W4.3 - retomada pos-lock no primeiro ponto acionavel + descarte F7 do turno ODS', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    projects.clear();
    pipelineEventBus._resetForTesting();
    _resetDriveLockForTesting();
  });

  it('W4-AC2 (C-03): entrada na fase ODS NAO dispara turno (faixa silenciosa, sem ceder o volante)', () => {
    seedDevV2(ODS_PHASE);
    const coord = new PipelineDriveCoordinator(() => null);
    coord.start();

    const res = coord.startDrive('proj_v2', 'sess_1', 'full');
    expect(res.ok).toBe(true);

    // (C-03) ODS fica FORA do requiresHuman, mas a fase do design e a FAIXA
    // SILENCIOSA: o motorista NAO semeia turno (100% do dono na UI). NAO cede o
    // volante (handoff 'none'); o drive segue 'driving' e apenas dorme.
    const drive = projects.get('proj_v2')?.config.drive;
    expect(drive?.status).toBe('driving');
    expect(drive?.handoff).toBe('none');
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('W4-AC3: turno defasado da ODS ("completed" emitido no lock) e DESCARTADO pelo guard F7 apos o pipe avancar', () => {
    const project = seedDevV2(ODS_PHASE);
    const coord = new PipelineDriveCoordinator(() => null);
    coord.start();
    coord.startDrive('proj_v2', 'sess_1', 'full');

    // (C-03) A fase OD e faixa silenciosa: a entrada NAO semeia turno; drive dirige.
    expect(projects.get('proj_v2')?.config.drive?.status).toBe('driving');
    expect(submitMock).not.toHaveBeenCalled();

    // EFEITO COLATERAL do lock: phase-changed { phase: 5 (ODS),
    // status: 'completed' }. Se esse turno defasado fosse semeado e desenfileirado
    // com a fase real do DB ja avancada (lock encadeou 6/7 ate 8), o guard F7 o
    // DESCARTA por CONTRATO (drivePhase 5 < fase real 8) - defesa em profundidade.
    project.pipelineCurrentPhase = FIRST_ACTIONABLE_AFTER_LOCK; // fase real ja em 8
    const staleOdsTurn: DriveTurnOptions = {
      sessionId: 'sess_1',
      origin: 'system-event',
      driveProjectId: 'proj_v2',
      drivePhase: ODS_PHASE, // turno defasado: header da fase 5
    };
    expect(discardsByF7Contract(staleOdsTurn)).toBe(true);
  });

  it('W4-AC3: lock humano -> drive (ainda driving) age no primeiro ponto acionavel; o turno NAO e defasado (passa pelo F7)', () => {
    // (C-03) A fase OD nao semeia turno; mesmo assim usamos fake timers para flushar
    // qualquer setTimeout(0) sem disparar o tick, isolando o turno do ponto acionavel.
    vi.useFakeTimers();
    try {
      const project = seedDevV2(ODS_PHASE);
      const coord = new PipelineDriveCoordinator(() => null);
      coord.start();
      coord.startDrive('proj_v2', 'sess_1', 'full');

      // (C-03) A fase OD e faixa silenciosa: a entrada NAO semeia turno; drive dirige.
      expect(projects.get('proj_v2')?.config.drive?.status).toBe('driving');
      expect(submitMock).not.toHaveBeenCalled();
      // (Parte D) advanceTimersByTime(1) em vez de runAllTimers: flusha so o
      // setTimeout(0) do reacting SEM disparar o tick (e seu re-arme).
      vi.advanceTimersByTime(1);
      submitMock.mockClear();

      // O dono trava o Design Lock e o engine encadeia as fases auto pos-lock (6/7)
      // sem turno. O drive (ainda driving) age no primeiro phase-changed acionavel
      // pos-lock (fase 8, conversacional) - mecanismo EXISTENTE, zero codigo novo.
      // O ponto acionavel e resolvido pela fase FRESCA do DB.
      project.pipelineCurrentPhase = FIRST_ACTIONABLE_AFTER_LOCK;
      pipelineEventBus.emit('pipeline:phase-changed', {
        projectId: 'proj_v2',
        phase: FIRST_ACTIONABLE_AFTER_LOCK,
        status: 'started',
        awaitingUser: true,
      });
      // (Parte B / greeting-gate) Numa fase conversacional FRESCA o turno SO dispara
      // depois do stream done do greeting daquela fase (serializacao do BUG-1). O
      // greeting do primeiro ponto acionavel pos-lock fecha e libera o turno.
      pipelineEventBus.emit('pipeline:stream', {
        projectId: 'proj_v2',
        phase: FIRST_ACTIONABLE_AFTER_LOCK,
        type: 'done',
      });

      // Drive segue dirigindo (nunca cedeu, lock segue armado) e disparou o turno.
      const drive = projects.get('proj_v2')?.config.drive;
      expect(drive?.status).toBe('driving');
      expect(drive?.handoff).toBe('none');
      expect(activeDriveProjectId()).toBe('proj_v2');
      expect(submitMock).toHaveBeenCalledTimes(1);

      // O turno do ponto acionavel carrega drivePhase = fase fresca do DB (8), NAO
      // a ODS (5): por isso NAO e descartado pelo F7 (header bate com a fase real).
      const resumeOpts = optsOfCall(0);
      expect(resumeOpts.driveProjectId).toBe('proj_v2');
      expect(resumeOpts.drivePhase).toBe(FIRST_ACTIONABLE_AFTER_LOCK);
      expect(discardsByF7Contract(resumeOpts)).toBe(false); // turno valido, executa
    } finally {
      vi.useRealTimers();
    }
  });

  it('W4-AC3 (contrato F7): com a fase real ja em 8, QUALQUER turno com drivePhase < 8 e descartado', () => {
    // Espelha o branch de descarte: pipelineCurrentPhase reflete a fase real do
    // dequeue (8). Turnos defasados das fases 5/6/7 sao todos descartados; o da
    // fase 8 passa. Isso garante: nenhum turno semeado durante o encadeamento
    // auto do lock executa apos a retomada.
    seedDevV2(FIRST_ACTIONABLE_AFTER_LOCK);

    for (const stalePhase of [ODS_PHASE, 6, 7]) {
      expect(
        discardsByF7Contract({
          sessionId: 'sess_1',
          origin: 'system-event',
          driveProjectId: 'proj_v2',
          drivePhase: stalePhase,
        }),
      ).toBe(true);
    }

    expect(
      discardsByF7Contract({
        sessionId: 'sess_1',
        origin: 'system-event',
        driveProjectId: 'proj_v2',
        drivePhase: FIRST_ACTIONABLE_AFTER_LOCK,
      }),
    ).toBe(false);
  });
});
