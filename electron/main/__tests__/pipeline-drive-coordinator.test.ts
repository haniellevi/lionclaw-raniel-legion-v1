/**
 * pipeline-drive-coordinator.test.ts
 *
 * SPEC orchestrator-pipeline-control, S9 (b) — o CORACAO do drive.
 *
 * Mocka o `db` (estado em RAM), `chat-push`, `activity-log`, `orchestrator`
 * (submitMessage), `electron` e o `pipeline-control-core.resolvePendingQuestion`.
 * O bus de eventos (pipeline-event-bus), o lock global (drive-lock) e as tabelas
 * de fases (src/types/pipeline) sao REAIS, para exercitar o fluxo event-driven de
 * verdade.
 *
 * Cobre:
 *  - startDrive / lock global (1 drive por vez) / boot-recovery (awaiting-human).
 *  - decisao semi vs full: gate de alto risco escala MESMO em full.
 *  - requiresHuman -> awaiting-human (handoff temporario) sem disparar turno.
 *  - anti-runaway: max-turns por fase e budget de tokens -> escala + para o drive.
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
// O coordinator faz `import('./telegram-bridge')` em escalate e announceDesignBand.
// Mockamos para nao carregar node-telegram-bot-api e para asserir o aviso de handoff.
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
  // (Parte D) O snapshot de ociosidade do tick le o gate de phase-changed daqui.
  // Mock retorna null (sem gate cacheado) - suficiente para o snapshot do tick.
  getCachedPhaseChanged: vi.fn(() => null),
}));

// ---- Imports after mocks ----
import { pushAssistantMessage, pushDrivePaused } from '../chat-push';
import { notifyDriveHandoff } from '../telegram-bridge';
import { submitMessage } from '../orchestrator';
import { pipelineEventBus } from '../pipeline-event-bus';
import { _resetDriveLockForTesting, activeDriveProjectId } from '../drive-lock';
import {
  PipelineDriveCoordinator,
  MAX_ORCHESTRATOR_TURNS_PER_PHASE,
  MAX_TURNS_PER_DRIVE,
  DRIVE_TOKEN_BUDGET,
  DRIVE_TICK_INTERVAL_MS,
} from '../pipeline-drive-coordinator';
import {
  reportDriveTurnUsage,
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
const pausedMock = pushDrivePaused as Mock;
const tgHandoffMock = notifyDriveHandoff as Mock;

describe('PipelineDriveCoordinator (SPEC 4.4/4.5/4.6, S9-b)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    projects.clear();
    pipelineEventBus._resetForTesting();
    _resetDriveLockForTesting();
    _resetDriveUsageSinkForTesting();
  });

  // -------------------------------------------------------------------------
  // startDrive + lock global + first turn
  // -------------------------------------------------------------------------

  describe('startDrive', () => {
    it('inicia o drive, grava DriveState e dispara o 1o turno', () => {
      seedProject({ pipelineCurrentPhase: 1 }); // fase 1 = Discovery (conversation)
      const coord = makeCoordinator();

      const res = coord.startDrive('proj_a', 'sess_1', 'semi');

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.drive.driver).toBe('orchestrator');
        expect(res.drive.status).toBe('driving');
        expect(res.drive.mode).toBe('semi');
        expect(res.drive.sessionId).toBe('sess_1');
      }
      expect(activeDriveProjectId()).toBe('proj_a');
      // 1o turno enfileirado no desktop lane com origin:'system-event'.
      expect(submitMock).toHaveBeenCalledTimes(1);
      const [prompt, opts] = submitMock.mock.calls[0];
      expect(prompt).toContain('[DRIVE DE PIPELINE]');
      expect(opts).toMatchObject({ sessionId: 'sess_1', origin: 'system-event' });
    });

    it('erro quando o projeto nao existe', () => {
      const coord = makeCoordinator();
      const res = coord.startDrive('inexistente', 'sess_1', 'semi');
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain('nao encontrado');
    });

    it('lock global: 2o drive (outro projeto) com um ja ativo retorna erro (AC-16)', () => {
      seedProject({ id: 'proj_a' });
      seedProject({ id: 'proj_b' });
      const coord = makeCoordinator();

      const first = coord.startDrive('proj_a', 'sess_1', 'semi');
      expect(first.ok).toBe(true);

      const second = coord.startDrive('proj_b', 'sess_2', 'semi');
      expect(second.ok).toBe(false);
      if (!second.ok) expect(second.error).toContain('ja existe um drive ativo');
      // O lock continua no primeiro.
      expect(activeDriveProjectId()).toBe('proj_a');
    });
  });

  // -------------------------------------------------------------------------
  // boot-recovery (AC-20)
  // -------------------------------------------------------------------------

  describe('recoverInterruptedDrives (AC-20)', () => {
    it('drive "driving" no boot vira awaiting-human e posta no chat (nao retoma sozinho)', () => {
      seedProject({
        config: {
          drive: {
            driver: 'orchestrator',
            status: 'driving',
            handoff: 'none',
            mode: 'full',
            sessionId: 'sess_1',
            requiresHumanPhases: [],
          },
        },
      });
      const coord = new PipelineDriveCoordinator(() => null);
      coord.start();

      coord.recoverInterruptedDrives();

      const drive = fakeGetDriveState('proj_a');
      expect(drive?.status).toBe('awaiting-human');
      // Postou a mensagem de retomada no chat (K1).
      expect(pushMock).toHaveBeenCalledTimes(1);
      expect(pushMock.mock.calls[0][1]).toContain('interrompido pelo restart');
      // NAO disparou turno de drive automatico.
      expect(submitMock).not.toHaveBeenCalled();
    });

    it('drive ja stopped/human NAO e tocado pelo recovery', () => {
      seedProject({
        id: 'proj_human',
        config: {
          drive: {
            driver: 'human',
            status: 'stopped',
            handoff: 'permanent',
            mode: 'semi',
            sessionId: 'sess_1',
            requiresHumanPhases: [],
          },
        },
      });
      const coord = new PipelineDriveCoordinator(() => null);
      coord.start();
      coord.recoverInterruptedDrives();

      expect(fakeGetDriveState('proj_human')?.status).toBe('stopped');
      expect(pushMock).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // decisao semi vs full: gate de alto risco escala mesmo em full
  // -------------------------------------------------------------------------

  // (C-02) A politica de control gate substituiu o "high risk" GLOBAL: SEMI escala
  // nos control gates (via pipeline_escalate); FULL le/avalia/decide nos control
  // gates (justificativa) e escala se divergir; human gate cede sempre.
  describe('semi vs full + control gate (C-02)', () => {
    it('SEMI: dispara turno em fase conversacional com prompt mandando escalar control gate via pipeline_escalate', () => {
      // development fase 1 = Discovery (conversation, NAO control gate)
      seedProject({ pipelineCurrentPhase: 1 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');

      expect(submitMock).toHaveBeenCalledTimes(1);
      const prompt = submitMock.mock.calls[0][0] as string;
      expect(prompt).toContain('Modo SEMI');
      expect(prompt).toContain('CONTROL GATES');
      expect(prompt).toContain('pipeline_escalate');
    });

    it('FULL em fase que NAO e control gate: prompt permite aprovar baixo risco sozinho', () => {
      // development fase 1 = Discovery (conversation, NAO control gate)
      seedProject({ pipelineCurrentPhase: 1 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'full');

      const prompt = submitMock.mock.calls[0][0] as string;
      expect(prompt).toContain('Modo FULL');
      expect(prompt).toContain('gates de BAIXO risco voce aprova sozinho');
      // Fase 1 nao e control gate: sem o aviso especifico de control gate.
      expect(prompt).not.toContain('a fase atual e um CONTROL GATE');
    });

    it('FULL em CONTROL GATE (PRD Validator) manda LER+AVALIAR+DECIDIR, nao "sempre escale"', () => {
      // development fase 3 = PRD Validator (conversation, CONTROL GATE)
      seedProject({ pipelineCurrentPhase: 3 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'full');

      const prompt = submitMock.mock.calls[0][0] as string;
      expect(prompt).toContain('Modo FULL');
      // O FULL avalia e decide (com justificativa); escala SO se divergir.
      expect(prompt).toContain('a fase atual e um CONTROL GATE');
      expect(prompt).toContain('LEIA o artefato');
      expect(prompt).toContain('justificativa');
      expect(prompt).toContain('pipeline_escalate');
      // A enumeracao antiga de "GATE DE ALTO RISCO / sempre escale" sumiu.
      expect(prompt).not.toContain('GATE DE ALTO RISCO');
    });

    it('SEMI em CONTROL GATE (PRD Validator): escala via pipeline_escalate', () => {
      seedProject({ pipelineCurrentPhase: 3 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');

      const prompt = submitMock.mock.calls[0][0] as string;
      expect(prompt).toContain('Modo SEMI');
      expect(prompt).toContain('a fase atual e um CONTROL GATE');
      expect(prompt).toContain('pipeline_escalate');
    });
  });

  // -------------------------------------------------------------------------
  // (C-03) Fase OD (open-design-studio, dev-v2 fase 5) e a FAIXA SILENCIOSA: a
  // fase do design e 100% do dono na UI (ele escolhe provider/modelo, inicia a
  // geracao e trava o layout). O motorista NAO semeia turno algum nas fases 4-7,
  // NAO da GO e NAO cede o volante (handoffTemporary). open-design-studio fica
  // FORA do requiresHuman (ceder traria o drive de volta cedo nas fases 6/7). O
  // drive apenas DORME; e acordado no primeiro ponto acionavel pos-lock (fase 8
  // Database), pelo phase-changed daquela fase (mecanismo existente).
  // -------------------------------------------------------------------------

  describe('fase OD (C-03): faixa silenciosa, zero turno, sem handoffTemporary', () => {
    it('entrada na fase OD NAO dispara turno (faixa silenciosa, drive segue driving)', () => {
      // dev-v2 fase 5 = Open Design Studio (conversational, NAO requiresHuman).
      seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 5 });
      const coord = makeCoordinator();

      const res = coord.startDrive('proj_a', 'sess_1', 'semi');
      expect(res.ok).toBe(true);
      if (res.ok) {
        // open-design-studio (fase 5) fica FORA do requiresHuman; design-lock (6)
        // segue mapeado mas e fase AUTO (nunca alcanca o gate requiresHuman).
        expect(res.drive.requiresHumanPhases).not.toContain(5);
        expect(res.drive.requiresHumanPhases).toContain(6);
      }

      // O drive permanece DIRIGINDO (nao cede o volante) e NAO semeia turno: a fase
      // do design e 100% do dono na UI.
      const drive = fakeGetDriveState('proj_a');
      expect(drive?.status).toBe('driving');
      expect(drive?.handoff).toBe('none');
      expect(submitMock).not.toHaveBeenCalled();
    });

    // (C-03) Retomada pos-lock: o drive dorme durante a fase OD; o lock do dono
    // avanca o pipe e o phase-changed da primeira fase acionavel (fase 8 Database,
    // conversacional) semeia o proximo turno - sem handoff, sem mecanismo novo.
    it('retoma no primeiro ponto acionavel pos-lock com o drive ainda driving', () => {
      vi.useFakeTimers();
      try {
        const project = seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 5 });
        const coord = makeCoordinator();
        coord.startDrive('proj_a', 'sess_1', 'semi');

        // (C-03) A fase OD nao semeia: zero turno na entrada; drive segue driving.
        expect(fakeGetDriveState('proj_a')?.status).toBe('driving');
        expect(submitMock).not.toHaveBeenCalled();
        // (Parte D) advanceTimersByTime(1): flusha qualquer setTimeout(0) sem
        // disparar o tick de reconciliacao (e seu re-arme).
        vi.advanceTimersByTime(1);
        submitMock.mockClear();

        // O dono trava o Design Lock na UI; o engine encadeia 6/7 (auto) sem turno
        // e o phase-changed da fase 8 (Database, conversacional) chega pelo bus.
        project.pipelineCurrentPhase = 8;
        pipelineEventBus.emit('pipeline:phase-changed', {
          projectId: 'proj_a',
          phase: 8,
          status: 'started',
          awaitingUser: true,
        });
        // (Parte B / greeting-gate) Numa fase conversacional FRESCA o turno SO
        // dispara depois do stream done do greeting daquela fase (serializacao do
        // BUG-1). O greeting da fase 8 fecha e libera o turno serializado.
        pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 8, type: 'done' });

        // Drive segue dirigindo (nunca cedeu) e dispara o turno na fase 8.
        const drive = fakeGetDriveState('proj_a');
        expect(drive?.status).toBe('driving');
        expect(drive?.handoff).toBe('none');
        expect(activeDriveProjectId()).toBe('proj_a');
        expect(submitMock).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    // (C-03) Re-eventos da fase 5 (ex: rejeicao do lock no loop de auto-correct,
    // que reemite phase-changed {phase:5, awaitingUser:true}) NAO disparam turno: a
    // faixa silenciosa vale para qualquer status/evento na fase OD, com ou sem GO.
    it('re-entrada na fase OD (qualquer status) NAO dispara turno (faixa silenciosa)', () => {
      vi.useFakeTimers();
      try {
        seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 5 });
        const coord = makeCoordinator();
        coord.startDrive('proj_a', 'sess_1', 'semi');
        // Entrada na fase OD nao semeou nada (faixa silenciosa).
        expect(submitMock).not.toHaveBeenCalled();
        // (Parte D) advanceTimersByTime(1): flusha o setTimeout(0) sem disparar o tick.
        vi.advanceTimersByTime(1);
        submitMock.mockClear();

        // Rejeicao do lock reemite phase-changed da fase 5 com awaitingUser:true.
        pipelineEventBus.emit('pipeline:phase-changed', {
          projectId: 'proj_a',
          phase: 5,
          status: 'running',
          awaitingUser: true,
        });

        // Faixa silenciosa: ZERO turno; o drive segue dirigindo (estado intacto).
        expect(submitMock).not.toHaveBeenCalled();
        expect(fakeGetDriveState('proj_a')?.status).toBe('driving');
      } finally {
        vi.useRealTimers();
      }
    });

    // Fase auto pos-lock (Design Lock, fase 6) NAO semeia turno mesmo dirigindo:
    // o guard de fase auto sem awaitingUser retorna antes do evaluate.
    it('fase auto pos-lock (Design Lock) nao dispara turno do drive', () => {
      const project = seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 5 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');
      submitMock.mockClear();

      // Fase 6 (Design Lock, auto): phase-changed sem awaitingUser -> nenhum turno.
      project.pipelineCurrentPhase = 6;
      pipelineEventBus.emit('pipeline:phase-changed', {
        projectId: 'proj_a',
        phase: 6,
        status: 'started',
        awaitingUser: false,
      });
      expect(submitMock).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // (C-02) "Iniciar desenvolvimento": a transicao REAL para uma fase de TIPO loop
  // (Coder) ENCERRA a direcao. O loop coder/evaluator roda sozinho; o motorista
  // nao fica aprovando checkpoints do loop. stopDrive: drive -> 'stopped', tick
  // cancelado, lock liberado.
  // -------------------------------------------------------------------------

  describe('stopDrive ao soltar o Coder (C-02)', () => {
    it('transicao para fase de tipo loop (Coder) para o drive e libera o lock', () => {
      vi.useFakeTimers();
      try {
        // development: comeca dirigindo numa fase conversacional (1 = Discovery).
        const project = seedProject({ pipelineType: 'development', pipelineCurrentPhase: 1 });
        const coord = makeCoordinator();
        coord.startDrive('proj_a', 'sess_1', 'full');
        expect(fakeGetDriveState('proj_a')?.status).toBe('driving');
        expect(activeDriveProjectId()).toBe('proj_a');
        vi.advanceTimersByTime(1); // libera a trava reentrante do 1o turno
        submitMock.mockClear();

        // O pipe chega na fase 13 (Coder, type 'loop') - "iniciar desenvolvimento".
        project.pipelineCurrentPhase = 13;
        pipelineEventBus.emit('pipeline:phase-changed', {
          projectId: 'proj_a',
          phase: 13,
          status: 'started',
          awaitingUser: false,
        });

        // Drive ENCERROU: status 'stopped', lock liberado, e NENHUM turno disparado
        // na entrada do loop (o motorista nao conduz o loop).
        expect(fakeGetDriveState('proj_a')?.status).toBe('stopped');
        expect(activeDriveProjectId()).toBeNull();
        expect(submitMock).not.toHaveBeenCalled();

        // O tick tambem foi cancelado junto: avancar o tempo do tick nao dispara
        // nenhuma ronda (o drive parou).
        vi.advanceTimersByTime(DRIVE_TICK_INTERVAL_MS * 2);
        expect(submitMock).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // -------------------------------------------------------------------------
  // anti-runaway (AC-12)
  // -------------------------------------------------------------------------

  describe('anti-runaway (AC-12)', () => {
    it('max-turns por fase: apos o teto, escala + para o drive (lock liberado)', () => {
      // fase 1 conversacional; cada done re-dispara o evaluate na mesma fase.
      // A trava reentrante `reacting` libera num setTimeout(0); usamos fake timers
      // ANTES do startDrive para capturar TODOS esses timers e avancar entre eventos.
      vi.useFakeTimers();
      try {
        seedProject({ pipelineCurrentPhase: 1 });
        const coord = makeCoordinator();
        coord.startDrive('proj_a', 'sess_1', 'semi'); // 1o turno (turnsThisPhase=1)
        vi.advanceTimersByTime(1); // libera a trava do 1o turno

        // Cada pipeline:stream {type:'done'} reavalia a mesma fase -> +1 turno,
        // ate exceder o teto e cair no ramo anti-loop (escala + stop).
        for (let i = 0; i < MAX_ORCHESTRATOR_TURNS_PER_PHASE + 2; i++) {
          pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 1, type: 'done' });
          vi.advanceTimersByTime(1); // libera a trava reentrante (setTimeout 0)
        }
      } finally {
        vi.useRealTimers();
      }

      // Estourou o teto -> escalou com STOP. O drive parou e o lock foi liberado.
      const drive = fakeGetDriveState('proj_a');
      expect(drive?.status).toBe('stopped');
      expect(activeDriveProjectId()).toBeNull();
      // A ultima mensagem postada e o aviso de anti-loop.
      const lastPush = pushMock.mock.calls.at(-1)?.[1] as string;
      expect(lastPush).toContain('anti-loop');
    });

    it('budget de tokens: sprint-complete acima do budget escala + para o drive', () => {
      seedProject({ pipelineType: 'development', pipelineCurrentPhase: 13 }); // fase loop (Coder)
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'full');
      submitMock.mockClear();
      pushMock.mockClear();

      // Um sprint que sozinho estoura o budget.
      pipelineEventBus.emit('pipeline:sprint-complete', {
        projectId: 'proj_a',
        sprintIndex: 0,
        sprintName: 'S0',
        verdict: 'passed',
        metrics: { totalTokens: DRIVE_TOKEN_BUDGET + 1 },
      });

      const drive = fakeGetDriveState('proj_a');
      expect(drive?.status).toBe('stopped');
      expect(activeDriveProjectId()).toBeNull();
      // Notificou o sprint E o estouro de budget.
      const messages = pushMock.mock.calls.map((c) => c[1] as string);
      expect(messages.some((m) => m.includes('budget de tokens'))).toBe(true);
    });

    // FX2-b: teto GLOBAL de turnos por drive (alem do teto por-fase). Avancamos
    // de fase a cada turno para NUNCA bater o teto por-fase, isolando o global.
    it('teto global de turnos por drive: estourar MAX_TURNS_PER_DRIVE escala + para', () => {
      vi.useFakeTimers();
      try {
        const project = seedProject({ pipelineType: 'development', pipelineCurrentPhase: 1 });
        const coord = makeCoordinator();
        coord.startDrive('proj_a', 'sess_1', 'semi'); // 1o turno (drive=1)
        vi.advanceTimersByTime(1);

        // development: fases 1 e 3 sao conversacionais (Discovery / PRD Validator).
        // Alternamos entre elas para resetar turnsThisPhase a cada transicao, sem
        // nunca bater o teto por-fase, ate o teto GLOBAL estourar.
        for (let i = 0; i < MAX_TURNS_PER_DRIVE + 2; i++) {
          const phase = i % 2 === 0 ? 3 : 1;
          project.pipelineCurrentPhase = phase;
          pipelineEventBus.emit('pipeline:phase-changed', {
            projectId: 'proj_a',
            phase,
            status: 'started',
            awaitingUser: true,
          });
          // (Parte B / greeting-gate) Numa fase conversacional FRESCA o turno SO
          // dispara apos o stream done do greeting (serializacao do BUG-1). Fecha o
          // greeting para liberar o turno. Pos-done a mesma fase nao rearma, entao
          // re-visitas a 3/1 ja nao armam o gate.
          pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase, type: 'done' });
          vi.advanceTimersByTime(1);
          if (fakeGetDriveState('proj_a')?.status === 'stopped') break;
        }
      } finally {
        vi.useRealTimers();
      }

      const drive = fakeGetDriveState('proj_a');
      expect(drive?.status).toBe('stopped');
      expect(activeDriveProjectId()).toBeNull();
      const lastPush = pushMock.mock.calls.at(-1)?.[1] as string;
      expect(lastPush).toContain('neste drive');
    });

    // FX2-b: tokens dos turnos CONVERSACIONAIS de drive entram no budget agregado.
    it('drive-turn usage: tokens de turno de drive somam no budget e estouram', () => {
      seedProject({ pipelineType: 'development', pipelineCurrentPhase: 1 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'full');
      submitMock.mockClear();
      pushMock.mockClear();

      // Um turno de drive que sozinho estoura o budget (publicado pelo sink).
      reportDriveTurnUsage('sess_1', DRIVE_TOKEN_BUDGET + 1);

      const drive = fakeGetDriveState('proj_a');
      expect(drive?.status).toBe('stopped');
      expect(activeDriveProjectId()).toBeNull();
      const messages = pushMock.mock.calls.map((c) => c[1] as string);
      expect(messages.some((m) => m.includes('budget de tokens'))).toBe(true);
    });

    // FX2-b: usage de OUTRA sessao (nao a do drive) nao afeta o budget.
    it('drive-turn usage: report de sessao diferente do drive e ignorado', () => {
      seedProject({ pipelineType: 'development', pipelineCurrentPhase: 1 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'full');

      reportDriveTurnUsage('sess_OUTRA', DRIVE_TOKEN_BUDGET + 1);

      // O drive continua dirigindo; o budget nao foi tocado.
      expect(fakeGetDriveState('proj_a')?.status).toBe('driving');
      expect(activeDriveProjectId()).toBe('proj_a');
    });
  });

  // -------------------------------------------------------------------------
  // (C-02 / C-04) Escalada explicita pelo orquestrador (tool pipeline_escalate):
  // o motorista cede ao humano por DECISAO propria. Criterio de aceite (verificavel):
  // getDriveState(projectId).status === 'awaiting-human' apos pipeline_escalate.
  // Aqui exercitamos o caminho fim-a-fim do ESTADO (escalateFromOrchestrator ->
  // escalate sem stop -> setDriveState awaiting-human), nao so o gate de caller
  // (coberto em pipeline-control-caller-gate.test.ts) nem o texto (seeded prompts).
  // -------------------------------------------------------------------------

  describe('escalateFromOrchestrator (C-02/C-04, awaiting-human)', () => {
    it('com drive ativo: escala -> getDriveState fica awaiting-human (pausa, sem stop)', () => {
      seedProject({ pipelineCurrentPhase: 3 }); // PRD Validator (control gate)
      const coord = makeCoordinator();
      const started = coord.startDrive('proj_a', 'sess_1', 'semi');
      expect(started.ok).toBe(true);
      expect(fakeGetDriveState('proj_a')?.status).toBe('driving');
      pushMock.mockClear();

      const res = coord.escalateFromOrchestrator('proj_a', 'PRD pronto, cedo a decisao a voce.');

      expect(res.ok).toBe(true);
      // O estado transita para awaiting-human (PAUSA, nao stopped): assert do criterio.
      expect(fakeGetDriveState('proj_a')?.status).toBe('awaiting-human');
      // Pausa preserva o lock (ainda e o drive ativo) para o C-07 retomar depois.
      expect(activeDriveProjectId()).toBe('proj_a');
      // Postou a mensagem de escalada no chat (K1).
      expect(pushMock).toHaveBeenCalledTimes(1);
      expect(pushMock.mock.calls[0][1]).toContain('cedo a decisao');
    });

    it('sem drive ativo: escalateFromOrchestrator retorna {ok:false} (nada a pausar)', () => {
      seedProject({ pipelineCurrentPhase: 3 });
      const coord = makeCoordinator();
      // Nunca startDrive: nao ha rt vivo dirigindo este projeto.
      const res = coord.escalateFromOrchestrator('proj_a', 'msg');
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain('nenhum drive ativo');
    });
  });

  // -------------------------------------------------------------------------
  // ignora projetos NAO dirigidos (so reage ao drive ativo)
  // -------------------------------------------------------------------------

  describe('isolamento', () => {
    it('eventos de um projeto SEM drive ativo sao ignorados', () => {
      seedProject({ id: 'proj_sem_drive', pipelineCurrentPhase: 1 });
      makeCoordinator();

      pipelineEventBus.emit('pipeline:stream', {
        projectId: 'proj_sem_drive',
        phase: 1,
        type: 'done',
      });

      expect(submitMock).not.toHaveBeenCalled();
      expect(pushMock).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // (W2.2/W2.3) Coalescing do gate um-turno-em-voo + sinal de fim de turno.
  // -------------------------------------------------------------------------

  /** driveTurnId do N-esimo turno semeado (lido das options do submitMessage). */
  function driveTurnIdOfCall(n: number): string {
    const opts = submitMock.mock.calls[n]?.[1] as { driveTurnId?: string } | undefined;
    return opts?.driveTurnId ?? '';
  }

  // Helper: libera a trava reentrante `reacting` (setTimeout 0) do ultimo turno
  // semeado, para que os proximos eventos cheguem ao gate one-in-flight (e nao
  // sejam barrados pela trava reentrante ANTES dele). Usa fake timers.
  function flushReacting(): void {
    vi.advanceTimersByTime(1);
  }

  describe('coalescing + turn-complete (W2.2/W2.3)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('W2-AC1: evento durante turno em voo -> UM follow-up apos o turno encerrar', () => {
      seedProject({ pipelineCurrentPhase: 1 }); // fase 1 conversacional
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi'); // 1o turno (gate fechado)
      flushReacting(); // libera a trava reentrante do 1o turno
      expect(submitMock).toHaveBeenCalledTimes(1);
      const turn1 = driveTurnIdOfCall(0);

      // Dois eventos chegam COM o turno ainda em voo: o gate retem e COALESCE em
      // UM follow-up (o segundo so atualiza o motivo, nao empilha).
      pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 1, type: 'done' });
      pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 1, type: 'done' });
      // Nenhum turno novo enquanto o 1o nao encerra.
      expect(submitMock).toHaveBeenCalledTimes(1);

      // Turno 1 encerra (sinal runtime-agnostico). Dispara EXATAMENTE UM follow-up.
      reportDriveTurnComplete('proj_a', turn1);
      expect(submitMock).toHaveBeenCalledTimes(2);
    });

    it('W2-AC8: turn-complete de turno DEFASADO nao limpa o gate do turno novo', () => {
      seedProject({ pipelineCurrentPhase: 1 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi'); // turno 1 em voo
      flushReacting();
      const turn1 = driveTurnIdOfCall(0);

      // Complete de um id que NAO e o corrente (turno defasado descartado pelo F7,
      // chegou atras de mensagens do usuario). Deve ser IGNORADO: gate intacto.
      reportDriveTurnComplete('proj_a', 'proj_a:999');
      // Um evento chega com o (ainda) turno 1 em voo: coalesce, nao dispara.
      pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 1, type: 'done' });
      expect(submitMock).toHaveBeenCalledTimes(1);

      // Agora o complete CORRETO chega: libera o gate e dispara o follow-up.
      reportDriveTurnComplete('proj_a', turn1);
      expect(submitMock).toHaveBeenCalledTimes(2);
    });

    it('driveTurnId NUNCA recicla apos stop -> re-engage (contador global, gate intacto)', () => {
      // Regressao: stopDrive APAGA o rt de `states`. Se o seq do id viesse do rt,
      // o re-engage recriaria com seq=0 e RECICLARIA `proj:N` - um complete antigo
      // poderia liberar o gate de um turno novo. O contador GLOBAL do coordinator
      // sobrevive ao stop, entao o id e estritamente crescente.
      seedProject({ pipelineCurrentPhase: 1 });
      const coord = makeCoordinator();

      coord.startDrive('proj_a', 'sess_1', 'semi'); // turno do 1o drive
      flushReacting();
      const turnA = driveTurnIdOfCall(0);
      expect(turnA).not.toBe('');

      // Humano PARA o drive: stopDrive apaga o rt (states.delete).
      coord.stopDrive('proj_a', 'teste');
      submitMock.mockClear();

      // Re-engaja: startDrive cria rt FRESCO. O turno disparado tem id NOVO.
      coord.startDrive('proj_a', 'sess_1', 'semi'); // turno do 2o drive
      flushReacting();
      const turnB = driveTurnIdOfCall(0);
      expect(turnB).not.toBe('');

      // Ids DIFERENTES: o namespace nao foi reciclado.
      expect(turnB).not.toBe(turnA);

      // Belt-and-suspenders: um complete com o id ANTIGO (turno do 1o drive ainda
      // na fila) NAO libera o gate do turno NOVO em voo.
      pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 1, type: 'done' });
      expect(submitMock).toHaveBeenCalledTimes(1); // turno novo em voo; evento coalesce
      reportDriveTurnComplete('proj_a', turnA); // id ANTIGO -> ignorado (id nao bate)
      expect(submitMock).toHaveBeenCalledTimes(1); // gate intacto, sem follow-up espurio
      reportDriveTurnComplete('proj_a', turnB); // id corrente -> libera + follow-up
      expect(submitMock).toHaveBeenCalledTimes(2);
    });

    it('W2-AC7: turn-complete + usage + phase-changed do mesmo turno = UM follow-up', () => {
      seedProject({ pipelineCurrentPhase: 1 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi'); // turno 1 em voo
      flushReacting();
      const turn1 = driveTurnIdOfCall(0);

      // Evento em voo -> coalesce 1 follow-up.
      pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 1, type: 'done' });
      expect(submitMock).toHaveBeenCalledTimes(1);

      // TRES caminhos de liberacao do MESMO turno chegam: o follow-up so dispara
      // UMA vez (o primeiro consome o pendingFollowup; os demais veem null).
      reportDriveTurnComplete('proj_a', turn1); // turn-complete
      reportDriveTurnUsage('sess_1', 10); // usage Claude SDK
      pipelineEventBus.emit('pipeline:phase-changed', {
        projectId: 'proj_a',
        phase: 1,
        status: 'started',
        awaitingUser: true,
      });
      // 1 turno inicial + 1 follow-up = 2 (nunca 3 ou 4).
      expect(submitMock).toHaveBeenCalledTimes(2);
    });

    it('W2-AC4: turno sem usage (codex/lion) libera o gate no turn-complete (sem timeout)', () => {
      // Sem reportDriveTurnUsage nem phase-changed: SO o turn-complete libera. Os
      // timers nao avancam 10min (TURN_INFLIGHT_TIMEOUT_MS); se o gate dependesse
      // dele o follow-up nunca chegaria neste tick.
      seedProject({ pipelineCurrentPhase: 1 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'full'); // turno 1
      flushReacting();
      const turn1 = driveTurnIdOfCall(0);

      pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 1, type: 'done' });
      expect(submitMock).toHaveBeenCalledTimes(1);

      reportDriveTurnComplete('proj_a', turn1);
      expect(submitMock).toHaveBeenCalledTimes(2);
    });

    it('W2-AC5: turno abortado/com erro libera o gate pelo caminho finally', () => {
      // No orchestrator (processQueue), o try/finally em volta do executeQuery
      // emite reportDriveTurnComplete MESMO quando o turno aborta (AbortError) ou
      // lanca erro: o turno nunca chega a reportar tokens (sem reportDriveTurnUsage)
      // nem a agir mudando a fase (sem phase-changed). So o sinal runtime-agnostico
      // do finally libera o gate. Aqui simulamos exatamente esse cenario: o evento
      // em voo coalesce e o UNICO sinal que chega e o turn-complete do finally.
      seedProject({ pipelineCurrentPhase: 1 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi'); // turno 1 em voo
      flushReacting();
      const turn1 = driveTurnIdOfCall(0);

      pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 1, type: 'done' });
      // Gate ainda fechado: nenhum turno novo enquanto o 1o esta em voo.
      expect(submitMock).toHaveBeenCalledTimes(1);

      // Turno abortou/errou: NENHUM usage, NENHUM phase-changed. So o finally
      // emite o complete -> libera o gate e dispara o follow-up coalescido.
      reportDriveTurnComplete('proj_a', turn1);
      expect(submitMock).toHaveBeenCalledTimes(2);
    });

    it('sem follow-up pendente: turn-complete so libera o gate (nenhum turno extra)', () => {
      seedProject({ pipelineCurrentPhase: 1 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi'); // turno 1
      flushReacting();
      const turn1 = driveTurnIdOfCall(0);

      // Nenhum evento chegou em voo: nada coalescido. O complete so abre o gate.
      reportDriveTurnComplete('proj_a', turn1);
      expect(submitMock).toHaveBeenCalledTimes(1);
    });

    it('W2-AC6: turno descartado pelo guard F7 emite turn-complete', () => {
      // O branch de descarte do orchestrator (processQueue) chama
      // reportDriveTurnComplete com o id do turno DESCARTADO. Aqui simulamos esse
      // sinal: se for o turno corrente, libera; se nao, e ignorado (W2-AC8 acima).
      seedProject({ pipelineCurrentPhase: 1 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');
      flushReacting();
      const turn1 = driveTurnIdOfCall(0);
      pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 1, type: 'done' });

      // Sinal vindo do branch de descarte F7 (mesma funcao, runtime-agnostica).
      reportDriveTurnComplete('proj_a', turn1);
      expect(submitMock).toHaveBeenCalledTimes(2);
    });
  });

  // -------------------------------------------------------------------------
  // (C-07) Retomada multi-canal pelo CHAT PRINCIPAL: tryInterceptChatForDrive.
  // -------------------------------------------------------------------------

  describe('tryInterceptChatForDrive (C-07)', () => {
    it('drive awaiting-human na sessao ativa: intercepta -> resumeDrive (driving) e retorna true', () => {
      seedProject({ pipelineCurrentPhase: 3 }); // control gate
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');
      // Escala (control gate semi) -> awaiting-human.
      coord.escalateFromOrchestrator('proj_a', 'cedo a voce');
      expect(fakeGetDriveState('proj_a')?.status).toBe('awaiting-human');
      submitMock.mockClear();

      const intercepted = coord.tryInterceptChatForDrive('sess_1', 'pode tocar');

      expect(intercepted).toBe(true);
      // resumeDrive re-engajou: o drive volta a driving e dispara o turno (consome
      // o human-interject).
      expect(fakeGetDriveState('proj_a')?.status).toBe('driving');
      expect(submitMock).toHaveBeenCalledTimes(1);
    });

    it('sessao DIFERENTE da do drive: NAO intercepta (retorna false)', () => {
      seedProject({ pipelineCurrentPhase: 3 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');
      coord.escalateFromOrchestrator('proj_a', 'cedo a voce');
      expect(fakeGetDriveState('proj_a')?.status).toBe('awaiting-human');

      // Outra sessao de chat: nao casa o filtro sessionId.
      expect(coord.tryInterceptChatForDrive('sess_OUTRA', 'oi')).toBe(false);
      // Drive segue pausado (nao retomou).
      expect(fakeGetDriveState('proj_a')?.status).toBe('awaiting-human');
    });

    it('drive DRIVING (nao awaiting-human): NAO intercepta (so awaiting-human retoma)', () => {
      seedProject({ pipelineCurrentPhase: 1 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');
      expect(fakeGetDriveState('proj_a')?.status).toBe('driving');

      expect(coord.tryInterceptChatForDrive('sess_1', 'oi')).toBe(false);
    });

    it('drive STOPPED/encerrado: NUNCA reengaja (retorna false)', () => {
      seedProject({ pipelineCurrentPhase: 1 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');
      coord.stopDrive('proj_a', 'teste');
      expect(fakeGetDriveState('proj_a')?.status).toBe('stopped');

      expect(coord.tryInterceptChatForDrive('sess_1', 'oi')).toBe(false);
      expect(fakeGetDriveState('proj_a')?.status).toBe('stopped');
    });
  });

  // -------------------------------------------------------------------------
  // (C-08) Sinal terminal de pausa do chat lane (pushDrivePaused) no escalate.
  // -------------------------------------------------------------------------

  describe('pushDrivePaused no escalate (C-08)', () => {
    it('escalateFromOrchestrator emite pushDrivePaused (limpa o relogio do chat)', () => {
      seedProject({ pipelineCurrentPhase: 3 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');
      pausedMock.mockClear();

      coord.escalateFromOrchestrator('proj_a', 'cedo a voce');

      expect(pausedMock).toHaveBeenCalledTimes(1);
      expect(pausedMock.mock.calls[0][0]).toBe('sess_1');
    });
  });

  // -------------------------------------------------------------------------
  // (C-12 sidecar) Aviso da FAIXA DE DESIGN via transition handler, UMA vez.
  // -------------------------------------------------------------------------

  describe('aviso da faixa de design (C-12 sidecar)', () => {
    it('entrar na fase open-design-studio sob drive dev-v2 avisa UMA vez (chat + Telegram)', async () => {
      // dev-v2: parte na fase 4 (auto, design-plan) e avanca para a 5 (Open Design
      // Studio) sob drive. O transition handler deve disparar o aviso uma vez.
      seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 4 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');
      pushMock.mockClear();
      tgHandoffMock.mockClear();

      // Entra na faixa de design (fase 5 = open-design-studio).
      pipelineEventBus.emit('pipeline:phase-changed', {
        projectId: 'proj_a',
        phase: 5,
        status: 'started',
        awaitingUser: true,
      });
      // Avisou no chat (sincrono).
      expect(pushMock).toHaveBeenCalledTimes(1);
      expect(pushMock.mock.calls[0][1]).toContain('design');
      // E no Telegram (import dinamico do telegram-bridge + .then -> precisa
      // settle o microtask do import; waitFor cobre os ticks necessarios).
      await vi.waitFor(() => expect(tgHandoffMock).toHaveBeenCalledTimes(1));

      // Reentrar na MESMA faixa NAO repete o aviso (designBandAnnounced).
      pushMock.mockClear();
      tgHandoffMock.mockClear();
      pipelineEventBus.emit('pipeline:phase-changed', {
        projectId: 'proj_a',
        phase: 5,
        status: 'started',
        awaitingUser: true,
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(pushMock).not.toHaveBeenCalled();
      expect(tgHandoffMock).not.toHaveBeenCalled();
    });

    it('NAO inicia o Open Design (nenhum turno de orquestrador na faixa de design)', () => {
      seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 4 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');
      submitMock.mockClear();

      pipelineEventBus.emit('pipeline:phase-changed', {
        projectId: 'proj_a',
        phase: 5,
        status: 'started',
        awaitingUser: true,
      });

      // Faixa silenciosa: o orquestrador NAO dispara turno (so avisa).
      expect(submitMock).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // (C-13) Turno de CONCLUSAO enfileirado em pipeline-completed E completed,
  // mesmo apos stopDrive (sessionId persistida), com phase===null.
  // -------------------------------------------------------------------------

  describe('turno de conclusao (C-13)', () => {
    it('pipeline-completed (phase null) apos stopDrive: enfileira UM turno de resumo via sessionId persistida + dispara Telegram (C-13)', async () => {
      seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 16 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');
      // "Iniciar desenvolvimento": stopDrive apaga o rt vivo, mas o config.drive
      // persistido (com sessionId) sobrevive.
      coord.stopDrive('proj_a', 'desenvolvimento-iniciado');
      expect(fakeGetDriveState('proj_a')?.status).toBe('stopped');
      expect(fakeGetDriveState('proj_a')?.sessionId).toBe('sess_1');
      submitMock.mockClear();
      tgHandoffMock.mockClear();

      // Conclusao empurrada pelo engine.
      pipelineEventBus.emit('pipeline:phase-changed', {
        projectId: 'proj_a',
        phase: null,
        status: 'pipeline-completed',
        awaitingUser: false,
      });

      expect(submitMock).toHaveBeenCalledTimes(1);
      const seeded = submitMock.mock.calls[0][0] as string;
      expect(seeded).toContain('CONCLUIR');
      const opts = submitMock.mock.calls[0][1] as { sessionId?: string; origin?: string };
      expect(opts.sessionId).toBe('sess_1');
      expect(opts.origin).toBe('system-event');

      // (C-13) O Telegram da conclusao sai DETERMINISTICAMENTE pelo coordinator
      // (reusa notifyDriveHandoff/C-12), nao depende do orquestrador. Import dinamico
      // do telegram-bridge + .then -> precisa settle o microtask; waitFor cobre.
      await vi.waitFor(() => expect(tgHandoffMock).toHaveBeenCalledTimes(1));
      expect(tgHandoffMock.mock.calls[0][0]).toContain('concluiu');
    });

    it("status 'completed' (advancePhase, phase null) tambem enfileira o turno de conclusao", () => {
      seedProject({ pipelineType: 'development', pipelineCurrentPhase: 1 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');
      coord.stopDrive('proj_a', 'teste');
      submitMock.mockClear();

      pipelineEventBus.emit('pipeline:phase-changed', {
        projectId: 'proj_a',
        phase: null,
        status: 'completed',
        awaitingUser: false,
      });

      expect(submitMock).toHaveBeenCalledTimes(1);
    });

    it("'completed' com phase != null (efeito colateral do Design Lock no OD) NAO enfileira", () => {
      seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 5 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');
      submitMock.mockClear();

      // Lock do OD emite {phase: 5 (ODS), status:'completed'} - NAO e conclusao real.
      pipelineEventBus.emit('pipeline:phase-changed', {
        projectId: 'proj_a',
        phase: 5,
        status: 'completed',
        awaitingUser: false,
      });

      // Nenhum turno de CONCLUSAO disparado por este evento (o discriminador
      // phase===null o rejeita). (Pode haver outros turnos da faixa? Nao: fase OD e
      // silenciosa. Garantimos que o caminho de conclusao nao disparou.)
      const completionTurns = submitMock.mock.calls.filter((c) =>
        typeof c[0] === 'string' && (c[0] as string).includes('CONCLUIR'),
      );
      expect(completionTurns.length).toBe(0);
    });

    it('conclusao reentrante: o turno de resumo e enfileirado UMA vez por projeto', () => {
      seedProject({ pipelineType: 'development-v2', pipelineCurrentPhase: 16 });
      const coord = makeCoordinator();
      coord.startDrive('proj_a', 'sess_1', 'semi');
      coord.stopDrive('proj_a', 'desenvolvimento-iniciado');
      submitMock.mockClear();

      const completion = {
        projectId: 'proj_a',
        phase: null,
        status: 'pipeline-completed' as const,
        awaitingUser: false,
      };
      pipelineEventBus.emit('pipeline:phase-changed', completion);
      pipelineEventBus.emit('pipeline:phase-changed', completion);

      // completionAnnounced garante UMA vez (o segundo evento e ignorado).
      const completionTurns = submitMock.mock.calls.filter((c) =>
        typeof c[0] === 'string' && (c[0] as string).includes('CONCLUIR'),
      );
      expect(completionTurns.length).toBe(1);
    });

    it('projeto SEM drive de orquestrador (sem sessionId persistida): NAO enfileira turno nem dispara Telegram', async () => {
      seedProject({ id: 'proj_sem_drive', pipelineType: 'development', pipelineCurrentPhase: 1 });
      makeCoordinator();
      submitMock.mockClear();
      tgHandoffMock.mockClear();

      pipelineEventBus.emit('pipeline:phase-changed', {
        projectId: 'proj_sem_drive',
        phase: null,
        status: 'pipeline-completed',
        awaitingUser: false,
      });

      expect(submitMock).not.toHaveBeenCalled();
      // (C-13) Sem drive de orquestrador o guard retorna antes do disparo: nenhum
      // Telegram de conclusao. Settle qualquer microtask pendente para confirmar 0x.
      await new Promise((r) => setTimeout(r, 0));
      expect(tgHandoffMock).not.toHaveBeenCalled();
    });
  });
});
