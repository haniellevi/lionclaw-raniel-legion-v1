/**
 * Pipeline lifecycle module (SPEC v3 §4.5, Sprint 7 — MAIOR RISCO).
 *
 * Consolidates the most divergent and least-tested area of the engine: the
 * "pipeline is done / advance / pause / resume / abort / fail / boot-recovery"
 * sequences that were copied inline across index.ts with subtle, load-bearing
 * divergences (LC-1). Everything here was moved VERBATIM (mechanical move, not a
 * rewrite) and reparameterized from `this.X` to an injected
 * `ctx: LifecycleEngineContext` (the same late-bound pattern as reset.ts /
 * message-router.ts so test spies on getState / advanceToNextPhase /
 * runResolutionTracker / closeCodexSessions are honoured).
 *
 * The safety net is lifecycle-characterization.test.ts (Sprint 7a) which freezes
 * — emit-a-emit — the CURRENT behavior of the 4 done-sites and the 5 fail-sites.
 * NOTHING here may change an observable; the consolidation only removes the
 * copy-paste, preserving every divergence via a parameter.
 *
 * CONSOLIDATIONS
 *  - completePipeline: the 4 done-sites (advancePhase / advanceToNextPhase /
 *    runSprint / acceptSprint). Divergences preserved (RK-7 / LC-1):
 *      • terminalStatusString — advancePhase emits 'completed'; the other 3 emit
 *        'pipeline-completed'.
 *      • setStateIdle — runSprint / acceptSprint set state.status='idle' BEFORE
 *        the column write; advance* do NOT.
 *      • onCompleted — runResolutionTracker (security-only) is fired POST-emit by
 *        runSprint / acceptSprint; passed as a callback so it stays at the
 *        call-site's discretion (the helper never decides it).
 *      • metadata — runSprint / acceptSprint attach { totalSprints }.
 *  - advanceToNextPhase / advancePhase: the advance core (their terminal branch
 *    now calls completePipeline; the rest is the verbatim body).
 *  - failPhase: the 5 fail-sites (runAutoPhase / runPhase9 / runSprint / dev-v2
 *    Design Lock hard-error / dev-v2 Phase 12). Every divergent axis is a param
 *    (LC-1 — NÃO normalizar cego): statusUpdate ('pure-paused' setProjectStatus
 *    vs the composite updateProjectColumns({status,pipelineCurrentPhase}) of the
 *    Design Lock site, D3/INV-5), emitError, emitPhaseChanged, emitStreamDone,
 *    setStateStatusPaused, and the runSprint-only `errorFirst` emit order. The
 *    metric writes differ per site (single save / Design-Lock save / double
 *    flush) so they stay at the call-site, BEFORE invoking failPhase.
 *  - pausePipeline / resumePipeline / abortPipeline / recoverInterruptedPipelines:
 *    moved verbatim.
 *  - the magic `: 14` fallback (the two getMaxPhase consumers) -> maxPhaseOf(type).
 *    maxPhaseOf(undefined) === 14 (dev has 14 phases), so the only path that ever
 *    fired the fallback — a null project, pinned DEAD by the Sprint 7a test —
 *    keeps its exact value while the bug is structurally gone for the 4 non-dev
 *    types.
 *
 * INVARIANTS PRESERVED
 *  - INV-4 / R7 / D4 (lock): terminal (done/aborted) RELEASES; paused / the
 *    runSprint fail-site KEEP the lock (the comment "NAO libera o lock per-projeto
 *    aqui" is honoured by failPhase never releasing). recoverInterruptedPipelines
 *    releases each orphan lock on boot.
 *  - INV-5 / D3 (composite status writes): the done-sites and the Design Lock
 *    fail-site use ctx.updateProjectColumns (composite); pure pauses use
 *    setProjectStatus.
 *  - INV-6 (status 'failed' never persisted): every fail-site persists 'paused';
 *    'failed' is only the status STRING inside the pipeline:phase-changed payload.
 *  - INV-1 (IPC): channels + payloads unchanged.
 *  - INV-11 (getMaxPhase dynamic): maxPhaseOf replaces the literal.
 */

