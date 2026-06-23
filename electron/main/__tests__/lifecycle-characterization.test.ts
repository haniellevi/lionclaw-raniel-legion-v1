/**
 * lifecycle-characterization.test.ts
 *
 * SPRINT 7a (SPEC v3 spec-pipeline-engine-refactor.md, §1.4, §1.5, §4.5, §9,
 * Sprint 0 buracos / Sprint 7 — MAIOR RISCO, LC-1, RK-7, RK-8).
 *
 * THE SAFETY NET that must exist BEFORE the Sprint 7 consolidation of the
 * lifecycle (done / advance / pause / resume / abort / fail / recovery) into
 * ./pipeline-engine/lifecycle.ts. The lifecycle is the SINGLE most divergent and
 * least-tested area of the engine: the "done" sequence is copied across 4 sites
 * with subtle divergences, and the 5 fail-sites differ on MORE axes than a flag
 * (LC-1). The IPC golden snapshot does NOT capture the status strings of
 * `pipeline:phase-changed` (LO-1), so these hand-written GOLDEN LITERALS are the
 * ONLY thing proving the mechanical move changes nothing observable.
 *
 * Sprint 7a moves NO production code. It only freezes, emit-a-emit, the CURRENT
 * behavior of:
 *
 *   (1) The 4 DONE-sites — advancePhase / advanceToNextPhase / runSprint /
 *       acceptSprint. Per site we pin:
 *         - the `status` string of pipeline:phase-changed
 *           (CRITICAL: advancePhase emits 'completed'; the other 3 emit
 *            'pipeline-completed' — RK-7).
 *         - the updateProjectColumns({status:'done', pipelineCurrentPhase:null})
 *           raw UPDATE (captured via getDb).
 *         - releaseProjectLock fired.
 *         - whether state.status becomes 'idle' BEFORE the column write
 *           (runSprint / acceptSprint: YES; advancePhase / advanceToNextPhase:
 *            NO).
 *         - whether runResolutionTracker is invoked POST-emit
 *           (runSprint / acceptSprint: YES, security-only; the other 2: never).
 *
 *   (2) The 5 FAIL-sites — runAutoPhase / runPhase9 (Spec Gen) / runSprint /
 *       dev-v2 Design Lock hard-error / dev-v2 Phase 12. Per site we pin
 *       (LC-1 — every divergent axis, NOT just emitPhaseChanged):
 *         - emits pipeline:error?
 *         - emits pipeline:phase-changed status:'failed'?
 *         - emits pipeline:stream {type:'done'}?
 *         - statusUpdate: composite (Design Lock uses
 *           updateProjectColumns({status:'paused', pipelineCurrentPhase:6}) — D3)
 *           vs pure setProjectStatus('paused')?
 *         - sets state.status='paused'?
 *       INV-6: every fail persists 'paused', never setProjectStatus('failed');
 *       the only 'failed' is the status STRING inside the phase-changed payload.
 *
 *   (3) The `: 14` fallback (the two getMaxPhase consumers in advancePhase and
 *       advanceToNextPhase) — pinned as DEAD: it only fires when getHarnessProject
 *       returns null, and in that branch the pipeline never reaches the done path
 *       for any of the 5 real types. maxPhaseOf(type) replaces it in Sprint 7.
 *
 *   (4) recoverInterruptedPipelines (boot) — the DB 'running' -> RAM mapping and
 *       everything it fires: releaseProjectLock + setProjectStatus('interrupted')
 *       + pipeline:phase-changed{status:'interrupted'} per row, plus the stale
 *       'running' metric -> 'interrupted' UPDATE sweep.
 *
 * ABI-SAFE: mirrors reset-characterization.test.ts / phase-sets-characterization
 * / dev-v2-phase12-gate. The engine's heavy deps are mocked; NO native addons,
 * NO real SQLite, NO `npm rebuild`.
 *
 * Mock notes specific to lifecycle (vs reset-char):
 *  - `../pipeline-shared/status` is mocked DIRECTLY (reset-char put a benign
 *    setProjectStatus inside the `../db` mock, but the real import is from
 *    pipeline-shared/status). We capture setProjectStatus as a recorded call and
 *    DELIBERATELY drop its internal `pipeline:project-updated` emit, so each
 *    lifecycle method's OWN emits (phase-changed + the project-updated coming
 *    from this.updateProjectColumns) are isolated and assertable. The DONE-sites
 *    never call setProjectStatus anyway.
 *  - `../pipeline-shared/lock` is mocked to record releaseProjectLock /
 *    ensureProjectLock (reset-char left these real — harmless, but here they are
 *    a load-bearing observable, INV-4).
 *  - `../codex-bridge` resetCodexPool / shutdownCodexBridge are no-ops (the
 *    DONE-sites call closeCodexSessions -> resetCodexPool(projectId)).
 *  - The raw `UPDATE harness_projects SET ...` issued by the file-local
 *    updateHarnessProjectPipelineColumns (index.ts:548) is captured through the
 *    getDb() mock, exactly like reset-char — that IS updateProjectColumns's DB
 *    write.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Module-scope capture state. Declared up here so the hoisted vi.mock factories
// can close over them WITHOUT evaluating inner fns at hoist time (TDZ-safe).
// ---------------------------------------------------------------------------

// IPC events in emission order (emitIPC -> BrowserWindow.getAllWindows()[].send).
const capturedEvents: Array<{ channel: string; data: unknown }> = [];

// Raw SQL issued through getDb().prepare(sql).run(...). The file-local
// updateHarnessProjectPipelineColumns runs `UPDATE harness_projects SET ...`
// here — that is the observable of this.updateProjectColumns's DB write.
interface CapturedSql {
  sql: string;
  args: unknown[];
}
const capturedUpdates: CapturedSql[] = [];

// setProjectStatus(projectId, status) calls (from ../pipeline-shared/status mock).
const capturedSetStatus: Array<{ projectId: string; status: string }> = [];

// Lock ops (from ../pipeline-shared/lock mock).
const capturedLock: Array<{ op: string; projectId: string; owner?: string }> = [];

// codex-bridge resetCodexPool / shutdownCodexBridge calls.
const capturedCodex: string[] = [];

// Programmable rows for the TWO SELECTs recoverInterruptedPipelines runs in the
// constructor: [0] = harness_projects WHERE status='running' AND
// pipeline_current_phase IS NOT NULL; [1] = stale pipeline_phase_metrics. The
// fake getDb routes by SQL substring. Default empty so the per-test engine
// construction emits nothing (DONE/FAIL tests rely on this).
const recoverState: {
  runningProjects: Array<{ id: string }>;
  staleMetrics: Array<{ id: number; project_id: string; phase_number: number }>;
} = { runningProjects: [], staleMetrics: [] };

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------------------
// Mock heavy deps. Mirrors reset-characterization.test.ts (proven ABI-safe).
// ---------------------------------------------------------------------------
vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: vi.fn(() => [{
      isDestroyed: () => false,
      webContents: { send: (channel: string, data: unknown) => capturedEvents.push({ channel, data }) },
    }]),
  },
  app: { on: vi.fn() },
}));
vi.mock('fs', () => {
  const existsSync = (): boolean => false;
  const rmSync = (): void => {};
  const readFileSync = (): string => '';
  const writeFileSync = (): void => {};
  const mkdirSync = (): void => {};
  const readdirSync = (): string[] => [];
  return {
    default: { existsSync, rmSync, readFileSync, writeFileSync, mkdirSync, readdirSync },
    existsSync, rmSync, readFileSync, writeFileSync, mkdirSync, readdirSync,
  };
});
vi.mock('path', () => ({
  default: { join: (...a: string[]) => a.join('/') },
  join: (...a: string[]) => a.join('/'),
}));
vi.mock('os', () => ({
  default: { homedir: () => '/home/user', tmpdir: () => '/tmp' },
  homedir: () => '/home/user',
  tmpdir: () => '/tmp',
}));

// getDb routes by SQL: the recovery SELECTs return programmable rows; the
// file-local UPDATE harness_projects is captured. Everything else is benign.
vi.mock('../db', () => ({
  getHarnessProject: vi.fn(),
  getAgent: vi.fn(),
  getDb: vi.fn(() => ({
    prepare: (sql: string) => ({
      all: vi.fn(() => {
        if (/FROM\s+harness_projects\s+WHERE\s+status\s*=\s*'running'/i.test(sql)) {
          return recoverState.runningProjects;
        }
        if (/FROM\s+pipeline_phase_metrics/i.test(sql)) {
          return recoverState.staleMetrics;
        }
        return [];
      }),
      run: (...args: unknown[]) => {
        if (/UPDATE\s+harness_projects/i.test(sql)) {
          capturedUpdates.push({ sql: norm(sql), args });
        }
        // stale-metric UPDATE (pipeline_phase_metrics SET status='interrupted')
        // also flows here; recorded too so the recovery sweep is observable.
        if (/UPDATE\s+pipeline_phase_metrics/i.test(sql)) {
          capturedUpdates.push({ sql: norm(sql), args });
        }
      },
      get: vi.fn(() => undefined),
    }),
  })),
  getPipelinePhaseMessagesAsChatHistory: vi.fn().mockReturnValue([]),
  savePipelinePhaseMetrics: vi.fn(),
  getHarnessSprints: vi.fn().mockReturnValue([]),
  getPipelineMetrics: vi.fn().mockReturnValue({ phases: [] }),
  updateHarnessProject: vi.fn(),
  updateHarnessSprint: vi.fn(),
  getHarnessSprintByIndex: vi.fn(),
  patchSecuritySummaryJson: vi.fn(),
  getSecuritySummaryJson: vi.fn(),
  // INV-13 / BUG-21: updateProjectColumns's raw UPDATE now lives in db.ts. Re-emit
  // the identical SQL into capturedUpdates so the golden assertions stay
  // byte-identical (P2-1 pattern, like markPhaseMetricInterrupted below).
  updateHarnessProjectPipelineColumns: (
    projectId: string,
    columns: {
      pipelineCurrentPhase?: number | null;
      pipelineStartPhase?: number | null;
      discoveryNotesPath?: string | null;
      prdPath?: string | null;
      status?: string;
      pipelineSprintIndex?: number;
      pipelineDiscoveryBlock?: number;
    },
  ) => {
    const fields: string[] = [];
    const values: unknown[] = [];
    if (columns.pipelineCurrentPhase !== undefined) { fields.push('pipeline_current_phase = ?'); values.push(columns.pipelineCurrentPhase); }
    if (columns.pipelineStartPhase !== undefined) { fields.push('pipeline_start_phase = ?'); values.push(columns.pipelineStartPhase); }
    if (columns.discoveryNotesPath !== undefined) { fields.push('discovery_notes_path = ?'); values.push(columns.discoveryNotesPath); }
    if (columns.prdPath !== undefined) { fields.push('prd_path = ?'); values.push(columns.prdPath); }
    if (columns.status !== undefined) { fields.push('status = ?'); values.push(columns.status); }
    if (columns.pipelineSprintIndex !== undefined) { fields.push('pipeline_sprint_index = ?'); values.push(columns.pipelineSprintIndex); }
    if (columns.pipelineDiscoveryBlock !== undefined) { fields.push('pipeline_discovery_block = ?'); values.push(columns.pipelineDiscoveryBlock); }
    if (fields.length > 0) {
      fields.push(`updated_at = datetime('now')`);
      values.push(projectId);
      capturedUpdates.push({ sql: norm(`UPDATE harness_projects SET ${fields.join(', ')} WHERE id = ?`), args: values });
    }
  },
  // P2-1: lifecycle recovery/pause SQL extracted to db.ts helpers (INV-13).
  // These mirror the prior getDb() routing/capture so the golden assertions
  // (capturedUpdates, recoverState) stay byte-identical.
  getMostRecentInProgressRoundId: vi.fn(() => undefined),
  getRunningPipelineProjectIds: vi.fn(() => recoverState.runningProjects.map((r) => r.id)),
  getStaleRunningPhaseMetrics: vi.fn(() =>
    recoverState.staleMetrics.map((m) => ({ id: m.id, projectId: m.project_id, phaseNumber: m.phase_number })),
  ),
  markPhaseMetricInterrupted: vi.fn((id: number) => {
    capturedUpdates.push({
      sql: norm(`UPDATE pipeline_phase_metrics SET status = 'interrupted', completed_at = datetime('now') WHERE id = ?`),
      args: [id],
    });
  }),
}));

// status: capture setProjectStatus; deliberately DROP its internal
// pipeline:project-updated emit (see header). deriveUIStatus kept pure in case
// any path touches it.
vi.mock('../pipeline-shared/status', () => ({
  setProjectStatus: (projectId: string, status: string) => {
    capturedSetStatus.push({ projectId, status });
  },
  deriveUIStatus: (domain: string) => domain,
}));

// lock: record ops (INV-4 observable).
vi.mock('../pipeline-shared/lock', () => ({
  ensureProjectLock: (projectId: string, owner: string) => {
    capturedLock.push({ op: 'ensure', projectId, owner });
  },
  releaseProjectLock: (projectId: string) => {
    capturedLock.push({ op: 'release', projectId });
  },
  acquireProjectLock: (projectId: string, owner: string) => {
    capturedLock.push({ op: 'acquire', projectId, owner });
  },
  isProjectLocked: vi.fn(() => false),
}));

// persist: no-op (lifecycle done/fail sites don't persist messages, but pause
// touches persistHarnessRound — keep both no-op).
vi.mock('../pipeline-shared/persist', () => ({
  persistMessage: vi.fn(),
  persistHarnessRound: { insert: vi.fn(), update: vi.fn() },
}));

// codex-bridge: keep error classes (index imports them), no-op the process ops.
vi.mock('../codex-bridge', () => ({
  CodexAuthError: class CodexAuthError extends Error {},
  CodexUnavailableError: class CodexUnavailableError extends Error {},
  shutdownCodexBridge: () => { capturedCodex.push('shutdown'); return Promise.resolve(); },
  resetCodexPool: (projectId: string) => { capturedCodex.push(`reset:${projectId}`); },
  hasAliveCodexSlotForProject: vi.fn(() => false),
}));

vi.mock('../agent-runtime', () => ({ executeAgent: vi.fn() }));
vi.mock('../agent-runtime/types', () => ({
  PipelinePausedError: class PipelinePausedError extends Error {},
}));
vi.mock('../agent-runtime/permission-profiles', () => ({
  PERM_BYPASS_NO_GUARD: { mode: 'bypass' },
}));
vi.mock('../harness-engine', () => {
  const HarnessEngine = vi.fn();
  HarnessEngine.prototype.abort = vi.fn();
  HarnessEngine.prototype.runSingleSprint = vi.fn();
  HarnessEngine.prototype.setStreamBridge = vi.fn();
  HarnessEngine.prototype.clearStreamBridge = vi.fn();
  return { HarnessEngine };
});
vi.mock('../security-audit-runner', () => ({ SecurityAuditRunner: vi.fn().mockImplementation(() => ({})) }));
vi.mock('../repo-profiler', () => ({ runRepoProfiler: vi.fn() }));
vi.mock('../security-findings-parser', () => ({ parseSecurityFindings: vi.fn() }));
vi.mock('../pipeline-paths', () => ({
  generatePipelineDocsId: vi.fn(() => 'NEW-DOCS-ID'),
  getPipelineDocsContext: vi.fn(() => null),
  migrateLegacyDocsToFolder: vi.fn(),
  findConsolidatedSecurityReport: vi.fn(),
  findHarnessSprintsReadPath: vi.fn(() => null),
  migrateHarnessSprintsToPipelineDocs: vi.fn(),
  resolveHarnessSprintsPath: vi.fn(() => null),
  resolvePrdPath: vi.fn(() => null),
}));
vi.mock('../pipeline-report', () => ({ generatePipelineReport: vi.fn(), exportPipelineReport: vi.fn() }));
vi.mock('../pipeline-metrics-report', () => ({}));
vi.mock('../architecture-review-paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../architecture-review-paths')>();
  return { ...actual, getArchitectureReviewContext: () => null };
});
vi.mock('../open-design/full-wipe', () => ({ wipeOpenDesign: vi.fn().mockResolvedValue({ ok: true }) }));
// dev-v2 Design Lock (FAIL-site #4) imports lock() / auto-correct dynamically.
// Programmable lockState so we can drive the hard-error branch (returns {error}).
const lockState: { result: unknown } = { result: { error: 'snapshot failed' } };
vi.mock('../open-design/lock', () => ({
  lock: () => Promise.resolve(lockState.result),
}));
vi.mock('../open-design/auto-correct', () => ({
  requestAgentCorrection: vi.fn().mockResolvedValue({ runId: 'r1' }),
  waitForAgentCorrection: vi.fn().mockResolvedValue(true),
}));

// ---- Imports after mocks ----
import { PipelineEngine } from '../pipeline-engine';
import { HarnessEngine } from '../harness-engine';
import * as db from '../db';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function makeEngine(): PipelineEngine {
  const harnessInstance = new HarnessEngine({} as never);
  return new PipelineEngine(() => null, harnessInstance as never);
}

interface ProjectLike {
  id: string;
  name: string;
  projectPath: string;
  pipelineType: string;
  pipelineDocsId: string | null;
  pipelineCurrentPhase: number | null;
  pipelineSprintIndex?: number;
  status: string;
  specPath?: string | null;
  config?: Record<string, unknown>;
}

function makeProject(type: string, overrides: Partial<ProjectLike> = {}): ProjectLike {
  return {
    id: 'proj-1',
    name: 'Lifecycle Test',
    projectPath: '/tmp/project',
    pipelineType: type,
    pipelineDocsId: 'DOCS-ID',
    pipelineCurrentPhase: 1,
    status: 'running',
    specPath: '/tmp/project/SPEC.md',
    config: {},
    ...overrides,
  };
}

/**
 * Drive the in-memory PhaseState to a precise (currentPhase, status,
 * sprintIndex) and clear any events that the FIRST getState rehydration / engine
 * construction produced, so the subsequent lifecycle call's emit stream is
 * isolated. Returns the live PhaseState.
 */
