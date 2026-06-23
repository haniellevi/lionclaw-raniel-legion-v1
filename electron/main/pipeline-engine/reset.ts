/**
 * Pipeline reset module (SPEC v3 §4.7, Sprint 6).
 *
 * Houses the three reset entry points previously inline in index.ts:
 *   - resetPhase      (reset a pipeline to a resetable phase)
 *   - resetSprint     (reset a single sprint and re-run from it)
 *   - getResetPreview (non-destructive "what would be deleted")
 *
 * They were moved VERBATIM (mechanical move, not a rewrite) and reparameterized
 * from `this.X` to an injected `ctx: ResetEngineContext`. Two seams are factored
 * out per the SPEC:
 *   - the shared file-path plan goes through ./artifact-resolver (§4.10 /
 *     RK-11). As of Sprint 6b the preview and the executor share the SAME
 *     resolver, so the architecture-review preview reports the real run-dir
 *     files (the Sprint 6 `preserveArchitectureReviewPreviewQuirk` escape hatch
 *     is gone — the one deliberate behavior change of this wave).
 *   - getResetPreview's four inline `SELECT COUNT` queries now call the four
 *     count helpers in db.ts (RP-1 / INV-13) instead of `getDb().prepare(...)`,
 *     so no SQL lives outside db.ts.
 *
 * `rejectSprint`/`acceptSprint` are intentionally NOT here — they perform no
 * deletion (dead code, per §4.7).
 *
 * INVARIANTS PRESERVED
 *  - INV-4 / R7 (lock): a post-reset auto phase keeps the project lock until it
 *    reaches a terminal state; a conversation phase retains the lock until the
 *    first user message. resetPhase only releases the lock when a background
 *    auto-phase dies before terminal (verbatim).
 *  - INV-5 / D3 (composite status writes): the final status write uses
 *    ctx.updateProjectColumns({ pipelineCurrentPhase, status }) — composite.
 *  - INV-1 (IPC): emits pipeline:reset-complete / pipeline:sprint-reset /
 *    pipeline:error on the same channels, unchanged.
 */

import * as fs from 'fs';
import { createLogger } from '../logger';
import { emitIPC } from '../pipeline-shared/ipc-emitter';
import { releaseProjectLock } from '../pipeline-shared/lock';
import {
  getHarnessProject,
  updateHarnessProject,
  getHarnessSprints,
  getHarnessSprintByIndex,
  deletePipelineMessagesFromPhase,
  deletePipelinePhaseMetricsFromPhase,
  deletePipelineMessagesForSprint,
  deletePipelinePhaseMetricsForSprint,
  deleteHarnessRoundsForSprint,
  resetHarnessSprintStatus,
  deleteHarnessSprintsForProject,
  countPipelineMessagesFromPhase,
  countPipelinePhaseMetricsFromPhase,
  countPipelineMessagesForSprint,
  countPipelinePhaseMetricsForSprint,
} from '../db';
import { generatePipelineDocsId } from '../pipeline-paths';
import { getArchitectureReviewContext } from '../architecture-review-paths';
import { wipeOpenDesign } from '../open-design/full-wipe';
import {
  getResetablePhases,
  getPhaseArtifactMap,
  getAutoPhases,
  getPhaseNumberForAgent,
} from './registry';
import { resolveExecutorFiles, resolvePreviewFiles } from './artifact-resolver';

const logger = createLogger('pipeline-engine');

/**
 * The PipelineEngine surface the reset functions call. PipelineEngine
 * implements this structurally; the engine passes `this` (or an adapter) as
 * `ctx`. Late-bound so test spies on these methods are honoured.
 */
export interface ResetEngineContext {
  /** Rehydrate/return the in-RAM PhaseState (the only writer of this.states). */
  getState(projectId: string): ResetPhaseState;
  /** Composite status/columns writer (D3) — also emits pipeline:project-updated. */
  updateProjectColumns(
    projectId: string,
    columns: {
      pipelineCurrentPhase?: number | null;
      status?: string;
      pipelineSprintIndex?: number;
    },
  ): void;
  /** Kick off an auto phase (background); resolves immediately for the IPC caller. */
  runAutoPhase(projectId: string, phase: number): Promise<void>;
  /** Run a sprint's Coder+Evaluator loop (background). */
  runSprint(projectId: string, sprintIndex: number): Promise<void>;
}