import fs from 'fs';
import path from 'path';
import { createLogger } from '../logger';
import { emitIPC } from '../pipeline-shared/ipc-emitter';
import { emitPipelineStream } from './stream';
import { setProjectStatus } from '../pipeline-shared/status';
import { persistHarnessRound } from '../pipeline-shared/persist';
import { ensureProjectLock, releaseProjectLock } from '../pipeline-shared/lock';
import {
  getHarnessProject,
  savePipelinePhaseMetrics,
  getHarnessSprints,
  getMostRecentInProgressRoundId,
  getRunningPipelineProjectIds,
  getStaleRunningPhaseMetrics,
  markPhaseMetricInterrupted,
} from '../db';
import { getPipelineDocsContext } from '../pipeline-paths';
import {
  getAutoPhases,
  getLoopPhases,
  getPhaseName,
  getMaxPhase,
  PHASE_NAMES,
} from './registry';

const logger = createLogger('pipeline-engine');

// ---------------------------------------------------------------------------
// PhaseState surface the lifecycle functions touch (opaque otherwise). The
// engine's PhaseState is a width-superset, so `this.getState(id)` is assignable
// to LifecyclePhaseState; ctx methods that take a state cast back to PhaseState
// at the boundary (same trick as reset.ts updateProjectColumns).
// ---------------------------------------------------------------------------
export interface LifecyclePhaseState {
  abortController: AbortController;
  status: 'idle' | 'running' | 'paused' | 'aborted';
  currentPhase: number;
  currentSprintIndex: number;
  discoveryBlock: number;
}

/**
 * The PipelineEngine surface the lifecycle functions call. PipelineEngine
 * implements this structurally; the engine builds it per-call with bound
 * delegates so test spies are honoured and the methods stay private on the
 * class (AC-9 / INV-16). `harnessEngine` is referenced for `.abort`, never
 * contained.
 */
export interface LifecycleEngineContext {
  /** Rehydrate/return the in-RAM PhaseState (the only writer of this.states). */
  getState(projectId: string): LifecyclePhaseState;
  /** Composite status/columns writer (D3) — also emits pipeline:project-updated. */
  updateProjectColumns(
    projectId: string,
    columns: {
      pipelineCurrentPhase?: number | null;
      status?: string;
      pipelineSprintIndex?: number;
      discoveryNotesPath?: string | null;
    },
  ): void;
  /** Close + clear all live Codex sessions for this state (D2). */
  closeCodexSessions(state: LifecyclePhaseState): void;
  /** PURE `!auto && !loop` conversation predicate (drives awaitingUser/greeting). */
  isConversationPhase(phase: number, project?: { pipelineType?: string }): boolean;
  /** Resolve the model badge string for a phase (per-sprint for loop phases). */
  resolveCurrentModelForPhase(
    project: { pipelineType?: string; id: string } & object,
    phaseNumber: number,
    sprintIndex?: number,
  ): string | null;
  /** Conversation greeting (auto-sent on entering a conversation phase). */
  getConversationGreeting(phase: number, projectName: string, project?: { pipelineType?: string; projectPath?: string; pipelineDocsId?: string | null }): string;
  /** Kick off an auto phase (background; chains consecutive auto phases). */
  runAutoPhase(projectId: string, phase: number): Promise<void>;
  /** Run a sprint's Coder+Evaluator loop. */
  runSprint(projectId: string, sprintIndex: number): Promise<void>;
  /** Route a conversation message (used to auto-send the greeting). */
  sendMessage(
    projectId: string,
    message: string,
    opts?: { isGreeting?: boolean },
  ): Promise<{ error: string } | void>;
  /** harnessEngine.abort — stops the Coder/Evaluator inside a loop phase. */
  abortHarness(projectId: string): void;
}

// ---------------------------------------------------------------------------
// completePipeline — the unified done-tail of the 4 done-sites.
// ---------------------------------------------------------------------------

export interface CompletePipelineOptions {
  /** advancePhase => 'completed'; advanceToNextPhase/runSprint/acceptSprint => 'pipeline-completed'. */
  terminalStatusString: 'completed' | 'pipeline-completed';
  /** runSprint/acceptSprint set state.status='idle' BEFORE the column write; advance* do not. */
  setStateIdle: boolean;
  /** runSprint/acceptSprint attach { totalSprints }; advance* omit metadata. */
  metadata?: Record<string, unknown>;
  /**
   * Fired AFTER the terminal phase-changed emit (LC-1): runSprint/acceptSprint
   * pass the security-only runResolutionTracker here. void/fire-and-forget — the
   * helper does NOT await it (matches the original `void this.runResolutionTracker(...)`).
   */
  onCompleted?: () => void;
}

