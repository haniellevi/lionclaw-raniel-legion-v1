/**
 * db-phase-seam-characterization.test.ts
 *
 * SPRINT 0 (SPEC v3 spec-pipeline-engine-refactor.md, §1.9, §4.3, §7.4, AC-7).
 *
 * Characterizes the SIX db.ts sites that decide behavior by pipelineType /
 * phaseNumber (§1.9). These have NO behavioral test today (INFO-1: "only vi.fn()
 * mocks"), so this is the ONLY safety net for the Sprint 2 DB phase seam and a
 * HARD merge gate. It freezes BIT-EXACT output per pipelineType, including the
 * legacy dev-v2 remappers (INV-22 / M-2) which must stay verbatim.
 *
 * The six sites (db.ts line refs reconfirmed 2026-06-05):
 *   1. resolveStoredPhaseCandidatesForHistoryRead (4828) — per-(type,phase) map
 *   2. isSprintLoopPhaseForProject               (4845) — switch(type) loop pair
 *   3. getSprintMessagePhaseNumbersForProject    (4859) — [10,11,13,14] etc
 *   4. fallback de modelo coder/evaluator        (3972-3982) — SEPARATE per-role
 *   5. getPipelineMetrics sprintPhases filter     (5400-5409)
 *   (+ the legacy remappers 4746/4770/4790/4814 exercised via the dev-v2 LEGACY
 *      project — INV-22)
 *
 * Sites 1/2/3 are file-LOCAL (not exported); they are exercised through the
 * exported wrappers that bind their result into SQL, and we capture the bind
 * args:
 *   - getPipelinePhaseMessages       -> sites 1 + 2 (IN-clause args + sprint flag)
 *   - listPipelineMessagesForSprint  -> site 3
 *   - getRoundDetailsForSprint       -> site 4 (two SEPARATE IN-clauses)
 *   - getPipelineMetrics             -> site 5
 *
 * ABI-SAFE STRATEGY: better-sqlite3 + sqlite-vec are mocked so the native
 * addons never load. A programmable fake Database routes prepare(sql) by SQL
 * content and CAPTURES bind args. The `SELECT MAX(version)` query returns
 * { v: 999 } so runMigrations() skips every `if (currentVersion < N)` branch —
 * initDatabase() becomes benign (the only way to assign the module-level `db`).
 * No real SQLite, no `npm rebuild`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// SQL capture log + per-test routing state (module scope so the better-sqlite3
// mock factory — hoisted by vitest — can close over them).
// ---------------------------------------------------------------------------
interface Captured {
  sql: string;
  args: unknown[];
  method: 'get' | 'all' | 'run';
}
const capturedQueries: Captured[] = [];

const routeState: {
  pipelineType: string | undefined;
  legacyPhaseRows: Array<{ phase_number: number; phase_name: string }>;
  metricsRows: Array<Record<string, unknown>>;
} = {
  pipelineType: undefined,
  legacyPhaseRows: [],
  metricsRows: [],
};

function resetRouteState() {
  capturedQueries.length = 0;
  routeState.pipelineType = undefined;
  routeState.legacyPhaseRows = [];
  routeState.metricsRows = [];
}

// Normalize whitespace so substring matching is robust to formatting.
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------------------
// Programmable fake Database. prepare(sql) returns a statement whose
// get/all/run consult routeState and append to capturedQueries.
// ---------------------------------------------------------------------------
function makeFakeStatement(sql: string) {
  const n = norm(sql);
  return {
    get: (...args: unknown[]) => {
      capturedQueries.push({ sql: n, args, method: 'get' });
      // Skip every migration branch.
      if (n.includes('SELECT MAX(version)')) return { v: 999 };
      // Project pipeline type lookup (getProjectPipelineType / legacy detectors).
      if (n.includes('SELECT pipeline_type FROM harness_projects WHERE id')) {
        return routeState.pipelineType === undefined
          ? undefined
          : { pipeline_type: routeState.pipelineType };
      }
      // getRoundDetailsForSprint: sprint-id resolution.
      if (n.includes('SELECT id FROM harness_sprints WHERE project_id')) {
        return { id: 'sprint-row-id' };
      }
      // getRoundDetailsForSprint model fallback: return null so we only assert
      // the bind args (the seam decision), not a model value.
      if (n.includes('SELECT model FROM pipeline_phase_metrics')) {
        return { model: null };
      }
      // getPipelineMetrics totals/cloud/local aggregates.
      if (n.includes('AS total_input')) {
        return {
          total_input: 0, total_output: 0, total_cache: 0, total_cost: 0,
          total_duration: 0, total_tool_uses: 0, total_api_requests: 0,
        };
      }
      if (n.includes('AS cloud_cost')) return { cloud_cost: 0 };
      if (n.includes('AS local_cost')) return { local_cost: 0 };
      return undefined;
    },
    all: (...args: unknown[]) => {
      capturedQueries.push({ sql: n, args, method: 'all' });
      // Legacy-detection rows (isLegacyDevelopmentV2PhaseNumbering /
      // hasLegacyDevelopmentV2Phase4OpenDesign) when called WITHOUT phaseRows.
      if (
        n.includes('SELECT phase_number, phase_name FROM pipeline_phase_metrics WHERE project_id')
      ) {
        return routeState.legacyPhaseRows;
      }
      // getPipelineMetrics main phase rows.
      if (n.includes('SELECT * FROM pipeline_phase_metrics WHERE project_id')) {
        return routeState.metricsRows;
      }
      // Everything else (message reads, rounds, agent-name lookups) -> empty.
      return [];
    },
    run: (...args: unknown[]) => {
      capturedQueries.push({ sql: n, args, method: 'run' });
      return { changes: 0, lastInsertRowid: 0 };
    },
  };
}

const fakeDb = {
  prepare: (sql: string) => makeFakeStatement(sql),
  exec: vi.fn(),
  pragma: vi.fn(),
  close: vi.fn(),
};

// ---- Mocks (hoisted) ----
// better-sqlite3's default export is invoked via `new Database(path)`, so the
// mock must be a real constructor (an arrow vi.fn() is not `new`-able). Returning
// an object from a constructor makes `new` yield that object.
vi.mock('better-sqlite3', () => ({
  default: function FakeDatabase() {
    return fakeDb;
  },
}));
vi.mock('sqlite-vec', () => ({ load: vi.fn() }));
vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
// Keep initDatabase() off the real filesystem / home dir.
vi.mock('../paths', () => ({
  getLionClawHome: () => '/tmp/lionclaw-seam-test',
}));
vi.mock('fs', () => ({
  default: { mkdirSync: vi.fn(), existsSync: vi.fn().mockReturnValue(false), readFileSync: vi.fn(() => ''), writeFileSync: vi.fn() },
  mkdirSync: vi.fn(),
  existsSync: vi.fn().mockReturnValue(false),
  readFileSync: vi.fn(() => ''),
  writeFileSync: vi.fn(),
}));

// ---- Import the REAL db.ts after mocks ----
import {
  initDatabase,
  getPipelinePhaseMessages,
  getPipelinePhaseMessagesAsChatHistory,
  listPipelineMessagesForSprint,
  getRoundDetailsForSprint,
  getPipelineMetrics,
} from '../db';

// initDatabase() assigns the module-level `db` to fakeDb (the mocked
// better-sqlite3 constructor). Migrations are skipped via the version trick.
initDatabase();

// ---------------------------------------------------------------------------
// Capture helpers
// ---------------------------------------------------------------------------

/** Bind args (after projectId) of the LAST pipeline_messages history read. */
function lastHistoryReadArgs(): { phaseCandidates: number[]; includeSprintFlag: number } {
  // getPipelinePhaseMessages SQL: ... phase_number IN (...) AND (? = 1 OR ...)
  // run args: (projectId, ...storedPhaseNumbers, includeSprintMessages)
  const q = [...capturedQueries]
    .reverse()
    .find(
      (c) =>
        c.method === 'all' &&
        c.sql.includes('SELECT role, content, tool_calls FROM pipeline_messages') &&
        c.sql.includes('phase_number IN'),
    );
  if (!q) throw new Error('history read query not captured');
  const args = q.args;
  const includeSprintFlag = args[args.length - 1] as number;
  const phaseCandidates = (args.slice(1, args.length - 1) as number[]);
  return { phaseCandidates, includeSprintFlag };
}

