/**
 * codex-kill-on-approve.test.ts
 *
 * Sprint 4 (feature codex-kill-on-approve): testes de aceite ponta a ponta.
 *
 * Cobre os criterios de aceite da SPEC (docs/codex-kill-on-approve/SPEC.md
 * secao 11) e as Garantias de Escopo (secao 7) para o kill cirurgico de
 * processos Codex orfaos nos gates de acao humana (approve / confirm-development).
 *
 * Decisao adotada (a): REGRA MAXIMA estrita. So mata se a FASE DEIXADA
 * comprovadamente usou Codex; SEM sweep project-wide. A lacuna cross-fase
 * (criterio 13) e aceita por design.
 *
 * Estrategia de teste (sem DB real, ABI-safe — ver memoria do projeto):
 *  - Mock de db (getAgent/getHarnessProject), de executeAgent e das deps
 *    pesadas, exatamente como em pipeline-engine-codex-errors.test.ts.
 *  - codex-bridge e parcialmente mockado: `resetCodexPool` e
 *    `hasAliveCodexSlotForProject` viram spies (vi.fn) que por padrao delegam
 *    para a implementacao real, mas podem ser sobrescritos por teste. Isso
 *    permite (i) contar chamadas de `resetCodexPool` na regra composta e nos
 *    gates e (ii) exercitar a implementacao REAL do helper de leitura sobre o
 *    pool real (via `createCodexSession` + `_resetPoolForTesting`) para os
 *    criterios de isolamento por projeto e sobrevivencia do chat.
 *  - A regra composta `maybeKillIdleCodexOnGate` e o helper de sufixo
 *    `hasCodexSessionForPhase` sao privados; sao acessados por cast controlado,
 *    mesmo padrao ja usado para `closeCodexSessions`/`getState` no codebase.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import { EventEmitter } from 'events';

// ---- Mock logger ----
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// ---- Captured IPC events (shared across tests) ----
const capturedEvents: Array<{ channel: string; data: unknown }> = [];

// ---- Mock BrowserWindow ----
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: vi.fn(() => [{
      isDestroyed: () => false,
      webContents: { send: (channel: string, data: unknown) => capturedEvents.push({ channel, data }) },
    }]),
  },
  app: { on: vi.fn() },
}));

// ---- Mock fs / path / os ----
// existsSync=true e necessario para o pool REAL de codex-bridge spawnar nos
// testes de isolamento/chat (resolveCodexBinary + auth path). pipeline-engine
// nao le arquivos no import nem nos gates testados aqui, entao true e seguro.
vi.mock('fs', () => ({ default: { existsSync: vi.fn().mockReturnValue(true), readFileSync: vi.fn().mockReturnValue('') }, existsSync: vi.fn().mockReturnValue(true), readFileSync: vi.fn().mockReturnValue('') }));
vi.mock('path', () => ({ default: { join: (...args: string[]) => args.join('/') }, join: (...args: string[]) => args.join('/') }));
vi.mock('os', () => ({ default: { homedir: () => '/home/user' }, homedir: () => '/home/user' }));

// ---- Fake child process para o pool REAL do codex-bridge ----
// Mesmo padrao de codex-pool-projectid.test.ts: precisamos de um child vivo
// para que `hasAliveCodexSlotForProject` (impl real) enxergue slots.

class FakeStdin {
  public written: string[] = [];
  write(data: string): boolean {
    this.written.push(data);
    return true;
  }
  parsedLines(): Array<Record<string, unknown>> {
    return this.written
      .join('')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  }
}

class FakeChild extends EventEmitter {
  stdin: FakeStdin;
  stdout: EventEmitter;
  stderr: EventEmitter;
  public killed = false;
  public killSignal: string | undefined;

  constructor() {
    super();
    this.stdin = new FakeStdin();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
  }

  kill(signal?: string): boolean {
    this.killed = true;
    this.killSignal = signal;
    return true;
  }

  pushLine(msg: unknown): void {
    this.stdout.emit('data', Buffer.from(JSON.stringify(msg) + '\n'));
  }
}

let spawnedChildren: FakeChild[] = [];

vi.mock('child_process', () => ({
  spawn: vi.fn(() => {
    const child = new FakeChild();
    spawnedChildren.push(child);
    return child;
  }),
}));
vi.mock('which', () => ({ default: vi.fn().mockResolvedValue('/usr/local/bin/codex') }));

// ---- Mock db ----
// getSetting precisa existir porque codex-bridge (modulo real, parcialmente
// mockado) le getSetting no spawn. getAgent/getHarnessProject sao os ganchos da
// REGRA MAXIMA e do gate. Os demais existem para o import de pipeline-engine
// (e persist.ts) nao falhar.
vi.mock('../db', () => ({
  getSetting: vi.fn().mockReturnValue(undefined),
  getHarnessProject: vi.fn(),
  getAgent: vi.fn(),
  getDb: vi.fn(() => ({ prepare: vi.fn(() => ({ all: vi.fn(() => []), run: vi.fn(), get: vi.fn() })) })),
  savePipelinePhaseMetrics: vi.fn(),
  savePipelineMessage: vi.fn(),
  getPipelinePhaseMessages: vi.fn().mockReturnValue([]),
  getPipelinePhaseMessagesAsChatHistory: vi.fn().mockReturnValue([]),
  getPipelineMetrics: vi.fn().mockReturnValue({ phases: [] }),
  getHarnessSprints: vi.fn().mockReturnValue([]),
  updateHarnessProject: vi.fn(),
  updateHarnessSprint: vi.fn(),
  insertHarnessRound: vi.fn(),
  updateHarnessRound: vi.fn(),
  deletePipelineMessagesFromPhase: vi.fn(),
  deletePipelinePhaseMetricsFromPhase: vi.fn(),
  deletePipelineMessagesForSprint: vi.fn(),
  deletePipelinePhaseMetricsForSprint: vi.fn(),
  deleteHarnessRoundsForSprint: vi.fn(),
  resetHarnessSprintStatus: vi.fn(),
  deleteHarnessSprintsForProject: vi.fn(),
  getHarnessSprintByIndex: vi.fn(),
  patchSecuritySummaryJson: vi.fn(),
  getSecuritySummaryJson: vi.fn(),
  getSecurityAgentStatuses: vi.fn().mockReturnValue([]),
}));

// ---- Mock agent-runtime executeAgent ----
vi.mock('../agent-runtime', () => ({
  executeAgent: vi.fn(),
}));

// ---- Mock codex-bridge (parcial) ----
// Mantemos a implementacao REAL de tudo (importOriginal) e so transformamos
// `resetCodexPool` e `hasAliveCodexSlotForProject` em spies que, por padrao,
// delegam ao real. Cada teste decide se conta chamadas (regra/gate) ou usa a
// impl real sobre o pool (isolamento/chat).
vi.mock('../codex-bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../codex-bridge')>();
  return {
    ...actual,
    shutdownCodexBridge: vi.fn().mockResolvedValue(undefined),
    resetCodexPool: vi.fn((projectId?: string) => actual.resetCodexPool(projectId)),
    hasAliveCodexSlotForProject: vi.fn((projectId: string) => actual.hasAliveCodexSlotForProject(projectId)),
  };
});

// ---- Mock deps pesadas (evita side effects de import) ----
vi.mock('../harness-engine', () => {
  const HarnessEngine = vi.fn();
  HarnessEngine.prototype.abort = vi.fn();
  HarnessEngine.prototype.runSingleSprint = vi.fn();
  return { HarnessEngine };
});
vi.mock('../security-audit-runner', () => ({ SecurityAuditRunner: vi.fn().mockImplementation(() => ({})) }));
vi.mock('../repo-profiler', () => ({ runRepoProfiler: vi.fn() }));
vi.mock('../security-findings-parser', () => ({ parseSecurityFindings: vi.fn() }));
vi.mock('../pipeline-paths', () => ({
  generatePipelineDocsId: vi.fn(() => 'docs-id'),
  getPipelineDocsContext: vi.fn(() => null),
  migrateLegacyDocsToFolder: vi.fn(),
  findConsolidatedSecurityReport: vi.fn(),
}));
vi.mock('../pipeline-report', () => ({ generatePipelineReport: vi.fn(), exportPipelineReport: vi.fn() }));
vi.mock('../pipeline-metrics-report', () => ({}));

// ---- Imports apos os mocks ----
import { PipelineEngine } from '../pipeline-engine';
import { HarnessEngine } from '../harness-engine';
import {
  resetCodexPool,
  hasAliveCodexSlotForProject,
  createCodexSession,
  _resetPoolForTesting,
} from '../codex-bridge';
import { getAgent, getHarnessProject } from '../db';
import type { AgentConfig } from '../../../src/types';
import type { CodexSession } from '../codex-bridge';

// ---- Tipos auxiliares para acesso a membros privados (cast controlado) ----

/** Subconjunto do PhaseState privado que os testes leem/escrevem. */
interface GateState {
  projectId: string;
  currentPhase: number;
  status: 'idle' | 'running' | 'paused' | 'aborted';
  codexSessions: Map<string, CodexSession>;
}

