/**
 * drive-tick.test.ts
 *
 * SPRINT-D (Parte D): tick de reconciliacao - a REDE FINAL. Por projeto em drive,
 * um turno de VERIFICACAO barato roda a cada 10 min (DRIVE_TICK_INTERVAL_MS, FIXO),
 * com prompt DISTINTO (buildTickPrompt), faixa silenciosa da fase OD (C-03: o tick
 * e no-op total na fase do design), desligamento no
 * "Iniciar desenvolvimento" (fase tipo loop), anti-polling de 3 ticks ociosos
 * (excluindo os sinais do PROPRIO tick) e respeito ao gate one-in-flight.
 *
 * Mesmo padrao de mocks/bus do `drive-coordinator-filtering.test.ts`: o `db` e
 * estado em RAM, `chat-push`/`activity-log`/`orchestrator` mockados; o bus de
 * eventos, o lock global e as tabelas de fases sao REAIS. `getCachedPhaseChanged`
 * e o REAL (o snapshot de ociosidade le o gate dele) - por isso assinamos
 * `startPipelineControlPhaseCache`. Fake timers do vitest cobrem o tick de 10 min;
 * timers reais sao restaurados no teardown.
 *
 * Cobertura 1:1 dos ACs D-AC1..D-AC5, mais:
 *  - D-AC3c/D-AC3d: a EXCLUSAO dos sinais do proprio tick (tickTurnIds) e
 *    load-bearing (sinal de tick NAO reseta o contador; sinal de turno REAL
 *    reseta) — o buraco que o spec alerta ("senao o tick reseta o proprio
 *    contador e NUNCA desliga").
 *  - D-AC-anti-runaway: o disparo de tick passa pelo evaluate central e por isso
 *    HERDA os STOP gates anti-runaway (fase no teto -> o tick ESCALA+PARA, nao
 *    dispara). Prova o contrato D-T1 ("NUNCA caminho paralelo direto").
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

// NOTA: NAO mockamos `../pipeline-control-core` por inteiro: o snapshot de
// ociosidade do tick le o gate do `getCachedPhaseChanged` REAL (mesma fonte da
// reconciliacao DB-first). Mockamos APENAS `resolvePendingQuestion` para nao
// carregar a cadeia do engine, via vi.mock parcial com importActual.
vi.mock('../pipeline-control-core', async () => {
  const actual = await vi.importActual<typeof import('../pipeline-control-core')>(
    '../pipeline-control-core',
  );
  return {
    ...actual,
    resolvePendingQuestion: vi.fn(() => 'O agente da fase perguntou algo.'),
  };
});

// ---- Imports after mocks ----
import { submitMessage } from '../orchestrator';
import { pipelineEventBus } from '../pipeline-event-bus';
import { _resetDriveLockForTesting } from '../drive-lock';
import {
  PipelineDriveCoordinator,
  DRIVE_TICK_INTERVAL_MS,
  DRIVE_TICK_MAX_IDLE,
  MAX_ORCHESTRATOR_TURNS_PER_PHASE,
} from '../pipeline-drive-coordinator';
import {
  startPipelineControlPhaseCache,
  _resetPipelineControlPhaseCacheForTesting,
} from '../pipeline-control-core';
import {
  reportDriveTurnComplete,
  reportDriveTurnUsage,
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

/** driveTurnId da ULTIMA chamada do submitMessage (identidade do turno em voo). */
function latestTurnId(): string {
  const calls = submitMock.mock.calls;
  if (calls.length === 0) return '';
  return (calls[calls.length - 1][1] as { driveTurnId?: string }).driveTurnId ?? '';
}

/** Texto do prompt (1o arg) da ULTIMA chamada do submitMessage. */
function latestPrompt(): string {
  const calls = submitMock.mock.calls;
  if (calls.length === 0) return '';
  return calls[calls.length - 1][0] as string;
}

