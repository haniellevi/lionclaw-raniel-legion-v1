/**
 * phase-sets-characterization.test.ts
 *
 * SPRINT 0 (SPEC v3 spec-pipeline-engine-refactor.md, §5 Sprint 0, §7.4, AC-6).
 *
 * ANTI-TAUTOLOGICAL Set-a-Set characterization. Freezes the phase classification
 * (AUTO / LOOP / CONVERSATION / RESETABLE) per pipelineType so the Sprint 1
 * pure-derivation helpers (autoPhasesOf / loopPhasesOf / conversationPhasesOf /
 * resetablePhasesOf in src/types/pipeline.ts) and the Sprint 3 deletion of the
 * engine literal Sets cannot drift silently.
 *
 * The "golden" values below are HAND-WRITTEN LITERALS (not derived from the
 * engine, which is deleted in Sprint 3). Per §7.4: "Set-a-Set compara derivacao
 * vs golden literal pinado, nao vs Sets do engine."
 *
 * Three independent layers per type:
 *   (A) golden == derivation-from-canonical-array (by `.type` / `.resetable`,
 *       applying the THREE documented conversation-over-auto overrides). Proves
 *       the literals are exactly what the future pure helpers must produce.
 *   (B) golden == importable CURRENT Sets (the 4 engine CONVERSATION sets that
 *       are exported today + the dev-v2 sets from pipeline.ts). Pins current
 *       runtime behavior to the literal so Sprint 3 cannot change it.
 *   (C) the THREE conversation-over-auto overrides asserted explicitly:
 *       dev phase 9, feature phase 9, dev-v2 phase 12 (all `type:'auto'` in the
 *       canonical array, yet must accept manual messages) — RK-1 / INV-8 / R-1.
 *
 * The engine is imported with the same heavy-dep mock block proven green by
 * dev-v2-phase12-gate.test.ts, so this test stays ABI-safe (no native addons).
 */

import { describe, it, expect, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Mock heavy deps so importing the engine does not load native addons /
// electron. Mirrors dev-v2-phase12-gate.test.ts (a proven ABI-safe subset
// test). We only need the 4 exported *_CONVERSATION_PHASES Sets from the
// engine, but importing it pulls these deps transitively.
// ---------------------------------------------------------------------------
vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  app: { on: vi.fn() },
}));
vi.mock('fs', () => ({
  default: { existsSync: vi.fn().mockReturnValue(false), readFileSync: vi.fn(() => ''), writeFileSync: vi.fn() },
  existsSync: vi.fn().mockReturnValue(false),
  readFileSync: vi.fn(() => ''),
  writeFileSync: vi.fn(),
}));
vi.mock('path', () => ({ default: { join: (...a: string[]) => a.join('/') }, join: (...a: string[]) => a.join('/') }));
vi.mock('os', () => ({ default: { homedir: () => '/home/user', tmpdir: () => '/tmp' }, homedir: () => '/home/user', tmpdir: () => '/tmp' }));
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
  generatePipelineDocsId: vi.fn(() => 'docs-id'),
  getPipelineDocsContext: vi.fn(() => null),
  migrateLegacyDocsToFolder: vi.fn(),
  findConsolidatedSecurityReport: vi.fn(),
}));
vi.mock('../pipeline-report', () => ({ generatePipelineReport: vi.fn(), exportPipelineReport: vi.fn() }));
vi.mock('../pipeline-metrics-report', () => ({}));

// ---- Imports after mocks ----
import {
  PIPELINE_PHASES,
  SECURITY_PIPELINE_PHASES,
  FEATURE_PIPELINE_PHASES,
  ARCHITECTURE_REVIEW_PIPELINE_PHASES,
  DEVELOPMENT_V2_PIPELINE_PHASES,
  DEVELOPMENT_V2_AUTO_PHASES,
  DEVELOPMENT_V2_LOOP_PHASES,
  DEVELOPMENT_V2_CONVERSATION_PHASES,
  DEVELOPMENT_V2_RESETABLE_PHASES_BEFORE_LOCK,
  DEVELOPMENT_V2_RESETABLE_PHASES_AFTER_LOCK,
  // Sprint 1 pure derivations (the contract this test now also pins).
  autoPhasesOf,
  loopPhasesOf,
  conversationPhasesOf,
  resetablePhasesOf,
  maxPhaseOf,
  phaseOfAgent,
  allLoopPhases,
  allLoopPhasesWithHistory,
  allLoopPhasesByRoleWithHistory,
  getPhaseNumberForAgent,
  LOOP_HISTORY_BY_TYPE,
  type PhaseDefinition,
} from '../../../src/types/pipeline';
// Sprint 5 (SPEC v3 §4.4 / SO-1 end): the 4 engine *_CONVERSATION_PHASES aliases
// (SECURITY / ARCHITECTURE / DEV / DEV_V2) imported here were DELETED from the
// engine in this sprint. Layer B/C are repointed to conversationPhasesOf(type)
// (the single source of truth) — same SOURCE the deleted aliases already wrapped,
// so the GOLDEN VALUES are unchanged. This is a planned source-repoint by
// deletion, NOT a value change.
// Sprint 3 (SPEC v3 §4.2 / Sprint 3 PASSO 1): the 6 dispatch wrappers of the
// engine now live in ./pipeline-engine/registry and delegate to the pure
// pipeline.ts derivations. We pin their per-type output as golden HERE so the
// Sprint 3 deletion of the engine literal Sets cannot drift the observable
// dispatch behavior. These were previously file-local (unobservable); the move
// to registry made them importable.
import {
  getAutoPhases,
  getLoopPhases,
  getResetablePhases,
  getPhaseName,
  getPhaseAgentId,
  getPhaseArtifactMap,
} from '../pipeline-engine/registry';