/**
 * The "pipeline finished successfully" sequence shared by the 4 done-sites:
 *   closeCodexSessions -> [setStateIdle] -> updateProjectColumns(done, phase=null)
 *   -> releaseProjectLock -> emit pipeline:phase-changed{terminalStatusString}
 *   -> [onCompleted POST-emit].
 */
export function completePipeline(
  ctx: LifecycleEngineContext,
  projectId: string,
  state: LifecyclePhaseState,
  opts: CompletePipelineOptions,
): void {
  // Pipeline finished successfully — kill all codex processes.
  ctx.closeCodexSessions(state);
  if (opts.setStateIdle) {
    state.status = 'idle';
  }
  ctx.updateProjectColumns(projectId, { status: 'done', pipelineCurrentPhase: null });
  // S4.2: terminal state (done) — libera lock per-projeto.
  releaseProjectLock(projectId);
  emitIPC('pipeline:phase-changed', {
    projectId,
    phase: null,
    status: opts.terminalStatusString,
    awaitingUser: false,
    ...(opts.metadata ? { metadata: opts.metadata } : {}),
  });

  // POST-emit hook (runSprint/acceptSprint Resolution Tracker, security-only).
  if (opts.onCompleted) {
    opts.onCompleted();
  }
}

// ---------------------------------------------------------------------------
// failPhase — the unified fail-tail of the 5 fail-sites (LC-1 / RK-8).
//
// The per-site metric writes (single save / Design-Lock save / double flush)
// differ and stay at the call-site, run BEFORE failPhase. failPhase owns only
// the status update + the emit tail.
// ---------------------------------------------------------------------------

export type FailStatusUpdate =
  | 'pure-paused'
  | { columns: { status: string; pipelineCurrentPhase: number } };

export interface FailPhaseOptions {
  phase: number;
  phaseName?: string;
  /** pipeline:error payload message; required when emitError is true. */
  errorMessage?: string;
  /** pure setProjectStatus('paused') vs the Design Lock composite write (D3/INV-5). */
  statusUpdate: FailStatusUpdate;
  emitError: boolean;
  emitPhaseChanged: boolean;
  /** Design Lock is the only fail-site that emits pipeline:stream{done}. */
  emitStreamDone: boolean;
  /** All but Design Lock set state.status='paused'. */
  setStateStatusPaused: boolean;
  /**
   * runSprint is the only fail-site that emits pipeline:error BEFORE writing the
   * paused status (index.ts:6259-6261). Default false (status first). Unobservable
   * across the captured-events vs captured-status split, but preserved verbatim
   * so the production emit order (project-updated vs error) is byte-identical.
   */
  errorFirst?: boolean;
}

/**
 * The "phase failed -> pause (never persist 'failed')" tail (INV-6). Preserves
 * every divergent axis of the 5 fail-sites.
 */
export function failPhase(
  ctx: LifecycleEngineContext,
  projectId: string,
  state: LifecyclePhaseState,
  opts: FailPhaseOptions,
): void {
  const applyStatus = (): void => {
    if (opts.statusUpdate === 'pure-paused') {
      setProjectStatus(projectId, 'paused');
    } else {
      // Composite (Design Lock): updateProjectColumns({status, pipelineCurrentPhase}).
      ctx.updateProjectColumns(projectId, {
        status: opts.statusUpdate.columns.status,
        pipelineCurrentPhase: opts.statusUpdate.columns.pipelineCurrentPhase,
      });
    }
  };

  if (opts.errorFirst) {
    // runSprint: emit error -> state.status -> setProjectStatus.
    if (opts.emitError) {
      emitIPC('pipeline:error', { projectId, phase: opts.phase, error: opts.errorMessage });
    }
    if (opts.setStateStatusPaused) {
      state.status = 'paused';
    }
    applyStatus();
  } else {
    // Default (#1/#2/#5 pure-paused, #4 composite): statusUpdate -> state.status
    // -> [streamDone] -> [error] -> [phaseChanged].
    applyStatus();
    if (opts.setStateStatusPaused) {
      state.status = 'paused';
    }
    if (opts.emitStreamDone) {
      emitPipelineStream({ projectId, phase: opts.phase, type: 'done' });
    }
    if (opts.emitError) {
      emitIPC('pipeline:error', { projectId, phase: opts.phase, error: opts.errorMessage });
    }
  }

  if (opts.emitPhaseChanged) {
    emitIPC('pipeline:phase-changed', {
      projectId,
      phase: opts.phase,
      ...(opts.phaseName !== undefined ? { phaseName: opts.phaseName } : {}),
      status: 'failed',
      awaitingUser: true,
    });
  }
}

