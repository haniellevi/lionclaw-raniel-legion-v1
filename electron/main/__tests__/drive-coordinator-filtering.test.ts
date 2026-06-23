/**
 * drive-coordinator-filtering.test.ts
 *
 * SPRINT-C (Parte C / BUG-3): filtragem completa do coordinator. Garante que TODO
 * estado que deixa a fase esperando o motorista gere turno (pergunta; reabertura
 * apos trabalho interno; conclusao aguardando approve), por FAMILIA (dev, feature,
 * security, architecture-review, development-v2) e TIPO de fase (auto, conversation,
 * loop), mais a reconciliacao DB-first ao processar um evento (complemento, NAO
 * polling).
 *
 * Mesmo padrao de mocks/bus do `drive-greeting-gate.test.ts`/`pipeline-drive-
 * coordinator.test.ts`: o `db` e estado em RAM, `chat-push`/`activity-log`/
 * `orchestrator` mockados; o bus de eventos, o lock global e as tabelas de fases
 * sao REAIS. `resolvePendingQuestion` e mockado mas `getCachedPhaseChanged` e o
 * REAL (precisamos do cache de phase-changed para o gate de approve da
 * reconciliacao DB-first) - por isso assinamos `startPipelineControlPhaseCache`.
 *
 * Cobertura:
 *  - C-AC1: um `it` por LINHA da tabela do comentario (~:651+ no coordinator),
 *    nomeado "C-AC1 <familia>/<tipo>: <evento> -> <semeia|nao semeia>". A tabela e
 *    o indice; teste e comentario andam juntos.
 *  - C-AC2: reconciliacao DB-first semeia quando o DB diverge do live (agente
 *    concluiu apos trabalho interno e a fase aguarda approve).
 *  - C-AC3: a fase OD e faixa silenciosa (C-03) - a reconciliacao NAO semeia turno.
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

// NOTA: NAO mockamos `../pipeline-control-core` por inteiro: precisamos do
// `getCachedPhaseChanged` REAL (a reconciliacao DB-first le o gate de approve dele,
// como o pipelineReplyCore faz). Mockamos APENAS `resolvePendingQuestion` para
// nao carregar a cadeia do engine, via vi.mock parcial com importActual.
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
import { PipelineDriveCoordinator } from '../pipeline-drive-coordinator';
import {
  startPipelineControlPhaseCache,
  _resetPipelineControlPhaseCacheForTesting,
} from '../pipeline-control-core';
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

/**
 * Engata o drive numa fase AUTO (que nao arma o greeting-gate nem dispara turno
 * conversacional), drena o turno inicial e zera o mock - assim cada teste comeca
 * com o drive ATIVO e o gate one-in-flight ABERTO, isolando o comportamento da
 * filtragem na transicao/evento subsequente.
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
  // Drena qualquer turno em voo, deixando o one-in-flight aberto.
  drainInFlight(projectId);
  submitMock.mockClear();
}

function latestTurnId(): string {
  const calls = submitMock.mock.calls;
  if (calls.length === 0) return '';
  return (calls[calls.length - 1][1] as { driveTurnId?: string }).driveTurnId ?? '';
}

/** Sinaliza turn-complete ate o mock parar de crescer (gate one-in-flight aberto). */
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
 * Transiciona para uma fase conversacional FRESCA e fecha o greeting (done) para
 * destravar o greeting-gate de B - usado quando o teste quer ver o turno DEPOIS do
 * gate. Atualiza pipelineCurrentPhase no DB (DB-first).
 */
function enterConversationPhaseAndCloseGreeting(projectId: string, phase: number): void {
  const project = projects.get(projectId)!;
  project.pipelineCurrentPhase = phase;
  emitPhaseChanged(projectId, phase, 'started', true);
  // Fecha o greeting (B): so apos o done o turno serializado dispara.
  pipelineEventBus.emit('pipeline:stream', { projectId, phase, type: 'done' });
}