/** Bind args of listPipelineMessagesForSprint (site 3). */
function sprintMessagePhaseArgs(): number[] {
  // SQL: ... AND sprint_index = ? AND phase_number IN (...)
  // run args: (projectId, sprintIndex, ...phaseNumbers)
  const q = [...capturedQueries]
    .reverse()
    .find(
      (c) =>
        c.method === 'all' &&
        c.sql.includes('FROM pipeline_messages') &&
        c.sql.includes('sprint_index = ? AND phase_number IN'),
    );
  if (!q) throw new Error('sprint-message query not captured');
  return q.args.slice(2) as number[];
}

/** The two SEPARATE model-fallback IN-clause arg sets (site 4). */
function modelFallbackPhaseSets(): { coder: number[]; evaluator: number[] } {
  const rows = capturedQueries.filter(
    (c) => c.method === 'get' && c.sql.includes('SELECT model FROM pipeline_phase_metrics'),
  );
  // Two queries, in source order: coder IN (10,13,16) then evaluator IN (11,14,17).
  // Extract the literal IN list from the SQL itself (these are inlined, not
  // bound params), so we characterize exactly what the seam emits per role.
  function inList(sql: string): number[] {
    const m = sql.match(/phase_number IN \(([^)]*)\)/);
    if (!m) throw new Error('no IN list in model fallback sql: ' + sql);
    return m[1].split(',').map((x) => parseInt(x.trim(), 10)).sort((a, b) => a - b);
  }
  if (rows.length < 2) throw new Error('expected 2 model fallback queries, got ' + rows.length);
  return { coder: inList(rows[0].sql), evaluator: inList(rows[1].sql) };
}