// ---------------------------------------------------------------------------
// advanceToNextPhase — internal auto-advance helper (moved verbatim).
// ---------------------------------------------------------------------------

export async function advanceToNextPhase(
  ctx: LifecycleEngineContext,
  projectId: string,
  state: LifecyclePhaseState,
): Promise<void> {
  if (state.abortController.signal.aborted || state.status === 'aborted') {
    return;
  }

  const advProject = getHarnessProject(projectId);
  const maxPhase = advProject ? getMaxPhase(advProject) : maxPhaseFallback();

  const nextPhase = state.currentPhase + 1;
  if (nextPhase > maxPhase) {
    completePipeline(ctx, projectId, state, {
      terminalStatusString: 'pipeline-completed',
      setStateIdle: false,
    });
    return;
  }

  // Note: codex sessions are NOT killed on phase transition. Idle processes
  // don't consume rate-limit. Cleanup happens only at status='done' / 'aborted'.

  state.currentPhase = nextPhase;
  state.status = 'running';
  // BUG-20 fix: advanceToNextPhase must sanitize project.status in the DB.
  // Previously it only updated pipelineCurrentPhase, so a stale 'paused'
  // (e.g. from recoverInterruptedPipelines after an app restart) would
  // remain in the DB. That left the frontend with isPaused=true and a
  // locked chat input even though the pipeline had just started a fresh
  // conversation phase and the agent was actively awaiting input.
  ctx.updateProjectColumns(projectId, {
    pipelineCurrentPhase: nextPhase,
    status: 'running',
  });

  const isConversation = ctx.isConversationPhase(nextPhase, advProject ?? undefined);
  const nextPhaseName = (advProject ? getPhaseName(nextPhase, advProject) : PHASE_NAMES[nextPhase]) ?? `Phase ${nextPhase}`;

  emitIPC('pipeline:phase-changed', {
    projectId,
    phase: nextPhase,
    phaseName: nextPhaseName,
    status: 'started',
    awaitingUser: isConversation,
    // Bug #32: sem este campo, o badge "Model atual" ficava preservando o
    // valor da fase anterior (ou null) quando o pipeline avancava via
    // advanceToNextPhase. As fases tech do dev-v2 (7-10) ficavam sem badge
    // porque chegam SEMPRE por este caminho.
    currentModel: advProject
      ? ctx.resolveCurrentModelForPhase(advProject, nextPhase, state.currentSprintIndex)
      : null,
  });

  const advAutoSet = getAutoPhases(advProject ?? {});
  const advLoopSet = getLoopPhases(advProject ?? {});

  if (advAutoSet.has(nextPhase)) {
    // Consecutive auto phases chain automatically
    await ctx.runAutoPhase(projectId, nextPhase);
  } else if (advLoopSet.has(nextPhase)) {
    // Loop phases: auto-start the sprint from the current sprint index
    const sprintIndex = state.currentSprintIndex ?? 0;
    logger.info({ projectId, nextPhase, sprintIndex }, 'Auto-starting loop phase via runSprint');
    await ctx.runSprint(projectId, sprintIndex);
  } else if (isConversation) {
    // Fase 5 do `development-v2` (Open Design Studio) eh marcada como
    // conversation no set para que o engine pause aguardando aprovacao do
    // usuario via `pipeline:approve { action: 'lock-and-continue' }`. Mas
    // ela NAO tem agente conversacional — toda interacao acontece na UI
    // dedicada do Studio. Disparar greeting + sendMessage aqui resultaria
    // em persistir a mensagem fallback no chat (visivel quando o usuario
    // olha o historico). Skip.
    const isDevV2OpenDesignPhase = advProject?.pipelineType === 'development-v2' && nextPhase === 5;
    if (isDevV2OpenDesignPhase) {
      logger.info({ projectId, nextPhase }, 'advanceToNextPhase: skipping greeting for dev-v2 phase 5 (UI dedicada)');
    } else {
      // Auto-trigger the first AI message so the agent starts the conversation
      const greetingMsg = ctx.getConversationGreeting(nextPhase, advProject?.name ?? projectId, advProject ?? undefined);
      await ctx.sendMessage(projectId, greetingMsg, { isGreeting: true });
    }
  }
}