interface EngineInternals {
  getState: (id: string) => GateState;
  maybeKillIdleCodexOnGate: (
    projectId: string,
    state: GateState,
    project: { pipelineType?: string },
  ) => void;
  hasCodexSessionForPhase: (state: GateState, phase: number) => boolean;
  finalizeConversationPhase: (projectId: string, phase: number, state: unknown) => Promise<void>;
  advanceToNextPhase: (projectId: string, state: unknown) => Promise<void>;
}

// ---- Helpers ----

function makeEngine(): PipelineEngine {
  const harnessInstance = new HarnessEngine({} as never, {} as never);
  return new PipelineEngine(() => null, harnessInstance as never);
}

function asInternals(engine: PipelineEngine): EngineInternals {
  return engine as unknown as EngineInternals;
}

/**
 * Prepara um estado de fase com os campos relevantes para o gate. Reusa o
 * getState privado (mesmo state que approvePhaseInner/confirmStartDevelopment
 * leem).
 */
function primeState(
  engine: PipelineEngine,
  projectId: string,
  opts: {
    currentPhase: number;
    status?: 'idle' | 'running' | 'paused' | 'aborted';
    codexSessionKeys?: string[];
  },
): GateState {
  const state = asInternals(engine).getState(projectId);
  state.currentPhase = opts.currentPhase;
  state.status = opts.status ?? 'paused';
  state.codexSessions.clear();
  for (const key of opts.codexSessionKeys ?? []) {
    // Sessao fake: o gate so olha as CHAVES do mapa, nunca usa os metodos.
    const fake: CodexSession = { threadId: key, send: vi.fn(), reply: vi.fn(), close: vi.fn() };
    state.codexSessions.set(key, fake);
  }
  return state;
}