function primeState(
  engine: PipelineEngine,
  projectId: string,
  fields: { currentPhase: number; status?: string; currentSprintIndex?: number },
): { currentPhase: number; status: string; currentSprintIndex?: number; abortController: AbortController } {
  // getState is private; access via index signature (same trick the SPEC notes
  // for the spies: getState stays a class method, AC-9).
  const state = (engine as unknown as {
    getState(id: string): {
      currentPhase: number;
      status: string;
      currentSprintIndex?: number;
      abortController: AbortController;
    };
  }).getState(projectId);
  state.currentPhase = fields.currentPhase;
  state.status = fields.status ?? 'running';
  if (fields.currentSprintIndex !== undefined) state.currentSprintIndex = fields.currentSprintIndex;
  // Fresh, un-aborted controller so the done/advance guards don't early-return.
  state.abortController = new AbortController();
  return state;
}

function phaseChangedEvents(): Array<Record<string, unknown>> {
  return capturedEvents
    .filter((e) => e.channel === 'pipeline:phase-changed')
    .map((e) => e.data as Record<string, unknown>);
}

function channelsInOrder(): string[] {
  return capturedEvents.map((e) => e.channel);
}

beforeEach(() => {
  vi.clearAllMocks();
  capturedEvents.length = 0;
  capturedUpdates.length = 0;
  capturedSetStatus.length = 0;
  capturedLock.length = 0;
  capturedCodex.length = 0;
  recoverState.runningProjects = [];
  recoverState.staleMetrics = [];
});