// ---------------------------------------------------------------------------
// GOLDEN LITERALS — hand-written. These are the contract Sprint 1 derivations
// and the Sprint 3 deletion must preserve. DO NOT derive these from the engine.
//
// Sources reconfirmed 2026-06-05:
//   index.ts:178/181/184  (dev legacy AUTO/LOOP/RESETABLE)
//   index.ts:191/194/197  (security)
//   index.ts:230/233/236  (feature)
//   index.ts:271/274/277  (architecture-review)
//   index.ts:161/162/165  (SECURITY/ARCH/DEV conversation sets)
//   pipeline.ts:149-163   (dev-v2 sets)
// ---------------------------------------------------------------------------

const sorted = (s: Iterable<number>): number[] => [...s].sort((a, b) => a - b);

const GOLDEN = {
  development: {
    auto: [2, 4, 9, 11],
    loop: [13, 14],
    resetable: [1, 2, 4, 9, 11, 12],
    // sendMessage conversation set for dev (index.ts:165 DEV_CONVERSATION_PHASES).
    // Includes phase 9 (Spec Generation, type:'auto') — override INV-8.
    conversation: [1, 3, 5, 6, 7, 8, 9, 10, 12],
  },
  security: {
    auto: [1, 2, 3, 6, 8],
    loop: [10, 11],
    resetable: [1, 2, 3, 6, 8, 9],
    conversation: [4, 5, 7, 9],
  },
  feature: {
    auto: [2, 4, 9, 11],
    loop: [13, 14],
    resetable: [1, 2, 4, 9, 11, 12],
    // R-1 / RK-1: feature has NO dedicated conversation Set today; sendMessage
    // and ipc-handlers fall through to DEV_CONVERSATION_PHASES, so the feature
    // conversation set == dev's. It INCLUDES phase 9 even though feature phase 9
    // is type:'auto' (override INV-8 / feature-9).
    conversation: [1, 3, 5, 6, 7, 8, 9, 10, 12],
  },
  'architecture-review': {
    auto: [1, 3, 5, 8],
    loop: [10, 11],
    resetable: [1, 2, 3, 4, 5, 8, 9],
    conversation: [2, 4, 6, 7, 9],
  },
  'development-v2': {
    auto: [2, 4, 6, 7, 12, 14],
    loop: [16, 17],
    // dev-v2 resetable is lock-dependent (INV-9): two distinct Sets.
    resetableBeforeLock: [1, 2, 3, 4, 5],
    resetableAfterLock: [7, 8, 9, 10, 11, 12, 13, 14, 15],
    // Includes phase 12 (Spec Generation, type:'auto') — override INV-8 / dev-v2-12.
    conversation: [1, 3, 5, 8, 9, 10, 11, 12, 13, 15],
  },
} as const;

// ---------------------------------------------------------------------------
// Derivation helpers (mirror the future pure helpers of Sprint 1). Used in
// layer (A) to prove the golden literals ARE the correct derivation. These are
// local to the test — the real ones land in pipeline.ts in Sprint 1.
// ---------------------------------------------------------------------------

function deriveAuto(phases: readonly PhaseDefinition[]): number[] {
  return sorted(phases.filter((p) => p.type === 'auto').map((p) => p.number));
}
function deriveLoop(phases: readonly PhaseDefinition[]): number[] {
  return sorted(phases.filter((p) => p.type === 'loop').map((p) => p.number));
}
function deriveResetable(phases: readonly PhaseDefinition[]): number[] {
  return sorted(phases.filter((p) => p.resetable).map((p) => p.number));
}
/**
 * conversation = phases NOT auto and NOT loop, PLUS the explicit
 * conversation-over-auto overrides for the given type (INV-8). This mirrors the
 * engine's isConversationPhase (`!auto && !loop`) but the engine's sendMessage
 * conversation Sets ALSO whitelist specific auto phases (9 / 9 / 12), so the
 * override is required.
 */