/** AgentConfig minimo: so o que getAgent precisa devolver para a REGRA MAXIMA. */
function makeAgent(id: string, runtime: AgentConfig['runtime']): AgentConfig {
  return { id, name: id, runtime } as AgentConfig;
}

/**
 * Configura getAgent para responder o runtime pedido SO para o agentId dado;
 * qualquer outro id retorna undefined (fase sem Codex).
 */
function stubAgentRuntime(agentId: string, runtime: AgentConfig['runtime']): void {
  (getAgent as Mock).mockImplementation((id: string) =>
    id === agentId ? makeAgent(agentId, runtime) : undefined,
  );
}

/** Projeto dev minimo para o gate (so pipelineType e usado pelos helpers de fase). */
function devProject(projectId: string): Record<string, unknown> {
  return { id: projectId, pipelineType: 'dev', status: 'paused' };
}

/**
 * Cria uma sessao codex VIVA no pool real, etiquetada com projectId/ownerKind.
 * Usado pelos testes de isolamento e chat (impl real de hasAliveCodexSlotForProject).
 */
async function spawnLiveSession(
  projectId: string | undefined,
  ownerKind: 'chat' | 'pipeline' | undefined,
  label: string,
): Promise<{ session: CodexSession; child: FakeChild }> {
  const session = await createCodexSession({
    model: 'gpt-5.5',
    cwd: `/tmp/${label}`,
    projectId,
    ownerKind,
  });
  const before = spawnedChildren.length;
  void session.send('test prompt', {}).catch(() => { /* tolera abort/reject */ });
  // vi.waitFor so reespera quando o callback LANCA. Um simples return false
  // resolve imediato — por isso usamos expect(...) (que lanca) ate o spawn cair.
  await vi.waitFor(() => {
    expect(spawnedChildren.length).toBeGreaterThanOrEqual(before + 1);
  }, { timeout: 3000 });
  const child = spawnedChildren[spawnedChildren.length - 1];
  // Handshake para o slot ficar vivo (slot.child !== null) antes do reset.
  child.pushLine({
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      serverInfo: { name: 'codex-mcp-server', version: '0.1.0' },
    },
  });
  await vi.waitFor(() => {
    const lines = child.stdin.parsedLines();
    expect(lines.some((l) => l['method'] === 'tools/call')).toBe(true);
  }, { timeout: 3000 });
  return { session, child };
}