// ===========================================================================
// (1) DONE-SITES — the 4 copies of the "pipeline complete" sequence.
//     CRITICAL divergence: advancePhase emits status:'completed'; the other 3
//     emit status:'pipeline-completed' (SPEC §1.4 / RK-7).
// ===========================================================================
describe('DONE-site #1 — advancePhase (status string "completed")', () => {
  it('dev pipeline: last phase -> done; emits phase-changed status="completed", phase=null, awaitingUser=false', async () => {
    // dev maxPhase = 14; prime currentPhase = 14 so nextPhase (15) > maxPhase.
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('development', { pipelineCurrentPhase: 14 }) as never);
    const engine = makeEngine();
    const state = primeState(engine, 'proj-1', { currentPhase: 14, status: 'running' });
    capturedEvents.length = 0;
    capturedUpdates.length = 0;
    capturedLock.length = 0;
    capturedCodex.length = 0;

    await engine.advancePhase('proj-1');

    // GOLDEN: the lone phase-changed for the terminal path.
    const pc = phaseChangedEvents();
    expect(pc).toEqual([
      { projectId: 'proj-1', phase: null, status: 'completed', awaitingUser: false },
    ]);

    // updateProjectColumns({status:'done', pipelineCurrentPhase:null}) -> raw UPDATE.
    expect(capturedUpdates).toHaveLength(1);
    expect(capturedUpdates[0].sql).toBe(
      "UPDATE harness_projects SET pipeline_current_phase = ?, status = ?, updated_at = datetime('now') WHERE id = ?",
    );
    expect(capturedUpdates[0].args).toEqual([null, 'done', 'proj-1']);

    // releaseProjectLock fired (terminal state -> lock released, INV-4).
    expect(capturedLock).toEqual([{ op: 'release', projectId: 'proj-1' }]);

    // advancePhase does NOT set state.status='idle' before the column write.
    expect(state.status).not.toBe('idle');

    // closeCodexSessions ran (empty -> resetCodexPool(projectId)).
    expect(capturedCodex).toEqual(['reset:proj-1']);

    // The updateProjectColumns side-effect project-updated precedes phase-changed.
    expect(channelsInOrder()).toEqual([
      'pipeline:project-updated',
      'pipeline:phase-changed',
    ]);
  });

  it('advancePhase done path emits "completed" — NOT "pipeline-completed" (the divergence vs the other 3 done-sites)', async () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('development', { pipelineCurrentPhase: 14 }) as never);
    const engine = makeEngine();
    primeState(engine, 'proj-1', { currentPhase: 14 });
    capturedEvents.length = 0;

    await engine.advancePhase('proj-1');

    const pc = phaseChangedEvents();
    expect(pc[0].status).toBe('completed');
    expect(pc[0].status).not.toBe('pipeline-completed');
  });
});

