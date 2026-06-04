/**
 * dev-v2-phase12-gate.test.ts
 *
 * SPEC-007 (docs/specs/SPEC-007-dev-v2-spec-validation-gate.md, section 10,
 * numbered engine-test list items 4-10): the phase-12 Spec Generation gate of
 * the `development-v2` pipeline must run pipe2-spec-builder -> pipe2-spec-validator
 * in a loop, validate the SPEC against the design-lock contract (not just
 * PRD+stories), then enter the `awaiting-spec-review` conversation on the SAME
 * phase 12 instead of advancing to 13.
 *
 * Coverage (numbered to match SPEC section 10):
 *   4. runDevV2Phase12SpecGeneration calls builder then validator in round 1.
 *   5. The loop's validatorPrompt includes the design-lock block (PRD + design
 *      contract), not just PRD+stories — regression of Correcao #1 / 5.3.
 *   6. A report with `## Status: FAIL` -> builder receives spec-validation.md
 *      content in round 2.
 *   7. A report with `## Status: PASS` -> the loop stops on the passing round.
 *   8. After the loop, the state is `awaiting-spec-review` on phase 12 (does NOT
 *      advance to 13).
 *   9. pipeline:approve on phase 12 -> advanceToNextPhase -> phase 13.
 *  10. A manual message on phase 12 is routed to handleDevV2Phase12SpecReview
 *      (NOT rejected as an auto-phase).
 *
 * INVARIANTE CRITICO (R6 ADR): o dev-v2 usa o agente DEDICADO
 * pipe2-spec-validator (PIPE2_SPEC_VALIDATOR_ID), o UNICO que valida a SPEC
 * contra o contrato de design (design-contract.json). NUNCA SPEC_VALIDATOR_ID
 * no caminho dev-v2 — estes testes guardam exatamente esse id.
 *
 * All heavy deps (executeAgent, DB, BrowserWindow, fs, path) are mocked.
 * spawnAgent is spied on the instance so no real agent is spawned and call
 * order + prompt contents can be asserted.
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

// ---- Stateful fs mock ----
// The phase-12 loop reads the validation report via fs.readFileSync to decide
// PASS/FAIL. `validationReportContent` lets each test drive the loop. `specPath`
// always "exists" so document-updated is emitted and specPath is persisted.
const fsState = {
  validationReportContent: '',
  specContent: 'SPEC body',
};
function fsReadFileSync(p: string): string {
  if (typeof p === 'string' && p.includes('spec-validation')) return fsState.validationReportContent;
  return fsState.specContent;
}
vi.mock('fs', () => ({
  default: { existsSync: vi.fn().mockReturnValue(true), readFileSync: vi.fn((p: string) => fsReadFileSync(p)), writeFileSync: vi.fn() },
  existsSync: vi.fn().mockReturnValue(true),
  readFileSync: vi.fn((p: string) => fsReadFileSync(p)),
  writeFileSync: vi.fn(),
}));
vi.mock('path', () => ({ default: { join: (...args: string[]) => args.join('/') }, join: (...args: string[]) => args.join('/') }));
vi.mock('os', () => ({ default: { homedir: () => '/home/user', tmpdir: () => '/tmp' }, homedir: () => '/home/user', tmpdir: () => '/tmp' }));

// ---- Mock db ----
vi.mock('../db', () => ({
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
  setProjectStatus: vi.fn(),
}));

// ---- Mock agent-runtime executeAgent (spawnAgent is spied per-instance) ----
vi.mock('../agent-runtime', () => ({ executeAgent: vi.fn() }));

// ---- Mock codex-bridge ----
vi.mock('../codex-bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../codex-bridge')>();
  return { ...actual, shutdownCodexBridge: vi.fn().mockResolvedValue(undefined) };
});

// ---- Mock heavy deps to prevent import side effects ----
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

// ---- Imports after mocks ----
import { PipelineEngine } from '../pipeline-engine';
import { HarnessEngine } from '../harness-engine';
import { getHarnessProject } from '../db';
import { PIPE2_SPEC_BUILDER_ID } from '../seed-agents/pipe2-spec-builder';
import { PIPE2_SPEC_VALIDATOR_ID } from '../seed-agents/pipe2-spec-validator';

// ---- Types ----
interface SpawnCall {
  agentId: string;
  prompt: string;
}
interface PhaseStateLike {
  projectId: string;
  currentPhase: number;
  status: string;
  abortController: AbortController;
  discoveryBlock: number;
  continueSessions: Map<string, { alive: boolean }>;
  codexSessions: Map<string, unknown>;
  phaseMetricAccum: Map<number, unknown>;
  currentSprintIndex: number;
}

// ---- Helpers ----

function makeEngine() {
  const harnessInstance = new HarnessEngine({} as never, {} as never);
  return new PipelineEngine(() => null, harnessInstance as never);
}

function makeSpawnResult() {
  return {
    output: 'ok',
    metrics: {
      inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0,
      toolUses: 0, apiRequests: 1, costUsd: 0.0001, durationMs: 10,
    },
    model: 'claude-sonnet-4-6',
    runtime: 'cloud' as const,
    provider: 'anthropic',
  };
}

/**
 * Project with a LOCKED Open Design so buildDesignLockPathsBlock returns a
 * non-null block (required for assertions about the design-lock prompt prefix).
 */