// ---------------------------------------------------------------------------
// advancePhase — public API: advance to the next phase on user approval
// (moved verbatim; terminal branch uses completePipeline with 'completed').
// ---------------------------------------------------------------------------

export async function advancePhase(
  ctx: LifecycleEngineContext,
  projectId: string,
): Promise<void> {
  const state = ctx.getState(projectId);

  if (state.status === 'aborted') {
    logger.warn({ projectId }, 'Cannot advance aborted pipeline');
    return;
  }

  // Feature pipeline: quando a fase 1 eh aprovada, detecta o arquivo feature-discovery-notes
  // gerado pelo agente feat-discovery e persiste o caminho para as fases seguintes localizarem.
  const advancingProject = getHarnessProject(projectId);
  if (advancingProject?.pipelineType === 'feature' && state.currentPhase === 1) {
    try {
      const projectPath = advancingProject.projectPath;
      if (projectPath && fs.existsSync(projectPath)) {
        const docsCtx = getPipelineDocsContext(projectPath, advancingProject.pipelineDocsId ?? null);
        // Search in docsDir first (new path), then fall back to projectPath root (legacy)
        const searchDir = docsCtx ? docsCtx.docsDir : projectPath;
        const matches = fs.existsSync(searchDir)
          ? fs
              .readdirSync(searchDir)
              .filter((f) => f.startsWith('feature-discovery-notes-') && f.endsWith('.md'))
              .sort()
              .reverse()
          : [];
        if (matches.length > 0) {
          const notesPath = path.join(searchDir, matches[0]);
          ctx.updateProjectColumns(projectId, { discoveryNotesPath: notesPath });
          logger.info({ projectId, notesPath }, 'Detected feature-discovery-notes path');
        } else {
          // Also check docsCtx canonical path
          if (docsCtx) {
            const canonicalPath = docsCtx.resolveDocPath('discovery.md');
            if (fs.existsSync(canonicalPath)) {
              ctx.updateProjectColumns(projectId, { discoveryNotesPath: canonicalPath });
              logger.info({ projectId, notesPath: canonicalPath }, 'Detected feature-discovery-notes path (canonical)');
            } else {
              logger.warn({ projectId, projectPath }, 'No feature-discovery-notes-*.md file found after phase 1');
            }
          } else {
            logger.warn({ projectId, projectPath }, 'No feature-discovery-notes-*.md file found in projectPath after phase 1');
          }
        }
      }
    } catch (err) {
      logger.warn({ err, projectId }, 'Failed to detect feature-discovery-notes path');
    }
  }

  const project = getHarnessProject(projectId);
  const maxPhase = project ? getMaxPhase(project) : maxPhaseFallback();

  const nextPhase = state.currentPhase + 1;
  if (nextPhase > maxPhase) {
    logger.info({ projectId }, 'Pipeline complete — no more phases');
    completePipeline(ctx, projectId, state, {
      terminalStatusString: 'completed',
      setStateIdle: false,
    });
    return;
  }

  logger.info({ projectId, nextPhase }, 'Advancing pipeline to next phase');

  // Note: codex sessions are NOT killed on phase transition. Idle codex processes
  // don't consume rate-limit, and keeping them alive avoids re-spawning between
  // phases. Cleanup happens only when status becomes 'done' (pipeline complete)
  // or 'aborted' (abortPipeline).

  state.currentPhase = nextPhase;
  ctx.updateProjectColumns(projectId, {
    pipelineCurrentPhase: nextPhase,
    status: 'running',
  });

  const isConversation = ctx.isConversationPhase(nextPhase, project ?? undefined);
  emitIPC('pipeline:phase-changed', {
    projectId,
    phase: nextPhase,
    phaseName: (project ? getPhaseName(nextPhase, project) : PHASE_NAMES[nextPhase]) ?? `Phase ${nextPhase}`,
    status: 'started',
    awaitingUser: isConversation,
    currentModel: project ? ctx.resolveCurrentModelForPhase(project, nextPhase) : null,
  });

  const autoPhases = getAutoPhases(project ?? {});
  const loopPhases = getLoopPhases(project ?? {});

  if (autoPhases.has(nextPhase)) {
    await ctx.runAutoPhase(projectId, nextPhase);
  } else if (loopPhases.has(nextPhase)) {
    // S4.2: o lock ja foi adquirido em pipeline:start. ensureProjectLock e
    // idempotente — no-op pra esse projeto. Pipelines de OUTROS projetos podem
    // rodar loop phases em paralelo (cross-project livre per R7/D4).
    ensureProjectLock(projectId, 'pipeline-engine');
    // Loop phases are managed externally (HarnessEngine). Emit that we are ready.
    emitIPC('pipeline:phase-changed', {
      projectId,
      phase: nextPhase,
      phaseName: (project ? getPhaseName(nextPhase, project) : PHASE_NAMES[nextPhase]) ?? `Phase ${nextPhase}`,
      status: 'loop-ready',
      awaitingUser: false,
      currentModel: project ? ctx.resolveCurrentModelForPhase(project, nextPhase) : null,
    });
  }
  // Conversation phases: awaitingUser already emitted above
}