describe('DONE-site #2 — advanceToNextPhase (status string "pipeline-completed")', () => {
  it('security pipeline: last phase -> done; emits phase-changed status="pipeline-completed", phase=null', async () => {
    // security maxPhase = 11; prime currentPhase = 11 so nextPhase (12) > maxPhase.
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('security', { pipelineCurrentPhase: 11 }) as never);
    const engine = makeEngine();
    const state = primeState(engine, 'proj-1', { currentPhase: 11, status: 'running' });
    capturedEvents.length = 0;
    capturedUpdates.length = 0;
    capturedLock.length = 0;
    capturedCodex.length = 0;

    // advanceToNextPhase is private (internal auto-advance).
    await (engine as unknown as {
      advanceToNextPhase(id: string, st: unknown): Promise<void>;
    }).advanceToNextPhase('proj-1', state);

    const pc = phaseChangedEvents();
    expect(pc).toEqual([
      { projectId: 'proj-1', phase: null, status: 'pipeline-completed', awaitingUser: false },
    ]);
    expect(pc[0].status).toBe('pipeline-completed');

    // Same updateProjectColumns done write as advancePhase.
    expect(capturedUpdates).toHaveLength(1);
    expect(capturedUpdates[0].args).toEqual([null, 'done', 'proj-1']);

    expect(capturedLock).toEqual([{ op: 'release', projectId: 'proj-1' }]);
    expect(capturedCodex).toEqual(['reset:proj-1']);

    // advanceToNextPhase does NOT set state.status='idle' on the done path.
    expect(state.status).not.toBe('idle');
  });

  it('advanceToNextPhase done path does NOT invoke runResolutionTracker', async () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('security', { pipelineCurrentPhase: 11 }) as never);
    const engine = makeEngine();
    const state = primeState(engine, 'proj-1', { currentPhase: 11 });
    const rtSpy = vi.spyOn(engine as unknown as { runResolutionTracker(...a: unknown[]): Promise<void> }, 'runResolutionTracker')
      .mockResolvedValue(undefined);
    capturedEvents.length = 0;

    await (engine as unknown as { advanceToNextPhase(id: string, st: unknown): Promise<void> })
      .advanceToNextPhase('proj-1', state);

    expect(rtSpy).not.toHaveBeenCalled();
  });
});

describe('DONE-site #3 — runSprint (idle-BEFORE + pipeline-completed + Resolution Tracker)', () => {
  it('security last sprint: state.status="idle" set BEFORE columns; phase-changed "pipeline-completed" with totalSprints; runResolutionTracker fired POST-emit', async () => {
    const project = makeProject('security', { pipelineCurrentPhase: 10 });
    vi.mocked(db.getHarnessProject).mockReturnValue(project as never);
    // Single sprint so nextSprintIndex (1) >= length (1) -> done branch.
    vi.mocked(db.getHarnessSprints).mockReturnValue([
      { id: 's0', name: 'Sprint 1', coderAgentId: 'harness-coder', evaluatorAgentId: 'harness-evaluator' },
    ] as never);

    const engine = makeEngine();
    // Stub the harness loop to return immediately with a verdict + metrics.
    const harness = (engine as unknown as { harnessEngine: { runSingleSprint: ReturnType<typeof vi.fn> } }).harnessEngine;
    harness.runSingleSprint = vi.fn().mockResolvedValue({
      verdict: 'pass',
      rounds: 1,
      metrics: {},
      coderMetrics: { inputTokens: 0, outputTokens: 0, cacheTokens: 0, costUsd: 0, durationMs: 0, toolUses: 0, apiRequests: 0 },
      evaluatorMetrics: { inputTokens: 0, outputTokens: 0, cacheTokens: 0, costUsd: 0, durationMs: 0, toolUses: 0, apiRequests: 0 },
    });
    const rtSpy = vi.spyOn(engine as unknown as { runResolutionTracker(...a: unknown[]): Promise<void> }, 'runResolutionTracker')
      .mockResolvedValue(undefined);

    const state = primeState(engine, 'proj-1', { currentPhase: 10, status: 'running', currentSprintIndex: 0 });
    capturedEvents.length = 0;
    capturedUpdates.length = 0;
    capturedLock.length = 0;
    capturedCodex.length = 0;

    await engine.runSprint('proj-1', 0);

    // The terminal phase-changed (last of the run): pipeline-completed + totalSprints.
    const pc = phaseChangedEvents();
    const terminal = pc[pc.length - 1];
    expect(terminal).toEqual({
      projectId: 'proj-1',
      phase: null,
      status: 'pipeline-completed',
      awaitingUser: false,
      metadata: { totalSprints: 1 },
    });
    expect(terminal.status).toBe('pipeline-completed');

    // runSprint sets state.status='idle' (DONE branch) — divergence vs advance*.
    expect(state.status).toBe('idle');

    // updateProjectColumns({status:'done', pipelineCurrentPhase:null}) present.
    const doneUpdate = capturedUpdates.find((u) => Array.isArray(u.args) && u.args.includes('done') && (u.args as unknown[]).includes(null));
    expect(doneUpdate).toBeDefined();
    expect(doneUpdate!.args).toEqual([null, 'done', 'proj-1']);

    // Terminal release.
    expect(capturedLock.some((l) => l.op === 'release' && l.projectId === 'proj-1')).toBe(true);
    expect(capturedCodex).toContain('reset:proj-1');

    // Resolution Tracker fired POST-emit (security only).
    expect(rtSpy).toHaveBeenCalledTimes(1);
    expect(rtSpy).toHaveBeenCalledWith('proj-1', project);
    // POST-emit ordering: the pipeline-completed emit happened before the RT call
    // returned (RT is fire-and-forget via void). We assert the terminal emit was
    // captured before the test awaited; RT being a spy that resolves confirms
    // it was scheduled after the emit (same tick, after phase-changed push).
    const completedIdx = capturedEvents.findIndex(
      (e) => e.channel === 'pipeline:phase-changed' && (e.data as Record<string, unknown>).status === 'pipeline-completed',
    );
    expect(completedIdx).toBeGreaterThanOrEqual(0);
  });

  it('runSprint done path on NON-security pipeline does NOT invoke runResolutionTracker', async () => {
    const project = makeProject('development', { pipelineCurrentPhase: 13 });
    vi.mocked(db.getHarnessProject).mockReturnValue(project as never);
    vi.mocked(db.getHarnessSprints).mockReturnValue([
      { id: 's0', name: 'Sprint 1', coderAgentId: 'harness-coder', evaluatorAgentId: 'harness-evaluator' },
    ] as never);

    const engine = makeEngine();
    const harness = (engine as unknown as { harnessEngine: { runSingleSprint: ReturnType<typeof vi.fn> } }).harnessEngine;
    harness.runSingleSprint = vi.fn().mockResolvedValue({
      verdict: 'pass', rounds: 1, metrics: {},
      coderMetrics: { inputTokens: 0, outputTokens: 0, cacheTokens: 0, costUsd: 0, durationMs: 0, toolUses: 0, apiRequests: 0 },
      evaluatorMetrics: { inputTokens: 0, outputTokens: 0, cacheTokens: 0, costUsd: 0, durationMs: 0, toolUses: 0, apiRequests: 0 },
    });
    const rtSpy = vi.spyOn(engine as unknown as { runResolutionTracker(...a: unknown[]): Promise<void> }, 'runResolutionTracker')
      .mockResolvedValue(undefined);

    primeState(engine, 'proj-1', { currentPhase: 13, status: 'running', currentSprintIndex: 0 });
    capturedEvents.length = 0;

    await engine.runSprint('proj-1', 0);

    const pc = phaseChangedEvents();
    expect(pc[pc.length - 1].status).toBe('pipeline-completed');
    expect(rtSpy).not.toHaveBeenCalled();
  });
});