/** The PhaseState fields the reset functions touch (opaque otherwise). */
export interface ResetPhaseState {
  abortController: AbortController;
  status: string;
  currentPhase: number;
  currentSprintIndex: number;
  continueSessions: Map<string, unknown>;
  codexSessions: Map<string, unknown>;
  phaseMetricAccum: Map<number, unknown>;
}

export interface ResetPreview {
  filesToDelete: string[];
  messagesToDelete: number;
  metricsToDelete: number;
  sprintsAffected: number[];
}

// ---------------------------------------------------------------------------
// resetPhase
// ---------------------------------------------------------------------------

export async function resetPhase(
  ctx: ResetEngineContext,
  projectId: string,
  phase: number,
): Promise<{ ok: boolean; error?: string }> {
  const project = getHarnessProject(projectId);
  if (!project) return { ok: false, error: 'Project not found' };

  const resetablePhases = getResetablePhases(project);
  if (!resetablePhases.has(phase)) {
    return { ok: false, error: `Phase ${phase} is not resetable` };
  }

  const state = ctx.getState(projectId);

  // Abort any running execution
  if (state.abortController && !state.abortController.signal.aborted) {
    state.abortController.abort();
  }

  // Clear all continue sessions so the next turn starts fresh
  state.continueSessions.clear();

  // Clear stale codex session refs. We do NOT kill the underlying codex processes
  // here — they're harmless when idle and only get killed at pipeline completion
  // (status='done') or abort. The threadIds in the Map are invalid after reset
  // anyway, so simply forgetting them is enough.
  state.codexSessions.clear();

  // Clear accumulated metrics for phases being reset
  for (const [phaseNum] of state.phaseMetricAccum) {
    if (phaseNum >= phase) {
      state.phaseMetricAccum.delete(phaseNum);
    }
  }

  // Refresh the abort controller so the engine can run again
  state.abortController = new AbortController();
  state.status = 'idle';
  state.currentPhase = phase;

  // Total reset (back to phase 1): rotate pipelineDocsId for feature/security projects.
  // The old Docs<id>/ folder is preserved on disk as historical record (Option A).
  if (
    phase === 1 &&
    (project.pipelineType === 'feature' || project.pipelineType === 'security') &&
    project.pipelineDocsId
  ) {
    const oldDocsId = project.pipelineDocsId;
    const newDocsId = generatePipelineDocsId();
    updateHarnessProject(projectId, {
      pipelineDocsId: newDocsId,
      specPath: null,
      prdPath: null,
      sprintsJsonPath: null,
    } as never);
    logger.info(
      { projectId, oldDocsId, newDocsId, pipelineType: project.pipelineType },
      'Total pipeline reset: rotated pipelineDocsId, old docs folder preserved',
    );
  }

  // Delete artifact files using project-type-appropriate map.
  const mapping = getPhaseArtifactMap(phase, project);
  if (!mapping) {
    return { ok: false, error: `No artifact map for phase ${phase}` };
  }

  // Architecture-review: paths in mapping.files are basename stems (e.g.
  // 'ArchitectureCandidates') OR the literal '*' meaning "delete all run dir".
  // Resolve them against the run dir (not the project root).
  if (project.pipelineType === 'architecture-review') {
    const ctxArch = getArchitectureReviewContext(project);
    if (ctxArch) {
      if (mapping.files.includes('*')) {
        // Total reset of phase 1: nuke the entire run dir AND clear runId so a
        // new fase 1 generates a fresh runId. selectedCandidateId also clears.
        try {
          fs.rmSync(ctxArch.runDir, { recursive: true, force: true });
          logger.info({ projectId, runDir: ctxArch.runDir }, 'Architecture reset phase 1: deleted runDir');
        } catch (err) {
          logger.warn({ err, projectId, runDir: ctxArch.runDir }, 'Failed to delete architecture runDir');
        }
        updateHarnessProject(projectId, {
          specPath: '',
          sprintsJsonPath: null,
          config: {
            ...project.config,
            architectureReview: {
              selectedCandidateId: null,
              // runId intentionally omitted so next ensureArchitectureReviewContext
              // generates a fresh one.
            },
          },
        });
      } else {
        // Partial reset: delete files that match the basename stems for this run.
        // Stems map to files like ArchitectureCandidates-<runId>.{md,json}, SPEC-<runId>.md,
        // sprints-<runId>.json. Resolved via the shared artifact-resolver.
        const filesToDelete = resolveExecutorFiles(
          { projectPath: project.projectPath, pipelineType: project.pipelineType },
          mapping,
          ctxArch,
        );
        for (const p of filesToDelete) {
          try {
            fs.rmSync(p, { force: true });
          } catch {
            // ignore — file may not exist
          }
        }
        // If SPEC was deleted, clear spec_path in DB so fase 5 regenerates.
        if (mapping.files.includes('SPEC')) {
          updateHarnessProject(projectId, { specPath: '' });
        }
      }
    }
  } else {
    const filesToDelete = resolveExecutorFiles(
      { projectPath: project.projectPath, pipelineType: project.pipelineType },
      mapping,
      null,
    );
    for (const fullPath of filesToDelete) {
      try {
        fs.rmSync(fullPath, { force: true });
      } catch {
        // Ignore — file may not exist yet
      }
    }
  }

  // Development V2: resetar a fase Open Design Studio (5) faz o FULL-WIPE
  // irreversivel do design (daemon + sidecar + snapshot + ponteiros de config),
  // preservando o open-design-prompt.md (fase 4) para o bootstrap recriar o
  // primeiro design do zero ao reabrir. Roda ANTES da delecao do DB abaixo.
  if (project.pipelineType === 'development-v2' && phase === 5) {
    const wipe = await wipeOpenDesign(projectId);
    if ('error' in wipe) {
      logger.error({ projectId, error: wipe.error }, '[dev-v2] reset fase 5: wipeOpenDesign falhou (continuando o reset do DB)');
    }
  }

  // Delete DB records
  deletePipelineMessagesFromPhase(projectId, mapping.fromPhase);
  deletePipelinePhaseMetricsFromPhase(projectId, mapping.fromPhase);
  if (mapping.wipeSprints) {
    deleteHarnessSprintsForProject(projectId);
  }

  // Update project status in DB
  ctx.updateProjectColumns(projectId, {
    pipelineCurrentPhase: phase,
    status: 'idle',
  });

  logger.info({ projectId, phase, pipelineType: project.pipelineType }, 'Pipeline reset to phase');

  emitIPC('pipeline:reset-complete', { projectId, phase });

  // R7 estrito: pipeline pos-reset (auto OU conversation) ainda eh "pipeline em
  // andamento" do ponto de vista do projeto — conversation aguarda user input
  // mas continua sendo o pipeline ativo deste projeto. Manter lock ate atingir
  // estado terminal (done/failed/aborted) ou novo reset.
  const autoPhases = getAutoPhases(project);
  if (autoPhases.has(phase)) {
    // Auto phase: kick off em background (IPC resolve e dialog fecha).
    // runAutoPhase libera o lock quando atingir done/failed/aborted.
    void ctx.runAutoPhase(projectId, phase).catch((err) => {
      logger.error(
        { err, projectId, phase },
        'Background runAutoPhase after resetPhase failed',
      );
      // Liberar lock se a fase em background morrer antes de terminal.
      releaseProjectLock(projectId);
      emitIPC('pipeline:error', {
        projectId,
        phase,
        error: (err as Error).message,
      });
    });
  }
  // Conversation phase: lock fica retido ate user enviar a primeira mensagem
  // (pipeline:send) ou avancar (pipeline:approve), garantindo que ninguem
  // inicie outro pipeline no mesmo projeto enquanto este aguarda input.

  return { ok: true };
}

