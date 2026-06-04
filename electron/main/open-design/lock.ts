import fs from 'fs';
import path from 'path';
import { createLogger } from '../logger';
import { getHarnessProject } from '../db';
import { resolveDesignSnapshotPaths } from '../pipeline-paths';
import { getOpenDesignConfig, setOpenDesignConfig } from './config';
import { captureSnapshot } from './snapshot';
import { extractContractFromHtml } from './contract';
import { buildBrief } from './brief-builder';
import { validateLock } from './validator';
import { stop as stopSidecar } from './manager';
import { emitIPC } from '../pipeline-shared/ipc-emitter';
import { savePipelinePhaseMetrics, getDb } from '../db';
import type { LockValidationResult } from './validator';

const logger = createLogger('open-design-lock');

export interface LockResult {
  ok: true;
  snapshotDir: string;
  manifestPath: string;
  contractPath: string;
  briefPath: string;
  /** @deprecated kept for backwards compatibility with Sprint 5 callers — use `lockReportPath`. */
  reportPath: string;
  lockReportPath: string;
  artifactHtmlPath: string;
  lockedAt: string;
}

export interface LockRejected {
  ok: false;
  /** @deprecated kept for backwards compatibility with Sprint 5 callers — use `lockReportPath`. */
  reportPath: string;
  lockReportPath: string;
  report: LockValidationResult;
}

// ---------------------------------------------------------------------------
// lock — the full Design Lock gate (SPEC L821-873, L962-967)
//
// Sprint 4: called internally by PipelineEngine when fase 5 (Open Design
// Studio) is approved with `{ action: 'lock-and-continue' }`. NOT exposed
// to the renderer via window.lionclaw.openDesign.lock — the legacy IPC
// handler returns a fixed error message instructing callers to use
// `pipeline:approve` instead (SPEC L858-869).
//
// Five canonical outputs (SPEC L844-852 + L962-967), all in
// `<runDir>/open-design/snapshots/latest/`:
//   - artifact/index.html
//   - design-contract.json
//   - design-brief.md
//   - manifest.json
//   - design-lock-report.md
//
// On success: returns ok:true with the 6 paths so the engine can persist
// them into `config.openDesign` and advance to phase 7 (SPEC L832-841).
// On rejection: emits the rejection IPC and returns ok:false so the engine
// keeps the project at phase 5 / status=running (SPEC L842, L1079).
//
// Strict prohibitions (SPEC L152-153, L809-819, L854-856):
//   - No call to POST /api/projects/:id/finalize/anthropic.
//   - No consumption of DESIGN.md upstream.
// ---------------------------------------------------------------------------

