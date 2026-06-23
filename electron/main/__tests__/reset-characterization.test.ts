/**
 * reset-characterization.test.ts
 *
 * SPRINT 6 (SPEC v3 spec-pipeline-engine-refactor.md, §4.7, §4.10, Sprint 6/6b,
 * AC-1, RK-11, RK-14).
 *
 * PASSO 1 — the SAFETY NET that must exist BEFORE the Sprint 6 move of
 * resetPhase / resetSprint / getResetPreview into ./pipeline-engine/reset.ts.
 * There is NO reset characterization today, so this is the ONLY thing that
 * proves the mechanical move (and the 4 count-helper extraction, RP-1) changes
 * nothing observable.
 *
 * It freezes, per pipelineType, as HAND-WRITTEN GOLDEN LITERALS:
 *
 *   (A) getResetPreview(phase) — filesToDelete + the (sql, args) of the two
 *       inline SELECT COUNT queries (phase branch), and messagesToDelete /
 *       metricsToDelete. The captured (sql, args) is the contract PASSO 2's
 *       countPipeline*FromPhase helpers must reproduce VERBATIM.
 *   (B) getResetPreview(sprintIndex) — the two inline SELECT COUNT queries
 *       (sprint branch, NO `phase_number IN`, unlike the delete helpers) — the
 *       contract for countPipeline*ForSprint.
 *   (C) resetPhase(phase) — the full deletion PLAN: fs.rmSync paths,
 *       deletePipelineMessagesFromPhase / deletePipelinePhaseMetricsFromPhase
 *       args, whether deleteHarnessSprintsForProject / wipeOpenDesign /
 *       updateHarnessProject fired, and the final updateProjectColumns +
 *       pipeline:reset-complete emit.
 *
 * SPRINT 6b — DELIBERATE BEHAVIOR CHANGE (RK-11 / §4.10): the pre-existing bug
 * where getResetPreview for architecture-review reported filesToDelete=[] (while
 * resetPhase actually wiped the run dir) is now FIXED. The Sprint 6 escape hatch
 * `preserveArchitectureReviewPreviewQuirk` has been removed, so the preview
 * routes through the SAME artifact-resolver the executor uses. The
 * architecture-review preview cases below now assert the REAL run-dir files and
 * each carries an explicit `preview === resetPhase deletion plan` (preview ≡
 * execution) assertion. This is the ONLY characterization value that changed in
 * this wave, and the change is SANCTIONED by the SPEC (§4.10 / Sprint 6b). No
 * other pipelineType's preview/executor behavior changed.
 *
 * ABI-SAFE: the engine's heavy deps (logger, electron, fs, path, os, db,
 * agent-runtime, harness-engine, codex-bridge, security-*, pipeline-paths,
 * pipeline-report, architecture-review-paths) are mocked exactly like
 * phase-sets-characterization.test.ts / dev-v2-phase12-gate.test.ts. NO native
 * addons, NO real SQLite, NO `npm rebuild`. getResetPreview's DB access goes
 * through getDb() which we replace with a programmable fake that CAPTURES SQL +
 * bind args and returns controlled COUNT rows.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// SQL capture log for getDb() (module scope so the hoisted vi.mock factory can
// close over it). getResetPreview is the only reset method that touches getDb.
// ---------------------------------------------------------------------------
// Post-move (Sprint 6 PASSO 3), getResetPreview no longer runs inline SQL — it
// calls the four db.ts count helpers (RP-1 / INV-13). We mock those helpers to
// record (fn, args) and return the head of countQueue, so the test pins WHICH
// helper is called with WHICH args (the observable contract). The verbatim SQL
// of each helper is guaranteed in db.ts itself, not re-asserted here.
interface CapturedCount {
  fn: string;
  args: unknown[];
}
const capturedCounts: CapturedCount[] = [];

// The final status write of resetPhase goes through a FILE-LOCAL
// updateHarnessProjectPipelineColumns (index.ts:551) that runs raw
// `UPDATE harness_projects SET ... WHERE id = ?` via getDb() — NOT a db.ts
// export. We capture those UPDATE statements here to pin the status write.
interface CapturedSql {
  sql: string;
  args: unknown[];
}
const capturedUpdates: CapturedSql[] = [];

// COUNT values returned by the mocked helpers, in call order. getResetPreview
// always runs exactly two COUNTs per invocation (messages then metrics).
let countQueue: number[] = [];

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();

// Captured IPC events (emitIPC -> BrowserWindow.getAllWindows()[].webContents.send).
// Mirrors dev-v2-phase12-gate.test.ts.
const capturedEvents: Array<{ channel: string; data: unknown }> = [];

// Programmable fs state. Declared as a single module-scope object so the hoisted
// vi.mock('fs') factory closes over it WITHOUT evaluating the inner fns at
// hoist time (avoids the TDZ trap: `existsSync: existsSyncImpl` would read the
// const before init). The factory installs closures that read/write fsState
// lazily — only when fs.existsSync/rmSync is actually called.
const fsState: { existsReturn: boolean; rmSyncCalls: string[] } = {
  existsReturn: true,
  rmSyncCalls: [],
};

// Same TDZ-safe pattern for the two programmable module mocks: declare mutable
// state the hoisted factory reads lazily, and a captured-args log for wipe.
const archState: { context: unknown } = { context: null };
const wipeState: { result: unknown; calls: string[] } = { result: { ok: true }, calls: [] };

// ---------------------------------------------------------------------------
// Mock heavy deps. Mirrors phase-sets-characterization.test.ts (proven
// ABI-safe). fs/path are programmable so resetPhase's rmSync paths and
// getResetPreview's existsSync filter are observable.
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

// fs: existsSync returns fsState.existsReturn (true by default, so
// getResetPreview keeps every joined path); rmSync appends to fsState.rmSyncCalls.
vi.mock('fs', () => {
  const existsSync = (): boolean => fsState.existsReturn;
  const rmSync = (p: string): void => {
    fsState.rmSyncCalls.push(p);
  };
  const readFileSync = (): string => '';
  const writeFileSync = (): void => {};
  return {
    default: { existsSync, rmSync, readFileSync, writeFileSync },
    existsSync,
    rmSync,
    readFileSync,
    writeFileSync,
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

function nextCount(fn: string, args: unknown[]): number {
  capturedCounts.push({ fn, args });
  return countQueue.shift() ?? 0;
}

vi.mock('../db', () => ({
  getHarnessProject: vi.fn(),
  getAgent: vi.fn(),
  // recoverInterruptedPipelines() (constructor) calls getDb().prepare(...).all().
  // The file-local updateHarnessProjectPipelineColumns runs raw UPDATE via
  // getDb() — captured here. COUNTs no longer go through getDb (they call the
  // four helpers below post-move), so prepare.get is benign.
  getDb: vi.fn(() => ({
    prepare: (sql: string) => ({
      all: vi.fn(() => []),
      run: (...args: unknown[]) => {
        if (/UPDATE\s+harness_projects/i.test(sql)) {
          capturedUpdates.push({ sql: norm(sql), args });
        }
      },
      get: vi.fn(() => undefined),
    }),
  })),
  // RP-1: the four reset-preview count helpers (INFO-2: must be in the mock for
  // any test exercising getResetPreview). Each records (fn, args) + returns the
  // head of countQueue.
  countPipelineMessagesFromPhase: (projectId: string, fromPhase: number) =>
    nextCount('countPipelineMessagesFromPhase', [projectId, fromPhase]),
  countPipelinePhaseMetricsFromPhase: (projectId: string, fromPhase: number) =>
    nextCount('countPipelinePhaseMetricsFromPhase', [projectId, fromPhase]),
  countPipelineMessagesForSprint: (projectId: string, sprintIndex: number) =>
    nextCount('countPipelineMessagesForSprint', [projectId, sprintIndex]),
  countPipelinePhaseMetricsForSprint: (projectId: string, sprintIndex: number) =>
    nextCount('countPipelinePhaseMetricsForSprint', [projectId, sprintIndex]),
  savePipelinePhaseMetrics: vi.fn(),
  savePipelineMessage: vi.fn(),
  getPipelinePhaseMessages: vi.fn().mockReturnValue([]),
  getPipelinePhaseMessagesAsChatHistory: vi.fn().mockReturnValue([]),
  getPipelineMetrics: vi.fn().mockReturnValue({ phases: [] }),
  getHarnessSprints: vi.fn().mockReturnValue([]),
  updateHarnessProject: vi.fn(),
  // INV-13 / BUG-21: the real UPDATE now lives in db.ts. Re-emit the identical
  // SQL into capturedUpdates so the golden status-write assertion stays
  // byte-identical (P2-1 pattern, like markPhaseMetricInterrupted in lifecycle).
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
vi.mock('../agent-runtime', () => ({ executeAgent: vi.fn() }));
vi.mock('../codex-bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../codex-bridge')>();
  return { ...actual, shutdownCodexBridge: vi.fn().mockResolvedValue(undefined) };
});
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
  generatePipelineDocsId: vi.fn(() => 'NEW-DOCS-ID'),
  getPipelineDocsContext: vi.fn(() => null),
  migrateLegacyDocsToFolder: vi.fn(),
  findConsolidatedSecurityReport: vi.fn(),
}));
vi.mock('../pipeline-report', () => ({ generatePipelineReport: vi.fn(), exportPipelineReport: vi.fn() }));
vi.mock('../pipeline-metrics-report', () => ({}));
// architecture-review-paths: getArchitectureReviewContext is programmable so the
// architecture-review reset branch (runDir nuke + stem resolution) is observable.
// Lazy closure over archState.context (TDZ-safe).
vi.mock('../architecture-review-paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../architecture-review-paths')>();
  return { ...actual, getArchitectureReviewContext: () => archState.context };
});
// open-design/full-wipe: wipeOpenDesign is async; dev-v2 phase-5 reset awaits it.
// Lazy closure over wipeState (TDZ-safe); captures projectId.
vi.mock('../open-design/full-wipe', () => ({
  wipeOpenDesign: async (projectId: string) => {
    wipeState.calls.push(projectId);
    return wipeState.result;
  },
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
  pipelineCurrentPhase: number;
  status: string;
  specPath?: string | null;
  config?: Record<string, unknown>;
}

function makeProject(type: string, overrides: Partial<ProjectLike> = {}): ProjectLike {
  return {
    id: 'proj-1',
    name: 'Reset Test',
    projectPath: '/tmp/project',
    pipelineType: type,
    pipelineDocsId: 'OLD-DOCS-ID',
    pipelineCurrentPhase: 1,
    status: 'running',
    specPath: '/tmp/project/SPEC.md',
    config: {},
    ...overrides,
  };
}

function archContext() {
  return {
    runId: 'RUN1',
    runDir: '/tmp/project/.lionclaw/pipelines/architecture-review/RUN1',
    candidatesMdPath: '/tmp/project/.lionclaw/pipelines/architecture-review/RUN1/ArchitectureCandidates-RUN1.md',
    candidatesJsonPath: '/tmp/project/.lionclaw/pipelines/architecture-review/RUN1/ArchitectureCandidates-RUN1.json',
    diagnosisMdPath: '/tmp/project/.lionclaw/pipelines/architecture-review/RUN1/ArchitectureDiagnosis-RUN1.md',
    diagnosisJsonPath: '/tmp/project/.lionclaw/pipelines/architecture-review/RUN1/ArchitectureDiagnosis-RUN1.json',
    decisionsMdPath: '/tmp/project/.lionclaw/pipelines/architecture-review/RUN1/ArchitectureDecisions-RUN1.md',
    decisionsJsonPath: '/tmp/project/.lionclaw/pipelines/architecture-review/RUN1/ArchitectureDecisions-RUN1.json',
    specPath: '/tmp/project/.lionclaw/pipelines/architecture-review/RUN1/SPEC-RUN1.md',
    specSourcePath: '/tmp/project/.lionclaw/pipelines/architecture-review/RUN1/SPEC-RUN1.source.md',
    sprintsPath: '/tmp/project/.lionclaw/pipelines/architecture-review/RUN1/sprints-RUN1.json',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  capturedCounts.length = 0;
  capturedUpdates.length = 0;
  fsState.rmSyncCalls.length = 0;
  fsState.existsReturn = true;
  countQueue = [];
  capturedEvents.length = 0;
  archState.context = null;
  wipeState.result = { ok: true };
  wipeState.calls.length = 0;
});

// ===========================================================================
// (A) getResetPreview — phase branch
// ===========================================================================
describe('getResetPreview — phase branch (RP-1 query shape + filesToDelete golden)', () => {
  it('dev legacy phase 1: joins artifact files to projectPath; both COUNTs filter phase_number >= fromPhase', () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('development') as never);
    vi.mocked(db.getHarnessSprints).mockReturnValue([
      { sprintIndex: 0 }, { sprintIndex: 1 },
    ] as never);
    const engine = makeEngine();
    countQueue = [7, 3]; // messages, metrics

    const preview = engine.getResetPreview('proj-1', { phase: 1 });

    // GOLDEN: dev phase 1 artifact files joined to projectPath, all kept
    // (existsSync=true). PHASE_ARTIFACT_MAP[1].files for dev legacy.
    expect(preview.filesToDelete).toEqual([
      '/tmp/project/discovery-notes.md',
      '/tmp/project/stories-requisitos.md',
      '/tmp/project/PRD.md',
      '/tmp/project/SPEC.md',
    ]);
    expect(preview.messagesToDelete).toBe(7);
    expect(preview.metricsToDelete).toBe(3);
    // wipeSprints=true -> every sprintIndex reported.
    expect(preview.sprintsAffected).toEqual([0, 1]);

    // The phase-branch counts go through the FromPhase helpers with fromPhase=1
    // (mapping.fromPhase). Order: messages then metrics.
    expect(capturedCounts).toEqual([
      { fn: 'countPipelineMessagesFromPhase', args: ['proj-1', 1] },
      { fn: 'countPipelinePhaseMetricsFromPhase', args: ['proj-1', 1] },
    ]);
  });

  it('feature phase 9: filesToDelete=[SPEC.md], fromPhase=9, wipeSprints=true', () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('feature') as never);
    vi.mocked(db.getHarnessSprints).mockReturnValue([{ sprintIndex: 0 }] as never);
    const engine = makeEngine();
    countQueue = [4, 2];

    const preview = engine.getResetPreview('proj-1', { phase: 9 });

    expect(preview.filesToDelete).toEqual(['/tmp/project/SPEC.md']);
    expect(preview.messagesToDelete).toBe(4);
    expect(preview.metricsToDelete).toBe(2);
    expect(preview.sprintsAffected).toEqual([0]);
    expect(capturedCounts[0].args).toEqual(['proj-1', 9]);
    expect(capturedCounts[1].args).toEqual(['proj-1', 9]);
  });

  it('security phase 1: only .lionclaw/manifest.json joined; wipeSprints=true', () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('security') as never);
    vi.mocked(db.getHarnessSprints).mockReturnValue([] as never);
    const engine = makeEngine();
    countQueue = [0, 0];

    const preview = engine.getResetPreview('proj-1', { phase: 1 });

    expect(preview.filesToDelete).toEqual(['/tmp/project/.lionclaw/manifest.json']);
    expect(preview.sprintsAffected).toEqual([]); // no sprints exist
    expect(capturedCounts[0].args).toEqual(['proj-1', 1]);
  });

  it('SPRINT 6b (RK-11, DELIBERATE FIX): architecture-review phase 2 reports the REAL run-dir stem paths — preview === resetPhase deletion plan', async () => {
    // BEHAVIOR CHANGE (sanctioned, SPEC §4.10 / Sprint 6b): pre-6b this reported
    // filesToDelete=[] (the bug: getResetPreview joined the basename stems to the
    // project root, where they don't exist, so the existsSync filter dropped them
    // all). Post-6b the preview routes through the SAME resolveExecutorFiles the
    // executor uses, so it reports the actual run-dir paths.
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('architecture-review') as never);
    vi.mocked(db.getHarnessSprints).mockReturnValue([{ sprintIndex: 0 }] as never);
    archState.context = archContext();
    // existsSync=true so the preview's existence filter keeps every resolved path
    // (the resolved run-dir paths are the ones the executor really deletes).
    fsState.existsReturn = true;
    const engine = makeEngine();
    countQueue = [11, 5];

    const preview = engine.getResetPreview('proj-1', { phase: 2 });

    const c = archContext();
    // GOLDEN (CHANGED in 6b): the phase-2 stem map (ArchitectureCandidates,
    // ArchitectureDiagnosis, ArchitectureDecisions, SPEC, sprints) resolved to
    // their md/json run-dir paths via the arch context. Same order resetPhase(2)
    // rmSync's them in (see the resetPhase phase-2 case below).
    const expectedFiles = [
      c.candidatesMdPath, c.candidatesJsonPath,
      c.diagnosisMdPath, c.diagnosisJsonPath,
      c.decisionsMdPath, c.decisionsJsonPath,
      c.specPath, c.specSourcePath,
      c.sprintsPath,
    ];
    expect(preview.filesToDelete).toEqual(expectedFiles);
    // The DB counts flow through unchanged.
    expect(preview.messagesToDelete).toBe(11);
    expect(preview.metricsToDelete).toBe(5);
    expect(preview.sprintsAffected).toEqual([0]);

    // preview ≡ execution: the file list the preview reports is EXACTLY the list
    // resetPhase(2) deletes. Run the real reset and compare rmSync paths to the
    // preview's filesToDelete (existsReturn=true keeps the preview list complete).
    fsState.rmSyncCalls.length = 0;
    vi.spyOn(
      engine as unknown as { runAutoPhase: (...a: unknown[]) => Promise<void> },
      'runAutoPhase',
    ).mockResolvedValue(undefined);
    await engine.resetPhase('proj-1', 2);
    expect(fsState.rmSyncCalls).toEqual(preview.filesToDelete);
  });

  it('SPRINT 6b (RK-11, DELIBERATE FIX): architecture-review phase 1 ("*" map) reports the whole runDir — preview === resetPhase deletion plan', async () => {
    // BEHAVIOR CHANGE (sanctioned): pre-6b the literal '*' was joined to the
    // project root and filtered out -> []. Post-6b the preview resolves '*' to
    // the entire runDir, exactly what resetPhase(1) nukes.
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('architecture-review') as never);
    vi.mocked(db.getHarnessSprints).mockReturnValue([] as never);
    archState.context = archContext();
    fsState.existsReturn = true;
    const engine = makeEngine();
    countQueue = [0, 0];

    const preview = engine.getResetPreview('proj-1', { phase: 1 });

    const c = archContext();
    // GOLDEN (CHANGED in 6b): the '*' map resolves to the single runDir path.
    expect(preview.filesToDelete).toEqual([c.runDir]);

    // preview ≡ execution: resetPhase(1) rmSync's the whole runDir (one entry).
    fsState.rmSyncCalls.length = 0;
    vi.spyOn(
      engine as unknown as { runAutoPhase: (...a: unknown[]) => Promise<void> },
      'runAutoPhase',
    ).mockResolvedValue(undefined);
    await engine.resetPhase('proj-1', 1);
    expect(fsState.rmSyncCalls).toEqual(preview.filesToDelete);
  });

  it('dev-v2 phase 12: empty artifact files -> filesToDelete=[]; fromPhase=12, wipeSprints=true', () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('development-v2') as never);
    vi.mocked(db.getHarnessSprints).mockReturnValue([{ sprintIndex: 0 }] as never);
    const engine = makeEngine();
    countQueue = [9, 6];

    const preview = engine.getResetPreview('proj-1', { phase: 12 });

    // DEV_V2_PHASE_ARTIFACT_MAP[12].files === [] -> [] regardless of existsSync.
    expect(preview.filesToDelete).toEqual([]);
    expect(preview.messagesToDelete).toBe(9);
    expect(preview.metricsToDelete).toBe(6);
    expect(preview.sprintsAffected).toEqual([0]);
    expect(capturedCounts[0].args).toEqual(['proj-1', 12]);
    expect(capturedCounts[1].args).toEqual(['proj-1', 12]);
  });

  it('unknown phase (no artifact map) returns the empty preview and runs NO COUNT', () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('development') as never);
    const engine = makeEngine();
    countQueue = [99, 99];

    const preview = engine.getResetPreview('proj-1', { phase: 7 }); // dev has no map[7]

    expect(preview).toEqual({
      filesToDelete: [],
      messagesToDelete: 0,
      metricsToDelete: 0,
      sprintsAffected: [],
    });
    expect(capturedCounts).toEqual([]);
  });
});

// ===========================================================================
// (B) getResetPreview — sprint branch
// ===========================================================================
describe('getResetPreview — sprint branch (RP-1 contract for countPipeline*ForSprint)', () => {
  it('sprintIndex=2: filesToDelete=[], counts go through the ForSprint helpers with sprint_index=2', () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('development') as never);
    const engine = makeEngine();
    countQueue = [5, 2];

    const preview = engine.getResetPreview('proj-1', { sprintIndex: 2 });

    expect(preview.filesToDelete).toEqual([]);
    expect(preview.messagesToDelete).toBe(5);
    expect(preview.metricsToDelete).toBe(2);
    expect(preview.sprintsAffected).toEqual([2]);

    // GOLDEN: the sprint branch calls the ForSprint helpers (NOT the FromPhase
    // ones), with the sprintIndex. db.ts guarantees those helpers query JUST
    // `sprint_index = ?` (no `phase_number IN`), matching the original inline
    // preview query — distinct from the deletePipeline*ForSprint helpers.
    expect(capturedCounts).toEqual([
      { fn: 'countPipelineMessagesForSprint', args: ['proj-1', 2] },
      { fn: 'countPipelinePhaseMetricsForSprint', args: ['proj-1', 2] },
    ]);
  });

  it('missing project returns the empty preview', () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(undefined as never);
    const engine = makeEngine();
    countQueue = [1, 1];

    const preview = engine.getResetPreview('proj-1', { phase: 1 });

    expect(preview).toEqual({
      filesToDelete: [],
      messagesToDelete: 0,
      metricsToDelete: 0,
      sprintsAffected: [],
    });
    expect(capturedCounts).toEqual([]);
  });
});

// ===========================================================================
// (C) resetPhase — deletion plan per pipelineType
// ===========================================================================
describe('resetPhase — deletion plan (executor side effects)', () => {
  it('dev legacy phase 1: rmSync each artifact (projectPath-relative); deletes from phase 1; wipes sprints; rotates docs only for feature/security (NOT dev)', async () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('development') as never);
    const engine = makeEngine();
    // stub the background auto-phase kick-off (phase 1 is auto for dev): inert.
    const runAuto = vi
      .spyOn(engine as unknown as { runAutoPhase: (...a: unknown[]) => Promise<void> }, 'runAutoPhase')
      .mockResolvedValue(undefined);

    const res = await engine.resetPhase('proj-1', 1);

    expect(res).toEqual({ ok: true });
    expect(fsState.rmSyncCalls).toEqual([
      '/tmp/project/discovery-notes.md',
      '/tmp/project/stories-requisitos.md',
      '/tmp/project/PRD.md',
      '/tmp/project/SPEC.md',
    ]);
    expect(db.deletePipelineMessagesFromPhase).toHaveBeenCalledWith('proj-1', 1);
    expect(db.deletePipelinePhaseMetricsFromPhase).toHaveBeenCalledWith('proj-1', 1);
    expect(db.deleteHarnessSprintsForProject).toHaveBeenCalledWith('proj-1'); // wipeSprints
    // dev is NOT feature/security -> NO docsId rotation on total reset.
    expect(db.updateHarnessProject).not.toHaveBeenCalled();
    // final status write: updateProjectColumns({pipelineCurrentPhase:1, status:'idle'})
    // flows through the file-local UPDATE harness_projects. Binds in field order:
    // pipeline_current_phase, status, then the WHERE id.
    expect(capturedUpdates).toEqual([
      {
        sql: "UPDATE harness_projects SET pipeline_current_phase = ?, status = ?, updated_at = datetime('now') WHERE id = ?",
        args: [1, 'idle', 'proj-1'],
      },
    ]);
    expect(
      capturedEvents.filter((e) => e.channel === 'pipeline:reset-complete'),
    ).toEqual([{ channel: 'pipeline:reset-complete', data: { projectId: 'proj-1', phase: 1 } }]);
    // GOLDEN: dev phase 1 (Discovery) is type:'conversation', NOT auto, so
    // autoPhasesOf('development').has(1) === false. resetPhase keys the
    // background kick-off off getAutoPhases, so it does NOT re-run phase 1 —
    // the lock is retained until the user sends the first message.
    expect(runAuto).not.toHaveBeenCalled();
  });

  it('feature phase 1: rotates pipelineDocsId (feature/security only) and clears spec/prd/sprints paths', async () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('feature') as never);
    const engine = makeEngine();
    vi.spyOn(
      engine as unknown as { runAutoPhase: (...a: unknown[]) => Promise<void> },
      'runAutoPhase',
    ).mockResolvedValue(undefined);

    await engine.resetPhase('proj-1', 1);

    // GOLDEN: total reset rotates docsId to the generatePipelineDocsId() mock value.
    expect(db.updateHarnessProject).toHaveBeenCalledWith('proj-1', {
      pipelineDocsId: 'NEW-DOCS-ID',
      specPath: null,
      prdPath: null,
      sprintsJsonPath: null,
    });
    expect(db.deleteHarnessSprintsForProject).toHaveBeenCalledWith('proj-1');
  });

  it('feature phase 9 (Spec Generation, type:auto): deletes from phase 9, wipes sprints, AND kicks the background auto-phase (R-1: 9 is in getAutoPhases for feature)', async () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('feature') as never);
    const engine = makeEngine();
    const runAuto = vi
      .spyOn(engine as unknown as { runAutoPhase: (...a: unknown[]) => Promise<void> }, 'runAutoPhase')
      .mockResolvedValue(undefined);

    const res = await engine.resetPhase('proj-1', 9);

    expect(res).toEqual({ ok: true });
    expect(fsState.rmSyncCalls).toEqual(['/tmp/project/SPEC.md']);
    expect(db.deletePipelineMessagesFromPhase).toHaveBeenCalledWith('proj-1', 9);
    expect(db.deleteHarnessSprintsForProject).toHaveBeenCalledWith('proj-1');
    // GOLDEN (subtle): feature phase 9 (Spec Generation) is type:'auto' in the
    // canonical array, so autoPhasesOf('feature').has(9) === true. resetPhase
    // keys the background kick-off off getAutoPhases — NOT off the conversation
    // override (which only governs sendMessage/showChatInput). So reset DOES
    // re-run phase 9. Same for dev phase 9.
    expect(runAuto).toHaveBeenCalledWith('proj-1', 9);
  });

  it('architecture-review phase 1 ("*" map): nukes the entire runDir and clears arch config (runId omitted)', async () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('architecture-review') as never);
    archState.context = archContext();
    const engine = makeEngine();
    vi.spyOn(
      engine as unknown as { runAutoPhase: (...a: unknown[]) => Promise<void> },
      'runAutoPhase',
    ).mockResolvedValue(undefined);

    const res = await engine.resetPhase('proj-1', 1);

    expect(res).toEqual({ ok: true });
    // GOLDEN: rmSync the WHOLE runDir (the '*' branch), NOT projectPath-relative files.
    expect(fsState.rmSyncCalls).toEqual([
      '/tmp/project/.lionclaw/pipelines/architecture-review/RUN1',
    ]);
    // config cleared: selectedCandidateId=null, runId intentionally omitted.
    expect(db.updateHarnessProject).toHaveBeenCalledWith('proj-1', {
      specPath: '',
      sprintsJsonPath: null,
      config: {
        architectureReview: {
          selectedCandidateId: null,
        },
      },
    });
    expect(db.deletePipelineMessagesFromPhase).toHaveBeenCalledWith('proj-1', 1);
  });

  it('architecture-review phase 2 (stem map): rmSync each resolved stem path under runDir; clears spec_path because SPEC stem present', async () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('architecture-review') as never);
    archState.context = archContext();
    const engine = makeEngine();
    vi.spyOn(
      engine as unknown as { runAutoPhase: (...a: unknown[]) => Promise<void> },
      'runAutoPhase',
    ).mockResolvedValue(undefined);

    await engine.resetPhase('proj-1', 2);

    const c = archContext();
    // GOLDEN: stems ArchitectureCandidates, ArchitectureDiagnosis,
    // ArchitectureDecisions, SPEC, sprints resolved to their md/json paths via ctx.
    expect(fsState.rmSyncCalls).toEqual([
      c.candidatesMdPath, c.candidatesJsonPath,
      c.diagnosisMdPath, c.diagnosisJsonPath,
      c.decisionsMdPath, c.decisionsJsonPath,
      c.specPath, c.specSourcePath,
      c.sprintsPath,
    ]);
    // SPEC stem present -> spec_path cleared in DB.
    expect(db.updateHarnessProject).toHaveBeenCalledWith('proj-1', { specPath: '' });
    expect(db.deletePipelineMessagesFromPhase).toHaveBeenCalledWith('proj-1', 2);
  });

  it('dev-v2 phase 5 (Open Design Studio): runs wipeOpenDesign BEFORE the DB delete; deletes from phase 5; wipes sprints', async () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('development-v2') as never);
    const engine = makeEngine();
    const runAuto = vi
      .spyOn(engine as unknown as { runAutoPhase: (...a: unknown[]) => Promise<void> }, 'runAutoPhase')
      .mockResolvedValue(undefined);

    const res = await engine.resetPhase('proj-1', 5);

    expect(res).toEqual({ ok: true });
    expect(wipeState.calls).toEqual(['proj-1']);
    // DEV_V2_PHASE_ARTIFACT_MAP[5].fromPhase === 5, wipeSprints true.
    expect(db.deletePipelineMessagesFromPhase).toHaveBeenCalledWith('proj-1', 5);
    expect(db.deletePipelinePhaseMetricsFromPhase).toHaveBeenCalledWith('proj-1', 5);
    expect(db.deleteHarnessSprintsForProject).toHaveBeenCalledWith('proj-1');
    // dev-v2 phase 5 is CONVERSATION (Open Design Studio), not auto -> no kick-off.
    expect(runAuto).not.toHaveBeenCalled();
  });

  it('non-resetable phase returns an error and performs NO deletion', async () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('development') as never);
    const engine = makeEngine();

    // dev legacy: phase 5 is NOT in the resetable set (auto/conversation tech phase).
    const res = await engine.resetPhase('proj-1', 5);

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/not resetable/i);
    expect(fsState.rmSyncCalls).toEqual([]);
    expect(db.deletePipelineMessagesFromPhase).not.toHaveBeenCalled();
  });

  it('missing project returns an error', async () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(undefined as never);
    const engine = makeEngine();

    const res = await engine.resetPhase('proj-1', 1);

    expect(res).toEqual({ ok: false, error: 'Project not found' });
  });
});

// ===========================================================================
// (D) resetSprint — deletion plan + re-run kick-off
// ===========================================================================
describe('resetSprint — deletion plan', () => {
  it('deletes rounds/messages/metrics for the sprint, resets status, emits sprint-reset, kicks the next pending sprint', async () => {
    vi.mocked(db.getHarnessProject).mockReturnValue(makeProject('development') as never);
    vi.mocked(db.getHarnessSprintByIndex).mockReturnValue({ sprintIndex: 1, status: 'done' } as never);
    vi.mocked(db.getHarnessSprints).mockReturnValue([
      { sprintIndex: 1, status: 'pending' },
    ] as never);
    const engine = makeEngine();
    const runSprint = vi
      .spyOn(engine as unknown as { runSprint: (...a: unknown[]) => Promise<void> }, 'runSprint')
      .mockResolvedValue(undefined);

    const res = await engine.resetSprint('proj-1', 1);

    expect(res).toEqual({ ok: true });
    expect(db.deleteHarnessRoundsForSprint).toHaveBeenCalledWith('proj-1', 1);
    expect(db.deletePipelineMessagesForSprint).toHaveBeenCalledWith('proj-1', 1);
    expect(db.deletePipelinePhaseMetricsForSprint).toHaveBeenCalledWith('proj-1', 1);
    expect(db.resetHarnessSprintStatus).toHaveBeenCalledWith('proj-1', 1);
    expect(
      capturedEvents.filter((e) => e.channel === 'pipeline:sprint-reset'),
    ).toEqual([{ channel: 'pipeline:sprint-reset', data: { projectId: 'proj-1', sprintIndex: 1 } }]);
    // The first pending sprint is kicked off in the background.
    expect(runSprint).toHaveBeenCalledWith('proj-1', 1);
  });

  it('missing sprint returns an error and performs NO deletion', async () => {
    vi.mocked(db.getHarnessSprintByIndex).mockReturnValue(undefined as never);
    const engine = makeEngine();

    const res = await engine.resetSprint('proj-1', 9);

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/not found/i);
    expect(db.deleteHarnessRoundsForSprint).not.toHaveBeenCalled();
  });
});