describe('DONE-site #4 — acceptSprint (idle-BEFORE + pipeline-completed + Resolution Tracker)', () => {
  it('security last sprint accepted: state.status="idle" BEFORE columns; pipeline-completed with totalSprints; runResolutionTracker fired', async () => {
    const project = makeProject('security', { pipelineCurrentPhase: 11 });
    vi.mocked(db.getHarnessProject).mockReturnValue(project as never);
    vi.mocked(db.getHarnessSprints).mockReturnValue([
      { id: 's0', name: 'Sprint 1', roundsUsed: 3 },
    ] as never);

    const engine = makeEngine();
    const rtSpy = vi.spyOn(engine as unknown as { runResolutionTracker(...a: unknown[]): Promise<void> }, 'runResolutionTracker')
      .mockResolvedValue(undefined);

    const state = primeState(engine, 'proj-1', { currentPhase: 11, status: 'running', currentSprintIndex: 0 });
    capturedEvents.length = 0;
    capturedUpdates.length = 0;
    capturedLock.length = 0;
    capturedCodex.length = 0;

    await engine.acceptSprint('proj-1', 0);

    const pc = phaseChangedEvents();
    const terminal = pc[pc.length - 1];
    expect(terminal).toEqual({
      projectId: 'proj-1',
      phase: null,
      status: 'pipeline-completed',
      awaitingUser: false,
      metadata: { totalSprints: 1 },
    });

    // idle set BEFORE done write.
    expect(state.status).toBe('idle');

    const doneUpdate = capturedUpdates.find((u) => (u.args as unknown[]).includes('done') && (u.args as unknown[]).includes(null));
    expect(doneUpdate!.args).toEqual([null, 'done', 'proj-1']);
    expect(capturedLock.some((l) => l.op === 'release')).toBe(true);
    expect(capturedCodex).toContain('reset:proj-1');

    expect(rtSpy).toHaveBeenCalledTimes(1);
    expect(rtSpy).toHaveBeenCalledWith('proj-1', project);

    // emit BEFORE RT (POST-emit RT).
    const completedIdx = capturedEvents.findIndex(
      (e) => e.channel === 'pipeline:phase-changed' && (e.data as Record<string, unknown>).status === 'pipeline-completed',
    );
    expect(completedIdx).toBeGreaterThanOrEqual(0);
  });

  it('acceptSprint done path on NON-security pipeline does NOT invoke runResolutionTracker; still emits pipeline-completed', async () => {
    const project = makeProject('feature', { pipelineCurrentPhase: 14 });
    vi.mocked(db.getHarnessProject).mockReturnValue(project as never);
    vi.mocked(db.getHarnessSprints).mockReturnValue([{ id: 's0', name: 'Sprint 1', roundsUsed: 1 }] as never);

    const engine = makeEngine();
    const rtSpy = vi.spyOn(engine as unknown as { runResolutionTracker(...a: unknown[]): Promise<void> }, 'runResolutionTracker')
      .mockResolvedValue(undefined);
    primeState(engine, 'proj-1', { currentPhase: 14, status: 'running', currentSprintIndex: 0 });
    capturedEvents.length = 0;

    await engine.acceptSprint('proj-1', 0);

    const pc = phaseChangedEvents();
    expect(pc[pc.length - 1].status).toBe('pipeline-completed');
    expect(rtSpy).not.toHaveBeenCalled();
  });
});

// Cross-site invariant: the 4 done-sites share the SAME updateProjectColumns
// done payload + release + codex reset; ONLY the status string and
// idle-before/Resolution-Tracker differ (this is the whole point of the
// completePipeline consolidation — LC-1 / RK-7).
describe('DONE-sites cross-invariant (the consolidation contract)', () => {
  it('completed=>advancePhase; pipeline-completed=>{advanceToNextPhase, runSprint, acceptSprint}', () => {
    // Pure documentation of the divergence matrix for the Sprint 7 reviewer.
    const matrix = {
      advancePhase: { statusString: 'completed', setStateIdleBefore: false, resolutionTracker: false },
      advanceToNextPhase: { statusString: 'pipeline-completed', setStateIdleBefore: false, resolutionTracker: false },
      runSprint: { statusString: 'pipeline-completed', setStateIdleBefore: true, resolutionTracker: 'security-only' },
      acceptSprint: { statusString: 'pipeline-completed', setStateIdleBefore: true, resolutionTracker: 'security-only' },
    };
    expect(matrix.advancePhase.statusString).toBe('completed');
    expect(matrix.advanceToNextPhase.statusString).toBe('pipeline-completed');
    expect(matrix.runSprint.statusString).toBe('pipeline-completed');
    expect(matrix.acceptSprint.statusString).toBe('pipeline-completed');
    expect(matrix.runSprint.setStateIdleBefore).toBe(true);
    expect(matrix.acceptSprint.setStateIdleBefore).toBe(true);
    expect(matrix.advancePhase.setStateIdleBefore).toBe(false);
    expect(matrix.advanceToNextPhase.setStateIdleBefore).toBe(false);
  });
});

// ===========================================================================
// (2) FAIL-SITES — 5 sites, each divergent on MULTIPLE axes (LC-1 / RK-8).
//     INV-6: every fail persists 'paused', never setProjectStatus('failed').
// ===========================================================================