function deriveConversation(
  phases: readonly PhaseDefinition[],
  overrides: number[],
): number[] {
  const auto = new Set(deriveAuto(phases));
  const loop = new Set(deriveLoop(phases));
  const base = phases.filter((p) => !auto.has(p.number) && !loop.has(p.number)).map((p) => p.number);
  return sorted(new Set([...base, ...overrides]));
}

// ===========================================================================
// LAYER (A): golden literals == derivation from the canonical arrays.
// Proves the literals are exactly what the Sprint 1 pure helpers must produce.
// ===========================================================================

describe('Layer A — golden literals derive from canonical *_PIPELINE_PHASES', () => {
  it('development: auto/loop/resetable derive by .type/.resetable', () => {
    expect(deriveAuto(PIPELINE_PHASES)).toEqual(GOLDEN.development.auto);
    expect(deriveLoop(PIPELINE_PHASES)).toEqual(GOLDEN.development.loop);
    expect(deriveResetable(PIPELINE_PHASES)).toEqual(GOLDEN.development.resetable);
  });

  it('security: auto/loop/resetable derive by .type/.resetable', () => {
    expect(deriveAuto(SECURITY_PIPELINE_PHASES)).toEqual(GOLDEN.security.auto);
    expect(deriveLoop(SECURITY_PIPELINE_PHASES)).toEqual(GOLDEN.security.loop);
    expect(deriveResetable(SECURITY_PIPELINE_PHASES)).toEqual(GOLDEN.security.resetable);
  });

  it('feature: auto/loop/resetable derive by .type/.resetable', () => {
    expect(deriveAuto(FEATURE_PIPELINE_PHASES)).toEqual(GOLDEN.feature.auto);
    expect(deriveLoop(FEATURE_PIPELINE_PHASES)).toEqual(GOLDEN.feature.loop);
    expect(deriveResetable(FEATURE_PIPELINE_PHASES)).toEqual(GOLDEN.feature.resetable);
  });

  it('architecture-review: auto/loop/resetable derive by .type/.resetable', () => {
    expect(deriveAuto(ARCHITECTURE_REVIEW_PIPELINE_PHASES)).toEqual(GOLDEN['architecture-review'].auto);
    expect(deriveLoop(ARCHITECTURE_REVIEW_PIPELINE_PHASES)).toEqual(GOLDEN['architecture-review'].loop);
    expect(deriveResetable(ARCHITECTURE_REVIEW_PIPELINE_PHASES)).toEqual(GOLDEN['architecture-review'].resetable);
  });

  it('development-v2: auto/loop derive by .type (resetable is lock-dependent, NOT .resetable)', () => {
    expect(deriveAuto(DEVELOPMENT_V2_PIPELINE_PHASES)).toEqual(GOLDEN['development-v2'].auto);
    expect(deriveLoop(DEVELOPMENT_V2_PIPELINE_PHASES)).toEqual(GOLDEN['development-v2'].loop);
    // INV-9: dev-v2 resetable does NOT come from .resetable — it is the lock Set.
    // Document the divergence explicitly so nobody "fixes" resetablePhasesOf to
    // read the flag for dev-v2.
    const flagDerived = deriveResetable(DEVELOPMENT_V2_PIPELINE_PHASES);
    expect(flagDerived).not.toEqual(GOLDEN['development-v2'].resetableBeforeLock);
    expect(flagDerived).not.toEqual(GOLDEN['development-v2'].resetableAfterLock);
  });

  it('conversation sets derive from .type + the THREE overrides (dev-9, feature-9, dev-v2-12)', () => {
    expect(deriveConversation(PIPELINE_PHASES, [9])).toEqual(GOLDEN.development.conversation);
    expect(deriveConversation(FEATURE_PIPELINE_PHASES, [9])).toEqual(GOLDEN.feature.conversation);
    expect(deriveConversation(DEVELOPMENT_V2_PIPELINE_PHASES, [12])).toEqual(GOLDEN['development-v2'].conversation);
    // security + architecture-review have NO conversation-over-auto override.
    expect(deriveConversation(SECURITY_PIPELINE_PHASES, [])).toEqual(GOLDEN.security.conversation);
    expect(deriveConversation(ARCHITECTURE_REVIEW_PIPELINE_PHASES, [])).toEqual(GOLDEN['architecture-review'].conversation);
  });
});

// ===========================================================================
// LAYER (B): golden literals == the CURRENT importable Sets.
// Pins runtime behavior. Sprint 5 DELETED the engine *_CONVERSATION_PHASES
// aliases, so this layer is repointed to conversationPhasesOf(type) — the SAME
// source the aliases wrapped — keeping the golden VALUES unchanged. These
// assertions still guarantee the wire-level output is byte-identical.
// ===========================================================================