describe('coordinator filtering (SPRINT-C / Parte C / BUG-3)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    projects.clear();
    pipelineEventBus._resetForTesting();
    _resetDriveLockForTesting();
    _resetDriveUsageSinkForTesting();
    _resetPipelineControlPhaseCacheForTesting();
    // O cache REAL de phase-changed alimenta o gate de approve da reconciliacao.
    startPipelineControlPhaseCache();
  });

  afterEach(() => {
    _resetPipelineControlPhaseCacheForTesting();
    vi.useRealTimers();
  });

  // =========================================================================
  // C-AC1 - um it por LINHA da tabela {evento -> estado -> semeia? por que}.
  // =========================================================================

  it('C-AC1 dev/conversation: started awaitingUser:true (greeting fresco) -> semeia', () => {
    // dev fase 1 (Discovery, conversation). Engata numa fase auto (2 = PRD Gen) e
    // transita para a 1... aqui a entrada e a 1 mesmo: usamos fase 2 como pre.
    // Discovery e a fase 1, entao engatamos na fase 2 (auto) e "voltamos" via started
    // da 3 (PRD Validator, conversation) - outra conversacional do dev.
    seedProject({ pipelineType: 'development' });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 2); // PRD Generator (auto)

    enterConversationPhaseAndCloseGreeting('proj_a', 3); // PRD Validator (conversation)
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('C-AC1 dev/conversation: started sem awaitingUser (isConversationPhase basta) -> semeia', () => {
    seedProject({ pipelineType: 'development' });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 2);

    // started SEM awaitingUser, mas a fase 3 (PRD Validator) e conversacional: o ramo
    // "|| isConversationPhase" arma o greeting-gate; o done libera 1 turno.
    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 3;
    emitPhaseChanged('proj_a', 3, 'started'); // sem awaitingUser
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 3, type: 'done' });
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('C-AC1 feature/conversation: started awaitingUser:true -> semeia', () => {
    // feature fase 3 = feat-prd-validator (conversation). Engata na fase 2 (auto).
    seedProject({ pipelineType: 'feature' });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 2); // feat-prd-generator (auto)

    enterConversationPhaseAndCloseGreeting('proj_a', 3); // feat-prd-validator (conversation)
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('C-AC1 security/conversation: started awaitingUser:true (Skeptic Security fase 4) -> semeia', () => {
    // security fase 4 = security-skeptic-security (conversation). Engata na 3 (auto).
    seedProject({ pipelineType: 'security' });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 3); // Deduplicador (auto)

    enterConversationPhaseAndCloseGreeting('proj_a', 4); // Skeptic Security (conversation)
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('C-AC1 architecture-review/conversation: started awaitingUser:true (Triagem fase 2) -> semeia', () => {
    // architecture-review fase 2 = architecture-target-triage (conversation). Engata na 1 (auto).
    seedProject({ pipelineType: 'architecture-review' });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 1); // architecture-mapper (auto)

    enterConversationPhaseAndCloseGreeting('proj_a', 2); // Triagem de Alvos (conversation)
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('C-AC1 development-v2/conversation: started awaitingUser:true (Database fase 8) -> semeia', () => {
    // dev-v2 fase 8 = tech-database (conversation). Engata na 7 (auto = pipe2-prd-completo).
    seedProject({ pipelineType: 'development-v2' });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 7); // PRD Completo (auto)

    enterConversationPhaseAndCloseGreeting('proj_a', 8); // Database (conversation)
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('C-AC1 dev/conversation: pergunta REABERTA na fase JA corrente (awaitingUser:true sem started) -> semeia', () => {
    // O agente da fase corrente abre uma NOVA pergunta (re-evento awaitingUser, sem
    // started). Nao e entrada fresca (greeting-gate ja foi visto), entao semeia direto.
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    // 1a ocupacao: arma o gate na fase 3 (started + done) e drena.
    emitPhaseChanged('proj_a', 3, 'started', true);
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 3, type: 'done' });
    vi.advanceTimersByTime(1);
    drainInFlight('proj_a');
    submitMock.mockClear();

    // Pergunta reaberta: awaitingUser:true na MESMA fase 3, SEM started (gate ja visto).
    emitPhaseChanged('proj_a', 3, 'running', true);
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('C-AC1 dev/conversation: stream done (nova pergunta no mesmo turno) -> semeia', () => {
    // done de fase conversacional dispara o evaluate turn-done (onStream).
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    // Arma + fecha o greeting da fase 3 e drena o 1o turno.
    emitPhaseChanged('proj_a', 3, 'started', true);
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 3, type: 'done' });
    vi.advanceTimersByTime(1);
    drainInFlight('proj_a');
    submitMock.mockClear();

    // Novo done na mesma fase 3 conversacional (gate ja visto): semeia 1 turno.
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 3, type: 'done' });
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('C-AC1 dev/auto: started !awaitingUser (PRD Generator fase 2) -> nao semeia', () => {
    seedProject({ pipelineType: 'development' });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 1); // engata na fase 1 (drena)
    const project = projects.get('proj_a')!;

    // Transicao para a fase 2 (auto): started sem awaitingUser. NAO semeia (fire+notify).
    // DB tambem na fase 2 (sem divergencia para a reconciliacao).
    project.pipelineCurrentPhase = 2;
    emitPhaseChanged('proj_a', 2, 'started', false);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('C-AC1 security/auto: started !awaitingUser (Repo Profiler fase 1) -> nao semeia', () => {
    seedProject({ pipelineType: 'security', pipelineCurrentPhase: 1 });
    const coord = makeCoordinator();
    // Engata direto na fase 1 (auto): o evaluateNow inicial em fase auto nao semeia
    // turno conversacional (Repo Profiler nao e conversacional, nao tem awaitingUser).
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    submitMock.mockClear();

    emitPhaseChanged('proj_a', 1, 'started', false);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('C-AC1 dev/loop: loop-ready !awaitingUser (Coder fase 13) -> nao semeia', () => {
    seedProject({ pipelineType: 'development' });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 11); // Planner (auto)
    const project = projects.get('proj_a')!;

    // Transicao para a fase 13 (Coder, loop): loop-ready, sem awaitingUser. NAO semeia.
    project.pipelineCurrentPhase = 13;
    emitPhaseChanged('proj_a', 13, 'loop-ready', false);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('C-AC1 dev/loop: transicao PARA fase tipo loop (Iniciar desenvolvimento) -> nao semeia', () => {
    // O gatilho do desligamento do tick (SPRINT-D). A transicao para a fase loop
    // NAO semeia turno; o loop coder/evaluator nao precisa do motorista turno a turno.
    seedProject({ pipelineType: 'development' });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 12); // Sprint Validator (conversation) - usamos como pre auto-ish
    const project = projects.get('proj_a')!;

    project.pipelineCurrentPhase = 13; // Coder (loop)
    emitPhaseChanged('proj_a', 13, 'loop-ready', false);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('C-AC1 dev/conversation: awaiting-dev-confirmation (gate de approve do harness) -> semeia', () => {
    // Sprint Validator -> Coder: o gate de approve do codigo. awaitingUser:true,
    // fase conversacional (Sprint Validator fase 12). Semeia (o prompt instrui approve).
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 12 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    // Arma + fecha greeting da fase 12 e drena.
    emitPhaseChanged('proj_a', 12, 'started', true);
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 12, type: 'done' });
    vi.advanceTimersByTime(1);
    drainInFlight('proj_a');
    submitMock.mockClear();

    // Gate de approve aberto (awaiting-dev-confirmation, awaitingUser:true).
    emitPhaseChanged('proj_a', 12, 'awaiting-dev-confirmation', true);
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('C-AC1 development-v2/conversation: awaiting-spec-review (Spec gate fase 12) -> semeia', () => {
    // dev-v2 fase 12 = pipe2-spec-builder. A SPEC e gerada no loop auto e o gate
    // awaiting-spec-review (awaitingUser:true) abre aguardando a revisao do motorista.
    // dev-v2 fase 12 e override conversation-over-auto (CONVERSATION_OVER_AUTO_OVERRIDES).
    seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 12 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    drainInFlight('proj_a');
    submitMock.mockClear();

    emitPhaseChanged('proj_a', 12, 'awaiting-spec-review', true);
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // C-05 (FIX CENTRAL): a fase 12 do dev-v2 (Spec, loop builder<->validator) e
  // SIMULTANEAMENTE auto (DEVELOPMENT_V2_AUTO_PHASES) e conversacional
  // (CONVERSATION_OVER_AUTO_OVERRIDES). O coordinator a silencia por STATUS ate o
  // review: durante o loop (started/spec-builder-running/spec-validator-running) NAO
  // semeia turno; SO o gate awaiting-spec-review acorda o drive. Sem isso, o
  // greeting-gate dessa fase escala a toa no timeout (BUG-09) e/ou o turno dispara
  // CEDO (antes do loop terminar). Resolvido por agentId 'pipe2-spec-builder'
  // (renumeracao-safe, NUNCA o numero 12).
  // -------------------------------------------------------------------------

  it('C-05 development-v2/auto-loop: started (awaitingUser:false, como o lifecycle emite) na fase 12 -> NAO semeia (loop, nao review)', () => {
    // Em producao o lifecycle emite o `started` da fase 12 com awaitingUser:false (a
    // fase 12 esta no set AUTO; o predicado PURO !auto&&!loop do engine da false).
    // Mesmo assim isConversationPhase (override-aware) a ve como conversacional - sem
    // o filtro C-05 o evaluate dispararia. Aqui assertamos ZERO turno.
    seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 7 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 7); // PRD Completo (auto)

    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 12;
    emitPhaseChanged('proj_a', 12, 'started', false);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('C-05 development-v2/auto-loop: spec-builder-running na fase 12 -> NAO semeia (loop)', () => {
    seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 7 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 7);

    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 12;
    // O handler emite spec-builder-running por rodada (development-v2.ts:518),
    // awaitingUser:false. NAO semeia turno (a fase ainda esta no loop).
    emitPhaseChanged('proj_a', 12, 'spec-builder-running', false);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('C-05 development-v2/auto-loop: spec-validator-running na fase 12 -> NAO semeia (loop)', () => {
    seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 7 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 7);

    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 12;
    // spec-validator-running (development-v2.ts:586), awaitingUser:false. NAO semeia.
    emitPhaseChanged('proj_a', 12, 'spec-validator-running', false);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('C-05 development-v2/auto-loop: stream done do loop (development-v2.ts:667) na fase 12 -> NAO semeia (precede o gate awaiting-spec-review)', () => {
    // O done que o handler emite ao FIM do loop (linha 667) chega ANTES do
    // phase-changed awaiting-spec-review (linha 674). Pelo caminho onStream a fase 12
    // e conversacional, entao sem o filtro C-05 esse done dispararia o turno CEDO.
    // Quem acorda o drive na revisao e o awaiting-spec-review, nao este done.
    seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 7 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 7);

    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 12;
    // Cacheia o estado de loop (spec-validator-running) e entao chega o done do loop.
    emitPhaseChanged('proj_a', 12, 'spec-validator-running', false);
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 12, type: 'done' });
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('C-05 development-v2: maquina de estados completa - loop silencioso e SO o awaiting-spec-review dispara (exatamente 1 turno)', () => {
    // Prova end-to-end do fix central: a sequencia real do handler (started ->
    // spec-builder-running -> spec-validator-running -> done -> awaiting-spec-review)
    // produz ZERO turno durante o loop e EXATAMENTE 1 quando o gate de review abre.
    seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 7 });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 7);

    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 12;

    // Loop (silencioso): nenhum turno.
    emitPhaseChanged('proj_a', 12, 'started', false);
    emitPhaseChanged('proj_a', 12, 'spec-builder-running', false);
    emitPhaseChanged('proj_a', 12, 'spec-validator-running', false);
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 12, type: 'done' });
    expect(submitMock).not.toHaveBeenCalled();

    // Gate de revisao abre: AGORA dispara o turno do orquestrador (review conversacional).
    emitPhaseChanged('proj_a', 12, 'awaiting-spec-review', true);
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('C-AC1 qualquer/sprint-complete: sprint do loop concluida -> nao semeia turno (notifica + budget)', () => {
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 13 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    drainInFlight('proj_a');
    submitMock.mockClear();

    pipelineEventBus.emit('pipeline:sprint-complete', {
      projectId: 'proj_a',
      sprintIndex: 0,
      sprintName: 'Sprint 1',
      verdict: 'aprovado',
    });
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('C-AC1 qualquer/error: erro/stall de fase -> nao semeia turno (escala + pausa)', () => {
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    drainInFlight('proj_a');
    submitMock.mockClear();

    pipelineEventBus.emit('pipeline:error', {
      projectId: 'proj_a',
      phase: 3,
      error: 'fase falhou',
    });
    // NAO semeia turno; escala (drive vira awaiting-human).
    expect(submitMock).not.toHaveBeenCalled();
    expect(fakeGetDriveState('proj_a')?.status).toBe('awaiting-human');
  });

  it('C-AC1 development-v2/conversation: entrada na fase OD (fase 5) -> NAO semeia (C-03, faixa silenciosa)', () => {
    // (C-03) OD fase 5 sob drive: a fase do design e 100% do dono na UI. O motorista
    // NAO da GO e NAO semeia turno algum na entrada (faixa silenciosa).
    seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 5 });
    const coord = makeCoordinator();
    const res = coord.startDrive('proj_a', 'sess_1', 'semi');
    expect(res.ok).toBe(true);
    vi.advanceTimersByTime(1);
    // Zero turno na fase OD (faixa silenciosa).
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('C-AC1 development-v2/conversation: re-evento na fase OD (fase 5) -> NAO semeia (C-03, faixa silenciosa)', () => {
    // (C-03) Re-eventos da fase 5 (ex: rejeicao do lock) NAO disparam turno: a faixa
    // silenciosa vale para qualquer status/evento na fase OD.
    seedProject({
      pipelineType: 'development-v2',
      pipelineCurrentPhase: 4, // engata na fase 4 (Design Plan, auto)
      config: { openDesign: { conversationId: 'conv_od_1' } },
    });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 4);

    // Transicao para a fase 5 (OD): o re-evento NAO dispara turno (faixa silenciosa).
    const project = projects.get('proj_a')!;
    project.pipelineCurrentPhase = 5;
    emitPhaseChanged('proj_a', 5, 'started', true);
    expect(submitMock).not.toHaveBeenCalled();
  });

  // =========================================================================
  // C-AC2 - reconciliacao DB-first semeia na divergencia live vs DB.
  // =========================================================================

  it('C-AC2: agente concluiu apos trabalho interno e fase aguarda approve -> reconciliacao DB-first semeia turno (evento processado com DB divergente do live)', () => {
    // Mecanica: o evento LIVE e o `done` (ou phase-changed) de uma fase AUTO que
    // concluiu seu trabalho interno; pelo caminho live esse done NAO semeia (fase
    // auto = fire+notify). Mas o DB JA avancou para uma fase conversacional com gate
    // aberto (o cache de phase-changed registra awaiting-dev-confirmation). A
    // reconciliacao DB-first detecta a divergencia e semeia 1 turno via evaluate.
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 11 }); // Planner (auto)
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    drainInFlight('proj_a');
    submitMock.mockClear();

    const project = projects.get('proj_a')!;
    // O DB avancou para a fase 12 (Sprint Validator, conversation) e o gate de approve
    // abriu - o cache REAL registra awaiting-dev-confirmation pela emissao abaixo, MAS
    // ela vem com awaitingUser ja consumido por um turno previo: simulamos que o gate
    // ESTA no cache mas o EVENTO que chega agora e um done defasado da fase 11.
    // 1) Alimenta o cache de phase-changed com o gate aberto na fase 12 (estado do DB).
    //    Marcamos a fase no DB e o gate no cache; depois disso "fechamos" o gate-gate de
    //    greeting da fase 12 para a serializacao nao represar.
    project.pipelineCurrentPhase = 12;
    emitPhaseChanged('proj_a', 12, 'started', true); // arma o greeting-gate da 12 + cacheia
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 12, type: 'done' });
    vi.advanceTimersByTime(1);
    drainInFlight('proj_a');
    // Agora o cache tem a fase 12 com gate; re-cacheia o gate de approve sem nova
    // semeadura live (este phase-changed da fase corrente seria semeado pelo caminho
    // live tambem - por isso drenamos depois).
    emitPhaseChanged('proj_a', 12, 'awaiting-dev-confirmation', true);
    vi.advanceTimersByTime(1);
    drainInFlight('proj_a');
    submitMock.mockClear();

    // EVENTO DEFASADO: um stream done da fase 11 (auto, ja concluida) chega agora. Pelo
    // caminho live, done de fase auto NAO semeia. A reconciliacao DB-first ve o DB na
    // fase 12 com gate aberto (cache) e semeia 1 turno.
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 11, type: 'done' });
    expect(submitMock).toHaveBeenCalledTimes(1);
    // O turno mira a fase do DB (12), nao a fase 11 do evento defasado. A fase viaja
    // na fila como `drivePhase` (identidade estruturada do turno, F7).
    const seededPhase = (submitMock.mock.calls[0][1] as { drivePhase?: number }).drivePhase;
    expect(seededPhase).toBe(12);
  });

  it('C-AC2b: reconciliacao respeita o greeting-gate de B (divergencia durante greeting in-flight NAO fura o gate)', () => {
    // Borda critica: a fase do DB e conversacional FRESCA com o greeting ainda
    // in-flight (gate armado, sem done). A reconciliacao passa por evaluate(), que
    // tem o guard central de B: NAO dispara turno enquanto o greeting nao fecha.
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 2 }); // PRD Generator (auto)
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    vi.advanceTimersByTime(1);
    drainInFlight('proj_a');
    submitMock.mockClear();

    const project = projects.get('proj_a')!;
    // DB avanca para a fase 3 (PRD Validator, conversation) e o started chega (arma o
    // greeting-gate) mas o greeting NAO fechou (sem done).
    project.pipelineCurrentPhase = 3;
    emitPhaseChanged('proj_a', 3, 'started', true);
    submitMock.mockClear(); // o started ja foi represado pelo greeting-gate

    // Evento defasado (done da fase 2 auto): a reconciliacao DB-first ve a fase 3
    // conversacional, mas o greeting da 3 esta in-flight -> o guard central represa.
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 2, type: 'done' });
    expect(submitMock).not.toHaveBeenCalled();

    // So o done do greeting da fase 3 libera o turno serializado (1 turno).
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 3, type: 'done' });
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  it('C-AC2c: sem divergencia live vs DB (live ja semeou a fase fresca) -> reconciliacao nao duplica turno', () => {
    // Quando o evento live JA semeia a fase do DB (mesma fase, gate aberto pelo
    // proprio evento), a reconciliacao nao pode disparar um 2o turno. O one-in-flight
    // + a guarda de divergencia garantem exatamente 1 turno.
    seedProject({ pipelineType: 'development', pipelineCurrentPhase: 3 });
    const coord = makeCoordinator();
    coord.startDrive('proj_a', 'sess_1', 'semi');
    // Arma + fecha greeting da fase 3 e drena.
    emitPhaseChanged('proj_a', 3, 'started', true);
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 3, type: 'done' });
    vi.advanceTimersByTime(1);
    drainInFlight('proj_a');
    submitMock.mockClear();

    // done da fase 3 (conversacional, corrente): o caminho live semeia 1 turno; a
    // reconciliacao na mesma fase sem gate-extra nao duplica.
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 3, type: 'done' });
    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  // =========================================================================
  // C-AC3 (C-03) - a fase OD e faixa silenciosa: a reconciliacao DB-first nunca
  // semeia turno na fase do design (100% do dono na UI ate o lock).
  // =========================================================================

  it('C-AC3: fase OD e faixa silenciosa (reconciliacao DB-first NAO semeia turno na fase do design)', () => {
    // (C-03) O DB esta na fase OD (5). Um evento defasado chega; a reconciliacao
    // DB-first ve a fase OD e NAO semeia (faixa silenciosa ate o lock humano).
    seedProject({
      pipelineType: 'development-v2',
      pipelineCurrentPhase: 4, // engata na fase 4 (Design Plan, auto)
      config: { openDesign: { conversationId: 'conv_od_1' } },
    });
    const coord = makeCoordinator();
    engageDriveOnAutoPhase(coord, 'proj_a', 4);

    const project = projects.get('proj_a')!;
    // DB avanca para a fase 5 (OD).
    project.pipelineCurrentPhase = 5;

    // Evento defasado (done da fase 4 auto): a reconciliacao ve a fase 5 OD e NAO
    // semeia (faixa silenciosa). Tambem nada do caminho live (done de fase auto).
    pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 4, type: 'done' });
    expect(submitMock).not.toHaveBeenCalled();

    // E um phase-changed da propria fase 5 OD tambem nao semeia (faixa silenciosa).
    emitPhaseChanged('proj_a', 5, 'started', true);
    expect(submitMock).not.toHaveBeenCalled();
  });
});