// ===========================================================================
// SITE 2 — isSprintLoopPhaseForProject (4845): the includeSprintMessages flag.
// SITE 1 — resolveStoredPhaseCandidatesForHistoryRead (4828): the IN candidates.
// Both captured via getPipelinePhaseMessages(projectId, phaseNumber).
// ===========================================================================

// ===========================================================================
// Greeting filter (smoke-fix #1). getPipelinePhaseMessages is the renderer
// DISPLAY read: it must EXCLUDE rows tagged with the greeting sentinel agent_id
// ('__greeting__') so auto-sent briefings never render as user bubbles. The
// agent-facing getPipelinePhaseMessagesAsChatHistory deliberately does NOT
// filter (behavior-preserving: the agent still sees the briefing). Both are
// verified at the SQL level (ABI-safe; the fake db captures the emitted query).
// ===========================================================================

describe('greeting filter — display read excludes the sentinel agent_id', () => {
  beforeEach(resetRouteState);

  it('getPipelinePhaseMessages carries the greeting-sentinel filter in its SQL', () => {
    routeState.pipelineType = 'development';
    getPipelinePhaseMessages('p', 3);
    const q = [...capturedQueries]
      .reverse()
      .find(
        (c) =>
          c.method === 'all' &&
          c.sql.includes('SELECT role, content, tool_calls FROM pipeline_messages'),
      );
    expect(q).toBeDefined();
    expect(q!.sql).toContain("agent_id IS NOT '__greeting__'");
  });

  it('getPipelinePhaseMessagesAsChatHistory (agent context) does NOT filter the sentinel', () => {
    routeState.pipelineType = 'development';
    getPipelinePhaseMessagesAsChatHistory('p', 3);
    const q = [...capturedQueries]
      .reverse()
      .find(
        (c) =>
          c.method === 'all' &&
          c.sql.includes('SELECT id, role, content, tool_calls FROM pipeline_messages'),
      );
    expect(q).toBeDefined();
    expect(q!.sql).not.toContain('__greeting__');
  });
});