describe('Layer B — conversationPhasesOf(type) equals the golden literals', () => {
  it('conversationPhasesOf(security) == golden', () => {
    expect(sorted(conversationPhasesOf('security'))).toEqual(GOLDEN.security.conversation);
  });

  it('conversationPhasesOf(architecture-review) == golden', () => {
    expect(sorted(conversationPhasesOf('architecture-review'))).toEqual(GOLDEN['architecture-review'].conversation);
  });

  it('conversationPhasesOf(development) == golden dev conversation', () => {
    expect(sorted(conversationPhasesOf('development'))).toEqual(GOLDEN.development.conversation);
  });

  it('conversationPhasesOf(feature) == golden feature conversation (R-1)', () => {
    // feature has its own derivation now (== dev via the feature-9 override). The
    // deleted DEV_CONVERSATION_PHASES alias previously covered feature by
    // fallthrough; conversationPhasesOf('feature') makes it explicit.
    expect(sorted(conversationPhasesOf('feature'))).toEqual(GOLDEN.feature.conversation);
    expect(sorted(conversationPhasesOf('feature'))).toEqual(sorted(conversationPhasesOf('development')));
  });

  it('conversationPhasesOf(development-v2) == canonical DEVELOPMENT_V2_CONVERSATION_PHASES == golden', () => {
    // The deleted DEV_V2_CONVERSATION_PHASES engine alias was a reference to the
    // pipeline.ts canonical Set. conversationPhasesOf('development-v2') produces
    // the same VALUES as that canonical Set (still imported here).
    expect(sorted(conversationPhasesOf('development-v2'))).toEqual(sorted(DEVELOPMENT_V2_CONVERSATION_PHASES));
    expect(sorted(conversationPhasesOf('development-v2'))).toEqual(GOLDEN['development-v2'].conversation);
  });

  it('dev-v2 auto/loop/conversation/resetable Sets (pipeline.ts) == golden', () => {
    expect(sorted(DEVELOPMENT_V2_AUTO_PHASES)).toEqual(GOLDEN['development-v2'].auto);
    expect(sorted(DEVELOPMENT_V2_LOOP_PHASES)).toEqual(GOLDEN['development-v2'].loop);
    expect(sorted(DEVELOPMENT_V2_CONVERSATION_PHASES)).toEqual(GOLDEN['development-v2'].conversation);
    expect(sorted(DEVELOPMENT_V2_RESETABLE_PHASES_BEFORE_LOCK)).toEqual(GOLDEN['development-v2'].resetableBeforeLock);
    expect(sorted(DEVELOPMENT_V2_RESETABLE_PHASES_AFTER_LOCK)).toEqual(GOLDEN['development-v2'].resetableAfterLock);
  });
});

// ===========================================================================
// LAYER (C): the THREE conversation-over-auto overrides, explicit.
// RK-1 / INV-8 / R-1: these phases are type:'auto' in the canonical array but
// MUST accept manual messages. The task requires asserting the conversation set
// includes dev-9, feature-9, dev-v2-12.
// ===========================================================================

describe('Layer C — three conversation-over-auto overrides (dev-9, feature-9, dev-v2-12)', () => {
  it('dev phase 9 is type:auto in the array yet IS in the dev conversation set', () => {
    expect(PIPELINE_PHASES.find((p) => p.number === 9)?.type).toBe('auto');
    expect(conversationPhasesOf('development').has(9)).toBe(true);
  });

  it('feature phase 9 is type:auto in the array yet IS in the feature conversation set (R-1)', () => {
    expect(FEATURE_PIPELINE_PHASES.find((p) => p.number === 9)?.type).toBe('auto');
    expect(conversationPhasesOf('feature').has(9)).toBe(true);
    // Anti-tautological explicit form required by AC-6.
    expect(GOLDEN.feature.conversation).toContain(9);
  });

  it('dev-v2 phase 12 is type:auto in the array yet IS in the dev-v2 conversation set', () => {
    expect(DEVELOPMENT_V2_PIPELINE_PHASES.find((p) => p.number === 12)?.type).toBe('auto');
    expect(conversationPhasesOf('development-v2').has(12)).toBe(true);
  });

  it('a NAIVE !auto derivation (no overrides) would WRONGLY drop 9/9/12 — proves overrides are load-bearing', () => {
    expect(deriveConversation(PIPELINE_PHASES, [])).not.toContain(9);
    expect(deriveConversation(FEATURE_PIPELINE_PHASES, [])).not.toContain(9);
    expect(deriveConversation(DEVELOPMENT_V2_PIPELINE_PHASES, [])).not.toContain(12);
  });
});

