/**
 * drive-greeting-gate.test.ts
 *
 * SPRINT-B (Parte B / BUG-1): serializa greeting -> reply no coordinator. Numa
 * fase conversacional FRESCA, o turno do orquestrador SO dispara depois do
 * `pipeline:stream {type:'done'}` do greeting daquela (projectId, phase).
 *
 * Mesmo padrao de mocks/bus do `pipeline-drive-coordinator.test.ts`: o `db` e um
 * estado em RAM, `chat-push`/`activity-log`/`orchestrator`/`pipeline-control-core`
 * mockados; o bus de eventos, o lock global e as tabelas de fases sao REAIS. Fake
 * timers do vitest cobrem o timeout do greeting-gate (B-AC3).
 *
 * Cobertura 1:1 dos ACs B-AC1..B-AC12 (13 its).
 *
 * ABI-safe: nao toca SQLite/node-pty.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import type { DriveState } from '../../../src/types';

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
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));

// ---- Mock db: estado em RAM (espelha as semanticas reais de merge) ----
interface FakeProject {
  id: string;
  name: string;
  pipelineType?: string;
  status: string;
  pipelineCurrentPhase?: number | null;
  pipelineStartPhase?: number | null;
  config: {
    drive?: DriveState;
    openDesign?: { conversationId?: string; initialPromptSentAt?: string };
  };
}

const projects = new Map<string, FakeProject>();

function fakeGetHarnessProject(id: string): FakeProject | undefined {
  return projects.get(id);
}
function fakeListHarnessProjects(): FakeProject[] {
  return [...projects.values()];
}
function fakeGetDriveState(projectId: string): DriveState | null {
  return projects.get(projectId)?.config.drive ?? null;
}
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
  getHarnessProject: vi.fn((id: string) => fakeGetHarnessProject(id)),
  listHarnessProjects: vi.fn(() => fakeListHarnessProjects()),
  getDriveState: vi.fn((id: string) => fakeGetDriveState(id)),
  setDriveState: vi.fn((id: string, patch: Partial<DriveState>) => fakeSetDriveState(id, patch)),
  getLatestUserTurnIndex: vi.fn(() => 0),
}));

// ---- Mock chat-push ----
vi.mock('../chat-push', () => ({
  pushAssistantMessage: vi.fn(() => 1),
  // (C-08) sinal terminal de pausa do chat lane (escalate/handoff/failed).
  pushDrivePaused: vi.fn(),
}));

// ---- Mock telegram-bridge (import DINAMICO em notifyTelegramHandoff) ----
vi.mock('../telegram-bridge', () => ({
  notifyDriveHandoff: vi.fn(async () => {}),
}));

// ---- Mock activity-log ----
vi.mock('../activity-log', () => ({
  recordActivity: vi.fn(),
}));

// ---- Mock orchestrator.submitMessage (o turno de drive) ----
vi.mock('../orchestrator', () => ({
  submitMessage: vi.fn(),
}));

// ---- Mock resolvePendingQuestion (do core; evita carregar a cadeia do engine) ----
vi.mock('../pipeline-control-core', () => ({
  resolvePendingQuestion: vi.fn(() => 'O agente da fase perguntou algo.'),
}));

// ---- Imports after mocks ----
import { pushAssistantMessage } from '../chat-push';
import { submitMessage } from '../orchestrator';
import { pipelineEventBus } from '../pipeline-event-bus';
import { _resetDriveLockForTesting } from '../drive-lock';
import {
  PipelineDriveCoordinator,
  GREETING_DONE_TIMEOUT_MS,
} from '../pipeline-drive-coordinator';
import {
  reportDriveTurnComplete,
  _resetDriveUsageSinkForTesting,
} from '../drive-usage-sink';

// ---- Helpers ----

function seedProject(over: Partial<FakeProject> = {}): FakeProject {
  const p: FakeProject = {
    id: over.id ?? 'proj_a',
    name: over.name ?? 'Demo',
    pipelineType: over.pipelineType ?? 'development',
    status: over.status ?? 'running',
    pipelineCurrentPhase: over.pipelineCurrentPhase ?? 1,
    pipelineStartPhase: over.pipelineStartPhase ?? 1,
    config: over.config ?? {},
  };
  projects.set(p.id, p);
  return p;
}

function makeCoordinator(): PipelineDriveCoordinator {
  const coord = new PipelineDriveCoordinator(() => null);
  coord.start();
  return coord;
}

const submitMock = submitMessage as Mock;
const pushMock = pushAssistantMessage as Mock;

/** Emite o phase-changed started de uma fase conversacional fresca. */
function emitStarted(projectId: string, phase: number): void {
  pipelineEventBus.emit('pipeline:phase-changed', {
    projectId,
    phase,
    status: 'started',
    awaitingUser: true,
  });
}