describe('site 1+2 — history read candidates + sprint flag (non-legacy)', () => {
  beforeEach(resetRouteState);

  it('development: loop phases 13/14 set the sprint flag; non-loop do not', () => {
    routeState.pipelineType = 'development';
    getPipelinePhaseMessages('p', 13);
    expect(lastHistoryReadArgs()).toEqual({ phaseCandidates: [13], includeSprintFlag: 1 });

    getPipelinePhaseMessages('p', 14);
    expect(lastHistoryReadArgs()).toEqual({ phaseCandidates: [14], includeSprintFlag: 1 });

    getPipelinePhaseMessages('p', 3);
    expect(lastHistoryReadArgs()).toEqual({ phaseCandidates: [3], includeSprintFlag: 0 });
  });

  it('feature: same loop pair 13/14 as development', () => {
    routeState.pipelineType = 'feature';
    getPipelinePhaseMessages('p', 13);
    expect(lastHistoryReadArgs()).toEqual({ phaseCandidates: [13], includeSprintFlag: 1 });
    getPipelinePhaseMessages('p', 14);
    expect(lastHistoryReadArgs()).toEqual({ phaseCandidates: [14], includeSprintFlag: 1 });
    getPipelinePhaseMessages('p', 9);
    expect(lastHistoryReadArgs()).toEqual({ phaseCandidates: [9], includeSprintFlag: 0 });
  });

  it('security: loop pair 10/11; candidates fold in historical 13/14 (M-4)', () => {
    routeState.pipelineType = 'security';
    // resolveStoredPhaseCandidatesForHistoryRead(security, 10) = unique([10,13])
    const c10 = (getPipelinePhaseMessages('p', 10), lastHistoryReadArgs());
    expect(c10.phaseCandidates.slice().sort((a, b) => a - b)).toEqual([10, 13]);
    expect(c10.includeSprintFlag).toBe(1);
    const c11 = (getPipelinePhaseMessages('p', 11), lastHistoryReadArgs());
    expect(c11.phaseCandidates.slice().sort((a, b) => a - b)).toEqual([11, 14]);
    expect(c11.includeSprintFlag).toBe(1);
    // Non-loop phase: single candidate, no historical fold, no sprint flag.
    const c4 = (getPipelinePhaseMessages('p', 4), lastHistoryReadArgs());
    expect(c4).toEqual({ phaseCandidates: [4], includeSprintFlag: 0 });
  });

  it('architecture-review: identical to security (10/11 + 13/14 fold)', () => {
    routeState.pipelineType = 'architecture-review';
    const c10 = (getPipelinePhaseMessages('p', 10), lastHistoryReadArgs());
    expect(c10.phaseCandidates.slice().sort((a, b) => a - b)).toEqual([10, 13]);
    const c11 = (getPipelinePhaseMessages('p', 11), lastHistoryReadArgs());
    expect(c11.phaseCandidates.slice().sort((a, b) => a - b)).toEqual([11, 14]);
  });

  it('development-v2 (non-legacy): loop pair 16/17; candidates fold in 13/14 (M-4)', () => {
    routeState.pipelineType = 'development-v2';
    // No legacy rows -> resolveStoredPhaseForHistoryRead is identity, candidates
    // = unique([16,16,13]) = [16,13]; flag set.
    const c16 = (getPipelinePhaseMessages('p', 16), lastHistoryReadArgs());
    expect(c16.phaseCandidates.slice().sort((a, b) => a - b)).toEqual([13, 16]);
    expect(c16.includeSprintFlag).toBe(1);
    const c17 = (getPipelinePhaseMessages('p', 17), lastHistoryReadArgs());
    expect(c17.phaseCandidates.slice().sort((a, b) => a - b)).toEqual([14, 17]);
    expect(c17.includeSprintFlag).toBe(1);
    // A tech phase (8) is not a loop phase here.
    const c8 = (getPipelinePhaseMessages('p', 8), lastHistoryReadArgs());
    expect(c8).toEqual({ phaseCandidates: [8], includeSprintFlag: 0 });
  });
});