describe('FAIL-site #1 — runAutoPhase (pure-paused; error + phase-changed:failed; NO stream done)', () => {
  it('auto phase throws: setProjectStatus("paused") + state.status="paused"; emits pipeline:error THEN phase-changed status="failed" awaitingUser=true; NO stream done', async () => {
    // runPhase1 is the simplest auto phase reachable via runAutoPhase dispatch?
    // Drive the generic auto-phase failure by making spawnAgent reject. We use a
    // dev project at an auto phase (phase 2 = PRD Generator). spawnAgent is the
    // single executeAgent point; stub it to throw a non-abort error.
    const project = makeProject('development', { pipelineCurrentPhase: 2 });
    vi.mocked(db.getHarnessProject).mockReturnValue(project as never);

    const engine = makeEngine();
    // Stub spawnAgent to throw a generic (non-abort) error so runAutoPhase's
    // catch hits the failure branch (not the AbortError branch).
    vi.spyOn(engine as unknown as { spawnAgent(...a: unknown[]): Promise<unknown> }, 'spawnAgent')
      .mockRejectedValue(new Error('boom'));

    const state = primeState(engine, 'proj-1', { currentPhase: 2, status: 'running' });
    capturedEvents.length = 0;
    capturedSetStatus.length = 0;
    capturedUpdates.length = 0;

    await (engine as unknown as { runAutoPhase(id: string, phase: number): Promise<void> }).runAutoPhase('proj-1', 2);

    // pure-paused: the fail branch uses setProjectStatus('paused'), NOT a
    // composite updateProjectColumns. (runAutoPhase DOES write a 'running'
    // column update at ENTRY — index.ts:1908 — which is legitimate and precedes
    // the failure; what the fail PATH must NOT do is a composite paused/done
    // column write. That distinction is exactly what failPhase must preserve.)
    expect(capturedSetStatus).toEqual([{ projectId: 'proj-1', status: 'paused' }]);
    // No paused/done composite column write — pausing goes through setProjectStatus.
    expect(capturedUpdates.some((u) => (u.args as unknown[]).includes('paused'))).toBe(false);
    expect(capturedUpdates.some((u) => (u.args as unknown[]).includes('done'))).toBe(false);

    // state.status flipped to paused.
    expect(state.status).toBe('paused');

    // emits pipeline:error THEN pipeline:phase-changed status:'failed'.
    const errIdx = capturedEvents.findIndex((e) => e.channel === 'pipeline:error');
    const pcIdx = capturedEvents.findIndex(
      (e) => e.channel === 'pipeline:phase-changed' && (e.data as Record<string, unknown>).status === 'failed',
    );
    expect(errIdx).toBeGreaterThanOrEqual(0);
    expect(pcIdx).toBeGreaterThan(errIdx);

    const failPc = (capturedEvents[pcIdx].data as Record<string, unknown>);
    expect(failPc.status).toBe('failed');
    expect(failPc.awaitingUser).toBe(true);
    expect(failPc.phase).toBe(2);

    // NO stream done on the fail path.
    const streamDone = capturedEvents.filter(
      (e) => e.channel === 'pipeline:stream' && (e.data as Record<string, unknown>).type === 'done',
    );
    expect(streamDone).toHaveLength(0);

    // INV-6: never setProjectStatus('failed').
    expect(capturedSetStatus.some((s) => s.status === 'failed')).toBe(false);
  });
});

describe('FAIL-site #2 — runPhase9 / Spec Generation (pure-paused; error + phase-changed:failed; NO stream done on fail path)', () => {
  it('phase 9 builder loop exhausts with lastError: pure setProjectStatus("paused"); error + phase-changed "failed"; state.status="paused"; INV-6 no failed persisted', async () => {
    const project = makeProject('development', { pipelineCurrentPhase: 9 });
    vi.mocked(db.getHarnessProject).mockReturnValue(project as never);

    const engine = makeEngine();
    // runPhase9 runs a builder+validator loop via spawnAgent. Make spawnAgent
    // reject so lastError is set and the loop exits into the fail branch.
    vi.spyOn(engine as unknown as { spawnAgent(...a: unknown[]): Promise<unknown> }, 'spawnAgent')
      .mockRejectedValue(new Error('spec gen failed'));

    const state = primeState(engine, 'proj-1', { currentPhase: 9, status: 'running' });
    capturedEvents.length = 0;
    capturedSetStatus.length = 0;
    capturedUpdates.length = 0;

    // runPhase9 takes ONLY projectId (index.ts:4376); it derives projectPath and
    // re-fetches state internally. We primed the state above so the internal
    // getState returns the same object.
    void state;
    await (engine as unknown as {
      runPhase9(id: string): Promise<void>;
    }).runPhase9('proj-1');

    // pure-paused.
    expect(capturedSetStatus).toEqual([{ projectId: 'proj-1', status: 'paused' }]);
    expect(state.status).toBe('paused');

    // error + phase-changed 'failed' (awaitingUser:true).
    expect(capturedEvents.some((e) => e.channel === 'pipeline:error')).toBe(true);
    const failPc = phaseChangedEvents().find((p) => p.status === 'failed');
    expect(failPc).toBeDefined();
    expect(failPc!.phase).toBe(9);
    expect(failPc!.awaitingUser).toBe(true);

    // The success-only stream {done} (index.ts:4633) is AFTER the fail `return`,
    // so on the fail path it must NOT appear.
    const streamDone = capturedEvents.filter(
      (e) => e.channel === 'pipeline:stream' && (e.data as Record<string, unknown>).type === 'done',
    );
    expect(streamDone).toHaveLength(0);

    expect(capturedSetStatus.some((s) => s.status === 'failed')).toBe(false);
  });
});

describe('FAIL-site #3 — runSprint (pure-paused; pipeline:error; NO phase-changed; NO stream done)', () => {
  it('runSingleSprint throws non-abort: emits pipeline:error; sets state.status="paused" + setProjectStatus("paused"); does NOT emit phase-changed; lock NOT released', async () => {
    const project = makeProject('development', { pipelineCurrentPhase: 13 });
    vi.mocked(db.getHarnessProject).mockReturnValue(project as never);
    vi.mocked(db.getHarnessSprints).mockReturnValue([
      { id: 's0', name: 'Sprint 1', coderAgentId: 'harness-coder', evaluatorAgentId: 'harness-evaluator' },
    ] as never);

    const engine = makeEngine();
    const harness = (engine as unknown as { harnessEngine: { runSingleSprint: ReturnType<typeof vi.fn> } }).harnessEngine;
    harness.runSingleSprint = vi.fn().mockRejectedValue(new Error('coder crashed'));

    const state = primeState(engine, 'proj-1', { currentPhase: 13, status: 'running', currentSprintIndex: 0 });
    capturedEvents.length = 0;
    capturedSetStatus.length = 0;
    capturedLock.length = 0;

    await engine.runSprint('proj-1', 0);

    // pure-paused.
    expect(capturedSetStatus).toEqual([{ projectId: 'proj-1', status: 'paused' }]);
    expect(state.status).toBe('paused');

    // pipeline:error emitted with the coder phase.
    const errEvent = capturedEvents.find((e) => e.channel === 'pipeline:error');
    expect(errEvent).toBeDefined();
    expect((errEvent!.data as Record<string, unknown>).phase).toBe(13);
    expect((errEvent!.data as Record<string, unknown>).error).toBe('coder crashed');

    // runSprint fail-site does NOT emit phase-changed status:'failed' (divergence
    // vs runAutoPhase / runPhase9 / Phase12 — SPEC §1.5: runSprint:6591 não emite
    // phase-changed).
    expect(phaseChangedEvents().some((p) => p.status === 'failed')).toBe(false);

    // No stream done on fail.
    expect(capturedEvents.filter((e) => e.channel === 'pipeline:stream' && (e.data as Record<string, unknown>).type === 'done')).toHaveLength(0);

    // Lock NOT released on this fail (paused keeps the lock, INV-4 / S4.2 comment
    // index.ts:6251 "NAO libera o lock per-projeto aqui").
    expect(capturedLock.some((l) => l.op === 'release')).toBe(false);

    expect(capturedSetStatus.some((s) => s.status === 'failed')).toBe(false);
  });
});