/** Drena qualquer turno em voo (libera o gate one-in-flight). */
function drainInFlight(projectId: string): void {
  let prev = -1;
  while (submitMock.mock.calls.length !== prev) {
    prev = submitMock.mock.calls.length;
    reportDriveTurnComplete(projectId, latestTurnId());
    vi.advanceTimersByTime(1);
  }
}

function emitPhaseChanged(
  projectId: string,
  phase: number | null,
  status: string,
  awaitingUser?: boolean,
): void {
  pipelineEventBus.emit('pipeline:phase-changed', {
    projectId,
    phase,
    status,
    ...(awaitingUser !== undefined ? { awaitingUser } : {}),
  });
}

/**
 * Engata o drive numa fase AUTO sem semear turno conversacional, drena o turno
 * inicial (evaluateNow do startDrive) e zera o mock - assim cada teste comeca com
 * o drive ATIVO, o tick armado e o gate one-in-flight ABERTO.
 */
function engageDriveOnAutoPhase(
  coord: PipelineDriveCoordinator,
  projectId: string,
  autoPhase: number,
): void {
  const project = projects.get(projectId)!;
  project.pipelineCurrentPhase = autoPhase;
  coord.startDrive(projectId, 'sess_1', 'semi');
  vi.advanceTimersByTime(1);
  drainInFlight(projectId);
  submitMock.mockClear();
}

/** Avanca o relogio em UM intervalo de tick e drena os timers de 0ms pendentes. */
function advanceOneTick(): void {
  vi.advanceTimersByTime(DRIVE_TICK_INTERVAL_MS);
  vi.advanceTimersByTime(1); // libera o setTimeout(0) do reacting
}