// ===========================================================================
// INV-22 / M-2 — LEGACY dev-v2 project: Design Lock at phase 5, Open Design at
// phase 4. The remappers (resolveStoredPhaseForHistoryRead etc) must run
// VERBATIM. This is the hardest case to preserve in Sprint 2.
// ===========================================================================

describe('INV-22 — legacy development-v2 project remappers (verbatim)', () => {
  beforeEach(() => {
    resetRouteState();
    routeState.pipelineType = 'development-v2';
    // Legacy signature: phase 5 named "Design Lock" (old numbering) and NO
    // phase 6 "Design Lock"; phase 4 named "Open Design Studio".
    routeState.legacyPhaseRows = [
      { phase_number: 4, phase_name: 'Open Design Studio' },
      { phase_number: 5, phase_name: 'Design Lock' },
    ];
  });

  it('history read of phase 5 (Open Design legacy) remaps storedPhase -> 4', () => {
    // isLegacyDevelopmentV2PhaseNumbering = true; hasPhase4OpenDesign = true.
    // resolveStoredPhaseForHistoryRead(5) -> 4 (hasPhase4OpenDesign && phase===5).
    // phase 5 is NOT a loop phase -> candidates = [4], flag 0.
    getPipelinePhaseMessages('p', 5);
    expect(lastHistoryReadArgs()).toEqual({ phaseCandidates: [4], includeSprintFlag: 0 });
  });

  it('history read of phase 16 (Coder) on legacy: storedPhase 13, candidates unique([13,16,13]) = [13,16]', () => {
    // resolveStoredPhaseForHistoryRead(16) -> 13 (legacy hardcode).
    // candidates = unique([13, 16, 13]) = [13, 16]; loop -> flag 1.
    const c = (getPipelinePhaseMessages('p', 16), lastHistoryReadArgs());
    expect(c.phaseCandidates.slice().sort((a, b) => a - b)).toEqual([13, 16]);
    expect(c.includeSprintFlag).toBe(1);
  });

  it('history read of phase 17 (Evaluator) on legacy: storedPhase 14, candidates [14,17]', () => {
    const c = (getPipelinePhaseMessages('p', 17), lastHistoryReadArgs());
    expect(c.phaseCandidates.slice().sort((a, b) => a - b)).toEqual([14, 17]);
    expect(c.includeSprintFlag).toBe(1);
  });

  it('history read of a post-ODS auto phase (e.g. 8) on legacy: storedPhase phase-1 = 7', () => {
    // resolveStoredPhaseForHistoryRead(8): not 5, not 16/17, >=6 -> 8-1 = 7.
    // phase 8 not a dev-v2 loop phase -> single candidate, flag 0.
    getPipelinePhaseMessages('p', 8);
    expect(lastHistoryReadArgs()).toEqual({ phaseCandidates: [7], includeSprintFlag: 0 });
  });
});

// ===========================================================================
// SITE 3 — getSprintMessagePhaseNumbersForProject (4859).
// Captured via listPipelineMessagesForSprint bind args.
// ===========================================================================