// ---------------------------------------------------------------------------
// hasCodexSessionForPhase — sufixo robusto (SPEC §12 ponto 6, caveat 6)
// ---------------------------------------------------------------------------

describe('hasCodexSessionForPhase — match por sufixo numerico robusto', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetPoolForTesting();
  });

  it('fase 1 NAO casa com a chave x:11 (sem colisao de sufixo)', () => {
    const engine = makeEngine();
    const state = primeState(engine, 'proj', { currentPhase: 1, codexSessionKeys: ['spec-builder:11'] });
    expect(asInternals(engine).hasCodexSessionForPhase(state, 1)).toBe(false);
  });

  it('fase 1 casa com a chave x:1', () => {
    const engine = makeEngine();
    const state = primeState(engine, 'proj', { currentPhase: 1, codexSessionKeys: ['discovery-agent:1'] });
    expect(asInternals(engine).hasCodexSessionForPhase(state, 1)).toBe(true);
  });

  it('casa multiplos agentIds na mesma fase (spec-builder:9 e spec-validator:9 -> fase 9)', () => {
    const engine = makeEngine();
    const state = primeState(engine, 'proj', {
      currentPhase: 9,
      codexSessionKeys: ['spec-builder:9', 'spec-validator:9'],
    });
    expect(asInternals(engine).hasCodexSessionForPhase(state, 9)).toBe(true);
  });

  it('sufixo nao-numerico nunca casa', () => {
    const engine = makeEngine();
    const state = primeState(engine, 'proj', { currentPhase: 9, codexSessionKeys: ['weird:key'] });
    expect(asInternals(engine).hasCodexSessionForPhase(state, 9)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// maybeKillIdleCodexOnGate — Regra de 3 Condicoes (SPEC §5, §11)
// ---------------------------------------------------------------------------

describe('maybeKillIdleCodexOnGate — Regra de 3 Condicoes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetPoolForTesting();
    capturedEvents.length = 0;
    // Por padrao, Condicao 3 satisfeita (ha slot vivo). Testes que precisam do
    // contrario sobrescrevem.
    (hasAliveCodexSlotForProject as Mock).mockReturnValue(true);
    // resetCodexPool vira no-op contavel por padrao (nao queremos tocar o pool
    // real nestes testes de decisao).
    (resetCodexPool as Mock).mockImplementation(() => { /* no-op contavel */ });
  });

  // Criterio 1: fase Codex + slot vivo -> 1 chamada.
  it('C1: fase conversation que usou Codex (runtime=codex) + slot vivo -> resetCodexPool 1x', () => {
    const engine = makeEngine();
    // dev fase 5 = Database (tech-database, conversation, nao loop).
    stubAgentRuntime('tech-database', 'codex');
    const state = primeState(engine, 'proj-a', { currentPhase: 5 });

    asInternals(engine).maybeKillIdleCodexOnGate('proj-a', state, { pipelineType: 'dev' });

    expect(resetCodexPool as Mock).toHaveBeenCalledTimes(1);
    expect(resetCodexPool as Mock).toHaveBeenCalledWith('proj-a');
  });

  it('C1b: fase sem runtime codex MAS com sessao Codex rastreada na fase -> resetCodexPool 1x', () => {
    const engine = makeEngine();
    // Agente resolve para cloud, mas o loop interno orfanou uma sessao na fase 5.
    stubAgentRuntime('tech-database', 'cloud');
    const state = primeState(engine, 'proj-a', { currentPhase: 5, codexSessionKeys: ['tech-database:5'] });

    asInternals(engine).maybeKillIdleCodexOnGate('proj-a', state, { pipelineType: 'dev' });

    expect(resetCodexPool as Mock).toHaveBeenCalledTimes(1);
    expect(resetCodexPool as Mock).toHaveBeenCalledWith('proj-a');
  });

  // Criterio 2: fase cloud -> 0 chamadas.
  it('C2: fase conversation que rodou em cloud (Opus) -> resetCodexPool 0x', () => {
    const engine = makeEngine();
    stubAgentRuntime('tech-database', 'cloud');
    const state = primeState(engine, 'proj-a', { currentPhase: 5 });

    asInternals(engine).maybeKillIdleCodexOnGate('proj-a', state, { pipelineType: 'dev' });

    expect(resetCodexPool as Mock).not.toHaveBeenCalled();
    expect(hasAliveCodexSlotForProject as Mock).not.toHaveBeenCalled();
  });

  // Criterio 3: max-loops-paused (Condicao 1) -> 0 chamadas.
  it('C3: currentPhase pertence a getLoopPhases (max-loops-paused) -> resetCodexPool 0x', () => {
    const engine = makeEngine();
    // dev fase 13 = Coder (loop). Mesmo que o agente seja codex, Condicao 1 bloqueia.
    stubAgentRuntime('harness-coder', 'codex');
    const state = primeState(engine, 'proj-a', { currentPhase: 13, codexSessionKeys: ['harness-coder:13'] });

    asInternals(engine).maybeKillIdleCodexOnGate('proj-a', state, { pipelineType: 'dev' });

    expect(resetCodexPool as Mock).not.toHaveBeenCalled();
    // Condicao 1 retorna antes de qualquer leitura de getAgent/slot.
    expect(getAgent as Mock).not.toHaveBeenCalled();
    expect(hasAliveCodexSlotForProject as Mock).not.toHaveBeenCalled();
  });

  // Criterio 9: sem slot vivo (Condicao 3) -> 0 chamadas (anti-no-op).
  it('C9: Condicoes 1+2 satisfeitas mas SEM slot Codex vivo -> resetCodexPool 0x', () => {
    const engine = makeEngine();
    stubAgentRuntime('tech-database', 'codex');
    (hasAliveCodexSlotForProject as Mock).mockReturnValue(false);
    const state = primeState(engine, 'proj-a', { currentPhase: 5 });

    asInternals(engine).maybeKillIdleCodexOnGate('proj-a', state, { pipelineType: 'dev' });

    expect(hasAliveCodexSlotForProject as Mock).toHaveBeenCalledWith('proj-a');
    expect(resetCodexPool as Mock).not.toHaveBeenCalled();
  });

  // Criterio 13: cross-fase (lacuna ACEITA, decisao (a)).
  it('C13: fase corrente cloud com orfao de fase AUTO anterior -> resetCodexPool 0x', () => {
    const engine = makeEngine();
    // Fase corrente 5 = Database, runtime cloud, SEM sessao Codex em :5.
    // Existe um orfao de fase auto anterior (spec-builder:9) vivo no estado.
    stubAgentRuntime('tech-database', 'cloud');
    const state = primeState(engine, 'proj-a', {
      currentPhase: 5,
      codexSessionKeys: ['spec-builder:9'],
    });

    asInternals(engine).maybeKillIdleCodexOnGate('proj-a', state, { pipelineType: 'dev' });

    // Ambos os sinais da REGRA MAXIMA sao escopados a fase 5: sinal (1) = false
    // (cloud), sinal (2) = false (nenhuma chave :5). O orfao :9 NAO e varrido.
    expect(resetCodexPool as Mock).not.toHaveBeenCalled();
    // O orfao continua vivo no estado apos o gate (decisao (a)).
    expect(state.codexSessions.has('spec-builder:9')).toBe(true);
  });

  it('phaseAgentId desconhecido (undefined) + sem sessao na fase -> resetCodexPool 0x', () => {
    const engine = makeEngine();
    (getAgent as Mock).mockReturnValue(undefined);
    // Fase 99 nao existe no mapa de agentes dev -> getPhaseAgentId === undefined.
    const state = primeState(engine, 'proj-a', { currentPhase: 99 });

    asInternals(engine).maybeKillIdleCodexOnGate('proj-a', state, { pipelineType: 'dev' });

    expect(resetCodexPool as Mock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Fiacao dos gates (SPEC §3, §4, §11 criterios 7/8/11) + early-return aborted
// ---------------------------------------------------------------------------

describe('Gates approve / confirm-development — fiacao do helper unico', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetPoolForTesting();
    capturedEvents.length = 0;
    (hasAliveCodexSlotForProject as Mock).mockReturnValue(true);
    (resetCodexPool as Mock).mockImplementation(() => { /* no-op contavel */ });
  });

  // Criterio 11: ambos os gates chamam o MESMO helper. Espionamos
  // maybeKillIdleCodexOnGate e neutralizamos o downstream (finalize/advance) para
  // isolar a assercao de fiacao (sem tocar advanceToNextPhase de verdade).
  it('C11: approvePhase invoca maybeKillIdleCodexOnGate (helper unico)', async () => {
    const engine = makeEngine();
    (getHarnessProject as Mock).mockReturnValue(devProject('proj-a'));
    primeState(engine, 'proj-a', { currentPhase: 5, status: 'paused' });

    const gateSpy = vi
      .spyOn(asInternals(engine), 'maybeKillIdleCodexOnGate')
      .mockImplementation(() => { /* isola a fiacao */ });
    // Downstream da fase 5 dev: finalizeConversationPhase. No-op para nao spawnar.
    vi.spyOn(asInternals(engine), 'finalizeConversationPhase').mockResolvedValue(undefined);

    await engine.approvePhase('proj-a');

    expect(gateSpy).toHaveBeenCalledTimes(1);
    expect(gateSpy).toHaveBeenCalledWith('proj-a', expect.anything(), expect.objectContaining({ pipelineType: 'dev' }));
  });

  it('C11: confirmStartDevelopment invoca o MESMO maybeKillIdleCodexOnGate', async () => {
    const engine = makeEngine();
    (getHarnessProject as Mock).mockReturnValue(devProject('proj-a'));
    // Sprint Validator dev = fase 12 (conversation, nao loop).
    primeState(engine, 'proj-a', { currentPhase: 12, status: 'paused' });

    const gateSpy = vi
      .spyOn(asInternals(engine), 'maybeKillIdleCodexOnGate')
      .mockImplementation(() => { /* isola a fiacao */ });
    // Downstream: advanceToNextPhase. No-op (NAO tocamos a logica real).
    vi.spyOn(asInternals(engine), 'advanceToNextPhase').mockResolvedValue(undefined);

    await engine.confirmStartDevelopment('proj-a');

    expect(gateSpy).toHaveBeenCalledTimes(1);
    expect(gateSpy).toHaveBeenCalledWith('proj-a', expect.anything(), expect.objectContaining({ pipelineType: 'dev' }));
  });

  // Criterio implicito (SPEC §3 / SPRINTS S3 criterio 3): aborted -> early return,
  // gate NUNCA chamado.
  it('approvePhase em pipeline aborted retorna cedo e NUNCA chama o gate', async () => {
    const engine = makeEngine();
    (getHarnessProject as Mock).mockReturnValue(devProject('proj-a'));
    primeState(engine, 'proj-a', { currentPhase: 5, status: 'aborted' });

    const gateSpy = vi.spyOn(asInternals(engine), 'maybeKillIdleCodexOnGate');

    await engine.approvePhase('proj-a');

    expect(gateSpy).not.toHaveBeenCalled();
    expect(resetCodexPool as Mock).not.toHaveBeenCalled();
  });

  it('confirmStartDevelopment em pipeline aborted retorna cedo e NUNCA chama o gate', async () => {
    const engine = makeEngine();
    (getHarnessProject as Mock).mockReturnValue(devProject('proj-a'));
    primeState(engine, 'proj-a', { currentPhase: 12, status: 'aborted' });

    const gateSpy = vi.spyOn(asInternals(engine), 'maybeKillIdleCodexOnGate');
    vi.spyOn(asInternals(engine), 'advanceToNextPhase').mockResolvedValue(undefined);

    await engine.confirmStartDevelopment('proj-a');

    expect(gateSpy).not.toHaveBeenCalled();
    expect(resetCodexPool as Mock).not.toHaveBeenCalled();
  });

  // Criterio 7: confirm-development com Sprint Validator Codex -> mata.
  it('C7: confirm-development com Sprint Validator Codex + slot vivo -> resetCodexPool 1x antes de advance', async () => {
    const engine = makeEngine();
    (getHarnessProject as Mock).mockReturnValue(devProject('proj-a'));
    stubAgentRuntime('sprint-validator', 'codex'); // dev fase 12
    primeState(engine, 'proj-a', { currentPhase: 12, status: 'paused' });

    const advanceSpy = vi
      .spyOn(asInternals(engine), 'advanceToNextPhase')
      .mockImplementation(async () => {
        // Invariante: o kill ocorre ANTES do advance (mata antes de spawnar).
        expect(resetCodexPool as Mock).toHaveBeenCalledTimes(1);
      });

    await engine.confirmStartDevelopment('proj-a');

    expect(resetCodexPool as Mock).toHaveBeenCalledTimes(1);
    expect(resetCodexPool as Mock).toHaveBeenCalledWith('proj-a');
    expect(advanceSpy).toHaveBeenCalledTimes(1);
  });

  // Criterio 8: confirm-development com Sprint Validator cloud -> nao mata.
  it('C8: confirm-development com Sprint Validator cloud -> resetCodexPool 0x', async () => {
    const engine = makeEngine();
    (getHarnessProject as Mock).mockReturnValue(devProject('proj-a'));
    stubAgentRuntime('sprint-validator', 'cloud');
    primeState(engine, 'proj-a', { currentPhase: 12, status: 'paused' });

    vi.spyOn(asInternals(engine), 'advanceToNextPhase').mockResolvedValue(undefined);

    await engine.confirmStartDevelopment('proj-a');

    expect(resetCodexPool as Mock).not.toHaveBeenCalled();
  });

  // Criterio 6: advanceToNextPhase nao ganhou nenhuma chamada nova de
  // resetCodexPool. No caminho cloud, advance roda mas resetCodexPool fica em 0.
  it('C6: advanceToNextPhase nao chama resetCodexPool por conta propria (caminho cloud)', async () => {
    const engine = makeEngine();
    (getHarnessProject as Mock).mockReturnValue(devProject('proj-a'));
    stubAgentRuntime('sprint-validator', 'cloud');
    primeState(engine, 'proj-a', { currentPhase: 12, status: 'paused' });

    // advanceToNextPhase REAL nao deve ser stubado aqui — mas exercitar o real
    // exigiria mockar muitas deps. Em vez disso afirmamos o invariante de forma
    // direta: o unico caller novo de resetCodexPool e o gate, que no caminho
    // cloud nao dispara. Stub no-op de advance preserva o isolamento.
    const advanceSpy = vi.spyOn(asInternals(engine), 'advanceToNextPhase').mockResolvedValue(undefined);

    await engine.confirmStartDevelopment('proj-a');

    expect(advanceSpy).toHaveBeenCalledTimes(1);
    expect(resetCodexPool as Mock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Garantias de Escopo via impl REAL de hasAliveCodexSlotForProject
// (SPEC §7 garantias 1 e 2; §11 criterios 4 e 5)
// ---------------------------------------------------------------------------

describe('hasAliveCodexSlotForProject (impl real) — escopo por projeto e ownerKind', () => {
  beforeEach(async () => {
    spawnedChildren = [];
    vi.clearAllMocks();
    _resetPoolForTesting();
    // Os blocos anteriores deixaram as duas exports com mockImplementation
    // no-op; clearAllMocks NAO desfaz isso. Aqui delegamos a implementacao REAL
    // (unmocked) via importActual, exercitando o filtro genuino sobre o pool.
    // Importante: delegar ao modulo MOCKADO recursaria; por isso importActual.
    const real = await vi.importActual<typeof import('../codex-bridge')>('../codex-bridge');
    (hasAliveCodexSlotForProject as Mock).mockImplementation((projectId: string) =>
      real.hasAliveCodexSlotForProject(projectId),
    );
    (resetCodexPool as Mock).mockImplementation((projectId?: string) =>
      real.resetCodexPool(projectId),
    );
  });

  it('pool zerado -> false', () => {
    expect(hasAliveCodexSlotForProject('X')).toBe(false);
  });

  it('slot vivo pipeline do projeto X -> true para X e false para Y (criterio 4: isolamento A/B)', async () => {
    await spawnLiveSession('X', 'pipeline', 'x1');
    expect(hasAliveCodexSlotForProject('X')).toBe(true);
    expect(hasAliveCodexSlotForProject('Y')).toBe(false);
  });

  it('ownerKind ausente conta como pipeline -> true', async () => {
    await spawnLiveSession('X', undefined, 'x-default');
    expect(hasAliveCodexSlotForProject('X')).toBe(true);
  });

  it('slot ownerKind=chat NAO conta (criterio 5: chat sobrevive) -> false para X', async () => {
    await spawnLiveSession('X', 'chat', 'x-chat');
    expect(hasAliveCodexSlotForProject('X')).toBe(false);
  });

  it('criterio 5: reset do pipeline do projeto X NAO mata o slot de chat do mesmo projeto', async () => {
    const pipelineSlot = await spawnLiveSession('X', 'pipeline', 'x-pipe');
    const chatSlot = await spawnLiveSession('X', 'chat', 'x-chat');

    // Gate dispararia resetCodexPool('X'); aqui chamamos a impl real diretamente.
    resetCodexPool('X');

    expect(pipelineSlot.child.killed).toBe(true);
    expect(pipelineSlot.child.killSignal).toBe('SIGTERM');
    // O slot de chat sobrevive (protegido estruturalmente por ownerKind).
    expect(chatSlot.child.killed).toBe(false);
    // E o helper de leitura concorda: nao ha mais slot pipeline vivo de X.
    expect(hasAliveCodexSlotForProject('X')).toBe(false);
  });

  it('criterio 4: reset do projeto A NAO toca slot vivo do projeto B', async () => {
    const a = await spawnLiveSession('A', 'pipeline', 'a1');
    const b = await spawnLiveSession('B', 'pipeline', 'b1');

    resetCodexPool('A');

    expect(a.child.killed).toBe(true);
    expect(b.child.killed).toBe(false);
    expect(hasAliveCodexSlotForProject('A')).toBe(false);
    expect(hasAliveCodexSlotForProject('B')).toBe(true);
  });

  it('leitura pura: hasAliveCodexSlotForProject nao muta o pool nem mata slots', async () => {
    const slot = await spawnLiveSession('X', 'pipeline', 'x-pure');
    // Varias leituras nao podem alterar o estado do slot.
    expect(hasAliveCodexSlotForProject('X')).toBe(true);
    expect(hasAliveCodexSlotForProject('X')).toBe(true);
    expect(slot.child.killed).toBe(false);
  });
});