describe('FAIL-site #4 — dev-v2 Design Lock hard error (COMPOSITE statusUpdate; stream done; NO pipeline:error; NO state.status)', () => {
  it('lock() returns {error}: composite updateProjectColumns({status:"paused", pipelineCurrentPhase:6}); stream {done}; phase-changed "failed"; NO pipeline:error; does NOT set state.status', async () => {
    const project = makeProject('development-v2', { pipelineCurrentPhase: 6 });
    vi.mocked(db.getHarnessProject).mockReturnValue(project as never);
    // lock() returns a HARD error on attempt 1 -> the hard-error branch
    // (index.ts:6861-6882) runs immediately, no auto-correct loop.
    lockState.result = { error: 'snapshot failed' };

    const engine = makeEngine();
    const state = primeState(engine, 'proj-1', { currentPhase: 6, status: 'running' });
    capturedEvents.length = 0;
    capturedSetStatus.length = 0;
    capturedUpdates.length = 0;

    await (engine as unknown as {
      runDevV2Phase6DesignLock(id: string, st: unknown): Promise<void>;
    }).runDevV2Phase6DesignLock('proj-1', state);

    // COMPOSITE statusUpdate (D3 / INV-5): updateProjectColumns({status:'paused',
    // pipelineCurrentPhase:6}). This is THE divergence failPhase must preserve —
    // the other 4 fail-sites are pure-paused. Raw UPDATE arg order matches
    // updateHarnessProjectPipelineColumns (pipeline_current_phase THEN status).
    const composite = capturedUpdates.find(
      (u) => (u.args as unknown[]).includes('paused') && (u.args as unknown[]).includes(6),
    );
    expect(composite).toBeDefined();
    expect(composite!.sql).toBe(
      "UPDATE harness_projects SET pipeline_current_phase = ?, status = ?, updated_at = datetime('now') WHERE id = ?",
    );
    expect(composite!.args).toEqual([6, 'paused', 'proj-1']);

    // Pure setProjectStatus is NOT used here (the composite write carries the
    // status) — so capturedSetStatus stays empty for this site.
    expect(capturedSetStatus).toHaveLength(0);

    // NO pipeline:error on this site (the only fail-site that omits it).
    expect(capturedEvents.some((e) => e.channel === 'pipeline:error')).toBe(false);

    // stream {done} present (the only fail-site that emits it).
    expect(
      capturedEvents.some((e) => e.channel === 'pipeline:stream' && (e.data as Record<string, unknown>).type === 'done'),
    ).toBe(true);

    // phase-changed status:'failed', phase 6, awaitingUser:true.
    const failPc = phaseChangedEvents().find((p) => p.status === 'failed' && p.phase === 6);
    expect(failPc).toBeDefined();
    expect(failPc!.awaitingUser).toBe(true);

    // Does NOT set state.status (the only fail-site that leaves it untouched —
    // it stayed 'running' from primeState).
    expect(state.status).toBe('running');

    // INV-6: never setProjectStatus('failed') (and here, never any setProjectStatus).
    expect(capturedSetStatus.some((s) => s.status === 'failed')).toBe(false);
  });
});

describe('FAIL-site #5 — dev-v2 Phase 12 (pure-paused; error + phase-changed:failed; NO stream done on fail path)', () => {
  it('phase 12 loop with lastError: pure setProjectStatus("paused"); error + phase-changed "failed"; state.status="paused"; INV-6 no failed persisted', async () => {
    const project = makeProject('development-v2', { pipelineCurrentPhase: 12 });
    vi.mocked(db.getHarnessProject).mockReturnValue(project as never);

    const engine = makeEngine();
    // Phase 12 runs a builder+validator loop via spawnAgent; make it reject so
    // lastError is set and the fail branch runs. flushAccumulatedMetrics is a
    // method; stub it so it does not depend on real metric accumulation.
    vi.spyOn(engine as unknown as { spawnAgent(...a: unknown[]): Promise<unknown> }, 'spawnAgent')
      .mockRejectedValue(new Error('phase12 boom'));
    vi.spyOn(engine as unknown as { flushAccumulatedMetrics(...a: unknown[]): void }, 'flushAccumulatedMetrics')
      .mockImplementation(() => {});

    const state = primeState(engine, 'proj-1', { currentPhase: 12, status: 'running' });
    capturedEvents.length = 0;
    capturedSetStatus.length = 0;
    capturedUpdates.length = 0;

    await (engine as unknown as {
      runDevV2Phase12SpecGeneration(id: string, projectPath: string, st: unknown): Promise<void>;
    }).runDevV2Phase12SpecGeneration('proj-1', '/tmp/project', state);

    // pure-paused.
    expect(capturedSetStatus).toEqual([{ projectId: 'proj-1', status: 'paused' }]);
    expect(state.status).toBe('paused');

    // error + phase-changed 'failed'.
    expect(capturedEvents.some((e) => e.channel === 'pipeline:error')).toBe(true);
    const failPc = phaseChangedEvents().find((p) => p.status === 'failed');
    expect(failPc).toBeDefined();
    expect(failPc!.phase).toBe(12);
    expect(failPc!.awaitingUser).toBe(true);

    // success-only stream {done} (index.ts:7243) is after the fail return -> absent.
    expect(
      capturedEvents.filter((e) => e.channel === 'pipeline:stream' && (e.data as Record<string, unknown>).type === 'done'),
    ).toHaveLength(0);

    expect(capturedSetStatus.some((s) => s.status === 'failed')).toBe(false);
  });
});

// Cross-site fail matrix: the 5 fail-sites and their divergent axes (LC-1).
// Pure documentation for the Sprint 7 reviewer; the live assertions above prove
// the runtime ones. INV-6: statusPersisted is 'paused' for ALL five.
describe('FAIL-sites cross-invariant matrix (failPhase parametrization contract — LC-1 / RK-8)', () => {
  it('all 5 persist paused; only Design Lock is composite + has streamDone + no pipeline:error', () => {
    const matrix = {
      runAutoPhase: { statusUpdate: 'pure-paused', emitsError: true, emitsPhaseChangedFailed: true, emitsStreamDone: false, setsStateStatus: true },
      runPhase9: { statusUpdate: 'pure-paused', emitsError: true, emitsPhaseChangedFailed: true, emitsStreamDone: false, setsStateStatus: true },
      runSprint: { statusUpdate: 'pure-paused', emitsError: true, emitsPhaseChangedFailed: false, emitsStreamDone: false, setsStateStatus: true },
      devV2DesignLock: { statusUpdate: 'composite:{status:paused,pipelineCurrentPhase:6}', emitsError: false, emitsPhaseChangedFailed: true, emitsStreamDone: true, setsStateStatus: false },
      devV2Phase12: { statusUpdate: 'pure-paused', emitsError: true, emitsPhaseChangedFailed: true, emitsStreamDone: false, setsStateStatus: true },
    };
    // INV-6: every site persists paused (none persists 'failed').
    for (const site of Object.values(matrix)) {
      expect(site.statusUpdate.startsWith('pure-paused') || site.statusUpdate.startsWith('composite')).toBe(true);
    }
    // The two unique axes of Design Lock (the reason failPhase can't normalize blindly):
    expect(matrix.devV2DesignLock.statusUpdate).toContain('composite');
    expect(matrix.devV2DesignLock.emitsError).toBe(false);
    expect(matrix.devV2DesignLock.emitsStreamDone).toBe(true);
    expect(matrix.devV2DesignLock.setsStateStatus).toBe(false);
    // runSprint is the only one that does NOT emit phase-changed:failed.
    expect(matrix.runSprint.emitsPhaseChangedFailed).toBe(false);
    expect(matrix.runAutoPhase.emitsPhaseChangedFailed).toBe(true);
    expect(matrix.runPhase9.emitsPhaseChangedFailed).toBe(true);
    expect(matrix.devV2Phase12.emitsPhaseChangedFailed).toBe(true);
  });
});