describe('site 3 — getSprintMessagePhaseNumbersForProject (sprint message phases)', () => {
  beforeEach(resetRouteState);

  it('development -> [13,14]', () => {
    routeState.pipelineType = 'development';
    listPipelineMessagesForSprint('p', 0);
    expect(sprintMessagePhaseArgs()).toEqual([13, 14]);
  });

  it('feature -> [13,14]', () => {
    routeState.pipelineType = 'feature';
    listPipelineMessagesForSprint('p', 0);
    expect(sprintMessagePhaseArgs()).toEqual([13, 14]);
  });

  it('security -> [10,11,13,14] (canonical + historical tail)', () => {
    routeState.pipelineType = 'security';
    listPipelineMessagesForSprint('p', 0);
    expect(sprintMessagePhaseArgs()).toEqual([10, 11, 13, 14]);
  });

  it('architecture-review -> [10,11,13,14]', () => {
    routeState.pipelineType = 'architecture-review';
    listPipelineMessagesForSprint('p', 0);
    expect(sprintMessagePhaseArgs()).toEqual([10, 11, 13, 14]);
  });

  it('development-v2 -> [16,17,13,14] (canonical + pre-fix tail)', () => {
    routeState.pipelineType = 'development-v2';
    listPipelineMessagesForSprint('p', 0);
    expect(sprintMessagePhaseArgs()).toEqual([16, 17, 13, 14]);
  });

  it('unknown/undefined type falls through to default [13,14]', () => {
    routeState.pipelineType = undefined;
    listPipelineMessagesForSprint('p', 0);
    expect(sprintMessagePhaseArgs()).toEqual([13, 14]);
  });
});

// ===========================================================================
// SITE 4 — model fallback (3972-3982). CRITICAL (RK-19): coder ({10,13,16}) and
// evaluator ({11,14,17}) MUST stay SEPARATE, never a flat IN. With LIMIT 1 a
// flat IN would let the coder pick the evaluator's row and vice versa.
// Cross-type (no pipelineType branch): both lists are constant.
// ===========================================================================

describe('site 4 — coder/evaluator model fallback are SEPARATE (RK-19)', () => {
  beforeEach(resetRouteState);

  it('coder fallback IN = {10,13,16}, evaluator fallback IN = {11,14,17}', () => {
    routeState.pipelineType = 'development'; // type does not affect this site
    getRoundDetailsForSprint('p', 0);
    const { coder, evaluator } = modelFallbackPhaseSets();
    expect(coder).toEqual([10, 13, 16]);
    expect(evaluator).toEqual([11, 14, 17]);
  });

  it('the two sets are DISJOINT (no phase shared between coder and evaluator)', () => {
    routeState.pipelineType = 'security';
    getRoundDetailsForSprint('p', 0);
    const { coder, evaluator } = modelFallbackPhaseSets();
    const shared = coder.filter((x) => evaluator.includes(x));
    expect(shared).toEqual([]);
  });

  it('coder set holds the FIRST loop phase of each type; evaluator the SECOND', () => {
    // 1st loop of dev/feat=13, security/arch=10, dev-v2=16 -> coder {10,13,16}
    // 2nd loop of dev/feat=14, security/arch=11, dev-v2=17 -> eval  {11,14,17}
    routeState.pipelineType = 'development-v2';
    getRoundDetailsForSprint('p', 0);
    const { coder, evaluator } = modelFallbackPhaseSets();
    expect(coder).toEqual([10, 13, 16]);
    expect(evaluator).toEqual([11, 14, 17]);
    // A flat union would be [10,11,13,14,16,17]; assert we did NOT collapse.
    expect(coder).not.toEqual([10, 11, 13, 14, 16, 17]);
    expect(evaluator).not.toEqual([10, 11, 13, 14, 16, 17]);
  });
});

// ===========================================================================
// SITE 5 — getPipelineMetrics sprintPhases filter (5400-5409). Cross-type FLAT:
// keeps phaseNumber in {10,11,13,14,16,17}. Driven by feeding metric rows.
// ===========================================================================