// ===========================================================================
// LAYER (D): the REAL Sprint 1 pure derivations from src/types/pipeline.ts
// equal the golden literals. Now that autoPhasesOf / loopPhasesOf /
// conversationPhasesOf / resetablePhasesOf / maxPhaseOf / phaseOfAgent and the
// cross-type helpers exist (Sprint 1), this layer pins them DIRECTLY against the
// hand-written golden — anti-tautological (golden is NOT derived from these).
// This is the assertion the Sprint 1 task requires: "the new derivations == the
// golden literals (now they exist)".
// ===========================================================================

describe('Layer D — real pipeline.ts derivations equal the golden literals', () => {
  it('development: autoPhasesOf/loopPhasesOf/resetablePhasesOf/conversationPhasesOf', () => {
    expect(sorted(autoPhasesOf('development'))).toEqual(GOLDEN.development.auto);
    expect(sorted(loopPhasesOf('development'))).toEqual(GOLDEN.development.loop);
    expect(sorted(resetablePhasesOf('development'))).toEqual(GOLDEN.development.resetable);
    expect(sorted(conversationPhasesOf('development'))).toEqual(GOLDEN.development.conversation);
  });

  it('security: autoPhasesOf/loopPhasesOf/resetablePhasesOf/conversationPhasesOf', () => {
    expect(sorted(autoPhasesOf('security'))).toEqual(GOLDEN.security.auto);
    expect(sorted(loopPhasesOf('security'))).toEqual(GOLDEN.security.loop);
    expect(sorted(resetablePhasesOf('security'))).toEqual(GOLDEN.security.resetable);
    expect(sorted(conversationPhasesOf('security'))).toEqual(GOLDEN.security.conversation);
  });

  it('feature: autoPhasesOf/loopPhasesOf/resetablePhasesOf/conversationPhasesOf', () => {
    expect(sorted(autoPhasesOf('feature'))).toEqual(GOLDEN.feature.auto);
    expect(sorted(loopPhasesOf('feature'))).toEqual(GOLDEN.feature.loop);
    expect(sorted(resetablePhasesOf('feature'))).toEqual(GOLDEN.feature.resetable);
    expect(sorted(conversationPhasesOf('feature'))).toEqual(GOLDEN.feature.conversation);
  });

  it('architecture-review: autoPhasesOf/loopPhasesOf/resetablePhasesOf/conversationPhasesOf', () => {
    expect(sorted(autoPhasesOf('architecture-review'))).toEqual(GOLDEN['architecture-review'].auto);
    expect(sorted(loopPhasesOf('architecture-review'))).toEqual(GOLDEN['architecture-review'].loop);
    expect(sorted(resetablePhasesOf('architecture-review'))).toEqual(GOLDEN['architecture-review'].resetable);
    expect(sorted(conversationPhasesOf('architecture-review'))).toEqual(GOLDEN['architecture-review'].conversation);
  });

  it('development-v2: autoPhasesOf/loopPhasesOf/conversationPhasesOf', () => {
    expect(sorted(autoPhasesOf('development-v2'))).toEqual(GOLDEN['development-v2'].auto);
    expect(sorted(loopPhasesOf('development-v2'))).toEqual(GOLDEN['development-v2'].loop);
    expect(sorted(conversationPhasesOf('development-v2'))).toEqual(GOLDEN['development-v2'].conversation);
  });

  it('development-v2 resetablePhasesOf is lock-aware (INV-9), NOT the .resetable flag', () => {
    expect(sorted(resetablePhasesOf('development-v2', false))).toEqual(
      GOLDEN['development-v2'].resetableBeforeLock,
    );
    expect(sorted(resetablePhasesOf('development-v2', true))).toEqual(
      GOLDEN['development-v2'].resetableAfterLock,
    );
    // Default (locked omitted) === before-lock.
    expect(sorted(resetablePhasesOf('development-v2'))).toEqual(
      GOLDEN['development-v2'].resetableBeforeLock,
    );
    // The lock-aware Sets must NOT equal the naive flag derivation.
    expect(sorted(resetablePhasesOf('development-v2', false))).not.toEqual(
      deriveResetable(DEVELOPMENT_V2_PIPELINE_PHASES),
    );
  });

  it('conversationPhasesOf("feature").has(9) === true (R-1, anti-tautological)', () => {
    expect(conversationPhasesOf('feature').has(9)).toBe(true);
    expect(conversationPhasesOf('development').has(9)).toBe(true);
    expect(conversationPhasesOf('development-v2').has(12)).toBe(true);
    // The override-only phases are genuinely type:'auto' in the array.
    expect(FEATURE_PIPELINE_PHASES.find((p) => p.number === 9)?.type).toBe('auto');
    expect(PIPELINE_PHASES.find((p) => p.number === 9)?.type).toBe('auto');
    expect(DEVELOPMENT_V2_PIPELINE_PHASES.find((p) => p.number === 12)?.type).toBe('auto');
  });

  it('security + architecture-review have NO conversation-over-auto override', () => {
    // Their conversation set is exactly the !auto && !loop derivation.
    expect(sorted(conversationPhasesOf('security'))).toEqual(
      deriveConversation(SECURITY_PIPELINE_PHASES, []),
    );
    expect(sorted(conversationPhasesOf('architecture-review'))).toEqual(
      deriveConversation(ARCHITECTURE_REVIEW_PIPELINE_PHASES, []),
    );
  });

  it('maxPhaseOf matches the highest number in each canonical array (replaces magic :14)', () => {
    expect(maxPhaseOf('development')).toBe(14);
    expect(maxPhaseOf('security')).toBe(11);
    expect(maxPhaseOf('feature')).toBe(14);
    expect(maxPhaseOf('architecture-review')).toBe(11);
    expect(maxPhaseOf('development-v2')).toBe(17);
    // Unknown type falls back to development (PIPELINE_PHASES).
    expect(maxPhaseOf(undefined)).toBe(14);
  });

  it('phaseOfAgent resolves loop agents per type (consistent with string-first getPhaseNumberForAgent)', () => {
    expect(phaseOfAgent('development', 'harness-coder')).toBe(13);
    expect(phaseOfAgent('development', 'harness-evaluator')).toBe(14);
    expect(phaseOfAgent('security', 'harness-coder')).toBe(10);
    expect(phaseOfAgent('security', 'harness-evaluator')).toBe(11);
    expect(phaseOfAgent('development-v2', 'harness-coder')).toBe(16);
    expect(phaseOfAgent('development-v2', 'harness-evaluator')).toBe(17);
    // phaseOfAgent is an alias of the canonical string-first helper.
    expect(phaseOfAgent('feature', 'spec-builder')).toBe(
      getPhaseNumberForAgent('feature', 'spec-builder'),
    );
  });
});