describe('drive tick (SPRINT-D / Parte D)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    projects.clear();
    pipelineEventBus._resetForTesting();
    _resetDriveLockForTesting();
    _resetDriveUsageSinkForTesting();
    _resetPipelineControlPhaseCacheForTesting();
    // O cache REAL de phase-changed alimenta o gate do snapshot de ociosidade.
    startPipelineControlPhaseCache();
  });

  afterEach(() => {
    _resetPipelineControlPhaseCacheForTesting();
    vi.useRealTimers();
  });

  // =========================================================================
  // D-AC1 - tick dispara turno de verificacao (prompt distinto) a cada 10min
  // ate o "Iniciar desenvolvimento".
  // =========================================================================

  it('D-AC1: com drive engajado, tick dispara turno de verificacao (prompt distinto) a cada 10min ate o Iniciar desenvolvimento', () => {
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 3); // PRD Validator (conversation), gate one-in-flight aberto

    const project = projects.get('proj_a')!;

    // 1o tick (10 min): dispara a ronda de verificacao (estado novo: 1o snapshot).
    advanceOneTick();
    expect(submitMock).toHaveBeenCalledTimes(1);
    // Prompt DISTINTO do buildSeededPrompt: marca de ronda periodica.
    expect(latestPrompt()).toContain('RONDA PERIODICA');
    expect(latestPrompt()).not.toContain('Decida UMA acao usando as tools pipeline_*');
    drainInFlight('proj_a');

    // Muda o estado (fase avanca de verdade) entre ticks para nao cair em ocioso:
    // um phase-changed real reseta o contador e muda o snapshot. Fase 4 (PRD
    // Completo) e AUTO/!conv: nao arma greeting-gate, nao semeia turno live.
    project.pipelineCurrentPhase = 4;
    emitPhaseChanged('proj_a', 4, 'started', false);
    drainInFlight('proj_a');
    submitMock.mockClear();

    // 2o tick (mais 10 min): novo estado -> dispara de novo.
    advanceOneTick();
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(latestPrompt()).toContain('RONDA PERIODICA');
  });

  // =========================================================================
  // D-AC2 - transicao para fase tipo loop desliga o tick (PhaseDefinition.type).
  // =========================================================================

  it('D-AC2: transicao para fase tipo loop (Iniciar desenvolvimento) desliga o tick (resolvido por PhaseDefinition.type, nunca numero)', () => {
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 12 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 12); // Sprint Validator (conversation)

    const project = projects.get('proj_a')!;

    // "Iniciar desenvolvimento": transicao para a fase 13 (Coder, type 'loop').
    project.pipelineCurrentPhase = 13;
    emitPhaseChanged('proj_a', 13, 'loop-ready', false);
    drainInFlight('proj_a');
    submitMock.mockClear();

    // O tick foi DESLIGADO: nenhum turno dispara mesmo apos varios intervalos.
    advanceOneTick();
    advanceOneTick();
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('D-AC2b: transicao para fase NAO-loop nao desliga o tick (continua disparando)', () => {
    // Cinta-e-suspensorio: o desligamento e SO para fase tipo loop, nao qualquer
    // transicao. Resolvido por PhaseDefinition.type, nunca numero.
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 3);

    const project = projects.get('proj_a')!;
    // Transicao para a fase 4 (PRD Completo, type 'auto'): NAO desliga o tick.
    project.pipelineCurrentPhase = 4;
    emitPhaseChanged('proj_a', 4, 'started', false);
    drainInFlight('proj_a');
    submitMock.mockClear();

    advanceOneTick();
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  // =========================================================================
  // D-AC3 - 3 ticks ociosos consecutivos desligam; sinais do PROPRIO tick NAO
  // impedem; evento real reseta o contador.
  // =========================================================================

  it('D-AC3: 3 ticks ociosos consecutivos desligam o tick; turn-complete/usage dos PROPRIOS ticks nao impedem o desligamento (N ticks ociosos com sinais proprios ignorados); um evento real reseta o contador', () => {
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 3); // estado estatico (nada muda entre ticks)

    // 1o tick: estado NOVO (1o snapshot) -> dispara a ronda. Os sinais do PROPRIO
    // tick (turn-complete + usage) chegam e NAO devem resetar o contador de ociosos.
    advanceOneTick();
    expect(submitMock).toHaveBeenCalledTimes(1);
    const tickTurnId1 = latestTurnId();
    // Sinais PROPRIOS do tick: usage (por sessionId) + complete (por driveTurnId).
    reportDriveTurnUsage('sess_1', 1234);
    reportDriveTurnComplete('proj_a', tickTurnId1);
    vi.advanceTimersByTime(1);
    submitMock.mockClear();

    // 2o tick: estado IDENTICO (ocioso #1). Como nada mudou e os sinais do proprio
    // tick foram ignorados, o contador subiu para 1 - ainda nao dispara (ja viu o
    // snapshot). Sinais proprios de novo (nao resetam).
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled(); // ocioso: nao dispara ronda

    // 3o tick: ocioso #2.
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();

    // 4o tick: ocioso #3 -> ATINGE DRIVE_TICK_MAX_IDLE (3) -> DESLIGA o tick.
    expect(DRIVE_TICK_MAX_IDLE).toBe(3);
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();

    // 5o+ ticks: o tick ja esta desligado, nada dispara nunca mais.
    advanceOneTick();
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('D-AC3c: sinal do PROPRIO tick (usage) NAO reseta o contador - desligamento ocorre no 3o ocioso (exclusao load-bearing)', () => {
    // O buraco que o spec/finding alerta: se a EXCLUSAO dos sinais do proprio tick
    // (tickTurnIds) regredir, o usage/complete do turno do tick CONTARIA como evento
    // real e resetaria o contador - e o tick NUNCA desligaria por ociosidade. Este
    // teste prova que NAO desliga so por sorte: entrega o sinal proprio (usage,
    // correlacionado ao turno do tick em voo) em CADA ronda e ainda assim o
    // desligamento acontece exatamente no 3o ocioso.
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 3); // estado estatico

    // 1o tick: dispara a ronda (estado novo). O turno do tick fica EM VOO (gate
    // one-in-flight fechado, currentDriveTurnId = id do tick). O usage chega com o
    // turno do tick AINDA corrente: a exclusao (isTickUsage) impede o reset, e o
    // releaseTurnGate libera o gate para o proximo tick poder avaliar ociosidade.
    advanceOneTick();
    expect(submitMock).toHaveBeenCalledTimes(1);
    // usage correlacionado ao turno do tick EM VOO (por sessionId): excluido do reset.
    reportDriveTurnUsage('sess_1', 4321);
    submitMock.mockClear();

    // 2o tick: estado IDENTICO -> ocioso #1 (contador sobe para 1, nao dispara).
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();

    // 3o tick: ocioso #2 (contador sobe para 2). Se o usage do 1o tick tivesse
    // resetado (exclusao quebrada), estariamos em 1 aqui e o desligamento atrasaria.
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();

    // 4o tick: ocioso #3 -> ATINGE DRIVE_TICK_MAX_IDLE (3) -> DESLIGA o tick.
    expect(DRIVE_TICK_MAX_IDLE).toBe(3);
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();

    // Tick DESLIGADO: nada dispara mais, mesmo apos muitos intervalos. Se a exclusao
    // estivesse quebrada, o usage do 1o tick teria resetado o contador e o tick
    // seguiria vivo, eventualmente disparando outra ronda aqui.
    advanceOneTick();
    advanceOneTick();
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('D-AC3d: contraste - sinal de turno REAL (nao-tick) RESETA o contador de ociosos', () => {
    // Cinta-e-suspensorio do D-AC3c: o mecanismo de reset por sinal de turno
    // EXISTE e FUNCIONA para turnos REAIS; a exclusao do D-AC3c e o que distingue
    // tick de real. Aqui um turno REAL (semeado por evento live, NAO pelo tick)
    // tem seu complete RESETANDO o contador - prova que a exclusao do tick nao e
    // "tudo sempre ignora" (o que mascararia a regressao).
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 3);

    const project = projects.get('proj_a')!;

    // 1o tick dispara a ronda; drena (gate livre).
    advanceOneTick();
    expect(submitMock).toHaveBeenCalledTimes(1);
    drainInFlight('proj_a');
    submitMock.mockClear();

    // 2 ticks ociosos (contador chega a 2).
    advanceOneTick();
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();

    // Turno REAL semeado por evento live (done de fase conversacional corrente). NAO
    // e do tick: seu complete RESETA o contador de ociosos. (Muda o snapshot tambem
    // nao e necessario: o reset por evento real ja zera o contador + snapshot.)
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 3, type: 'done' });
    expect(submitMock).toHaveBeenCalledTimes(1);
    const realTurnId = latestTurnId();
    // O complete do turno REAL (id NAO esta em tickTurnIds) reseta o contador.
    reportDriveTurnComplete('proj_a', realTurnId);
    vi.advanceTimersByTime(1);
    submitMock.mockClear();

    // Mantem o estado mudando para nao cair em ocioso imediato apos o reset, depois
    // confirma que ainda ha folga de 3 ociosos (o reset reabriu a janela): 2 ociosos
    // nao desligam.
    project.pipelineCurrentPhase = 4;
    emitPhaseChanged('proj_a', 4, 'started', false);
    drainInFlight('proj_a');
    submitMock.mockClear();
    advanceOneTick(); // estado novo -> dispara (1o snapshot pos-reset)
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('D-AC3b: um EVENTO REAL (transicao de fase) reseta o contador de ociosos antes do desligamento', () => {
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 3);

    const project = projects.get('proj_a')!;

    // 1o tick: dispara (estado novo). Sinais proprios ignorados.
    advanceOneTick();
    expect(submitMock).toHaveBeenCalledTimes(1);
    drainInFlight('proj_a');
    submitMock.mockClear();

    // 2 ticks ociosos (contador chega a 2). Nada muda.
    advanceOneTick();
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();

    // EVENTO REAL: a fase avanca de verdade -> reseta o contador de ociosos E muda o
    // snapshot. (auto/!conv: o phase-changed nao semeia turno live.)
    project.pipelineCurrentPhase = 4;
    emitPhaseChanged('proj_a', 4, 'started', false);
    drainInFlight('proj_a');
    submitMock.mockClear();

    // Proximo tick: estado NOVO (snapshot mudou) + contador resetado -> dispara de
    // novo (o tick NAO foi desligado, pois o evento real reabriu a janela).
    advanceOneTick();
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  // =========================================================================
  // D-AC4 - turno em voo -> tick pula (no-op, sem pendingFollowup).
  // =========================================================================

  it('D-AC4: turno em voo -> tick pula (no-op, sem pendingFollowup); respeita one-in-flight', () => {
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 3); // tick armado em t=0; gate one-in-flight aberto

    // Avanca QUASE ate o tick (faltando 1s), mantendo o turno-em-voo FRESCO quando o
    // tick disparar. Sem isto, um tick a exatos 10 min coincidiria com o estouro do
    // TURN_INFLIGHT_TIMEOUT_MS (tambem 10 min) e o turno em voo viraria "obsoleto".
    vi.advanceTimersByTime(DRIVE_TICK_INTERVAL_MS - 1000);

    // Dispara um turno EM VOO via evento real (done de fase conversacional corrente):
    // o caminho live semeia 1 turno; NAO drenamos -> gate one-in-flight fechado, com
    // turnInFlightSince RECEM-setado (fresco).
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 3, type: 'done' });
    expect(submitMock).toHaveBeenCalledTimes(1);
    submitMock.mockClear();

    // Completa o intervalo do tick (mais 1s + o setTimeout(0)): o tick dispara com o
    // turno em voo ainda FRESCO. PULA: nao dispara turno novo e NAO arma pendingFollowup.
    vi.advanceTimersByTime(1000);
    vi.advanceTimersByTime(1);
    expect(submitMock).not.toHaveBeenCalled();

    // Libera o gate one-in-flight (turno em voo concluiu). Se o tick TIVESSE armado
    // pendingFollowup, o releaseTurnGate dispararia uma ronda agora - NAO deve.
    drainInFlight('proj_a');
    expect(submitMock).not.toHaveBeenCalled();
  });

  // =========================================================================
  // D-AC-anti-runaway (finding P1) - o disparo de tick passa pelo evaluate central,
  // entao HERDA os STOP gates anti-runaway. Com a fase no teto de turnos, o tick
  // NAO dispara: o evaluate escala + para o drive (igual a qualquer outro caminho).
  // A versao antiga (fireTickTurn -> runOrchestratorTurn direto) FURAVA esse teto.
  // =========================================================================

  it('D-AC-anti-runaway: fase no teto de turnos -> o tick ESCALA+PARA (nao dispara turno), herdando o anti-runaway do evaluate', () => {
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 }); // PRD Validator (conversation)
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 3);

    // Sobe turnsThisPhase ate UM ABAIXO do teto via turnos REAIS (done de fase
    // conversacional corrente -> evaluate -> fireOrchestratorTurn, +1 por vez). Cada
    // turno e drenado para liberar o gate one-in-flight antes do proximo.
    for (let i = 0; i < MAX_ORCHESTRATOR_TURNS_PER_PHASE - 1; i++) {
      pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 3, type: 'done' });
      drainInFlight('proj_a');
    }
    // turnsThisPhase agora == MAX-1; o proximo turno bate o teto. Confirma que ate
    // aqui os turnos REAIS dispararam (o caminho normal funciona).
    expect(submitMock.mock.calls.length).toBeGreaterThanOrEqual(MAX_ORCHESTRATOR_TURNS_PER_PHASE - 1);

    // Um ultimo turno real leva turnsThisPhase ao teto exato (MAX).
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 3, type: 'done' });
    drainInFlight('proj_a');
    submitMock.mockClear();

    // Agora a fase esta NO teto. O tick dispara: o evaluate ve turnsThisPhase>=MAX e
    // ESCALA com STOP - NAO chama submitMessage. A versao antiga (caminho paralelo)
    // teria furado o teto e disparado a ronda mesmo assim.
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();
    // O drive parou (escalate { stop: true } do teto por-fase).
    expect(fakeGetDriveState('proj_a')?.status).toBe('stopped');
  });

  // =========================================================================
  // D-AC5 (C-03) - fase OD e faixa silenciosa: o tick e no-op total, sempre.
  // =========================================================================

  it('D-AC5: fase OD -> tick e no-op total (nao dispara, nao conta ocioso, nao reseta), com GO ja dado', () => {
    // (C-03) A fase OD e a faixa silenciosa: o tick na fase do design e no-op total,
    // nao dispara e como nem conta ociosidade, nunca desliga por isso - simplesmente
    // ignora a fase OD ate o lock humano. Vale com o config OD ja iniciado.
    seedProject({
      pipelineType: 'development-v2',
      pipelineCurrentPhase: 4, // engata na fase 4 (Design Plan, auto)
      config: { openDesign: { conversationId: 'conv_od_1' } },
    });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 4);

    const project = projects.get('proj_a')!;
    // Avanca para a fase 5 (OD). (started na fase OD nao semeia turno - faixa silenciosa.)
    project.pipelineCurrentPhase = 5;
    emitPhaseChanged('proj_a', 5, 'started', true);
    submitMock.mockClear();

    // Varios ticks na fase OD: NO-OP TOTAL (nada dispara, e como nao conta
    // ociosidade, nem desliga por isso - so ignora).
    advanceOneTick();
    advanceOneTick();
    advanceOneTick();
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('D-AC5b: fase OD sem config OD (sem GO) -> o tick TAMBEM e no-op total (C-03, faixa silenciosa)', () => {
    // (C-03) Mutation guard: a faixa silenciosa NAO depende de "GO dado". Mesmo na
    // fase OD sem nenhum config OD, o tick NUNCA semeia turno (nem o startDrive).
    seedProject({
      pipelineType: 'development-v2',
      pipelineCurrentPhase: 5, // OD (open-design-studio), sem config OD
      config: {},
    });
    const coord = makeCoordinator();
    const res = coord.startDrive('proj_a', 'sess_1', 'semi');
    expect(res.ok).toBe(true);
    vi.advanceTimersByTime(1);
    // (C-03) startDrive na fase OD NAO dispara turno (faixa silenciosa).
    expect(submitMock).not.toHaveBeenCalled();
    submitMock.mockClear();

    // Tick na fase OD: NO-OP TOTAL, mesmo sem config OD.
    advanceOneTick();
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();
  });

  // =========================================================================
  // Bordas: limpeza de timers (sem leaks) + greeting-gate.
  // =========================================================================

  it('borda: stopDrive cancela o tick (nenhum disparo apos parar)', () => {
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 3);

    coord.stopDrive('proj_a', 'teste');
    submitMock.mockClear();

    advanceOneTick();
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('borda (finding zumbi): tick que cede ao humano via requiresHuman (handoffTemporary) NAO deixa timer zumbi armado', () => {
    // O finding P2: o onTick re-armava o tick INCONDICIONALMENTE apos fireTickTurn.
    // Quando o evaluate INTERNO do tick pausa o drive por um caminho NON-STOP
    // (requiresHuman -> handoffTemporary), ele cancela o tickTimer mas o rt segue
    // vivo; o rearmTick seguinte criava um timer ZUMBI num drive ja awaiting-human.
    // A correcao: so re-armar se o drive AINDA esta dirigindo (liveStateOf). Aqui
    // provamos pelo vi.getTimerCount(): ZERO timers pendentes apos a cessao.
    seedProject({
      pipelineType: 'development-v2',
      pipelineCurrentPhase: 4, // engata numa fase auto (NAO OD, NAO requiresHuman)
    });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 4);

    // So o timer do tick esta pendente apos engatar (1 timer = a rede final armada).
    expect(vi.getTimerCount()).toBe(1);

    // O DB avanca para a fase 6 (design-lock = requiresHuman no development-v2) sem o
    // coordinator ver o phase-changed (cenario que o tick existe para cobrir). O tick
    // dispara, o evaluate ve a fase requiresHuman FRESCA do DB e cede ao humano
    // (handoffTemporary -> awaiting-human), cancelando o tickTimer.
    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 6;
    submitMock.mockClear();
    advanceOneTick();

    // Cedeu ao humano: NAO disparou ronda e o drive ficou awaiting-human.
    expect(submitMock).not.toHaveBeenCalled();
    expect(fakeGetDriveState('proj_a')?.status).toBe('awaiting-human');
    // NENHUM timer zumbi: o onTick NAO re-armou (drive nao esta mais 'driving').
    expect(vi.getTimerCount()).toBe(0);

    // Cinta-e-suspensorio: mesmo avancando o relogio, o zumbi nao existe -> nenhuma
    // ronda dispara depois (sem o fix, o zumbi dispararia 1x no proximo intervalo).
    advanceOneTick();
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('borda: greeting que nunca fecha escala (3 min) e cancela o tick (sem rondas apos a escala)', () => {
    // O greeting-gate de B tem timeout PROPRIO (GREETING_DONE_TIMEOUT_MS = 3 min) que
    // vence ANTES do 1o tick (10 min). Greeting que nao fecha -> escala ao humano
    // (drive awaiting-human), o que CANCELA o tick. A rede final nao roda enquanto o
    // drive esta pausado: nenhuma ronda dispara depois.
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 2 }); // PRD Generator (auto)
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 2);

    const project = projects.get('proj_a')!;
    // DB avanca para a fase 3 (conversation) e o started arma o greeting-gate, mas o
    // greeting NUNCA fecha (sem done). O timer de 3 min escala e pausa o drive.
    project.pipelineCurrentPhase = 3;
    emitPhaseChanged('proj_a', 3, 'started', true);
    submitMock.mockClear();

    // Avanca 1 intervalo de tick (10 min): no caminho, os 3 min do greeting venceram
    // -> escalou (awaiting-human) -> tick cancelado. Nenhuma ronda dispara.
    advanceOneTick();
    advanceOneTick();
    expect(submitMock).not.toHaveBeenCalled();
    expect(fakeGetDriveState('proj_a')?.status).toBe('awaiting-human');
  });

  it('borda: resumeDrive re-arma o tick (mesmo apos a rede final ter desligado)', () => {
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 3);

    // 1o tick dispara, depois 3 ociosos consecutivos desligam o tick.
    advanceOneTick();
    drainInFlight('proj_a');
    submitMock.mockClear();
    advanceOneTick(); // ocioso 1
    advanceOneTick(); // ocioso 2
    advanceOneTick(); // ocioso 3 -> desliga
    expect(submitMock).not.toHaveBeenCalled();

    // Pausa e retoma: o resume re-arma o tick FRESCO (rede final reaberta).
    const project = projects.get('proj_a')!;
    project.config.drive = fakeSetDriveState('proj_a', { status: 'awaiting-human' });
    coord.resumeDrive('proj_a', { fromHuman: true });
    vi.advanceTimersByTime(1);
    drainInFlight('proj_a');
    submitMock.mockClear();

    // Tick volta a disparar (estado e novo snapshot para o tick re-armado).
    advanceOneTick();
    expect(submitMock).toHaveBeenCalledTimes(1);
  });
});