describe('site 5 — getPipelineMetrics sprintPhases filter (flat cross-type)', () => {
  beforeEach(resetRouteState);

  function metricRow(phase_number: number): Record<string, unknown> {
    return {
      id: phase_number,
      project_id: 'p',
      phase_number,
      phase_name: `Phase ${phase_number}`,
      agent_id: null,
      status: 'completed',
      input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
      cost_usd: 0, duration_ms: 0, tool_uses: 0, api_requests: 0, messages_count: 0,
      model: null, runtime: null, started_at: null, completed_at: null,
      metadata: '{}', created_at: '2026-01-01',
    };
  }

  it('keeps exactly {10,11,13,14,16,17} as sprintPhases, drops the rest (development)', () => {
    routeState.pipelineType = 'development';
    routeState.metricsRows = [1, 2, 9, 10, 11, 12, 13, 14, 16, 17].map(metricRow);
    const m = getPipelineMetrics('p');
    expect(m.sprintPhases.map((p) => p.phaseNumber).sort((a, b) => a - b)).toEqual(
      [10, 11, 13, 14, 16, 17],
    );
    // non-sprint phases (1,2,9,12) excluded.
    for (const n of [1, 2, 9, 12]) {
      expect(m.sprintPhases.some((p) => p.phaseNumber === n)).toBe(false);
    }
  });

  it('same flat filter regardless of pipelineType (security rows keep 10/11)', () => {
    routeState.pipelineType = 'security';
    routeState.metricsRows = [1, 3, 8, 9, 10, 11].map(metricRow);
    const m = getPipelineMetrics('p');
    expect(m.sprintPhases.map((p) => p.phaseNumber).sort((a, b) => a - b)).toEqual([10, 11]);
  });

  it('dev-v2 rows keep 16/17, drop non-loop dev-v2 phases', () => {
    routeState.pipelineType = 'development-v2';
    // Use 7/12/15 (non-loop dev-v2 phases that are NOT in the flat keep-set).
    // NB: the filter is FLAT cross-type, so a raw phase_number=14 row WOULD be
    // kept here even for dev-v2 (it is in {10,11,13,14,16,17}); we avoid 14 so
    // the "drop the non-loop ones" intent is unambiguous.
    routeState.metricsRows = [7, 12, 15, 16, 17].map(metricRow);
    const m = getPipelineMetrics('p');
    expect(m.sprintPhases.map((p) => p.phaseNumber).sort((a, b) => a - b)).toEqual([16, 17]);
  });

  it('flat filter keeps a raw phase 14 row even on dev-v2 (cross-type, no remap)', () => {
    // Documents the flat nature explicitly: without a legacy signature there is
    // no remap, and 14 belongs to the cross-type sprint set, so it survives.
    routeState.pipelineType = 'development-v2';
    routeState.metricsRows = [14, 16, 17].map(metricRow);
    const m = getPipelineMetrics('p');
    expect(m.sprintPhases.map((p) => p.phaseNumber).sort((a, b) => a - b)).toEqual([14, 16, 17]);
  });

  // INV-22 / remapLegacyMetricPhase (db.ts:4790): the metrics path has its OWN
  // legacy remap, applied BEFORE the flat filter. Freezing the combined effect.
  it('LEGACY dev-v2 metrics: remap (4->5, >=5 +1, 16->17, 17->18) THEN flat filter keeps only 17', () => {
    routeState.pipelineType = 'development-v2';
    // Legacy signature embedded in the rows themselves (getPipelineMetrics passes
    // `phases` to the legacy detectors): Design Lock at 5 (old), ODS at 4, no
    // phase-6 Design Lock.
    routeState.metricsRows = [
      metricRow(4), // remapped -> 5 (hasPhase4OpenDesign rule)
      metricRow(5), // remapped -> 6 (>=5 -> +1)
      metricRow(16), // remapped -> 17 (kept by flat filter)
      metricRow(17), // remapped -> 18 (dropped)
    ];
    // Overwrite phase_name so the legacy detectors trigger.
    routeState.metricsRows[0].phase_name = 'Open Design Studio';
    routeState.metricsRows[1].phase_name = 'Design Lock';
    const m = getPipelineMetrics('p');
    // After remap the surviving sprint phase is only 17.
    expect(m.sprintPhases.map((p) => p.phaseNumber).sort((a, b) => a - b)).toEqual([17]);
    // And the full remapped phase numbering is frozen too.
    expect(m.phases.map((p) => p.phaseNumber).sort((a, b) => a - b)).toEqual([5, 6, 17, 18]);
  });
});