/** Emite o stream done do greeting daquela (projectId, phase). */
function emitGreetingDone(projectId: string, phase: number): void {
  pipelineEventBus.emit('pipeline:stream', { projectId, phase, type: 'done' });
}

describe('greeting-gate (SPRINT-B / BUG-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    projects.clear();
    pipelineEventBus._resetForTesting();
    _resetDriveLockForTesting();
    _resetDriveUsageSinkForTesting();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // B-AC1
  // -------------------------------------------------------------------------

  it('B-AC1: started/awaitingUser de fase conversacional -> fireOrchestratorTurn SO apos o stream done do greeting (ordem assertada, exatamente 1 turno)', () => {
    vi.useFakeTimers();
    // Pipe ja na fase 1 (Discovery, conversacional). startDrive dispara o evaluate
    // imediato; o greeting-gate ainda NAO esta armado (nenhum phase-changed started
    // chegou), entao esse 1o turno NAO e barrado. Para isolar o comportamento do
    // gate na ENTRADA fresca de fase, comecamos o pipe numa fase auto e a transicao
    // para a conversacional e que arma o gate.
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 2 }); // fase 2 = PRD Generator (auto)
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    submitMock.mockClear();

    // Transicao para a fase 3 (PRD Validator, conversacional) FRESCA: started chega
    // ANTES do greeting (mecanica do BUG-1).
    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 3;
    emitStarted('proj_a', 3);

    // Greeting-gate armado: NENHUM turno dispara antes do done.
    expect(submitMock).not.toHaveBeenCalled();

    // O greeting fecha (stream done da fase 3): SO AGORA o turno dispara.
    emitGreetingDone('proj_a', 3);

    // Exatamente 1 turno imediatamente apos o done.
    expect(submitMock).toHaveBeenCalledTimes(1);

    // (rev8 P2) Prova de "exatamente 1 turno" sob o CICLO DE VIDA real, nao so no
    // instante do done. O turno #1 disparado pelo done->evaluate (B-T2) chega ao
    // fim (turn-complete) e o pipe avanca de fase (phase-changed de avanco real).
    // Se o guard tivesse deixado um pendingFollowup residual de greeting-gate, o
    // releaseTurnGate do turn-complete (ou do phase-changed) o consumiria e
    // dispararia um 2o turno DUPLICADO. Aqui asseramos que NAO ha 2o turno.
    function latestTurnId(): string {
      const calls = submitMock.mock.calls;
      return (calls[calls.length - 1][1] as { driveTurnId?: string }).driveTurnId ?? '';
    }
    vi.advanceTimersByTime(1); // libera a trava reentrante do turno
    reportDriveTurnComplete('proj_a', latestTurnId());
    vi.advanceTimersByTime(1);
    // Avanco real de fase (phase-changed normal): outro caminho de releaseTurnGate.
    project.pipelineCurrentPhase = 4;
    pipelineEventBus.emit('pipeline:phase-changed', {
      projectId: 'proj_a',
      phase: 4,
      status: 'started',
      awaitingUser: false, // fase 4 = PRD Completo (auto): nao arma gate nem dispara
    });
    vi.advanceTimersByTime(1);
    // Continua exatamente 1 turno: nenhum residual de greeting-gate sobreviveu.
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // B-AC2
  // -------------------------------------------------------------------------

  it('B-AC2: done atrasado -> nenhum reply/turno corre antes do done (zero erro "no active threadId" simulado)', () => {
    vi.useFakeTimers();
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 2 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    submitMock.mockClear();

    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 3;
    emitStarted('proj_a', 3);

    // Varios wake-ups chegam com o greeting AINDA in-flight (done atrasado): nenhum
    // turno dispara. Se algum disparasse, o pipeline_reply leria threadId null e
    // estouraria "Cannot reply: no active threadId" (BUG-1). Aqui provamos a
    // serializacao: ZERO turnos enquanto o done nao chega.
    emitStarted('proj_a', 3);
    pipelineEventBus.emit('pipeline:phase-changed', {
      projectId: 'proj_a',
      phase: 3,
      status: 'running',
      awaitingUser: true,
    });
    expect(submitMock).not.toHaveBeenCalled();

    // O done finalmente chega (atrasado): libera 1 turno.
    emitGreetingDone('proj_a', 3);
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // B-AC3
  // -------------------------------------------------------------------------

  it('B-AC3: greeting que nunca fecha -> timeout ESCALA (pushAssistantMessage + drive awaiting-human) e NUNCA dispara turno', () => {
    vi.useFakeTimers();
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 2 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    submitMock.mockClear();
    pushMock.mockClear();

    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 3;
    emitStarted('proj_a', 3);
    // Greeting NUNCA fecha: estoura o timeout dedicado.
    vi.advanceTimersByTime(GREETING_DONE_TIMEOUT_MS + 1);

    // Escalou: postou mensagem acionavel no chat e drive em awaiting-human.
    expect(pushMock).toHaveBeenCalled();
    const msg = pushMock.mock.calls.at(-1)?.[1] as string;
    expect(msg).toContain('fase 3');
    expect(fakeGetDriveState('proj_a')?.status).toBe('awaiting-human');
    // NUNCA disparou turno (disparar com greeting in-flight recriaria o BUG-1).
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('B-AC3 (rev7 P2): timeout SEM drive engajado marca timedOut e mantem a entrada; engate tardio escala imediatamente e nunca dispara', () => {
    vi.useFakeTimers();
    // Pipe FRESCO numa fase conversacional, SEM drive (iniciado manual). O started
    // arma o gate (o arm NAO depende de drive engajado).
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 1 });
    const coord = makeCoordinator();
    emitStarted('proj_a', 1);

    // Timeout estoura SEM drive: nao da para escalar agora (escalate exige rt).
    // Marca timedOut e MANTEM a entrada (remover deixaria o engate tardio disparar).
    // ZERO turno, ZERO escalada neste instante.
    vi.advanceTimersByTime(GREETING_DONE_TIMEOUT_MS + 1);
    expect(submitMock).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();

    // Engate tardio: o humano inicia o drive no MESMO coordinator (o gate vive na
    // classe e sobreviveu). startDrive -> evaluateNow direto: o guard central ve a
    // entrada timedOut sem done e ESCALA imediato, NUNCA dispara turno.
    coord.startDrive('proj_a', 'sess_1', 'semi');
    expect(submitMock).not.toHaveBeenCalled();
    expect(fakeGetDriveState('proj_a')?.status).toBe('awaiting-human');
    const msg = pushMock.mock.calls.at(-1)?.[1] as string;
    expect(msg).toContain('fase 1');
  });

  // -------------------------------------------------------------------------
  // B-AC4
  // -------------------------------------------------------------------------

  it('B-AC4: fase auto/loop nao arma o gate e nao atrasa nada', () => {
    vi.useFakeTimers();
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 1 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    submitMock.mockClear();

    // Transicao para a fase 13 (Coder, loop). started SEM awaitingUser: nao
    // conversacional. NAO arma o gate; o guard de fase auto/loop ja retorna antes
    // do evaluate (fire+notify), entao nem turno nem represamento.
    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 13;
    pipelineEventBus.emit('pipeline:phase-changed', {
      projectId: 'proj_a',
      phase: 13,
      status: 'started',
      awaitingUser: false,
    });
    expect(submitMock).not.toHaveBeenCalled();

    // Um stream done da fase loop NAO arma nem desarma nada que atrase: sem turno.
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 13, type: 'done' });
    expect(submitMock).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // B-AC5
  // -------------------------------------------------------------------------

  it('B-AC5: re-entrada pos-greeting na mesma fase dispara normal (gate nao rearma apos done)', () => {
    vi.useFakeTimers();
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 2 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    submitMock.mockClear();

    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 3;
    // 1a entrada na fase 3: arma, done libera 1 turno.
    emitStarted('proj_a', 3);
    expect(submitMock).not.toHaveBeenCalled();
    emitGreetingDone('proj_a', 3);
    expect(submitMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1); // libera a trava reentrante do turno

    // DRENA os turnos em voo (sinal runtime-agnostico de fim): cada complete pode
    // disparar um follow-up coalescido residual (gate one-in-flight). Completamos o
    // turno corrente ate estabilizar, deixando o gate one-in-flight ABERTO para a
    // re-entrada chegar ao fire sem coalescer.
    function latestTurnId(): string {
      const calls = submitMock.mock.calls;
      return (calls[calls.length - 1][1] as { driveTurnId?: string }).driveTurnId ?? '';
    }
    let prevCount = -1;
    while (submitMock.mock.calls.length !== prevCount) {
      prevCount = submitMock.mock.calls.length;
      reportDriveTurnComplete('proj_a', latestTurnId());
      vi.advanceTimersByTime(1);
    }
    submitMock.mockClear();

    // Re-entrada (nova pergunta no MESMO turno da fase): outro stream done na fase 3.
    // Pos-done o gate NAO rearma (greetingDoneSeen), entao o turno dispara NORMAL,
    // sem represamento. Se a ordem disarm->evaluate estivesse invertida, isto
    // serializaria eternamente (B4).
    emitGreetingDone('proj_a', 3);
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // B-AC6
  // -------------------------------------------------------------------------

  it('B-AC6: fluxo humano (pipeline:send, sem drive) intocado pelo gate', () => {
    vi.useFakeTimers();
    // Projeto SEM drive: o coordinator so reage ao drive ativo (liveStateOf null).
    seedProject({ id: 'proj_humano', pipelineType: 'development', pipelineCurrentPhase: 1 });
    makeCoordinator();

    // started + done de uma fase conversacional sem drive: arma o gate (o arm
    // independe de drive), mas NUNCA dispara turno (nao ha drive). Nenhuma mensagem
    // de escalada e postada; o humano dirige a fase pela UI sem interferencia.
    emitStarted('proj_humano', 1);
    emitGreetingDone('proj_humano', 1);
    expect(submitMock).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();

    // Mesmo um timeout do gate sem drive nao escala (escalate exige rt): no-op.
    emitStarted('proj_humano', 3);
    vi.advanceTimersByTime(GREETING_DONE_TIMEOUT_MS + 1);
    expect(pushMock).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // B-AC7
  // -------------------------------------------------------------------------

  it('B-AC7: resumeDrive numa fase conversacional fresca tambem serializa (evaluateNow :760 bloqueado ate o done)', () => {
    vi.useFakeTimers();
    // Drive persistido em awaiting-human numa fase conversacional fresca.
    seedProject({
      pipelineType: 'development',
      pipelineCurrentPhase: 3,
      config: {
        drive: {
          driver: 'orchestrator',
          status: 'awaiting-human',
          handoff: 'none',
          mode: 'semi',
          sessionId: 'sess_1',
          requiresHumanPhases: [],
        },
      },
    });
    const coord = makeCoordinator();

    // O started fresco da fase 3 arma o gate ANTES do resume.
    emitStarted('proj_a', 3);
    submitMock.mockClear();

    // resumeDrive -> evaluateNow: o guard central VE o greeting pendente e represa.
    const res = coord.resumeDrive('proj_a');
    expect(res.ok).toBe(true);
    expect(submitMock).not.toHaveBeenCalled();

    // O done libera o turno serializado.
    emitGreetingDone('proj_a', 3);
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // B-AC8
  // -------------------------------------------------------------------------

  it('B-AC8: follow-up coalescido (releaseTurnGate :1130) respeita o greeting-gate', () => {
    vi.useFakeTimers();
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 1 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi'); // 1o turno (gate one-in-flight fechado)
    vi.advanceTimersByTime(1);
    expect(submitMock).toHaveBeenCalledTimes(1);

    // Transicao para a fase 3 (conversacional, fresca): started arma o greeting-gate.
    // Como o turno inicial ainda esta em voo (one-in-flight), o evaluate do
    // phase-changed coalesce um follow-up; e o greeting-gate tambem represa.
    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 3;
    emitStarted('proj_a', 3);
    expect(submitMock).toHaveBeenCalledTimes(1);

    // O turno inicial encerra: releaseTurnGate dispara o follow-up coalescido
    // (evaluateNow). Mas o greeting-gate AINDA esta armado (sem done): o guard
    // central represa de novo. ZERO novo turno.
    vi.advanceTimersByTime(1);
    pipelineEventBus.emit('pipeline:phase-changed', {
      projectId: 'proj_a',
      phase: 3,
      status: 'running',
      awaitingUser: true,
    });
    expect(submitMock).toHaveBeenCalledTimes(1);

    // So o done do greeting da fase 3 libera o proximo turno.
    emitGreetingDone('proj_a', 3);
    expect(submitMock).toHaveBeenCalledTimes(2);
  });

  // -------------------------------------------------------------------------
  // B-AC9
  // -------------------------------------------------------------------------

  it('B-AC9: containment dos 5 caminhos (startDrive/resumeDrive/onStream/releaseTurnGate/onPhaseChanged) - NENHUM dispara fireOrchestratorTurn com o gate armado', () => {
    vi.useFakeTimers();
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    const coord = makeCoordinator();

    // Arma o gate na fase 3 (conversacional fresca) ANTES de exercitar os caminhos.
    emitStarted('proj_a', 3);
    submitMock.mockClear();

    // (1) startDrive -> evaluateNow: com o gate armado, NAO dispara.
    coord.startDrive('proj_a', 'sess_1', 'semi');
    expect(submitMock).not.toHaveBeenCalled();

    // (5) onPhaseChanged (releaseTurnGate :926 + evaluate :990) na fase 3: NAO dispara.
    pipelineEventBus.emit('pipeline:phase-changed', {
      projectId: 'proj_a',
      phase: 3,
      status: 'running',
      awaitingUser: true,
    });
    expect(submitMock).not.toHaveBeenCalled();

    // (2) resumeDrive -> evaluateNow: precisa de awaiting-human; coloca o drive la
    // e retoma. O guard central represa.
    fakeSetDriveState('proj_a', { status: 'awaiting-human' });
    coord.resumeDrive('proj_a');
    expect(submitMock).not.toHaveBeenCalled();
    // resumeDrive reabilitou o drive ('driving'); os caminhos seguintes exigem
    // liveStateOf != null.
    expect(fakeGetDriveState('proj_a')?.status).toBe('driving');

    // (4) releaseTurnGate/follow-up coalescido EXERCITADO DE FATO (nao reafirmacao
    // vacua de B-AC8). Para ter um turno EM VOO com o gate da fase 3 armado, o turno
    // precisa disparar numa fase SEM gate: empurramos o pipe para a fase auto 2 e
    // disparamos o turno por um phase-changed {awaitingUser:true} (API publica via
    // bus, mesmo padrao do pipeline-drive-coordinator.test.ts). Com o turno ainda em
    // voo, um 2o evento coalesce um pendingFollowup. Voltamos a fase 3 (cujo gate
    // segue armado desde o started do topo: nunca viu seu done) e concluimos o turno:
    // o releaseTurnGate (:1130) dispara o follow-up coalescido -> evaluateNow ->
    // evaluate, mas o guard central VE o greeting da fase 3 pendente e represa. ZERO
    // novo turno. Sem o gate, esse caminho dispararia o follow-up.
    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 2; // fase auto: sem greeting-gate
    pipelineEventBus.emit('pipeline:phase-changed', {
      projectId: 'proj_a',
      phase: 2,
      status: 'running',
      awaitingUser: true,
    });
    expect(submitMock).toHaveBeenCalledTimes(1); // turno em voo na fase 2
    const inflightTurnId =
      (submitMock.mock.calls.at(-1)?.[1] as { driveTurnId?: string }).driveTurnId ?? '';
    // 2o evento com o turno AINDA em voo: coalesce um pendingFollowup (one-in-flight).
    pipelineEventBus.emit('pipeline:phase-changed', {
      projectId: 'proj_a',
      phase: 2,
      status: 'running',
      awaitingUser: true,
    });
    expect(submitMock).toHaveBeenCalledTimes(1);
    submitMock.mockClear();
    // Volta para a fase 3 (gate ainda armado). Conclui o turno em voo: o
    // releaseTurnGate dispara o follow-up coalescido, mas o guard central represa
    // (greeting da fase 3 pendente, leitura DB-first mira a fase 3). ZERO novo turno.
    project.pipelineCurrentPhase = 3;
    reportDriveTurnComplete('proj_a', inflightTurnId);
    vi.advanceTimersByTime(1);
    expect(submitMock).not.toHaveBeenCalled();

    // (3) onStream done de OUTRA fase (auto, fase 2) NAO desarma a fase 3 nem
    // dispara turno conversacional.
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 2, type: 'done' });
    expect(submitMock).not.toHaveBeenCalled();

    // So o done da fase 3 (o caminho onStream legitimo) libera.
    emitGreetingDone('proj_a', 3);
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // B-AC10
  // -------------------------------------------------------------------------

  it('B-AC10: fase OD (open-design-studio) NAO arma o greeting-gate; faixa silenciosa nao trava nem escala (C-03)', () => {
    vi.useFakeTimers();
    // dev-v2 fase 5 = Open Design Studio (conversacional, MAS pula o greeting no
    // lifecycle). O gate NAO arma; e (C-03) a fase do design e a faixa silenciosa:
    // o motorista NAO semeia turno algum na entrada.
    seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 5 });
    const coord = makeCoordinator();
    const res = coord.startDrive('proj_a', 'sess_1', 'semi');
    expect(res.ok).toBe(true);

    // (C-03) Zero turno na fase OD (faixa silenciosa).
    expect(submitMock).not.toHaveBeenCalled();

    // Mesmo deixando o tempo do timeout passar, NENHUM escalonamento (o gate nunca
    // armou para a OD): zero push de escalada, drive segue driving.
    pushMock.mockClear();
    vi.advanceTimersByTime(GREETING_DONE_TIMEOUT_MS + 1);
    expect(pushMock).not.toHaveBeenCalled();
    expect(fakeGetDriveState('proj_a')?.status).toBe('driving');
  });

  it('B-AC10b: phase-changed started da fase OD (caminho do armGreetingGate) NAO arma o gate (mutante !isOpenDesignStudioPhase morre)', () => {
    vi.useFakeTimers();
    // O B-AC10 acima cobre o caminho startDrive/evaluateNow (que nem passa pelo
    // armGreetingGate). Mas o UNICO ponto que chega em armGreetingGate e o
    // onPhaseChanged com status 'started' (coordinator :1102-1110). Em producao a
    // fase 5 do dev-v2 (open-design-studio, conversation) EMITE phase-changed
    // {started, awaitingUser:true} no advanceToNextPhase, e a linha
    // `!this.isOpenDesignStudioPhase(...)` (:1107) e a UNICA protecao que impede o
    // gate de armar e, sem o done que o lifecycle pula, escalar a cada timeout.
    // Este teste exercita ESSE caminho: emite o started da fase OD sob drive e
    // assere que o gate NAO armou. Removendo a condicao :1107 (mutante), o gate
    // arma, o timeout estoura (a OD nunca emite done de greeting) e com drive
    // engajado ESCALA -> pushAssistantMessage + drive awaiting-human, e o teste cai.
    //
    // (C-03) A fase OD e a faixa silenciosa: o onPhaseChanged retorna cedo nela
    // (sem semear turno), mantendo a assercao focada no arm/escalada do gate.
    seedProject({
      pipelineType: 'development-v2',
      pipelineCurrentPhase: 4, // Design Plan (auto): engata o drive sem mexer na OD
      config: { openDesign: { conversationId: 'conv_od_1' } },
    });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    submitMock.mockClear();
    pushMock.mockClear();

    // Transicao para a fase 5 (OD) com o started que, em producao, sai do lifecycle.
    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 5;
    pipelineEventBus.emit('pipeline:phase-changed', {
      projectId: 'proj_a',
      phase: 5,
      status: 'started',
      awaitingUser: true,
    });

    // (C-12 sidecar) Ao ENTRAR na faixa de design, o transition handler avisa UMA
    // vez ("agora e a parte do design...") - esse e o UNICO pushAssistantMessage
    // esperado aqui, e NAO uma escalada (o drive segue driving). Capturamos esse
    // aviso e limpamos o mock antes de checar que o timeout NAO escala.
    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(pushMock.mock.calls[0][1]).toContain('design');
    pushMock.mockClear();

    // Gate NAO armou para a OD: deixar o tempo do timeout passar NAO escala nem
    // pausa o drive. Com a linha :1107 removida (mutante), o gate armaria e este
    // bloco falharia (push de escalada + drive awaiting-human).
    vi.advanceTimersByTime(GREETING_DONE_TIMEOUT_MS + 1);
    expect(pushMock).not.toHaveBeenCalled();
    expect(fakeGetDriveState('proj_a')?.status).toBe('driving');
  });

  // -------------------------------------------------------------------------
  // C-05 (FIX CENTRAL / BUG-09): a fase 12 do dev-v2 (Spec, loop builder<->validator)
  // e conversacional para isConversationPhase mas roda como AUTO durante o loop. O
  // greeting do builder/validator NUNCA emite o stream 'done' no formato esperado,
  // entao - se o gate armasse na ENTRADA - o timeout (180s) escalaria o drive a toa
  // (a cadeia inteira do "drive parado", secao 2 da SPEC). Estes testes provam que o
  // gate NAO arma na fase 12 enquanto o status e de loop. Resolvido por agentId
  // 'pipe2-spec-builder' (isDevV2SpecLoopActive), renumeracao-safe, NUNCA o numero 12.
  // -------------------------------------------------------------------------

  it('C-05: started (awaitingUser:false) da fase 12 dev-v2 (loop) NAO arma o gate -> timeout NAO escala (mutante !isDevV2SpecLoopActive morre)', () => {
    vi.useFakeTimers();
    // Em producao o lifecycle emite o `started` da fase 12 com awaitingUser:false (a
    // fase 12 esta no set AUTO; o predicado PURO !auto&&!loop da false). Engatamos na
    // fase 7 (PRD Completo, auto) e transitamos para a 12 com o started do lifecycle.
    seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 7 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    submitMock.mockClear();
    pushMock.mockClear();

    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 12;
    pipelineEventBus.emit('pipeline:phase-changed', {
      projectId: 'proj_a',
      phase: 12,
      status: 'started',
      awaitingUser: false,
    });

    // Gate NAO armou para a fase 12 em loop: deixar o timeout passar NAO escala nem
    // pausa o drive. Removendo o guard !isDevV2SpecLoopActive (mutante), o gate
    // armaria, o timeout estouraria (o loop nunca emite o done de greeting) e com
    // drive engajado ESCALARIA -> pushAssistantMessage + drive awaiting-human.
    vi.advanceTimersByTime(GREETING_DONE_TIMEOUT_MS + 1);
    expect(pushMock).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
    expect(fakeGetDriveState('proj_a')?.status).toBe('driving');
  });

  it('C-05: started com awaitingUser:true na fase 12 dev-v2 (loop) tambem NAO arma o gate (robusto ao flag do payload)', () => {
    vi.useFakeTimers();
    // Cinto-e-suspensorio: mesmo que o started chegue com awaitingUser:true, o filtro
    // por STATUS (loop != awaiting-spec-review) impede o arm. O gate so se interessa
    // pela fase 12 quando o gate de review abre.
    seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 7 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    submitMock.mockClear();
    pushMock.mockClear();

    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 12;
    pipelineEventBus.emit('pipeline:phase-changed', {
      projectId: 'proj_a',
      phase: 12,
      status: 'started',
      awaitingUser: true,
    });

    vi.advanceTimersByTime(GREETING_DONE_TIMEOUT_MS + 1);
    expect(pushMock).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
    expect(fakeGetDriveState('proj_a')?.status).toBe('driving');
  });

  // -------------------------------------------------------------------------
  // B-AC11
  // -------------------------------------------------------------------------

  it('B-AC11 (P1-1): emitir started e SO DEPOIS chamar startDrive (engate tardio) -> turno SO apos o done (zero fireOrchestratorTurn antes)', () => {
    vi.useFakeTimers();
    // Pipe FRESCO numa fase conversacional; o started chega SEM drive engajado
    // (morre no liveStateOf), mas o gate JA ARMA (vive na classe, independe de rt).
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 1 });
    const coord = makeCoordinator();
    emitStarted('proj_a', 1);

    // Engate tardio: startDrive chama evaluateNow direto. O guard central ve o
    // greeting pendente (armado pelo started anterior) e represa: ZERO turno.
    coord.startDrive('proj_a', 'sess_1', 'semi');
    expect(submitMock).not.toHaveBeenCalled();

    // So o done do greeting libera o turno.
    emitGreetingDone('proj_a', 1);
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // B-AC12
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // B-AC13 (finding rev8 P1): RESET / avanco-e-volta REARMA o gate.
  // -------------------------------------------------------------------------

  it('B-AC13 (rev8 P1): re-entrada FRESCA da mesma fase via novo started (reset/avanco-e-volta) REARMA o gate -> turno espera o NOVO done', () => {
    vi.useFakeTimers();
    // Mecanica da regressao reportada: apos um reset do pipeline (reset.ts:141 limpa
    // codexSessions), a fase conversacional e RE-rodada com uma CodexSession FRESCA
    // de threadId null e o engine RE-emite phase-changed {started}. Se o gate NAO
    // rearmasse (greetingDoneSeen residual da 1a ocupacao), o turno dispararia com o
    // greeting in-flight e o reply leria threadId null = BUG-1 de volta. O `started`
    // novo deve LIMPAR o done-visto e rearmar.
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 2 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    submitMock.mockClear();

    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 3;

    // 1a ocupacao da fase 3: arma, done libera 1 turno (greetingDoneSeen marca a chave).
    emitStarted('proj_a', 3);
    expect(submitMock).not.toHaveBeenCalled();
    emitGreetingDone('proj_a', 3);
    expect(submitMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);

    // Drena os turnos em voo deixando o gate one-in-flight ABERTO (mesmo padrao do B-AC5).
    function latestTurnId(): string {
      const calls = submitMock.mock.calls;
      return (calls[calls.length - 1][1] as { driveTurnId?: string }).driveTurnId ?? '';
    }
    let prevCount = -1;
    while (submitMock.mock.calls.length !== prevCount) {
      prevCount = submitMock.mock.calls.length;
      reportDriveTurnComplete('proj_a', latestTurnId());
      vi.advanceTimersByTime(1);
    }
    submitMock.mockClear();

    // RESET / avanco-e-volta: um NOVO phase-changed {started} da fase 3 (a fase foi
    // deixada e reocupada FRESCA). Diferente do B-AC5 (que re-dispara so com stream
    // done na mesma ocupacao), aqui chega um `started` novo -> o gate REARMA: NENHUM
    // turno dispara antes do NOVO done.
    emitStarted('proj_a', 3);
    expect(submitMock).not.toHaveBeenCalled();

    // So o NOVO done do greeting (CodexSession recriada, threadId ja setado) libera
    // o turno serializado da 2a ocupacao.
    emitGreetingDone('proj_a', 3);
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('B-AC13b (rev8 P1): novo started rearma LIMPO mesmo com entrada timedOut residual da ocupacao anterior (timer velho cancelado, espera o novo done)', () => {
    vi.useFakeTimers();
    // Borda do fix: a 1a ocupacao da fase TIMEDOUT SEM drive (a entrada vira timedOut
    // e e MANTIDA, rev7 P2; SEM drive nao escala na hora). Um reset re-roda a fase: o
    // novo started deve cancelar o timer velho e rearmar LIMPO, e o gate volta a
    // esperar o novo done (nao fica preso na entrada timedOut). Sem drive em todo o
    // teste para isolar o rearm puro do mapa, sem o ramo de escalada do guard.
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    makeCoordinator();

    // 1a ocupacao SEM drive: started arma; greeting nunca fecha -> timeout marca
    // timedOut e MANTEM a entrada (sem drive nao escala).
    emitStarted('proj_a', 3);
    vi.advanceTimersByTime(GREETING_DONE_TIMEOUT_MS + 1);
    expect(pushMock).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();

    // RESET re-roda a fase 3: novo started -> rearma LIMPO (entrada timedOut residual
    // sobrescrita, timer velho cancelado). O done-visto tambem nao existia, mas o
    // ponto aqui e o timedOut nao cegar o rearm.
    emitStarted('proj_a', 3);
    // Avanca um tempo curto: NAO estoura o NOVO timer (prova que rearmou com timer
    // fresco, nao herdou o estouro antigo).
    vi.advanceTimersByTime(1);
    expect(pushMock).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();

    // O novo done desarma a entrada rearmada (greeting que fechou). Sem drive nao ha
    // turno, mas o gate ficou consistente (entrada removida, done-visto marcado).
    emitGreetingDone('proj_a', 3);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('B-AC12 (P1-2): com pendingFollowup represado, started de fase conversacional fresca -> releaseTurnGate NAO dispara turno ate o done (zero fireOrchestratorTurn)', () => {
    vi.useFakeTimers();
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 1 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi'); // 1o turno em voo (gate one-in-flight fechado)
    vi.advanceTimersByTime(1);
    expect(submitMock).toHaveBeenCalledTimes(1);

    // Um evento chega com o turno inicial AINDA em voo: coalesce um pendingFollowup.
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 1, type: 'done' });
    // O pendingFollowup esta represado; nenhum turno novo ainda.
    expect(submitMock).toHaveBeenCalledTimes(1);
    submitMock.mockClear();

    // Agora chega o started de uma fase conversacional FRESCA (fase 3). O arm e a
    // PRIMEIRA coisa do onPhaseChanged; o releaseTurnGate (:926) deste mesmo evento
    // tenta disparar o pendingFollowup represado, mas o greeting-gate (ja armado)
    // represa de novo no guard central: ZERO turno antes do done. Se o arm viesse
    // DEPOIS do releaseTurnGate, este caminho furaria.
    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 3;
    emitStarted('proj_a', 3);
    expect(submitMock).not.toHaveBeenCalled();

    // O done do greeting da fase 3 libera o turno serializado (exatamente 1).
    emitGreetingDone('proj_a', 3);
    expect(submitMock).toHaveBeenCalledTimes(1);
  });
});
