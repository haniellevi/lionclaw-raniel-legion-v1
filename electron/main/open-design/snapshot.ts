import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { createLogger } from '../logger';
import { getHarnessProject } from '../db';
import { resolveDesignSnapshotPaths } from '../pipeline-paths';
import { getOpenDesignConfig, setOpenDesignConfig } from './config';
import { extractContractFromHtml } from './contract';
import { buildBrief } from './brief-builder';
import { createAdapter } from './adapter-http';
import type { LockedSnapshotPaths } from '../../../src/types/open-design';

const logger = createLogger('open-design-snapshot');

function sha256File(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Fetches the final artifact HTML from the OD daemon via `adapter-http.ts`.
 *
 * The vendor does NOT expose `/api/projects/:id/artifact` — that endpoint
 * was invented in an earlier draft of this file. The adapter uses the real
 * vendor endpoints (`GET /api/health`, `GET /api/projects/:id/files`,
 * `GET /api/projects/:id/files/*`) plus the SPEC L791-797 heuristic
 * (`metadata.entryFile` then most-recent HTML containing
 * `lionclaw-design-contract`) to locate the artifact.
 *
 * Returns the HTML string on success, null on failure (no candidate / network).
 */
async function fetchArtifactFromDaemon(
  daemonUrl: string,
  openDesignProjectId: string,
): Promise<string | null> {
  // Probe daemon health first to fail fast when sidecar is down.
  try {
    const controller = new AbortController();
    const healthTimeout = setTimeout(() => controller.abort(), 800);
    const healthRes = await fetch(`${daemonUrl}/api/health`, { signal: controller.signal });
    clearTimeout(healthTimeout);
    if (!healthRes.ok) return null;
  } catch {
    return null;
  }

  try {
    const adapter = createAdapter({ baseUrl: daemonUrl });
    const { html } = await adapter.fetchFinalArtifact(openDesignProjectId);
    return html;
  } catch (err) {
    logger.warn({ err, openDesignProjectId }, 'fetchArtifactFromDaemon: adapter returned no candidate');
    return null;
  }
}

/**
 * Scans the OD data directory for the most-recently modified .html file
 * under the SPECIFIC `projects/<openDesignProjectId>/artifact/**\/*.html` —
 * scoped to the project to avoid cross-project leakage.
 *
 * When `openDesignProjectId` is not provided (legacy fallback) returns null
 * instead of scanning every project's artifacts.
 */
function findArtifactOnFilesystem(
  dataDir: string,
  openDesignProjectId: string | undefined,
): string | null {
  if (!openDesignProjectId) return null;
  if (!fs.existsSync(dataDir)) return null;

  const artifactDir = path.join(dataDir, 'projects', openDesignProjectId, 'artifact');
  if (!fs.existsSync(artifactDir)) return null;

  let bestMtime = 0;
  let bestPath: string | null = null;

  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const fullPath = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(fullPath);
      } else if (e.isFile() && e.name.endsWith('.html')) {
        try {
          const stat = fs.statSync(fullPath);
          if (stat.mtimeMs > bestMtime) {
            bestMtime = stat.mtimeMs;
            bestPath = fullPath;
          }
        } catch {
          // skip
        }
      }
    }
  };

  walk(artifactDir);

  return bestPath;
}

export interface CaptureSnapshotResult {
  ok: true;
  paths: LockedSnapshotPaths;
  hashes: { htmlSha256: string; contractSha256: string | null };
}

/**
 * Captures a snapshot of the current Open Design artifact for a project.
 *
 * Strategy:
 *  1. Try OD HTTP API via `adapter.fetchFinalArtifact(openDesignProjectId)` —
 *     uses `GET /api/health` + files API + SPEC L791-797 heuristic (entryFile
 *     metadata, then most-recent HTML containing `lionclaw-design-contract`).
 *  2. If unavailable, fall back to filesystem scan scoped to the specific
 *     `dataDir/projects/<openDesignProjectId>/artifact/**\/*.html` (no
 *     cross-project leakage).
 *  3. Save to `<runDir>/open-design/snapshots/latest/`.
 *  4. Extract and validate DesignContract from HTML.
 *  5. Write manifest.json (version:1, locked:false).
 */