// ---------------------------------------------------------------------------
// abortPipeline — public API (moved verbatim).
// ---------------------------------------------------------------------------

export function abortPipeline(ctx: LifecycleEngineContext, projectId: string): void {
  const state = ctx.getState(projectId);
  logger.info({ projectId, currentPhase: state.currentPhase }, 'Aborting pipeline');

  state.abortController.abort();
  state.status = 'aborted';

  // If in a loop phase, the HarnessEngine has its own AbortController inside
  // runSingleSprint that is NOT signaled by aborting the pipeline controller.
  // We must explicitly abort the harness engine to actually stop the Coder/Evaluator.
  {
    const abortProject = getHarnessProject(projectId);
    const loopSet = getLoopPhases(abortProject ?? {});
    if (state.currentPhase !== null && loopSet.has(state.currentPhase)) {
      try {
        ctx.abortHarness(projectId);
      } catch (err) {
        logger.warn({ err, projectId }, 'harnessEngine.abort during abort failed (non-fatal)');
      }
    }
  }

  // S4.2: lock per-projeto liberado em transicao terminal (aborted).
  releaseProjectLock(projectId);

  // Close any live Codex sessions so processes are not leaked.
  ctx.closeCodexSessions(state);

  // S3 (Onda 3): persist the truth — user aborted intentionally, this is
  // NOT a failure. Pre-V48 the CHECK rejected 'aborted' so we wrote 'failed'
  // and emitted 'aborted' over IPC (gambiarra). Pos-V48 the CHECK accepts
  // 'aborted' so DB and UI now agree.
  setProjectStatus(projectId, 'aborted');

  emitIPC('pipeline:phase-changed', {
    projectId,
    phase: state.currentPhase,
    status: 'aborted',
    awaitingUser: false,
  });
}

// ---------------------------------------------------------------------------
// pausePipeline — public API (moved verbatim).
// ---------------------------------------------------------------------------

