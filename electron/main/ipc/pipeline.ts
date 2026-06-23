import { ipcMain, shell } from 'electron';
import fs from 'fs';
import path from 'path';
import { createLogger } from '../logger';
import type { IpcContext } from './context';
import {
  acquireProjectLock,
  ensureProjectLock,
  releaseProjectLock,
} from '../pipeline-shared/lock';
import { withPipelineEngine } from '../pipeline-shared/ipc-helpers';
import { pipelineEventBus } from '../pipeline-event-bus';
import { mapPipelineProject } from '../pipeline-shared/project-mapper';
import {
  getHarnessProject,
  listHarnessProjects,
  getSecurityAgentStatuses,
  getAuditAgentsState,
  deleteHarnessProject,
  getHarnessSprints,
  getHarnessSprintAggregateMetrics,
  getHarnessSprintByIndex,
  getPipelinePhaseMessages,
  listPipelineMessagesForSprint,
  getPipelineMetrics,
  getSecuritySummaryJson,
} from '../db';
import { createPipelineProject } from '../pipeline-create';
import { conversationPhasesOf } from '../../../src/types/pipeline';
import {
  generatePipelineReport,
  exportReport as exportPipelineReport,
} from '../pipeline-report';
import {
  findConsolidatedSecurityReport,
  findHarnessSprintsReadPath,
  findPipelineDocReadPath,
  getPipelineDocsContext,
  resolveOpenDesignPromptPath,
} from '../pipeline-paths';
import { getArchitectureReviewContext } from '../architecture-review-paths';
import { getPipelineDriveCoordinator } from '../pipeline-drive-coordinator';
import { emitIPC } from '../pipeline-shared/ipc-emitter';

const logger = createLogger('ipc');

// ---------------------------------------------------------------------------
// Security pipeline phase artifact readers
// ---------------------------------------------------------------------------

type SecurityArtifact =
  | { type: 'markdown'; content: string }
  | { type: 'sprints'; sprints: ReturnType<typeof getHarnessSprints> };

/**
 * Security pipeline artifact resolver.
 * Returns null when the phase is not handled by the security branch
 * (caller falls back to empty content).
 *
 * Handled phases:
 *   1 Repo Profiler   -> manifest.json formatted as markdown
 *   2 Security Audit  -> latest Security-{scanId}.md consolidated report
 *   3 Deduplicador    -> latest Security-{scanId}.md (deduplicator overwrites it)
 *   6 SPEC Generator  -> project.specPath (SPECsecurity-*.md)
 *   8 Planner         -> harness_sprints list (same shape as dev phase 11)
 */
function readSecurityPhaseArtifact(
  project: {
    projectPath: string;
    specPath?: string;
    id: string;
    pipelineDocsId?: string | null;
  },
  phase: number,
): SecurityArtifact | null {
  const projectPath = project.projectPath;
  if (!projectPath) return { type: 'markdown' as const, content: '' };

  if (phase === 1) {
    const manifestPath = path.join(projectPath, '.lionclaw', 'manifest.json');
    return {
      type: 'markdown' as const,
      content: renderManifestAsMarkdown(manifestPath),
    };
  }

  if (phase === 2 || phase === 3) {
    const reportPath = findConsolidatedSecurityReport(
      projectPath,
      project.pipelineDocsId ?? null,
    );
    if (!reportPath) return { type: 'markdown' as const, content: '' };
    try {
      return {
        type: 'markdown' as const,
        content: fs.readFileSync(reportPath, 'utf-8'),
      };
    } catch {
      return { type: 'markdown' as const, content: '' };
    }
  }

  if (phase === 6) {
    const specPath = findPipelineDocReadPath(
      projectPath,
      project.pipelineDocsId ?? null,
      'SPEC.md',
      'SPEC.md',
      project.specPath,
    );
    if (!specPath) return { type: 'markdown' as const, content: '' };
    try {
      return {
        type: 'markdown' as const,
        content: fs.readFileSync(specPath, 'utf-8'),
      };
    } catch {
      return { type: 'markdown' as const, content: '' };
    }
  }

  if (phase === 8) {
    return { type: 'sprints' as const, sprints: getHarnessSprints(project.id) };
  }

  return null;
}