export async function captureSnapshot(
  projectId: string,
): Promise<CaptureSnapshotResult | { error: string }> {
  try {
    const cfg = getOpenDesignConfig(projectId);
    if (!cfg?.runDir) return { error: 'runDir not configured for project' };

    const runDir = cfg.runDir;
    const daemonUrl = cfg.daemonUrl;
    const dataDir = cfg.dataDir ?? path.join(runDir, 'open-design', 'runtime', '.od');

    // Determine snapshot dest — agora dentro de docs/Docs<docsId>/design/
    // (antes ficava em .lionclaw/pipelines/.../snapshots/latest/, fora do
    // cwd/permissoes dos agentes do pipeline). Cai num fallback legacy se o
    // projeto nao tem pipelineDocsId (caso anomalo).
    const project = getHarnessProject(projectId);
    const designPaths = project?.projectPath
      ? resolveDesignSnapshotPaths(project.projectPath, project.pipelineDocsId ?? null)
      : null;
    const snapshotDir = designPaths?.snapshotDir
      ?? path.join(runDir, 'open-design', 'snapshots', 'latest');
    const destHtmlPath = designPaths?.artifactHtmlPath
      ?? path.join(snapshotDir, 'artifact', 'index.html');
    fs.mkdirSync(path.dirname(destHtmlPath), { recursive: true });

    // OD project id is persisted by `bootstrap.ensureSession` (Sprint 2) under
    // `config.openDesign.openDesignProjectId`. Earlier drafts of this file used
    // `odProjectId`, which never matched the persisted shape — fall back to the
    // legacy key only as a defensive read for older snapshots.
    const openDesignProjectId =
      cfg.openDesignProjectId ??
      ((cfg as unknown as Record<string, unknown>).odProjectId as string | undefined);

    // --- Step 1: try HTTP API ---
    let htmlContent: string | null = null;
    if (daemonUrl && openDesignProjectId) {
      htmlContent = await fetchArtifactFromDaemon(daemonUrl, openDesignProjectId);
      if (htmlContent) {
        logger.info({ projectId, openDesignProjectId }, 'Artifact fetched from OD HTTP API');
      }
    }

    // --- Step 2: filesystem fallback (scoped to this project's artifact dir) ---
    if (!htmlContent) {
      const found = findArtifactOnFilesystem(dataDir, openDesignProjectId);
      if (found) {
        htmlContent = fs.readFileSync(found, 'utf-8');
        logger.info({ projectId, openDesignProjectId, found }, 'Artifact read from OD filesystem');
      }
    }

    if (!htmlContent) {
      return { error: 'Could not obtain artifact: OD daemon unavailable and no filesystem artifact found' };
    }

    // Write HTML
    fs.writeFileSync(destHtmlPath, htmlContent, 'utf-8');
    const htmlSha256 = sha256File(destHtmlPath);

    // --- Step 3: extract contract ---
    const contract = await extractContractFromHtml(destHtmlPath);
    const contractPath = designPaths?.contractPath ?? path.join(snapshotDir, 'design-contract.json');
    let contractSha256: string | null = null;

    if (contract) {
      // Bug #31: o agente OD escreve `source.artifactPath = "index.html"`
      // no JSON (referencia ao nome original do arquivo que ele gerou). Como
      // agora salvamos o HTML como `artifact.html` (em docs/Docs/design/), a
      // string ficaria divergente do path real. Sobrescrevemos com o basename
      // efetivo pra eliminar a observacao de "divergencia" que o agente Backend
      // estava reclamando no chat das fases tech.
      if (contract.source && typeof contract.source === 'object') {
        contract.source.artifactPath = path.basename(destHtmlPath);
      }
      fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf-8');
      contractSha256 = sha256File(contractPath);

      // Generate design brief
      const brief = buildBrief(contract);
      const briefPath = designPaths?.briefPath ?? path.join(snapshotDir, 'design-brief.md');
      fs.writeFileSync(briefPath, brief, 'utf-8');
    } else {
      logger.warn({ projectId }, 'No valid DesignContract found in artifact HTML');
    }

    // --- Step 4: write manifest ---
    const manifestPath = designPaths?.manifestPath ?? path.join(snapshotDir, 'manifest.json');
    let existingManifest: Record<string, unknown> = {};
    if (fs.existsSync(manifestPath)) {
      try {
        existingManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>;
      } catch {
        // ignore — overwrite
      }
    }

    const hashes: Record<string, string> = {
      ...(existingManifest.hashes as Record<string, string> | undefined ?? {}),
    };
    // Per "Manifest merge" rule: never overwrite existing hash entries
    if (!hashes.htmlSha256) hashes.htmlSha256 = htmlSha256;
    if (!hashes.contractSha256 && contractSha256) hashes.contractSha256 = contractSha256;

    const manifest = {
      version: 1,
      locked: (existingManifest.locked as boolean | undefined) ?? false,
      lockedAt: (existingManifest.lockedAt as string | undefined) ?? null,
      // Paths relativos a snapshotDir (que agora eh docs/Docs<id>/design/).
      files: {
        html: path.basename(destHtmlPath),
        contract: path.basename(contractPath),
        brief: 'design-brief.md',
        report: 'design-lock-report.md',
      },
      hashes,
    };

    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');

    // Persist snapshot paths into config
    setOpenDesignConfig(projectId, {
      snapshotDir,
      manifestPath,
      contractPath: fs.existsSync(contractPath) ? contractPath : undefined,
      artifactHtmlPath: destHtmlPath,
    });

    const paths: LockedSnapshotPaths = {
      snapshotDir,
      manifestPath,
      contractPath,
      artifactHtmlPath: destHtmlPath,
    };

    logger.info({ projectId, snapshotDir, htmlSha256 }, 'Snapshot captured successfully');

    return { ok: true, paths, hashes: { htmlSha256, contractSha256 } };
  } catch (err) {
    logger.error({ err, projectId }, 'captureSnapshot failed');
    return { error: (err as Error).message };
  }
}