function makeLockedDevV2Project(overrides: Record<string, unknown> = {}) {
  return {
    id: 'proj-12',
    name: 'Gate Test Project',
    projectPath: '/tmp/project',
    pipelineType: 'development-v2',
    pipelineDocsId: null,
    pipelineCurrentPhase: 12,
    status: 'running',
    specPath: '/tmp/project/SPEC.md',
    config: {
      openDesign: {
        locked: true,
        snapshotDir: '/tmp/project/.od/snapshots/latest',
        contractPath: '/tmp/project/.od/snapshots/latest/design-contract.json',
        briefPath: '/tmp/project/.od/snapshots/latest/design-brief.md',
        lockReportPath: '/tmp/project/.od/snapshots/latest/design-lock-report.md',
        artifactHtmlPath: '/tmp/project/.od/snapshots/latest/artifact/index.html',
        manifestPath: '/tmp/project/.od/snapshots/latest/manifest.json',
        openDesignProjectId: 'od-proj-1',
        conversationId: 'conv-1',
      },
    },
    ...overrides,
  };
}

/** Spy on the public spawnAgent, record calls, return a fixed success result. */
function spySpawnAgent(engine: PipelineEngine, calls: SpawnCall[]): Mock {
  const spy = vi.fn(async (agentId: string, prompt: string) => {
    calls.push({ agentId, prompt });
    return makeSpawnResult();
  });
  (engine as unknown as { spawnAgent: Mock }).spawnAgent = spy as unknown as Mock;
  return spy;
}

function getState(engine: PipelineEngine, projectId: string): PhaseStateLike {
  return (engine as unknown as { getState: (id: string) => PhaseStateLike }).getState(projectId);
}

function findPhaseChanged(status: string): Array<Record<string, unknown>> {
  return capturedEvents
    .filter((e) => e.channel === 'pipeline:phase-changed')
    .map((e) => e.data as Record<string, unknown>)
    .filter((d) => d['status'] === status);
}

// ---------------------------------------------------------------------------
// Items 4-8: runDevV2Phase12SpecGeneration (auto loop builder -> validator)
// ---------------------------------------------------------------------------