/** Render the repo profiler manifest as a human-readable markdown summary. */
function renderManifestAsMarkdown(manifestPath: string): string {
  let raw: string;
  try {
    raw = fs.readFileSync(manifestPath, 'utf-8');
  } catch {
    return '';
  }

  let manifest: {
    language?: string;
    framework?: string;
    scannedAt?: string;
    totalFiles?: number;
    classifiedFiles?: number;
    ignoredDirs?: string[];
    filesByRole?: Record<string, string[]>;
    previousScan?: string | null;
  };
  try {
    manifest = JSON.parse(raw);
  } catch {
    return '';
  }

  const lines: string[] = [];
  lines.push('# Repo Profiler');
  lines.push('');

  const language = manifest.language ?? 'desconhecida';
  const framework =
    manifest.framework &&
    manifest.framework !== 'unknown' &&
    manifest.framework !== manifest.language
      ? ` + ${manifest.framework}`
      : '';
  lines.push(`**Stack detectada:** ${language}${framework}`);

  if (manifest.scannedAt) {
    lines.push(`**Escaneado em:** ${manifest.scannedAt}`);
  }
  lines.push('');

  lines.push('## Totais');
  lines.push(`- Arquivos encontrados: **${manifest.totalFiles ?? 0}**`);
  lines.push(`- Arquivos classificados: **${manifest.classifiedFiles ?? 0}**`);
  lines.push('');

  const filesByRole = manifest.filesByRole ?? {};
  const roleEntries = Object.entries(filesByRole)
    .map(([role, files]) => ({
      role,
      count: Array.isArray(files) ? files.length : 0,
    }))
    .filter((e) => e.count > 0)
    .sort((a, b) => b.count - a.count);

  if (roleEntries.length > 0) {
    lines.push('## Classificacao por role');
    lines.push('');
    lines.push('| Role | Arquivos |');
    lines.push('| --- | ---: |');
    for (const { role, count } of roleEntries) {
      lines.push(`| ${role} | ${count} |`);
    }
    lines.push('');
  }

  if (Array.isArray(manifest.ignoredDirs) && manifest.ignoredDirs.length > 0) {
    lines.push(`**Diretorios ignorados:** ${manifest.ignoredDirs.join(', ')}`);
    lines.push('');
  }

  if (manifest.previousScan) {
    lines.push(
      `**Scan anterior:** \`${path.basename(manifest.previousScan)}\``,
    );
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * registerPipelineHandlers - cobre pipeline:* (35 canais: Pipeline 28 +
 * Reset/Sprint History 7). Movimento puro (INV-1): corpos verbatim do monolito,
 * so re-root de imports (+1 nivel) e a closure getPipelineEngine trocada para
 * ctx.getPipelineEngine. Nenhuma outra alteracao de logica. Engine e locks
 * intocados (INV-2/AC-6): handlers continuam delegando via
 * withPipelineEngine(getPipelineEngine, ...) / getPipelineEngine() e a ordem de
 * efeitos (acquire/ensure/releaseProjectLock intercalada com engine) e
 * preservada bit-a-bit. Helpers readSecurityPhaseArtifact /
 * renderManifestAsMarkdown / type SecurityArtifact movidos junto (single-domain,
 * spec 8.3). Excecao documentada de tamanho (AC-10 / RK-10): ~950 linhas, nao
 * subdividir.
 */
export function registerPipelineHandlers(ctx: IpcContext): void {
  const { getPipelineEngine } = ctx;

  // ---- Pipeline ----

  ipcMain.handle(
    'pipeline:start',
    async (_event, projectId: string, startPhase: number) => {
      const engine = getPipelineEngine();
      if (!engine) return { error: 'PipelineEngine nao inicializado' };
      // S4.1: lock estrito per-projeto. Falha imediata se ja existe pipeline rodando
      // neste projeto (R7/D4 da SPEC). Cross-project continua livre.
      const lockResult = acquireProjectLock(projectId, 'pipeline-engine');
      if (!lockResult.ok) {
        logger.warn(
          { projectId, runningSince: lockResult.runningPipeline.acquiredAt },
          'pipeline:start blocked — pipeline ja rodando neste projeto',
        );
        return { error: 'Pipeline ja rodando neste projeto' };
      }
      try {
        const result = await engine.startPipeline(projectId, startPhase);
        // startPipeline pode retornar {error} sem lançar quando ja existe pipeline
        // rodando ou pre-condicao falha. Liberar lock e propagar.
        if (result && typeof result === 'object' && 'error' in result) {
          releaseProjectLock(projectId);
          logger.warn(
            { projectId, error: result.error },
            'pipeline:start returned error',
          );
          return { error: result.error };
        }
        return { ok: true as const };
      } catch (err) {
        // Liberar o lock que acabamos de adquirir — startPipeline falhou antes de
        // criar pipeline vivo, ninguem mais sabe que o lock existe.
        releaseProjectLock(projectId);
        logger.error({ err, projectId }, 'pipeline:start failed');
        return { error: (err as Error).message };
      }
    },
  );

  ipcMain.handle('pipeline:advance', async (_event, projectId: string) => {
    // S4.1: ensureProjectLock e idempotente — readquire o lock pos-restart caso
    // o user clique Advance depois de recoverInterruptedPipelines.
    const engine = getPipelineEngine();
    if (!engine) return { error: 'PipelineEngine nao inicializado' };
    ensureProjectLock(projectId, 'pipeline-engine');
    return withPipelineEngine(getPipelineEngine, async (e) => {
      await e.advancePhase(projectId);
      return { ok: true as const };
    });
  });

  ipcMain.handle('pipeline:abort', (_event, projectId: string) => {
    return withPipelineEngine(getPipelineEngine, (e) => {
      e.abortPipeline(projectId);
      return { ok: true as const };
    });
  });

  ipcMain.handle('pipeline:pause', (_event, projectId: string) => {
    return withPipelineEngine(getPipelineEngine, (e) => {
      e.pausePipeline(projectId);
      return { ok: true as const };
    });
  });

  ipcMain.handle('pipeline:resume', async (_event, projectId: string) => {
    const engine = getPipelineEngine();
    if (!engine) return { error: 'PipelineEngine nao inicializado' };
    // S4.1: idempotente — readquire lock pos-restart se necessario.
    ensureProjectLock(projectId, 'pipeline-engine');
    return withPipelineEngine(getPipelineEngine, async (e) => {
      await e.resumePipeline(projectId);
      return { ok: true as const };
    });
  });

  ipcMain.handle(
    'pipeline:send',
    async (
      _event,
      projectId: string,
      message: string,
      attachments?: Array<{
        id: string;
        type: string;
        filename: string;
        mimeType: string;
        data: string;
        size: number;
      }>,
    ) => {
      // S4.1: ensureProjectLock idempotente — garante lock readquirido pos-restart.
      ensureProjectLock(projectId, 'pipeline-engine');
      // Human-interject: avisa o coordenador do drive ANTES do turno da fase
      // rodar (o sendMessage pode streamar por minutos). Sem drive ativo o
      // coordenador ignora o evento.
      pipelineEventBus.emit('pipeline:human-message', { projectId, content: message });
      return withPipelineEngine(getPipelineEngine, async (e) => {
        await e.sendMessage(projectId, message, attachments);
        return { ok: true as const };
      });
    },
  );

  ipcMain.handle(
    'pipeline:resume-after-auth',
    async (_event, projectId: string) => {
      const engine = getPipelineEngine();
      if (!engine)
        return { ok: false, message: 'PipelineEngine nao inicializado' };
      // S4.1: idempotente — readquire lock pos-restart se necessario.
      ensureProjectLock(projectId, 'pipeline-engine');
      try {
        return await engine.resumeAfterAuth(projectId);
      } catch (err) {
        logger.error({ err, projectId }, 'pipeline:resume-after-auth failed');
        return { ok: false, message: (err as Error).message };
      }
    },
  );

  // Sprint 5 (SPEC v3 §4.4 / INV-21): kept as a back-compat passthrough (R2 — no
  // channel removed). The store no longer calls it (it derives conversation
  // phases locally from conversationPhasesOf). Each key is now derived from the
  // single canonical source instead of the deleted engine aliases. `feature`
  // gains its own explicit entry (conversationPhasesOf('feature') equals dev via
  // the feature-9 override, R-1) so the shape is no longer implicitly dev.
  ipcMain.handle('pipeline:get-conversation-phases', () => {
    return {
      security: Array.from(conversationPhasesOf('security')),
      dev: Array.from(conversationPhasesOf('development')),
      feature: Array.from(conversationPhasesOf('feature')),
      architecture: Array.from(conversationPhasesOf('architecture-review')),
      developmentV2: Array.from(conversationPhasesOf('development-v2')),
    };
  });

  ipcMain.handle(
    'pipeline:approve',
    async (_event, projectId: string, metadata?: Record<string, unknown>) => {
      ensureProjectLock(projectId, 'pipeline-engine');
      return withPipelineEngine(getPipelineEngine, async (e) => {
        await e.approvePhase(projectId, metadata);
        return { ok: true as const };
      });
    },
  );

  ipcMain.handle('pipeline:metrics', (_event, projectId: string) => {
    try {
      return getPipelineMetrics(projectId);
    } catch (err) {
      logger.error({ err, projectId }, 'pipeline:metrics failed');
      return { error: (err as Error).message };
    }
  });

  ipcMain.handle('pipeline:report', (_event, projectId: string) => {
    try {
      return { report: generatePipelineReport(projectId) };
    } catch (err) {
      logger.error({ err, projectId }, 'pipeline:report failed');
      return { error: (err as Error).message };
    }
  });

  ipcMain.handle(
    'pipeline:export-report',
    (_event, projectId: string, format: 'md') => {
      try {
        const reportPath = exportPipelineReport(projectId, format);
        return { ok: true as const, reportPath };
      } catch (err) {
        logger.error({ err, projectId }, 'pipeline:export-report failed');
        return { error: (err as Error).message };
      }
    },
  );

  ipcMain.handle(
    'pipeline:open-project-file',
    async (_event, args: { projectId: string; relativePath: string }) => {
      try {
        if (!args?.projectId || typeof args.relativePath !== 'string') {
          return { error: 'projectId e relativePath obrigatorios' };
        }
        const project = getHarnessProject(args.projectId);
        if (!project) return { error: 'Projeto nao encontrado' };
        const projectRoot = path.resolve(project.projectPath);
        const resolved = path.resolve(projectRoot, args.relativePath);
        if (
          resolved !== projectRoot &&
          !resolved.startsWith(projectRoot + path.sep)
        ) {
          return { error: 'Path fora do diretorio do projeto' };
        }
        if (!fs.existsSync(resolved)) {
          return { error: 'Arquivo nao encontrado' };
        }
        shell.showItemInFolder(resolved);
        return { ok: true as const };
      } catch (err) {
        logger.error({ err, args }, 'pipeline:open-project-file failed');
        return { error: (err as Error).message };
      }
    },
  );

  ipcMain.handle(
    'pipeline:open-smoke-test',
    async (_event, projectId: string) => {
      try {
        const project = getHarnessProject(projectId);
        if (!project) return { error: 'Projeto nao encontrado' };
        const docsCtx = getPipelineDocsContext(
          project.projectPath,
          project.pipelineDocsId ?? null,
        );
        const reportPath = docsCtx
          ? docsCtx.resolveDocPath('smoke-test.md')
          : path.join(project.projectPath, 'smoke-test.md');
        const resolved = path.resolve(reportPath);
        if (!fs.existsSync(resolved)) {
          return { error: 'Smoke test report nao existe ainda' };
        }
        const projectRoot = path.resolve(project.projectPath);
        if (
          resolved !== projectRoot &&
          !resolved.startsWith(projectRoot + path.sep)
        ) {
          return { error: 'Path fora do diretorio do projeto' };
        }
        shell.showItemInFolder(resolved);
        return { ok: true as const };
      } catch (err) {
        logger.error({ err, projectId }, 'pipeline:open-smoke-test failed');
        return { error: (err as Error).message };
      }
    },
  );

  ipcMain.handle(
    'pipeline:get-smoke-test-path',
    async (_event, projectId: string) => {
      try {
        const project = getHarnessProject(projectId);
        if (!project) return { exists: false as const };
        const docsCtx = getPipelineDocsContext(
          project.projectPath,
          project.pipelineDocsId ?? null,
        );
        const reportPath = docsCtx
          ? docsCtx.resolveDocPath('smoke-test.md')
          : path.join(project.projectPath, 'smoke-test.md');
        const resolved = path.resolve(reportPath);
        return { exists: fs.existsSync(resolved), path: resolved };
      } catch (err) {
        logger.warn({ err, projectId }, 'pipeline:get-smoke-test-path failed');
        return { exists: false as const };
      }
    },
  );

  ipcMain.handle(
    'pipeline:decided',
    async (_event, projectId: string, blockId: string) => {
      ensureProjectLock(projectId, 'pipeline-engine');
      return withPipelineEngine(getPipelineEngine, async (e) => {
        await e.approvePhase(projectId, { blockId });
        return { ok: true as const };
      });
    },
  );

  ipcMain.handle('pipeline:conclude', async (_event, projectId: string) => {
    ensureProjectLock(projectId, 'pipeline-engine');
    return withPipelineEngine(getPipelineEngine, async (e) => {
      await e.approvePhase(projectId);
      return { ok: true as const };
    });
  });

  ipcMain.handle(
    'pipeline:confirm-development',
    async (_event, projectId: string) => {
      ensureProjectLock(projectId, 'pipeline-engine');
      return withPipelineEngine(getPipelineEngine, async (e) => {
        await e.confirmStartDevelopment(projectId);
        return { ok: true as const };
      });
    },
  );

  ipcMain.handle('pipeline:retry', async (_event, projectId: string) => {
    const engine = getPipelineEngine();
    if (!engine) return { error: 'PipelineEngine nao inicializado' };
    // S4.1: idempotente — retry pos-restart precisa readquirir lock liberado por
    // recoverInterruptedPipelines. Pre-restart o lock pode ja estar em poder do
    // mesmo projeto e ensureProjectLock vira no-op.
    ensureProjectLock(projectId, 'pipeline-engine');
    try {
      const project = getHarnessProject(projectId);
      if (!project) return { error: 'Project not found' };
      const phase =
        project.pipelineCurrentPhase ?? project.pipelineStartPhase ?? 1;
      await engine.startPipeline(projectId, phase);
      return { ok: true as const };
    } catch (err) {
      logger.error({ err, projectId }, 'pipeline:retry failed');
      return { error: (err as Error).message };
    }
  });

  ipcMain.handle('pipeline:list-projects', () => {
    try {
      const projects = listHarnessProjects();
      return projects.map((p) => {
        const secSummary =
          p.pipelineType === 'security' ? getSecuritySummaryJson(p.id) : null;
        return {
          // S7.6: campos comuns extraidos via mapPipelineProject.
          ...mapPipelineProject(p),
          metadata: {
            startPhase: p.pipelineStartPhase ?? 1,
            totalSprints: p.totalSprints > 0 ? p.totalSprints : null,
            totalFeatures: p.totalFeatures > 0 ? p.totalFeatures : null,
            currentSprintIndex: p.pipelineSprintIndex ?? null,
            totalSprintsCount: p.totalSprints > 0 ? p.totalSprints : null,
            ...(secSummary !== null ? { securitySummary: secSummary } : {}),
          },
        };
      });
    } catch (err) {
      logger.error({ err }, 'pipeline:list-projects failed');
      return [];
    }
  });

  ipcMain.handle(
    'pipeline:create-project',
    async (
      _event,
      data: {
        name: string;
        description: string;
        projectPath: string;
        startPhase: number;
        specPath?: string;
        prdPath?: string;
        pipelineType?:
          | 'development'
          | 'development-v2'
          | 'security'
          | 'feature'
          | 'architecture-review';
      },
    ) => {
      try {
        const project = createPipelineProject({
          name: data.name,
          description: data.description,
          projectPath: data.projectPath,
          startPhase: data.startPhase,
          specPath: data.specPath,
          prdPath: data.prdPath,
          pipelineType: data.pipelineType,
        });
        return { id: project.id };
      } catch (err) {
        logger.error({ err, data }, 'pipeline:create-project failed');
        return { error: (err as Error).message };
      }
    },
  );

  ipcMain.handle(
    'pipeline:delete-project',
    async (_event, projectId: string) => {
      try {
        // C-09: para o drive (cancela tick/greeting-gates, libera lock, emite
        // 'stopped') ANTES de apagar o projeto. Idempotente: retorna cedo se nao
        // houver drive ativo. Em seguida emite a remocao da entrada do drive-store
        // (drive:null) para que a barra "Pipelines ativos" nao fique com relogio
        // fantasma do projeto deletado.
        getPipelineDriveCoordinator()?.stopDrive(projectId, 'project-deleted');
        deleteHarnessProject(projectId);
        emitIPC('drive:state-changed', { projectId, drive: null });
        return { ok: true as const };
      } catch (err) {
        logger.error({ err, projectId }, 'pipeline:delete-project failed');
        return { error: (err as Error).message };
      }
    },
  );

  ipcMain.handle('pipeline:get-project', (_event, projectId: string) => {
    try {
      const p = getHarnessProject(projectId);
      if (!p) return { error: 'Project not found' };
      const sprints = getHarnessSprints(projectId);
      // S7.6: campos comuns extraidos via mapPipelineProject. currentPhase
      // sai de la pra reusar na deriva do awaitingUser abaixo.
      const base = mapPipelineProject(p);

      // Conversation phases await user input when the project is reopened.
      // This is the rehydration counterpart of the pipeline:phase-changed event:
      // without it, after a main-process restart the frontend keeps awaitingUser=false
      // and the "Aprovar" button stays hidden even though the phase is
      // effectively waiting on the user. See BUG-19.
      // Sprint 5 (SPEC v3 §4.4): the per-type if-chain (which fell back to dev
      // for feature and would have hidden "Aprovar" on dev-v2-only phases) is
      // replaced by the single canonical conversationPhasesOf(type). This is
      // byte-identical to the old chain: the deleted aliases WERE
      // conversationPhasesOf(type), and feature already fell through to dev's set
      // (== conversationPhasesOf('feature') via the feature-9 override, R-1).
      const conversationSet = conversationPhasesOf(p.pipelineType);

      const awaitingUser =
        base.currentPhase !== null &&
        conversationSet.has(base.currentPhase) &&
        p.status !== 'done' &&
        p.status !== 'failed';

      const secSummary =
        p.pipelineType === 'security'
          ? getSecuritySummaryJson(projectId)
          : null;

      return {
        ...base,
        awaitingUser,
        ...(secSummary !== null
          ? { metadata: { securitySummary: secSummary } }
          : {}),
        sprints: sprints.map((s) => ({
          index: s.sprintIndex,
          name: s.name,
          status: s.verdict ?? s.status,
          coderAgentId: s.coderAgentId,
          evaluatorAgentId: s.evaluatorAgentId,
          sprintJsonId: s.sprintJsonId,
          sprintId: s.id,
          rounds: s.roundsUsed,
          metrics: getHarnessSprintAggregateMetrics(s.id),
        })),
      };
    } catch (err) {
      logger.error({ err, projectId }, 'pipeline:get-project failed');
      return { error: (err as Error).message };
    }
  });

  // feat-027: NEW, returns security agent statuses for Phase 2 of security pipeline
  ipcMain.handle(
    'pipeline:get-security-agent-status',
    (_event, projectId: string) => {
      try {
        return getSecurityAgentStatuses(projectId);
      } catch (err) {
        logger.error(
          { err, projectId },
          'pipeline:get-security-agent-status failed',
        );
        return [];
      }
    },
  );

  ipcMain.handle(
    'pipeline:get-audit-agents-state',
    (_event, projectId: string) => {
      try {
        if (!projectId) return { error: 'projectId obrigatorio' };
        return { agents: getAuditAgentsState(projectId) };
      } catch (err) {
        logger.error(
          { err, projectId },
          'pipeline:get-audit-agents-state failed',
        );
        return { error: (err as Error).message };
      }
    },
  );

  // Read the repo profiler manifest.json from disk for rehydration of the
  // security pipeline phase 1 view. Returns null when the project is not a
  // security pipeline or the manifest has not been written yet.
  ipcMain.handle('pipeline:read-manifest', (_event, projectId: string) => {
    try {
      const project = getHarnessProject(projectId);
      if (
        !project ||
        project.pipelineType !== 'security' ||
        !project.projectPath
      )
        return null;
      const manifestPath = path.join(
        project.projectPath,
        '.lionclaw',
        'manifest.json',
      );
      if (!fs.existsSync(manifestPath)) return null;
      const raw = fs.readFileSync(manifestPath, 'utf-8');
      return JSON.parse(raw);
    } catch (err) {
      logger.error({ err, projectId }, 'pipeline:read-manifest failed');
      return null;
    }
  });

  ipcMain.handle(
    'pipeline:get-phase-messages',
    (_event, projectId: string, phase: number) => {
      try {
        return getPipelinePhaseMessages(projectId, phase);
      } catch (err) {
        logger.error(
          { err, projectId, phase },
          'pipeline:get-phase-messages failed',
        );
        return [];
      }
    },
  );

  ipcMain.handle(
    'pipeline:read-phase-document',
    (_event, projectId: string, phase: number) => {
      try {
        const project = getHarnessProject(projectId);
        if (!project) return { error: 'Project not found' };

        // Map phase number to the appropriate file path on the project.
        let filePath: string | null = null;
        if (project.pipelineType === 'development-v2') {
          if (phase === 4 || phase === 5) {
            filePath = resolveOpenDesignPromptPath(
              project.projectPath,
              project.pipelineDocsId ?? null,
            );
          } else if (phase === 1) {
            filePath = findPipelineDocReadPath(
              project.projectPath,
              project.pipelineDocsId ?? null,
              'discovery.md',
              'discovery-notes.md',
              project.discoveryNotesPath,
            );
          } else if (phase === 2 || phase === 3) {
            filePath = findPipelineDocReadPath(
              project.projectPath,
              project.pipelineDocsId ?? null,
              'stories-requisitos.md',
              'stories-requisitos.md',
            );
          } else if (phase >= 7 && phase <= 11) {
            filePath = findPipelineDocReadPath(
              project.projectPath,
              project.pipelineDocsId ?? null,
              'PRD.md',
              'PRD.md',
              project.prdPath,
            );
          } else if (phase === 12 || phase === 13) {
            filePath = findPipelineDocReadPath(
              project.projectPath,
              project.pipelineDocsId ?? null,
              'SPEC.md',
              'SPEC.md',
              project.specPath,
            );
          } else if (phase >= 14 && phase <= 17) {
            filePath = findHarnessSprintsReadPath(project);
          }
        } else if (phase === 1) {
          filePath = findPipelineDocReadPath(
            project.projectPath,
            project.pipelineDocsId ?? null,
            'discovery.md',
            'discovery-notes.md',
            project.discoveryNotesPath,
          );
        } else if (phase === 2 || phase === 3) {
          // User stories / requisitos (generated in phase 2, reviewed in phase 3)
          filePath = findPipelineDocReadPath(
            project.projectPath,
            project.pipelineDocsId ?? null,
            'stories-requisitos.md',
            'stories-requisitos.md',
          );
        } else if (
          phase === 4 ||
          phase === 5 ||
          phase === 6 ||
          phase === 7 ||
          phase === 8
        ) {
          // PRD Completo (phase 4) and tech decision phases (5-8) all reference the PRD
          filePath = findPipelineDocReadPath(
            project.projectPath,
            project.pipelineDocsId ?? null,
            'PRD.md',
            'PRD.md',
            project.prdPath,
          );
        } else if (phase === 9 || phase === 10) {
          // SPEC (Spec Generation phase 9, Spec Enricher phase 10)
          filePath = findPipelineDocReadPath(
            project.projectPath,
            project.pipelineDocsId ?? null,
            'SPEC.md',
            'SPEC.md',
            project.specPath,
          );
        } else if (
          phase === 11 ||
          phase === 12 ||
          phase === 13 ||
          phase === 14
        ) {
          // Sprints JSON (Planner phase 11, Sprint Validator phase 12, Coder/Evaluator phases 13-14)
          filePath = findHarnessSprintsReadPath(project);
        }

        if (!filePath) {
          return { error: `Nenhum documento disponivel para a Fase ${phase}` };
        }
        if (!fs.existsSync(filePath)) {
          return { error: `Arquivo nao encontrado: ${filePath}` };
        }

        const content = fs.readFileSync(filePath, 'utf-8');
        return { path: filePath, content };
      } catch (err) {
        logger.error(
          { err, projectId, phase },
          'pipeline:read-phase-document failed',
        );
        return { error: (err as Error).message };
      }
    },
  );

  // ---- Pipeline: Reset / Sprint History / Artifact Read ----

  ipcMain.handle(
    'pipeline:reset-phase',
    async (_event, projectId: string, phase: number) => {
      const engine = getPipelineEngine();
      if (!engine) return { error: 'PipelineEngine nao inicializado' };
      // Reset eh "continuar execucao" do ponto de vista do lock — proxima fase auto
      // sera disparada em background. ensureProjectLock idempotente cobre caso
      // pos-restart onde o Map em RAM esta vazio.
      ensureProjectLock(projectId, 'pipeline-engine');
      try {
        return await engine.resetPhase(projectId, phase);
      } catch (err) {
        logger.error({ err, projectId, phase }, 'pipeline:reset-phase failed');
        return { ok: false, error: (err as Error).message };
      }
    },
  );

  ipcMain.handle(
    'pipeline:reset-sprint',
    async (_event, projectId: string, sprintIndex: number) => {
      const engine = getPipelineEngine();
      if (!engine) return { error: 'PipelineEngine nao inicializado' };
      ensureProjectLock(projectId, 'pipeline-engine');
      try {
        return await engine.resetSprint(projectId, sprintIndex);
      } catch (err) {
        logger.error(
          { err, projectId, sprintIndex },
          'pipeline:reset-sprint failed',
        );
        return { ok: false, error: (err as Error).message };
      }
    },
  );

  ipcMain.handle(
    'pipeline:get-reset-preview',
    (
      _event,
      projectId: string,
      target: { phase?: number; sprintIndex?: number },
    ) => {
      const engine = getPipelineEngine();
      if (!engine)
        return {
          filesToDelete: [],
          messagesToDelete: 0,
          metricsToDelete: 0,
          sprintsAffected: [],
        };
      try {
        return engine.getResetPreview(projectId, target);
      } catch (err) {
        logger.error(
          { err, projectId, target },
          'pipeline:get-reset-preview failed',
        );
        return {
          filesToDelete: [],
          messagesToDelete: 0,
          metricsToDelete: 0,
          sprintsAffected: [],
        };
      }
    },
  );

  ipcMain.handle(
    'pipeline:read-phase-artifact',
    (_event, projectId: string, phase: number) => {
      try {
        const project = getHarnessProject(projectId);
        if (!project) return { error: 'Project not found' };

        // --- Security pipeline: phases 1, 2, 3, 5, 7 read their own artifacts ---
        if (project.pipelineType === 'security') {
          const result = readSecurityPhaseArtifact(project, phase);
          if (result !== null) return result;
          // fall through to default empty return for unmapped security phases
          return { type: 'markdown' as const, content: '' };
        }

        // --- Architecture-review pipeline: phases 1-4 return MD + JSON pair ---
        if (project.pipelineType === 'architecture-review') {
          // Phase 8 (Planner): return sprint list from DB, same as other pipelines.
          // For dev/feature this is phase 11; for architecture-review/security it is phase 8.
          // Without this branch, the UI shows "Ainda nao ha artefato para esta fase" even
          // though the planner already wrote sprints-<runId>.json and the DB rows.
          if (phase === 8) {
            const sprints = getHarnessSprints(projectId);
            return { type: 'sprints' as const, sprints };
          }
          const ctx = getArchitectureReviewContext(project);
          if (!ctx) return { type: 'markdown' as const, content: '' };
          const stems: Record<
            number,
            { md: string; json: string } | undefined
          > = {
            1: { md: ctx.mapMdPath, json: ctx.mapJsonPath },
            2: { md: ctx.candidatesMdPath, json: ctx.candidatesJsonPath },
            3: { md: ctx.diagnosisMdPath, json: ctx.diagnosisJsonPath },
            4: { md: ctx.decisionsMdPath, json: ctx.decisionsJsonPath },
            5: { md: ctx.specPath, json: '' },
            6: { md: ctx.specPath, json: '' },
            7: { md: ctx.specPath, json: '' },
          };
          const paths = stems[phase];
          if (!paths) return { type: 'markdown' as const, content: '' };
          const safeRead = (p: string): string | null => {
            if (!p || !fs.existsSync(p)) return null;
            try {
              return fs.readFileSync(p, 'utf-8');
            } catch {
              return null;
            }
          };
          return {
            type: 'architecture' as const,
            phase,
            markdown: safeRead(paths.md),
            json: safeRead(paths.json),
          };
        }

        // --- development-v2: tem numeracao propria das fases auto/artifacts ---
        // phase 2  = User Stories  -> stories-requisitos.md
        // phase 4  = Design Plan    -> open-design-prompt.md
        // phase 7  = PRD Completo   -> PRD.md
        // phase 12 = Spec Builder   -> SPEC.md
        // phase 14 = Planner        -> sprints (DB)
        // Sem este branch o handler caia no mapping DEV (phase 9=SPEC, 11=sprints)
        // e a fase 11 do dev-v2 (Spec) mostrava sprints vazios e fase 13 (Planner)
        // nao mostrava nada.
        if (project.pipelineType === 'development-v2') {
          if (phase === 14) {
            const sprints = getHarnessSprints(projectId);
            return { type: 'sprints' as const, sprints };
          }
          let filePath: string | null = null;
          if (phase === 4 || phase === 5) {
            filePath = resolveOpenDesignPromptPath(
              project.projectPath,
              project.pipelineDocsId ?? null,
            );
          } else if (phase === 2) {
            filePath = findPipelineDocReadPath(
              project.projectPath,
              project.pipelineDocsId ?? null,
              'stories-requisitos.md',
              'stories-requisitos.md',
            );
          } else if (phase === 7) {
            filePath = findPipelineDocReadPath(
              project.projectPath,
              project.pipelineDocsId ?? null,
              'PRD.md',
              'PRD.md',
              project.prdPath,
            );
          } else if (phase === 12) {
            filePath = findPipelineDocReadPath(
              project.projectPath,
              project.pipelineDocsId ?? null,
              'SPEC.md',
              'SPEC.md',
              project.specPath,
            );
          }
          if (!filePath) return { type: 'markdown' as const, content: '' };
          let content = '';
          try {
            content = fs.readFileSync(filePath, 'utf-8');
          } catch {
            /* file missing */
          }
          return { type: 'markdown' as const, content };
        }

        // Phase 11: return sprint list from DB (DEV / FEATURE pipelines)
        if (phase === 11) {
          const sprints = getHarnessSprints(projectId);
          return { type: 'sprints' as const, sprints };
        }

        // File-based phases (DEV / FEATURE pipelines)
        let filePath: string | null = null;
        if (phase === 2) {
          filePath = findPipelineDocReadPath(
            project.projectPath,
            project.pipelineDocsId ?? null,
            'stories-requisitos.md',
            'stories-requisitos.md',
          );
        } else if (phase === 4) {
          filePath = findPipelineDocReadPath(
            project.projectPath,
            project.pipelineDocsId ?? null,
            'PRD.md',
            'PRD.md',
            project.prdPath,
          );
        } else if (phase === 9) {
          filePath = findPipelineDocReadPath(
            project.projectPath,
            project.pipelineDocsId ?? null,
            'SPEC.md',
            'SPEC.md',
            project.specPath,
          );
        }

        if (!filePath) return { type: 'markdown' as const, content: '' };

        let content = '';
        try {
          content = fs.readFileSync(filePath, 'utf-8');
        } catch {
          // File does not exist yet - return empty content
        }
        return { type: 'markdown' as const, content };
      } catch (err) {
        logger.error(
          { err, projectId, phase },
          'pipeline:read-phase-artifact failed',
        );
        return { type: 'markdown' as const, content: '' };
      }
    },
  );

  ipcMain.handle(
    'pipeline:get-sprint-history',
    (_event, projectId: string, sprintIndex: number) => {
      try {
        return listPipelineMessagesForSprint(projectId, sprintIndex);
      } catch (err) {
        logger.error(
          { err, projectId, sprintIndex },
          'pipeline:get-sprint-history failed',
        );
        return [];
      }
    },
  );

  ipcMain.handle('pipeline:list-sprints', (_event, projectId: string) => {
    try {
      return getHarnessSprints(projectId);
    } catch (err) {
      logger.error({ err, projectId }, 'pipeline:list-sprints failed');
      return [];
    }
  });

  ipcMain.handle(
    'pipeline:get-sprint-detail',
    (_event, projectId: string, sprintIndex: number) => {
      try {
        const sprint = getHarnessSprintByIndex(projectId, sprintIndex);
        if (!sprint) return { error: 'Sprint not found' };
        return { sprint };
      } catch (err) {
        logger.error({ err }, 'pipeline:get-sprint-detail error');
        return { error: String(err) };
      }
    },
  );
}