// ===========================================================================
// LAYER (E): cross-type loop helpers (M-3 / RK-19). The DB phase seam (Sprint 2)
// consumes these for the cross-type sites that have no pipelineType column. The
// FLAT helpers aggregate every loop phase; the PER-ROLE helper keeps coder and
// evaluator SEPARATE so the model fallback never mixes them.
// ===========================================================================

describe('Layer E — cross-type loop helpers (M-3 / RK-19)', () => {
  it('LOOP_HISTORY_BY_TYPE pins the legacy tails (db.ts:getSprintMessagePhaseNumbersForProject)', () => {
    expect(LOOP_HISTORY_BY_TYPE.development).toEqual([]);
    expect(LOOP_HISTORY_BY_TYPE.feature).toEqual([]);
    expect(LOOP_HISTORY_BY_TYPE.security).toEqual([13, 14]);
    expect(LOOP_HISTORY_BY_TYPE['architecture-review']).toEqual([13, 14]);
    expect(LOOP_HISTORY_BY_TYPE['development-v2']).toEqual([13, 14]);
  });

  it('allLoopPhases() is the FLAT union of canonical loop phases across all types', () => {
    // {10,11} (security/arch) ∪ {13,14} (dev/feature) ∪ {16,17} (dev-v2).
    expect(sorted(allLoopPhases())).toEqual([10, 11, 13, 14, 16, 17]);
  });

  it('allLoopPhasesWithHistory() == flat union ∪ history (db.ts deletes 5089/5099 + getPipelineMetrics)', () => {
    // History only adds 13/14, already present → same Set as the flat union.
    expect(sorted(allLoopPhasesWithHistory())).toEqual([10, 11, 13, 14, 16, 17]);
  });

  it('per-type loopPhasesOf ∪ LOOP_HISTORY_BY_TYPE matches getSprintMessagePhaseNumbersForProject tails', () => {
    const tail = (type: string) =>
      sorted(new Set([...loopPhasesOf(type), ...LOOP_HISTORY_BY_TYPE[type as keyof typeof LOOP_HISTORY_BY_TYPE]]));
    expect(tail('development')).toEqual([13, 14]);
    expect(tail('feature')).toEqual([13, 14]);
    expect(tail('security')).toEqual([10, 11, 13, 14]);
    expect(tail('architecture-review')).toEqual([10, 11, 13, 14]);
    expect(tail('development-v2')).toEqual([13, 14, 16, 17]);
  });

  it('allLoopPhasesByRoleWithHistory separates coder from evaluator (RK-19, db.ts:3974/3980)', () => {
    // coder = 1st loop of each type ∪ coder history = {10,13,16}.
    expect(sorted(allLoopPhasesByRoleWithHistory('coder'))).toEqual([10, 13, 16]);
    // evaluator = 2nd loop of each type ∪ evaluator history = {11,14,17}.
    expect(sorted(allLoopPhasesByRoleWithHistory('evaluator'))).toEqual([11, 14, 17]);
  });

  it('coder and evaluator role Sets are DISJOINT — proves the roles never mix (RK-19)', () => {
    const coder = allLoopPhasesByRoleWithHistory('coder');
    const evaluator = allLoopPhasesByRoleWithHistory('evaluator');
    for (const n of coder) expect(evaluator.has(n)).toBe(false);
    // Their union is the flat history union.
    expect(sorted(new Set([...coder, ...evaluator]))).toEqual(sorted(allLoopPhasesWithHistory()));
  });
});

