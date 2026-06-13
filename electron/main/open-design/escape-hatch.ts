import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { createLogger } from '../logger';
import { getOpenDesignConfig, setOpenDesignConfig } from './config';
import { emitIPC } from '../pipeline-shared/ipc-emitter';
import { getDb, savePipelinePhaseMetrics } from '../db';

const logger = createLogger('open-design-escape-hatch');

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DestructiveUnlockResult {
  ok: true;
  designRevisionId: string;
  archivePath: string;
}

// ---------------------------------------------------------------------------
// destructiveUnlock  (SPEC 6.6.1)
// ---------------------------------------------------------------------------

export async function destructiveUnlock(
  projectId: string,
  confirmation: string,
): Promise<DestructiveUnlockResult | { error: string }> {
  // ------------------------------------------------------------------
  // Step 1: validate confirmation phrase
  // ------------------------------------------------------------------
  if (confirmation !== 'DESBLOQUEAR DESIGN') {
    return { error: 'invalid-confirmation' };
  }

  try {
    const cfg = getOpenDesignConfig(projectId);
    if (!cfg?.runDir) return { error: 'runDir not configured for project' };

    const runDir = cfg.runDir;
    const snapshotDir = path.join(runDir, 'open-design', 'snapshots', 'latest');
    const revisionsDir = path.join(runDir, 'open-design', 'snapshots', 'revisions');

    // ------------------------------------------------------------------
    // Step 2: generate new designRevisionId
    // ------------------------------------------------------------------
    const designRevisionId = `rev-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const revisionDir = path.join(revisionsDir, designRevisionId);
    fs.mkdirSync(revisionDir, { recursive: true });

    logger.info({ projectId, designRevisionId }, 'Escape hatch: archiving current lock state');

    // ------------------------------------------------------------------
    // Step 3: archive latest/ -> revisions/<revisionId>/
    // Copy (not delete) the entire latest snapshot directory
    // ------------------------------------------------------------------
    if (fs.existsSync(snapshotDir)) {
      copyDirRecursive(snapshotDir, revisionDir);
    }

    // ------------------------------------------------------------------
    // Step 4: archive pipeline messages and metrics from phase 5+ into
    // a JSON file in the revision directory
    // ------------------------------------------------------------------
    const db = getDb();

    const messages = db.prepare(`
      SELECT id, phase_number, role, content, tool_calls, sprint_index, round_index, agent_id, created_at
      FROM pipeline_messages
      WHERE project_id = ? AND phase_number >= 5
      ORDER BY phase_number ASC, created_at ASC
    `).all(projectId) as Array<Record<string, unknown>>;

    const metrics = db.prepare(`
      SELECT *
      FROM pipeline_phase_metrics
      WHERE project_id = ? AND phase_number >= 5
      ORDER BY phase_number ASC
    `).all(projectId) as Array<Record<string, unknown>>;

    const archivedStatePath = path.join(revisionDir, 'archived-state.json');
    fs.writeFileSync(
      archivedStatePath,
      JSON.stringify(
        {
          designRevisionId,
          archivedAt: new Date().toISOString(),
          projectId,
          messages,
          metrics,
        },
        null,
        2,
      ),
      'utf-8',
    );

    // ------------------------------------------------------------------
    // Step 5: clear active phase 5+ messages and metrics from DB
    // (archive already done above; now clean the active state)
    // ------------------------------------------------------------------
    db.prepare(`
      DELETE FROM pipeline_messages WHERE project_id = ? AND phase_number >= 5
    `).run(projectId);

    db.prepare(`
      DELETE FROM pipeline_phase_metrics WHERE project_id = ? AND phase_number >= 5
    `).run(projectId);

    // ------------------------------------------------------------------
    // Step 6: clear latest/ snapshot (keep revisions intact)
    // Remove artifact, contract, brief, report and manifest from latest/
    // so a fresh snapshot can be taken when user re-enters Studio.
    // The revision copy is already safe.
    // ------------------------------------------------------------------
    try {
      if (fs.existsSync(snapshotDir)) {
        const artifactDir = path.join(snapshotDir, 'artifact');
        if (fs.existsSync(artifactDir)) {
          fs.rmSync(artifactDir, { recursive: true, force: true });
        }
        for (const file of [
          'design-contract.json',
          'design-brief.md',
          'design-lock-report.md',
          'manifest.json',
        ]) {
          const fp = path.join(snapshotDir, file);
          if (fs.existsSync(fp)) fs.unlinkSync(fp);
        }
      }
    } catch (err) {
      logger.warn({ err, projectId }, 'Escape hatch: could not fully clear latest/ (non-fatal)');
    }

    // ------------------------------------------------------------------
    // Step 7: update config — locked=false, new designRevisionId, reset to phase 5
    // ------------------------------------------------------------------
    setOpenDesignConfig(projectId, {
      locked: false,
      lockedAt: undefined,
      designRevisionId,
      snapshotDir: undefined,
      contractPath: undefined,
      artifactHtmlPath: undefined,
      manifestPath: undefined,
    });

    // Update DB directly for currentPhase=4 and status=running
    db.prepare(`
      UPDATE harness_projects
      SET status = 'running', pipeline_current_phase = 5, updated_at = datetime('now')
      WHERE id = ?
    `).run(projectId);

    // Persist a metrics row indicating the escape hatch was used
    savePipelinePhaseMetrics({
      projectId,
      phaseNumber: 6,
      phaseName: 'Design Lock',
      status: 'interrupted',
      completedAt: new Date().toISOString(),
      metadata: { escapedHatch: true, designRevisionId },
    });

    // ------------------------------------------------------------------
    // Step 8: emit phase-changed so UI knows to go back to studio
    // ------------------------------------------------------------------
    emitIPC('pipeline:project-updated', {
      projectId,
      patch: { status: 'running', currentPhase: 5 },
    });

    emitIPC('pipeline:phase-changed', {
      projectId,
      phase: 5,
      phaseName: 'Open Design Studio',
      status: 'running',
      awaitingUser: true,
      metadata: {
        designRevisionRestarted: true,
        designRevisionId,
        archivePath: revisionDir,
      },
    });

    logger.info(
      { projectId, designRevisionId, revisionDir },
      'Escape hatch: destructive unlock complete',
    );

    return { ok: true, designRevisionId, archivePath: revisionDir };
  } catch (err) {
    logger.error({ err, projectId }, 'destructiveUnlock threw unexpected error');
    return { error: (err as Error).message };
  }
}

// ---------------------------------------------------------------------------
// Helper: recursive directory copy
// ---------------------------------------------------------------------------

function copyDirRecursive(src: string, dest: string): void {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });

  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}