export function pausePipeline(ctx: LifecycleEngineContext, projectId: string): void {
  const state = ctx.getState(projectId);
  logger.info({ projectId, currentPhase: state.currentPhase }, 'Pausing pipeline');

  // Step 1: abort the running agent immediately
  if (!state.abortController.signal.aborted) {
    state.abortController.abort();
  }

  const phase = state.currentPhase;

  // Step 1b: if in a loop phase (Coder/Evaluator), the HarnessEngine runs with its
  // OWN AbortController created inside runSingleSprint. The pipeline controller has
  // no effect there — we must explicitly abort the harness engine to actually stop
  // the running Coder/Evaluator.
  const pauseProject = getHarnessProject(projectId);
  const pauseLoopSet = getLoopPhases(pauseProject ?? {});
  const pauseAutoSet = getAutoPhases(pauseProject ?? {});

  if (phase !== null && pauseLoopSet.has(phase)) {
    try {
      ctx.abortHarness(projectId);
    } catch (err) {
      logger.warn({ err, projectId }, 'harnessEngine.abort during pause failed (non-fatal)');
    }
  }

  // Step 2: mark current auto-phase metrics as interrupted
  if (phase !== null && pauseAutoSet.has(phase)) {
    const phaseName = (pauseProject ? getPhaseName(phase, pauseProject) : PHASE_NAMES[phase]) ?? `Phase ${phase}`;
    savePipelinePhaseMetrics({
      projectId,
      phaseNumber: phase,
      phaseName,
      status: 'interrupted',
      completedAt: new Date().toISOString(),
    });
  }

  // Step 3: mark current sprint round as interrupted for loop phases
  if (phase !== null && pauseLoopSet.has(phase)) {
    const sprintIndex = state.currentSprintIndex ?? 0;
    const sprints = getHarnessSprints(projectId);
    const sprint = sprints[sprintIndex];
    if (sprint) {
      // Mark the most recent in-progress round for this sprint as interrupted
      // (no verdict = aborted mid-run)
      const roundId = getMostRecentInProgressRoundId(sprint.id);
      if (roundId) {
        persistHarnessRound.update(roundId, {
          completedAt: new Date().toISOString(),
        });
        logger.info({ projectId, sprintIndex, roundId }, 'Marked in-progress round as interrupted');
      }
    }
  }

  // Step 4: set status in memory and DB
  state.status = 'paused';
  setProjectStatus(projectId, 'paused');

  // Note: codex sessions are NOT killed on pause. The user may resume; idle codex
  // processes are harmless. Cleanup happens only on status='done' or status='aborted'.

  // Step 5: emit paused event — awaitingUser: false (paused is NOT waiting for input)
  emitIPC('pipeline:phase-changed', {
    projectId,
    phase,
    status: 'paused',
    awaitingUser: false,
  });
}

// ---------------------------------------------------------------------------
// resumePipeline — public API (moved verbatim).
// ---------------------------------------------------------------------------

export async function resumePipeline(ctx: LifecycleEngineContext, projectId: string): Promise<void> {
  const state = ctx.getState(projectId);

  if (state.status === 'aborted') {
    logger.warn({ projectId }, 'Cannot resume aborted pipeline');
    return;
  }

  if (state.status === 'running') {
    logger.warn({ projectId }, 'Pipeline already running, ignoring duplicate resume');
    return;
  }

  // Hydrate currentPhase and additional state fields from DB if state was lost (app restart)
  if (state.currentPhase === 0) {
    const project = getHarnessProject(projectId);
    if (project?.pipelineCurrentPhase && project.pipelineCurrentPhase > 0) {
      state.currentPhase = project.pipelineCurrentPhase;
      state.currentSprintIndex = project.pipelineSprintIndex ?? 0;
      state.discoveryBlock = project.pipelineDiscoveryBlock ?? 1;
      logger.info(
        {
          projectId,
          restoredPhase: state.currentPhase,
          sprintIndex: state.currentSprintIndex,
        },
        'Restored pipeline state from DB after app restart',
      );
    } else {
      logger.warn({ projectId }, 'Cannot resume pipeline: no phase found in DB');
      return;
    }
  }

  logger.info({ projectId, currentPhase: state.currentPhase }, 'Resuming pipeline');

  const phase = state.currentPhase;
  const resumeProject = getHarnessProject(projectId);
  const isConversation = ctx.isConversationPhase(phase, resumeProject ?? undefined);

  // BUG-20 fix: Conversation phases have no background work to resume.
  // They are driven by user input (chat messages) and advance via approval.
  // Flipping status to 'running' here made the pipeline appear active while
  // nothing was actually happening, and subsequent clicks hit the
  // 'already running' guard. Instead, stay in 'paused' and just re-emit the
  // phase-changed event so the frontend can reidentar awaitingUser state.
  if (isConversation) {
    logger.info(
      { projectId, phase },
      'Resume no-op on conversation phase: awaiting user input (BUG-20)',
    );
    emitIPC('pipeline:phase-changed', {
      projectId,
      phase,
      phaseName: (resumeProject ? getPhaseName(phase, resumeProject) : PHASE_NAMES[phase]) ?? `Phase ${phase}`,
      status: 'awaiting-input',
      awaitingUser: true,
    });
    return;
  }

  state.status = 'running';
  state.abortController = new AbortController();
  setProjectStatus(projectId, 'running');

  emitIPC('pipeline:phase-changed', {
    projectId,
    phase,
    phaseName: (resumeProject ? getPhaseName(phase, resumeProject) : PHASE_NAMES[phase]) ?? `Phase ${phase}`,
    status: 'resumed',
    awaitingUser: false,
  });

  const resumeAutoSet = getAutoPhases(resumeProject ?? {});
  const resumeLoopSet = getLoopPhases(resumeProject ?? {});

  if (resumeAutoSet.has(phase)) {
    await ctx.runAutoPhase(projectId, phase);
  } else if (resumeLoopSet.has(phase)) {
    // Resume loop phase: restart from the current sprint index
    const sprintIndex = state.currentSprintIndex ?? 0;
    logger.info({ projectId, phase, sprintIndex }, 'Resuming loop phase via runSprint');
    await ctx.runSprint(projectId, sprintIndex);
  }
}