// ===========================================================================
// LAYER (F): the 6 ENGINE DISPATCH WRAPPERS (Sprint 3 PASSO 1 / §4.2).
//
// getAutoPhases / getLoopPhases / getResetablePhases / getPhaseName /
// getPhaseAgentId / getPhaseArtifactMap moved from index.ts to
// pipeline-engine/registry.ts in Sprint 3. The auto/loop/resetable wrappers
// now DELEGATE to the pure pipeline.ts derivations (the file-local literal Sets
// were deleted); the name/agentId/artifact wrappers keep their per-type Record
// dispatch.
//
// This layer freezes the OBSERVABLE per-type output of those wrappers as golden
// so the deletion of the literal Sets cannot drift the dispatch behavior. The
// auto/loop/resetable golden are the SAME hand-written literals as Layers A-E
// (the wrapper output must equal them). The name/agentId golden assert the
// documented dispatch contract (wrapper == canonical array entry, or the
// dev-legacy Record for `development`). The artifact-map golden are hand-written
// literals (reset info is NOT derivable from .type/.resetable).
// ===========================================================================

describe('Layer F — engine dispatch wrappers (registry) equal the golden', () => {
  const p = (pipelineType: string) => ({ pipelineType });

  it('getAutoPhases delegates per type == golden auto Sets', () => {
    expect(sorted(getAutoPhases(p('development')))).toEqual(GOLDEN.development.auto);
    expect(sorted(getAutoPhases(p('security')))).toEqual(GOLDEN.security.auto);
    expect(sorted(getAutoPhases(p('feature')))).toEqual(GOLDEN.feature.auto);
    expect(sorted(getAutoPhases(p('architecture-review')))).toEqual(GOLDEN['architecture-review'].auto);
    expect(sorted(getAutoPhases(p('development-v2')))).toEqual(GOLDEN['development-v2'].auto);
    // Unknown type falls back to the dev default (no project / empty object too).
    expect(sorted(getAutoPhases({}))).toEqual(GOLDEN.development.auto);
    expect(sorted(getAutoPhases(p('nonsense')))).toEqual(GOLDEN.development.auto);
  });

  it('getLoopPhases delegates per type == golden loop Sets', () => {
    expect(sorted(getLoopPhases(p('development')))).toEqual(GOLDEN.development.loop);
    expect(sorted(getLoopPhases(p('security')))).toEqual(GOLDEN.security.loop);
    expect(sorted(getLoopPhases(p('feature')))).toEqual(GOLDEN.feature.loop);
    expect(sorted(getLoopPhases(p('architecture-review')))).toEqual(GOLDEN['architecture-review'].loop);
    expect(sorted(getLoopPhases(p('development-v2')))).toEqual(GOLDEN['development-v2'].loop);
    expect(sorted(getLoopPhases({}))).toEqual(GOLDEN.development.loop);
  });

  it('getResetablePhases delegates per type == golden resetable Sets (dev-v2 lock-aware)', () => {
    expect(sorted(getResetablePhases(p('development')))).toEqual(GOLDEN.development.resetable);
    expect(sorted(getResetablePhases(p('security')))).toEqual(GOLDEN.security.resetable);
    expect(sorted(getResetablePhases(p('feature')))).toEqual(GOLDEN.feature.resetable);
    expect(sorted(getResetablePhases(p('architecture-review')))).toEqual(GOLDEN['architecture-review'].resetable);
    // dev-v2: the wrapper reads config.openDesign.locked (INV-9).
    expect(
      sorted(getResetablePhases({ pipelineType: 'development-v2' })),
    ).toEqual(GOLDEN['development-v2'].resetableBeforeLock);
    expect(
      sorted(getResetablePhases({ pipelineType: 'development-v2', config: { openDesign: { locked: false } } })),
    ).toEqual(GOLDEN['development-v2'].resetableBeforeLock);
    expect(
      sorted(getResetablePhases({ pipelineType: 'development-v2', config: { openDesign: { locked: true } } })),
    ).toEqual(GOLDEN['development-v2'].resetableAfterLock);
    expect(sorted(getResetablePhases({}))).toEqual(GOLDEN.development.resetable);
  });

  it('getPhaseName dispatches per type (canonical .name, dev-legacy Record for development)', () => {
    // development: dev-legacy PHASE_NAMES Record. Representative phases.
    expect(getPhaseName(1, p('development'))).toBe('Discovery');
    expect(getPhaseName(9, p('development'))).toBe('Spec Generation');
    expect(getPhaseName(13, p('development'))).toBe('Coder');
    // No project -> dev-legacy Record (preserved fallback).
    expect(getPhaseName(1, undefined)).toBe('Discovery');
    // Other types: wrapper returns the canonical array entry's .name.
    for (const type of ['security', 'feature', 'architecture-review', 'development-v2'] as const) {
      const phases =
        type === 'security'
          ? SECURITY_PIPELINE_PHASES
          : type === 'feature'
            ? FEATURE_PIPELINE_PHASES
            : type === 'architecture-review'
              ? ARCHITECTURE_REVIEW_PIPELINE_PHASES
              : DEVELOPMENT_V2_PIPELINE_PHASES;
      for (const def of phases) {
        expect(getPhaseName(def.number, p(type))).toBe(def.name);
      }
    }
  });

  it('getPhaseAgentId dispatches per type (canonical .agentId, dev-legacy Record for development)', () => {
    // development representative phases (dev-legacy Record).
    expect(getPhaseAgentId(1, p('development'))).toBe('discovery-agent');
    expect(getPhaseAgentId(13, p('development'))).toBe('harness-coder');
    expect(getPhaseAgentId(14, p('development'))).toBe('harness-evaluator');
    // INV-10: 91 is the Spec-Generation validator metric sub-line (dev-legacy
    // Record carries it), NOT a real phase — still resolvable for metrics.
    expect(getPhaseAgentId(91, p('development'))).toBe('spec-validator');
    // Other types: wrapper returns the canonical array entry's .agentId.
    for (const type of ['security', 'feature', 'architecture-review', 'development-v2'] as const) {
      const phases =
        type === 'security'
          ? SECURITY_PIPELINE_PHASES
          : type === 'feature'
            ? FEATURE_PIPELINE_PHASES
            : type === 'architecture-review'
              ? ARCHITECTURE_REVIEW_PIPELINE_PHASES
              : DEVELOPMENT_V2_PIPELINE_PHASES;
      for (const def of phases) {
        expect(getPhaseAgentId(def.number, p(type))).toBe(def.agentId);
      }
    }
    // Unknown phase -> undefined (dev fallback Record has no key 99).
    expect(getPhaseAgentId(99, p('development'))).toBeUndefined();
  });

  it('getPhaseArtifactMap dispatches per type == hand-written golden reset entries', () => {
    // development (dev-legacy PHASE_ARTIFACT_MAP).
    expect(getPhaseArtifactMap(1, p('development'))).toEqual({
      files: ['discovery-notes.md', 'stories-requisitos.md', 'PRD.md', 'SPEC.md'],
      fromPhase: 1,
      wipeSprints: true,
    });
    expect(getPhaseArtifactMap(9, p('development'))).toEqual({
      files: ['SPEC.md'],
      fromPhase: 9,
      wipeSprints: true,
    });
    expect(getPhaseArtifactMap(12, p('development'))).toEqual({
      files: [],
      fromPhase: 12,
      wipeSprints: false,
    });
    // security.
    expect(getPhaseArtifactMap(1, p('security'))).toEqual({
      files: ['.lionclaw/manifest.json'],
      fromPhase: 1,
      wipeSprints: true,
    });
    expect(getPhaseArtifactMap(9, p('security'))).toEqual({ files: [], fromPhase: 9, wipeSprints: false });
    // feature (dynamic discovery-notes name -> phase 1 deletes by DB only).
    expect(getPhaseArtifactMap(1, p('feature'))).toEqual({
      files: ['stories-requisitos.md', 'PRD.md', 'SPEC.md'],
      fromPhase: 1,
      wipeSprints: true,
    });
    // architecture-review (runDir-relative stems; phase 1 nukes the runDir via '*').
    expect(getPhaseArtifactMap(1, p('architecture-review'))).toEqual({
      files: ['*'],
      fromPhase: 1,
      wipeSprints: true,
    });
    expect(getPhaseArtifactMap(5, p('architecture-review'))).toEqual({
      files: ['SPEC', 'sprints'],
      fromPhase: 5,
      wipeSprints: true,
    });
    // development-v2 (full-wipe done by wipeOpenDesign; files:[] but fromPhase
    // carries the DB-delete floor — note phase 6 maps to fromPhase 5).
    expect(getPhaseArtifactMap(5, p('development-v2'))).toEqual({ files: [], fromPhase: 5, wipeSprints: true });
    expect(getPhaseArtifactMap(6, p('development-v2'))).toEqual({ files: [], fromPhase: 5, wipeSprints: true });
    expect(getPhaseArtifactMap(12, p('development-v2'))).toEqual({ files: [], fromPhase: 12, wipeSprints: true });
    // Unknown phase -> undefined.
    expect(getPhaseArtifactMap(99, p('development'))).toBeUndefined();
  });
});