export async function lock(
  projectId: string,
): Promise<LockResult | LockRejected | { error: string }> {
  try {
    logger.info({ projectId }, 'Design Lock gate started');

    const cfg = getOpenDesignConfig(projectId);
    if (!cfg?.runDir) return { error: 'runDir not configured for project' };

    // Snapshot dir agora dentro de docs/Docs<docsId>/design/ pra agentes do
    // pipeline (Codex/Claude) terem acesso direto (eles rodam com cwd = raiz
    // do projeto e `.lionclaw/` fica fora do allow list). Fallback para o
    // path legado quando `pipelineDocsId` esta ausente (cenario anomalo).
    const project = getHarnessProject(projectId);
    const designPaths = project?.projectPath
      ? resolveDesignSnapshotPaths(project.projectPath, project.pipelineDocsId ?? null)
      : null;
    const snapshotDir = designPaths?.snapshotDir
      ?? path.join(cfg.runDir, 'open-design', 'snapshots', 'latest');
    const lockReportPath = designPaths?.lockReportPath
      ?? path.join(snapshotDir, 'design-lock-report.md');
    // Legacy alias kept for callers from Sprint 5 (returned alongside `lockReportPath`).
    const reportPath = lockReportPath;

    // Idempotencia: se ja foi travado com sucesso antes (e os 5 arquivos
    // oficiais existem em disco), pular o validator e retornar OK direto.
    // Permite que o usuario clique "Travar Design e Continuar" varias vezes
    // sem efeito destrutivo, e que o engine retome de fase 5 apos restart sem
    // forcar re-validacao desnecessaria. Reset volta `locked: false` (via
    // `pipeline:reset-phase` da fase 5 — caminho oficial pra refazer o design).
    if (cfg.locked === true && cfg.lockedAt) {
      const artifactHtmlPath = cfg.artifactHtmlPath
        ?? designPaths?.artifactHtmlPath
        ?? path.join(snapshotDir, 'artifact', 'index.html');
      const contractPath = cfg.contractPath
        ?? designPaths?.contractPath
        ?? path.join(snapshotDir, 'design-contract.json');
      const briefPath = cfg.briefPath
        ?? designPaths?.briefPath
        ?? path.join(snapshotDir, 'design-brief.md');
      const manifestPath = cfg.manifestPath
        ?? designPaths?.manifestPath
        ?? path.join(snapshotDir, 'manifest.json');
      const allPresent =
        fs.existsSync(artifactHtmlPath) &&
        fs.existsSync(contractPath) &&
        fs.existsSync(briefPath) &&
        fs.existsSync(manifestPath);
      if (allPresent) {
        logger.info(
          { projectId, lockedAt: cfg.lockedAt },
          'Design Lock: already locked — returning cached result (idempotent)',
        );
        return {
          ok: true,
          snapshotDir,
          manifestPath,
          contractPath,
          briefPath,
          reportPath,
          lockReportPath,
          artifactHtmlPath,
          lockedAt: cfg.lockedAt,
        };
      }
      logger.warn(
        { projectId },
        'Design Lock: cfg.locked=true mas arquivos do snapshot sumiram — re-executando validator',
      );
    }

    // ------------------------------------------------------------------
    // Step 1: capture fresh snapshot
    // ------------------------------------------------------------------
    logger.info({ projectId }, 'Design Lock: capturing snapshot');
    const snapResult = await captureSnapshot(projectId);
    if ('error' in snapResult) {
      logger.error({ projectId, error: snapResult.error }, 'Design Lock: snapshot failed');
      return { error: `snapshot failed: ${snapResult.error}` };
    }

    // ------------------------------------------------------------------
    // Step 2: ensure design-contract.json exists in snapshot dir
    // ------------------------------------------------------------------
    const contractPath = designPaths?.contractPath ?? path.join(snapshotDir, 'design-contract.json');
    if (!fs.existsSync(contractPath)) {
      const htmlPath = designPaths?.artifactHtmlPath ?? path.join(snapshotDir, 'artifact', 'index.html');
      if (fs.existsSync(htmlPath)) {
        const contract = await extractContractFromHtml(htmlPath);
        if (contract) {
          fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf-8');
        }
      }
    }

    // ------------------------------------------------------------------
    // Step 3: ensure design-brief.md exists
    // ------------------------------------------------------------------
    const briefPath = designPaths?.briefPath ?? path.join(snapshotDir, 'design-brief.md');
    if (!fs.existsSync(briefPath) && fs.existsSync(contractPath)) {
      try {
        const rawContract = JSON.parse(fs.readFileSync(contractPath, 'utf-8')) as Parameters<typeof buildBrief>[0];
        const brief = buildBrief(rawContract);
        fs.writeFileSync(briefPath, brief, 'utf-8');
      } catch (err) {
        logger.warn({ err, projectId }, 'Design Lock: could not build brief');
      }
    }

    // ------------------------------------------------------------------
    // Step 4: run validator
    // ------------------------------------------------------------------
    logger.info({ projectId }, 'Design Lock: running validator');
    const validation = await validateLock(projectId);

    if (!validation.ok) {
      logger.warn(
        { projectId, problemCount: validation.problems.length },
        'Design Lock REJECTED',
      );

      // Persist a failed metrics row for phase 6 (SPEC L866)
      savePipelinePhaseMetrics({
        projectId,
        phaseNumber: 6,
        phaseName: 'Design Lock',
        status: 'failed',
        completedAt: new Date().toISOString(),
      });

      // Keep status = 'running', currentPhase = 5 (SPEC L827-870)
      // Update DB directly — avoid importing from pipeline-engine (circular)
      const db = getDb();
      db.prepare(`
        UPDATE harness_projects
        SET status = 'running', pipeline_current_phase = 5, updated_at = datetime('now')
        WHERE id = ?
      `).run(projectId);

      // Emit rejection payload (SPEC L841-852)
      emitIPC('pipeline:project-updated', {
        projectId,
        patch: { status: 'running', currentPhase: 5 },
      });

      // Inclui `problems[]` no metadata pra UI mostrar o motivo da rejeicao
      // sem precisar ler o disco. Limitado a 5 itens pra nao inflar evento IPC.
      const problemsCompact = validation.problems.slice(0, 5).map((p) => ({
        rule: p.rule,
        item: p.item,
        hint: p.hint,
      }));

      emitIPC('pipeline:phase-changed', {
        projectId,
        phase: 5,
        phaseName: 'Open Design Studio',
        status: 'running',
        awaitingUser: true,
        metadata: {
          openDesignLockRejected: true,
          rejectedLockPhase: 6,
          reportPath,
          lockReportPath,
          problems: problemsCompact,
          problemCount: validation.problems.length,
        },
      });

      // Persist lockReportPath even on rejection so the UI can surface the
      // report (SPEC L842, L1079). `locked` stays false; PipelineEngine keeps
      // the project at phase 5.
      try {
        setOpenDesignConfig(projectId, {
          locked: false,
          snapshotDir,
          lockReportPath,
        });
      } catch (err) {
        logger.warn({ err, projectId }, 'lock: failed to persist lockReportPath on rejection (non-fatal)');
      }

      return { ok: false, reportPath, lockReportPath, report: validation };
    }

    // ------------------------------------------------------------------
    // Step 5: lock approved — patch manifest
    // ------------------------------------------------------------------
    const lockedAt = new Date().toISOString();
    const manifestPath = designPaths?.manifestPath ?? path.join(snapshotDir, 'manifest.json');

    let existingManifest: Record<string, unknown> = {};
    if (fs.existsSync(manifestPath)) {
      try {
        existingManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>;
      } catch {
        // overwrite
      }
    }

    // Merge — never overwrite existing hashes (SPEC manifest-merge rule)
    const existingHashes = (existingManifest.hashes as Record<string, string> | undefined) ?? {};
    const newManifest: Record<string, unknown> = {
      ...existingManifest,
      version: 1,
      locked: true,
      lockedAt,
      hashes: existingHashes,
    };

    fs.writeFileSync(manifestPath, JSON.stringify(newManifest, null, 2), 'utf-8');

    // ------------------------------------------------------------------
    // Step 6: persist locked=true + all 5 official output paths (SPEC L832-841).
    // openDesignProjectId / conversationId are already in config from bootstrap.
    // briefPath is persisted explicitly here (captureSnapshot does NOT write it
    // to config — only artifactHtmlPath/manifestPath/contractPath/snapshotDir).
    // ------------------------------------------------------------------
    const briefPathFinal = designPaths?.briefPath ?? path.join(snapshotDir, 'design-brief.md');
    const contractPathFinal = designPaths?.contractPath ?? path.join(snapshotDir, 'design-contract.json');
    const artifactHtmlPathFinal = designPaths?.artifactHtmlPath ?? path.join(snapshotDir, 'artifact', 'index.html');

    setOpenDesignConfig(projectId, {
      locked: true,
      lockedAt,
      snapshotDir,
      manifestPath,
      contractPath: contractPathFinal,
      artifactHtmlPath: artifactHtmlPathFinal,
      briefPath: briefPathFinal,
      lockReportPath,
    });

    // ------------------------------------------------------------------
    // Step 7: stop sidecar (frees resources, snapshot already saved)
    // ------------------------------------------------------------------
    try {
      await stopSidecar(projectId);
    } catch (err) {
      logger.warn({ err, projectId }, 'Design Lock: could not stop sidecar (non-fatal)');
    }

    logger.info({ projectId, lockedAt }, 'Design Lock approved — manifest patched, sidecar stopped');

    return {
      ok: true,
      snapshotDir,
      manifestPath,
      contractPath: contractPathFinal,
      briefPath: briefPathFinal,
      reportPath,
      lockReportPath,
      artifactHtmlPath: artifactHtmlPathFinal,
      lockedAt,
    };
  } catch (err) {
    logger.error({ err, projectId }, 'lock() threw unexpected error');
    return { error: (err as Error).message };
  }
}
