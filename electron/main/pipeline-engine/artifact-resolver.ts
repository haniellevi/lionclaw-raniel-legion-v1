/**
 * Reset artifact resolver (SPEC v3 §4.7 / §4.10, Sprint 6).
 *
 * Owns the ONE place where the reset PREVIEW and the reset EXECUTOR decide
 * "which files does resetting (project, phase) touch". Before this module the
 * two diverged silently: `resetPhase` resolved architecture-review stems
 * against the run dir (and nuked the whole runDir for the literal '*'), while
 * `getResetPreview` blindly joined every map entry to the project root — so for
 * architecture-review the preview reported `[]` even though the executor wiped
 * real files (the bug tracked by RK-11 / §4.10).
 *
 * As of Sprint 6b the divergence is GONE: the preview and the executor share
 * the SAME path resolver (`resolveExecutorFiles`), so architecture-review now
 * reports the real run-dir files instead of `[]`. This is the ONE deliberate,
 * tested behavior change of this wave (SPEC §4.10 / Sprint 6b / RK-11). The
 * Sprint 6 escape hatch `preserveArchitectureReviewPreviewQuirk` (which kept the
 * historic project-relative join so the preview still reported `[]`) has been
 * removed.
 *
 * The executor's own deletion of those files (rmSync, runDir nuke, the dev-v2
 * phase-5 wipeOpenDesign side effect, the DB deletes) stays in reset.ts — this
 * module only resolves PATHS. Pure: no fs, no db, no IPC.
 */

import * as path from 'path';
import type { PhaseArtifactMapEntry } from './registry';

/** Subset of the architecture-review context this resolver reads. */
export interface ArchReviewContextLike {
  runDir: string;
  candidatesMdPath: string;
  candidatesJsonPath: string;
  diagnosisMdPath: string;
  diagnosisJsonPath: string;
  decisionsMdPath: string;
  decisionsJsonPath: string;
  specPath: string;
  specSourcePath: string;
  sprintsPath: string;
}

/** Project fields the resolver needs. */
export interface ResetProjectLike {
  projectPath: string;
  pipelineType?: string;
}

/**
 * The architecture-review reset stems (the literal names that appear in
 * ARCHITECTURE_PHASE_ARTIFACT_MAP[*].files) mapped to the real run-dir paths
 * they delete. Mirrors the `stemToPaths` table previously inline in resetPhase.
 */
export function resolveArchitectureStemPaths(
  ctx: ArchReviewContextLike,
): Record<string, string[]> {
  return {
    ArchitectureCandidates: [ctx.candidatesMdPath, ctx.candidatesJsonPath],
    ArchitectureDiagnosis: [ctx.diagnosisMdPath, ctx.diagnosisJsonPath],
    ArchitectureDecisions: [ctx.decisionsMdPath, ctx.decisionsJsonPath],
    SPEC: [ctx.specPath, ctx.specSourcePath],
    sprints: [ctx.sprintsPath],
  };
}

/**
 * Resolve the REAL filesystem paths a reset of `(project, phase)` deletes.
 * This is what the EXECUTOR acts on (and, in Sprint 6b, what the preview
 * reports too).
 *
 *  - architecture-review + map files includes '*'  -> the whole runDir.
 *  - architecture-review + stem files              -> each stem's md/json paths.
 *  - architecture-review without a resolved ctx     -> nothing (ctx missing).
 *  - any other pipeline type                        -> projectPath-relative joins.
 *
 * Returns absolute (or project-relative-joined) paths WITHOUT filtering by
 * existence — callers decide whether to stat them.
 */
export function resolveExecutorFiles(
  project: ResetProjectLike,
  mapping: PhaseArtifactMapEntry,
  archCtx: ArchReviewContextLike | null,
): string[] {
  if (project.pipelineType === 'architecture-review') {
    if (!archCtx) return [];
    if (mapping.files.includes('*')) {
      return [archCtx.runDir];
    }
    const stemToPaths = resolveArchitectureStemPaths(archCtx);
    const out: string[] = [];
    for (const stem of mapping.files) {
      for (const p of stemToPaths[stem] ?? []) {
        out.push(p);
      }
    }
    return out;
  }
  return mapping.files.map((f) => path.join(project.projectPath, f));
}

/**
 * Resolve the file list the reset PREVIEW reports for a phase reset.
 *
 * Sprint 6b: preview == executor. The preview delegates to the SAME
 * `resolveExecutorFiles` the executor uses, so for architecture-review it now
 * reports the real run-dir paths (stems resolved against the run dir, or the
 * whole runDir for the '*' map) instead of the historic `[]`. The Sprint 6
 * `preserveArchitectureReviewPreviewQuirk` flag is gone (SPEC §4.10 / RK-11).
 *
 * NOTE: this returns the candidate paths; the caller still applies its
 * `fs.existsSync` filter (kept in reset.ts so this module stays fs-free).
 */
export function resolvePreviewFiles(
  project: ResetProjectLike,
  mapping: PhaseArtifactMapEntry,
  archCtx: ArchReviewContextLike | null,
): string[] {
  return resolveExecutorFiles(project, mapping, archCtx);
}