// ---------------------------------------------------------------------------
// resetSprint
// ---------------------------------------------------------------------------

/**
 * Reset a specific sprint by index.
 *
 * Deletes the round data, messages, and metrics for that sprint, resets its
 * status to pending, and then re-runs it followed by any remaining pending
 * sprints.
 */
export async function resetSprint(
  ctx: ResetEngineContext,
  projectId: string,
  sprintIndex: number,
): Promise<{ ok: boolean; error?: string }> {
  const sprint = getHarnessSprintByIndex(projectId, sprintIndex);
  if (!sprint) {
    return { ok: false, error: `Sprint ${sprintIndex} not found` };
  }

  const state = ctx.getState(projectId);

  // Abort if this sprint is currently running
  if (state.currentSprintIndex === sprintIndex && !state.abortController.signal.aborted) {
    state.abortController.abort();
  }

  // Delete all data associated with this sprint
  deleteHarnessRoundsForSprint(projectId, sprintIndex);
  deletePipelineMessagesForSprint(projectId, sprintIndex);
  deletePipelinePhaseMetricsForSprint(projectId, sprintIndex);

  // Reset sprint back to pending
  resetHarnessSprintStatus(projectId, sprintIndex);

  logger.info({ projectId, sprintIndex }, 'Sprint reset to pending');

  emitIPC('pipeline:sprint-reset', { projectId, sprintIndex });

  // Refresh abort controller and state
  state.abortController = new AbortController();
  state.status = 'running';

  const resetSprintProject = getHarnessProject(projectId);
  const resetCoderPhase = (resetSprintProject ? getPhaseNumberForAgent(resetSprintProject, 'harness-coder') : undefined) ?? 13;

  ctx.updateProjectColumns(projectId, {
    pipelineCurrentPhase: resetCoderPhase,
    pipelineSprintIndex: sprintIndex,
    status: 'running',
  });

  // Pick the first pending sprint (which may be the reset one or an earlier one)
  // and kick it off in the BACKGROUND. We intentionally do NOT await: runSprint
  // drives the Coder+Evaluator loop which can run for minutes, and the caller
  // (IPC -> ResetConfirmDialog "Resetando..." button) needs the promise to
  // resolve immediately so the dialog closes. The UI reacts to streaming
  // events (pipeline:phase-changed, pipeline:stream, pipeline:sprint-reset)
  // as the sprint progresses.
  const allSprints = getHarnessSprints(projectId);
  const nextPending = allSprints.find((s) => s.status === 'pending');
  if (nextPending) {
    void ctx.runSprint(projectId, nextPending.sprintIndex).catch((err) => {
      logger.error(
        { err, projectId, sprintIndex: nextPending.sprintIndex },
        'Background runSprint after resetSprint failed',
      );
      emitIPC('pipeline:error', {
        projectId,
        phase: resetCoderPhase,
        error: (err as Error).message,
      });
    });
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// getResetPreview
// ---------------------------------------------------------------------------

/**
 * Return a preview of what a reset operation would delete, without
 * performing any destructive action.
 *
 * Accepts either `phase` or `sprintIndex` in the `target` object.
 *
 * RP-1 / INV-13: the four COUNTs now go through db.ts helpers (no inline SQL).
 * §4.10 / RK-11 (Sprint 6b): the file list now routes through the same
 * artifact-resolver the executor uses, so architecture-review reports the real
 * run-dir files (preview == executor) instead of the historic `[]`.
 */
export function getResetPreview(
  _ctx: ResetEngineContext,
  projectId: string,
  target: { phase?: number; sprintIndex?: number },
): ResetPreview {
  const empty: ResetPreview = {
    filesToDelete: [],
    messagesToDelete: 0,
    metricsToDelete: 0,
    sprintsAffected: [],
  };

  const project = getHarnessProject(projectId);
  if (!project) return empty;

  if (target.phase !== undefined) {
    const mapping = getPhaseArtifactMap(target.phase, project);
    if (!mapping) return empty;

    const archCtx =
      project.pipelineType === 'architecture-review'
        ? getArchitectureReviewContext(project)
        : null;
    const filesToDelete = resolvePreviewFiles(
      { projectPath: project.projectPath, pipelineType: project.pipelineType },
      mapping,
      archCtx,
    ).filter((f) => fs.existsSync(f));

    const messagesToDelete = countPipelineMessagesFromPhase(projectId, mapping.fromPhase);
    const metricsToDelete = countPipelinePhaseMetricsFromPhase(projectId, mapping.fromPhase);

    const sprintsAffected = mapping.wipeSprints
      ? getHarnessSprints(projectId).map((s) => s.sprintIndex)
      : [];

    return {
      filesToDelete,
      messagesToDelete,
      metricsToDelete,
      sprintsAffected,
    };
  }

  if (target.sprintIndex !== undefined) {
    const si = target.sprintIndex;

    const messagesToDelete = countPipelineMessagesForSprint(projectId, si);
    const metricsToDelete = countPipelinePhaseMetricsForSprint(projectId, si);

    return {
      filesToDelete: [],
      messagesToDelete,
      metricsToDelete,
      sprintsAffected: [si],
    };
  }

  return empty;
}