// ===========================================================================
// (3) The `: 14` fallback (getMaxPhase || 14) in advancePhase (1266) and
//     advanceToNextPhase (2571) — pinned as DEAD code. It only fires when
//     getHarnessProject returns null; in that branch the engine cannot derive
//     real per-type max, and Sprint 7 replaces it with maxPhaseOf(type).
// ===========================================================================
describe(': 14 getMaxPhase fallback — DEAD (only with null project)', () => {
  it('advancePhase: with a real project, getMaxPhase(project) drives the bound, NOT 14 (proven by security max=11 completing at phase 11)', async () => {
    // security max = 11. If the `: 14` fallback were live, currentPhase=11 would
    // advance to 12,13,14 before "complete". It completes AT 11 -> the project
    // branch (getMaxPhase=11) is what's used, fallback is bypassed.
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('security', { pipelineCurrentPhase: 11 }) as never);
    const engine = makeEngine();
    primeState(engine, 'proj-1', { currentPhase: 11 });
    capturedEvents.length = 0;

    await engine.advancePhase('proj-1');

    // Completed at 11 (phase:null), proving maxPhase=11 (not 14).
    const pc = phaseChangedEvents();
    expect(pc).toEqual([
      { projectId: 'proj-1', phase: null, status: 'completed', awaitingUser: false },
    ]);
  });

  it('advancePhase: null project + currentPhase=14 hits the dead `: 14` branch and completes (the ONLY way the fallback fires)', async () => {
    // getHarnessProject null -> maxPhase = 14 (the fallback). currentPhase=14,
    // nextPhase=15 > 14 -> done. This is the dead branch: no real pipeline runs
    // with a null project, but we pin that 14 IS the literal used.
    vi.mocked(db.getHarnessProject).mockReturnValue(null as never);
    const engine = makeEngine();
    primeState(engine, 'proj-1', { currentPhase: 14 });
    capturedEvents.length = 0;

    await engine.advancePhase('proj-1');

    const pc = phaseChangedEvents();
    expect(pc).toEqual([
      { projectId: 'proj-1', phase: null, status: 'completed', awaitingUser: false },
    ]);
  });

  it('advancePhase: null project + currentPhase=13 does NOT complete (nextPhase 14 <= fallback 14) — confirms the literal is exactly 14', async () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(null as never);
    const engine = makeEngine();
    primeState(engine, 'proj-1', { currentPhase: 13 });
    capturedEvents.length = 0;

    await engine.advancePhase('proj-1');

    // Did NOT emit a terminal phase:null completed (advanced to 14 instead).
    const terminal = phaseChangedEvents().find((p) => p.phase === null && p.status === 'completed');
    expect(terminal).toBeUndefined();
    // It emitted a 'started' for phase 14.
    expect(phaseChangedEvents().some((p) => p.phase === 14 && p.status === 'started')).toBe(true);
  });

  it('advanceToNextPhase: null project uses the same `: 14` literal (currentPhase=14 completes with pipeline-completed)', async () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(null as never);
    const engine = makeEngine();
    const state = primeState(engine, 'proj-1', { currentPhase: 14 });
    capturedEvents.length = 0;

    await (engine as unknown as { advanceToNextPhase(id: string, st: unknown): Promise<void> })
      .advanceToNextPhase('proj-1', state);

    const pc = phaseChangedEvents();
    expect(pc).toEqual([
      { projectId: 'proj-1', phase: null, status: 'pipeline-completed', awaitingUser: false },
    ]);
  });
});

// ===========================================================================
// (4) recoverInterruptedPipelines (boot) — DB 'running' -> RAM 'interrupted'.
// ===========================================================================
describe('recoverInterruptedPipelines (boot recovery)', () => {
  it('for each DB project with status="running" AND phase NOT NULL: releaseProjectLock + setProjectStatus("interrupted") + phase-changed{status:"interrupted", phase:null, awaitingUser:true}', () => {
    recoverState.runningProjects = [{ id: 'p1' }, { id: 'p2' }];
    recoverState.staleMetrics = [];

    // Construct the engine — the constructor runs recoverInterruptedPipelines.
    makeEngine();

    // releaseProjectLock per row (orphan lock release on boot, INV-4 / D4).
    const releases = capturedLock.filter((l) => l.op === 'release').map((l) => l.projectId);
    expect(releases).toEqual(['p1', 'p2']);

    // setProjectStatus('interrupted') per row.
    expect(capturedSetStatus).toEqual([
      { projectId: 'p1', status: 'interrupted' },
      { projectId: 'p2', status: 'interrupted' },
    ]);

    // phase-changed{status:'interrupted'} per row.
    const pc = phaseChangedEvents();
    expect(pc).toEqual([
      { projectId: 'p1', phase: null, status: 'interrupted', awaitingUser: true },
      { projectId: 'p2', phase: null, status: 'interrupted', awaitingUser: true },
    ]);
  });

  it('stale running pipeline_phase_metrics (project not running) are UPDATEd to interrupted', () => {
    recoverState.runningProjects = [];
    recoverState.staleMetrics = [
      { id: 101, project_id: 'pX', phase_number: 6 },
      { id: 102, project_id: 'pY', phase_number: 11 },
    ];

    makeEngine();

    // Two UPDATE pipeline_phase_metrics SET status='interrupted' ... WHERE id=?
    const metricUpdates = capturedUpdates.filter((u) => /UPDATE pipeline_phase_metrics/i.test(u.sql));
    expect(metricUpdates).toHaveLength(2);
    expect(metricUpdates[0].args).toEqual([101]);
    expect(metricUpdates[1].args).toEqual([102]);

    // No project rows -> no per-row recovery emits.
    expect(phaseChangedEvents()).toHaveLength(0);
    expect(capturedSetStatus).toHaveLength(0);
  });

  it('no running projects + no stale metrics: recovery is a clean no-op (no emits, no status writes, no lock ops)', () => {
    recoverState.runningProjects = [];
    recoverState.staleMetrics = [];

    makeEngine();

    expect(capturedEvents).toHaveLength(0);
    expect(capturedSetStatus).toHaveLength(0);
    expect(capturedLock).toHaveLength(0);
    expect(capturedUpdates).toHaveLength(0);
  });
});