describe('SPEC-007 phase 12: runDevV2Phase12SpecGeneration (auto loop)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedEvents.length = 0;
    fsState.validationReportContent = '';
    fsState.specContent = 'SPEC body';
  });

  // Item 4
  it('4. calls pipe2-spec-builder then pipe2-spec-validator in round 1 (PASS)', async () => {
    fsState.validationReportContent = '# Validation\n\n## Status: PASS\n';
    (getHarnessProject as Mock).mockReturnValue(makeLockedDevV2Project());

    const engine = makeEngine();
    const calls: SpawnCall[] = [];
    spySpawnAgent(engine, calls);
    const state = getState(engine, 'proj-12');

    await (engine as unknown as {
      runDevV2Phase12SpecGeneration: (id: string, p: unknown, s: unknown) => Promise<void>;
    }).runDevV2Phase12SpecGeneration('proj-12', makeLockedDevV2Project(), state);

    // First two spawns must be builder then validator, in that order.
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls[0].agentId).toBe(PIPE2_SPEC_BUILDER_ID);
    expect(calls[1].agentId).toBe(PIPE2_SPEC_VALIDATOR_ID);
    // INVARIANTE R6 ADR: o validator do dev-v2 e o DEDICADO, nunca o compartilhado.
    expect(calls.some((c) => c.agentId === 'spec-validator')).toBe(false);
  });

  // Item 5 — the SPEC's most-insisted-on regression guard (Correcao #1 / 5.3).
  it('5. the loop validatorPrompt includes the design-lock block (PRD + design contract), not just PRD+stories', async () => {
    fsState.validationReportContent = '# Validation\n\n## Status: PASS\n';
    (getHarnessProject as Mock).mockReturnValue(makeLockedDevV2Project());

    const engine = makeEngine();
    const calls: SpawnCall[] = [];
    spySpawnAgent(engine, calls);
    const state = getState(engine, 'proj-12');

    await (engine as unknown as {
      runDevV2Phase12SpecGeneration: (id: string, p: unknown, s: unknown) => Promise<void>;
    }).runDevV2Phase12SpecGeneration('proj-12', makeLockedDevV2Project(), state);

    const validatorCall = calls.find((c) => c.agentId === PIPE2_SPEC_VALIDATOR_ID);
    expect(validatorCall).toBeDefined();
    // The design-lock block (buildDesignLockPathsBlock) must prefix the validator
    // prompt — otherwise the validator validates against PRD+stories only and
    // never against the design contract (acceptance criterion #3).
    expect(validatorCall!.prompt).toContain('Inputs explicitos do design lock');
    expect(validatorCall!.prompt).toContain('Design Contract');
    expect(validatorCall!.prompt).toContain('design-contract.json');
    // And it still references PRD + stories (it is a superset, not a replacement).
    expect(validatorCall!.prompt).toContain('PRD');
    expect(validatorCall!.prompt).toContain('stories-requisitos.md');

    // The builder prompt must ALSO carry the design-lock block (5.3 prefixes both).
    const builderCall = calls.find((c) => c.agentId === PIPE2_SPEC_BUILDER_ID);
    expect(builderCall!.prompt).toContain('Inputs explicitos do design lock');
  });

  // Item 6
  it('6. on FAIL, round 2 builder receives the spec-validation.md content', async () => {
    fsState.validationReportContent =
      '# Validation\n\n## Status: FAIL\n\n[MISS] tela de login ausente na SPEC\n';
    (getHarnessProject as Mock).mockReturnValue(makeLockedDevV2Project());

    const engine = makeEngine();
    const calls: SpawnCall[] = [];
    spySpawnAgent(engine, calls);
    const state = getState(engine, 'proj-12');

    await (engine as unknown as {
      runDevV2Phase12SpecGeneration: (id: string, p: unknown, s: unknown) => Promise<void>;
    }).runDevV2Phase12SpecGeneration('proj-12', makeLockedDevV2Project(), state);

    // FAIL on every round -> 3 rounds -> at least 2 builder calls.
    const builderCalls = calls.filter((c) => c.agentId === PIPE2_SPEC_BUILDER_ID);
    expect(builderCalls.length).toBeGreaterThanOrEqual(2);

    // The round-2 builder prompt must carry the validation report content so the
    // builder can fix the [MISS]/[CONFLICT] items.
    const round2Builder = builderCalls[1];
    expect(round2Builder.prompt).toContain('[MISS] tela de login ausente na SPEC');
    expect(round2Builder.prompt).toContain('## Status: FAIL');
  });

  // Item 7
  it('7. on PASS in round 1, the loop stops (single builder + single validator)', async () => {
    fsState.validationReportContent = '# Validation\n\n## Status: PASS\n';
    (getHarnessProject as Mock).mockReturnValue(makeLockedDevV2Project());

    const engine = makeEngine();
    const calls: SpawnCall[] = [];
    spySpawnAgent(engine, calls);
    // Stub the post-loop greeting (it spawns the validator too); item 7 only
    // asserts the AUTO LOOP stops on PASS, so isolate it from the greeting.
    (engine as unknown as { handleDevV2Phase12SpecReview: Mock }).handleDevV2Phase12SpecReview =
      vi.fn(async () => {}) as unknown as Mock;
    const state = getState(engine, 'proj-12');

    await (engine as unknown as {
      runDevV2Phase12SpecGeneration: (id: string, p: unknown, s: unknown) => Promise<void>;
    }).runDevV2Phase12SpecGeneration('proj-12', makeLockedDevV2Project(), state);

    const builderCalls = calls.filter((c) => c.agentId === PIPE2_SPEC_BUILDER_ID);
    const loopValidatorCalls = calls.filter((c) => c.agentId === PIPE2_SPEC_VALIDATOR_ID);
    // Exactly one builder run and one validator run in the loop (no rounds 2/3).
    expect(builderCalls).toHaveLength(1);
    expect(loopValidatorCalls).toHaveLength(1);
  });

  // Item 8
  it('8. after the loop, state is awaiting-spec-review on phase 12 (does NOT advance to 13)', async () => {
    fsState.validationReportContent = '# Validation\n\n## Status: PASS\n';
    (getHarnessProject as Mock).mockReturnValue(makeLockedDevV2Project());

    const engine = makeEngine();
    spySpawnAgent(engine, []);
    // Spy advanceToNextPhase to prove the loop never advances to phase 13.
    const advanceSpy = vi.fn(async () => {});
    (engine as unknown as { advanceToNextPhase: Mock }).advanceToNextPhase = advanceSpy as unknown as Mock;
    const state = getState(engine, 'proj-12');

    await (engine as unknown as {
      runDevV2Phase12SpecGeneration: (id: string, p: unknown, s: unknown) => Promise<void>;
    }).runDevV2Phase12SpecGeneration('proj-12', makeLockedDevV2Project(), state);

    // awaiting-spec-review emitted on phase 12, awaitingUser true.
    const reviews = findPhaseChanged('awaiting-spec-review');
    expect(reviews.length).toBeGreaterThanOrEqual(1);
    expect(reviews[0]['phase']).toBe(12);
    expect(reviews[0]['awaitingUser']).toBe(true);

    // The auto loop must NOT advance the pipeline.
    expect(advanceSpy).not.toHaveBeenCalled();
    // No phase-changed for phase 13 was emitted by the auto loop.
    const anyPhase13 = capturedEvents
      .filter((e) => e.channel === 'pipeline:phase-changed')
      .some((e) => (e.data as Record<string, unknown>)['phase'] === 13);
    expect(anyPhase13).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Item 9: pipeline:approve on phase 12 -> advanceToNextPhase -> phase 13
// ---------------------------------------------------------------------------

describe('SPEC-007 phase 12: approval advances to phase 13', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedEvents.length = 0;
  });

  it('9. approvePhase on phase 12 (development-v2) calls advanceToNextPhase (-> 13)', async () => {
    (getHarnessProject as Mock).mockReturnValue(makeLockedDevV2Project());

    const engine = makeEngine();
    // Phase 12 is NOT the Sprint Validator (phase 15) in development-v2, so the
    // finalize path must call advanceToNextPhase. Spy it so the downstream
    // phase-13 machinery does not run.
    const advanceSpy = vi.fn(async (id: string, s: PhaseStateLike) => {
      s.currentPhase = s.currentPhase + 1; // mirror the real +1 to assert -> 13
    });
    (engine as unknown as { advanceToNextPhase: Mock }).advanceToNextPhase = advanceSpy as unknown as Mock;

    const state = getState(engine, 'proj-12');
    state.currentPhase = 12;
    state.status = 'running';

    await engine.approvePhase('proj-12');

    expect(advanceSpy).toHaveBeenCalledOnce();
    // currentPhase advanced from 12 to 13.
    expect(state.currentPhase).toBe(13);

    // Phase 12 must NOT be treated as the dev-confirmation gate (that is phase 15).
    const devConfirm = findPhaseChanged('awaiting-dev-confirmation');
    expect(devConfirm.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Item 10: manual message on phase 12 routed to the review handler
// ---------------------------------------------------------------------------

describe('SPEC-007 phase 12: manual message routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedEvents.length = 0;
  });

  it('10. a manual message on phase 12 is routed to handleDevV2Phase12SpecReview (not rejected as auto-phase)', async () => {
    (getHarnessProject as Mock).mockReturnValue(makeLockedDevV2Project());

    const engine = makeEngine();
    // Stub the review handler so we only assert routing, not its internals.
    const reviewSpy = vi.fn(async () => {});
    (engine as unknown as { handleDevV2Phase12SpecReview: Mock }).handleDevV2Phase12SpecReview =
      reviewSpy as unknown as Mock;

    const state = getState(engine, 'proj-12');
    state.currentPhase = 12;
    state.status = 'running';

    const result = await engine.sendMessage('proj-12', 'pode ajustar a tela de login?');

    // Not rejected as an auto-phase.
    expect(result).toBeUndefined();
    const autoPhaseRejection = capturedEvents.find(
      (e) =>
        e.channel === 'pipeline:stream' &&
        (e.data as Record<string, unknown>)['type'] === 'error' &&
        typeof (e.data as Record<string, unknown>)['message'] === 'string' &&
        ((e.data as Record<string, unknown>)['message'] as string).includes('auto-phase'),
    );
    expect(autoPhaseRejection).toBeUndefined();

    // Routed to the dedicated phase-12 review handler with the user message.
    expect(reviewSpy).toHaveBeenCalledOnce();
    expect(reviewSpy.mock.calls[0][0]).toBe('proj-12');
    expect(reviewSpy.mock.calls[0][1]).toBe('pode ajustar a tela de login?');
  });
});