// ---------------------------------------------------------------------------
// recoverInterruptedPipelines — boot recovery (moved verbatim).
// ---------------------------------------------------------------------------

export function recoverInterruptedPipelines(): void {
  try {
    const rows = getRunningPipelineProjectIds().map((id) => ({ id }));

    for (const row of rows) {
      logger.warn({ projectId: row.id }, 'Recovering interrupted pipeline — marking as interrupted');
      // S4.2: libera lock orfao (RAM-only, mas em re-init da PipelineEngine
      // dentro do mesmo process — se houver — e tambem por simetria com a
      // semantica de recovery on boot do D4 da SPEC).
      releaseProjectLock(row.id);
      // S3 (Onda 3): pos-V48 the CHECK constraint accepts 'interrupted'.
      // Pre-V48 we wrote 'paused' but emitted 'interrupted' over IPC — gambiarra.
      // Now the persisted status equals the truth so DB and UI agree.
      setProjectStatus(row.id, 'interrupted');
      emitIPC('pipeline:phase-changed', {
        projectId: row.id,
        phase: null,
        status: 'interrupted',
        awaitingUser: true,
      });
    }

    // Bug #33: metricas de fases AUTO ficavam com status='running' quando
    // o app era interrompido no meio (ex: fase 6 PRD+, 11 Spec, 13 Planner).
    // Resultado UI: card laranja "em andamento" eterno + clicar mostra
    // "Aguardando mensagens..." porque a UI considera fase nao-concluida.
    //
    // Recovery: pra todo projeto que nao esta com status='running' AGORA
    // (ja saneamos acima ou ja estava paused/interrupted), marcamos as
    // metricas `running` orfas como `interrupted`. Se o artefato realmente
    // foi escrito antes do crash, o engine ao re-rodar a fase vai
    // sobrescrever a metrica pra `completed`. Sem o recovery, ficavam
    // travadas indefinidamente.
    const staleMetrics = getStaleRunningPhaseMetrics();

    for (const m of staleMetrics) {
      markPhaseMetricInterrupted(m.id);
      logger.warn(
        { projectId: m.projectId, phase: m.phaseNumber },
        'Recovering stale running phase metric — marking as interrupted',
      );
    }
  } catch (err) {
    logger.error({ err }, 'Failed to recover interrupted pipelines');
  }
}

// ---------------------------------------------------------------------------
// `: 14` fallback (INV-11). The two getMaxPhase consumers used a literal 14 when
// the project row was null (a branch the Sprint 7a test pins as DEAD — a null
// project never reaches the done path for any real pipeline type).
// maxPhaseOf(undefined) === 14 because dev (PIPELINE_PHASES) has 14 phases and is
// the default for an undefined pipelineType, so this keeps the dead branch's
// exact value while structurally removing the magic number for the 4 non-dev
// types.
// ---------------------------------------------------------------------------
function maxPhaseFallback(): number {
  return getMaxPhase({ pipelineType: undefined });
}
