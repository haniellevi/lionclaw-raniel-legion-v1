import fs from 'fs';
import path from 'path';
import { createLogger } from '../logger';
import { getOpenDesignConfig, setOpenDesignConfig } from './config';
import { clearSessionConfig } from './session-config';
import { resolveOpenDesignGlobalDataDir } from './paths';
import { resolveDesignSnapshotPaths } from '../pipeline-paths';
import { getHarnessProject } from '../db';
import { stop as stopOpenDesignDaemon } from './manager';

const logger = createLogger('open-design-full-wipe');

/**
 * Apaga COMPLETAMENTE o design do Open Design de UM projeto (irreversivel) e
 * re-arma a recriacao do PRIMEIRO design a partir do briefing da fase anterior.
 *
 * O que apaga (escopo ESTRITO deste projeto):
 *  - o projeto do sidecar em `<dataDir>/projects/<openDesignProjectId>/`
 *    (onde mora o design real). NUNCA o diretorio global `.od` — que guarda
 *    OAuth/providers/sqlite/outros projetos.
 *  - os 5 arquivos do snapshot do lock em `<docs>/design/` (artifact.html,
 *    design-contract.json, design-brief.md, manifest.json, design-lock-report.md).
 *  - os ponteiros de config: locked, snapshot*, openDesignProjectId,
 *    conversationId, initialPromptHash (via clearSessionConfig).
 *
 * O que PRESERVA: `open-design-prompt.md` (output da fase 4). Com os ponteiros
 * zerados, o `bootstrap.doEnsureSession` recria projeto + conversa e reinjeta
 * esse prompt (hashChanged), gerando o primeiro design do zero ao reabrir.
 *
 * Para o daemon ANTES de apagar o diretorio do sidecar (sqlite aberto). O
 * proximo bootstrap.doEnsureSession faz `manager.start` idempotente.
 *
 * Fonte unica usada pelo reset da fase Open Design (e pela limpeza pos-unlock).
 */
export async function wipeOpenDesign(projectId: string): Promise<{ ok: true } | { error: string }> {
  try {
    const cfg = getOpenDesignConfig(projectId);
    const project = getHarnessProject(projectId);

    // 1. Parar o daemon ANTES de apagar (evita rm embaixo de sqlite vivo).
    try {
      await stopOpenDesignDaemon(projectId);
    } catch (err) {
      logger.warn({ err, projectId }, 'wipeOpenDesign: stop do daemon falhou (continuando)');
    }

    // 2. Apagar o projeto do sidecar — ESTRITAMENTE projects/<openDesignProjectId>.
    const odProjectId = cfg?.openDesignProjectId;
    if (odProjectId) {
      const dataDir = cfg?.dataDir || resolveOpenDesignGlobalDataDir();
      const projectsDir = path.join(dataDir, 'projects');
      const projectDir = path.join(projectsDir, odProjectId);
      // Guarda de seguranca: o alvo TEM que estar estritamente dentro de
      // projects/ (nunca o .od global). rel valido = nome simples, sem '..'.
      const rel = path.relative(projectsDir, projectDir);
      const safe = !!rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.includes(path.sep);
      if (safe && fs.existsSync(projectDir)) {
        fs.rmSync(projectDir, { recursive: true, force: true });
        logger.info({ projectId, projectDir }, 'wipeOpenDesign: projeto do sidecar apagado');
      } else if (!safe) {
        logger.error({ projectId, projectDir }, 'wipeOpenDesign: path do sidecar inseguro — NAO apagado');
      }
    }

    // 3. Apagar os 5 arquivos do snapshot do lock, PRESERVANDO open-design-prompt.md.
    if (project?.projectPath) {
      const snap = resolveDesignSnapshotPaths(project.projectPath, project.pipelineDocsId ?? null);
      if (snap) {
        for (const f of [
          snap.artifactHtmlPath,
          snap.contractPath,
          snap.briefPath,
          snap.manifestPath,
          snap.lockReportPath,
        ]) {
          try {
            if (fs.existsSync(f)) fs.rmSync(f, { force: true });
          } catch (err) {
            logger.warn({ err, file: f }, 'wipeOpenDesign: falha ao apagar arquivo de snapshot (nao-fatal)');
          }
        }
        logger.info({ projectId, snapshotDir: snap.snapshotDir }, 'wipeOpenDesign: snapshot do lock apagado (prompt preservado)');
      }
    }

    // 4. Zerar TODOS os ponteiros de config (locked + snapshot + projeto + sessao).
    clearSessionConfig(projectId); // conversationId, initialPromptHash, initialPromptSentAt, sessionConfig*
    setOpenDesignConfig(projectId, {
      locked: false,
      lockedAt: undefined,
      snapshotDir: undefined,
      manifestPath: undefined,
      contractPath: undefined,
      artifactHtmlPath: undefined,
      briefPath: undefined,
      lockReportPath: undefined,
      openDesignProjectId: undefined,
    });

    logger.info({ projectId }, 'wipeOpenDesign: completo (design zerado, re-prompt re-armado)');
    return { ok: true };
  } catch (err) {
    logger.error({ err, projectId }, 'wipeOpenDesign falhou');
    return { error: (err as Error).message };
  }
}
