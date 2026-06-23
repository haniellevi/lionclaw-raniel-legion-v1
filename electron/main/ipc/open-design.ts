import { ipcMain } from 'electron';
import fs from 'fs';
import path from 'path';
import { createLogger } from '../logger';
// Imports estaticos: o bundle main (electron-vite) nao resolve `require` dinamico
// em runtime — usar import direto evita MODULE_NOT_FOUND no dist.
import { setODViewBounds, showODView, hideODView } from '../open-design/webview';
import { pricingCalculate } from '../pricing';
import type {
  OrchestratorProvider,
  OrchestratorRuntime,
  OpenAiCompatiblePreset,
} from '../../../src/types';
import type { IpcContext } from './context';

const logger = createLogger('ipc');

/**
 * registerOpenDesignHandlers - cobre open-design:* (22 canais) + pricing:calculate (1).
 * Os `await import('../open-design/...')` continuam DINAMICOS (INV-7): nunca
 * convertidos para require; specifier relativo re-rootado +1 nivel (de
 * ipc/open-design.ts para electron/main/). Os 3 imports estaticos do OD webview
 * (setODViewBounds/showODView/hideODView) re-rootam para '../open-design/webview'
 * e seguem estaticos.
 */
export function registerOpenDesignHandlers(ctx: IpcContext): void {
  const { getMainWindow } = ctx;

  // ---- Open Design ----
  ipcMain.handle('open-design:preflight', async () => {
    const { preflight } = await import('../open-design/installer');
    return preflight();
  });

  ipcMain.handle(
    'open-design:setup',
    async (_event, projectId: string, payload: Record<string, unknown>) => {
      try {
        const { setOpenDesignConfig } = await import('../open-design/config');
        // Secrets policy (SPEC L478-482): never persist apiKey/token/secret fields.
        const secretFields = new Set(['apiKey', 'token', 'secret']);
        // Sprint 1 (SPEC L548, R-NO-ENV): openDesignRoot foi removido do schema.
        // Se o payload contiver, ignora silenciosamente (nao persistir).
        const ignoredFields = new Set(['openDesignRoot']);
        const sanitized: Record<string, unknown> = {};
        let hadSecrets = false;
        let hadIgnored = false;
        for (const [k, v] of Object.entries(payload)) {
          if (secretFields.has(k)) {
            hadSecrets = true;
          } else if (ignoredFields.has(k)) {
            hadIgnored = true;
          } else {
            sanitized[k] = v;
          }
        }
        if (hadSecrets) {
          logger.warn(
            {
              projectId,
              removedFields: [...secretFields].filter((f) => f in payload),
            },
            'open-design:setup: secret fields removed from config; use Vault for keys',
          );
        }
        if (hadIgnored) {
          logger.info(
            {
              projectId,
              ignored: [...ignoredFields].filter((f) => f in payload),
            },
            'open-design:setup: legacy fields ignored (vendor path is internal now)',
          );
        }
        setOpenDesignConfig(
          projectId,
          sanitized as Parameters<typeof setOpenDesignConfig>[1],
        );
        return { ok: true };
      } catch (err) {
        logger.error({ err, projectId }, 'open-design:setup failed');
        return { error: String(err) };
      }
    },
  );

  // Sprint 1: boot installer (global ao app).
  ipcMain.handle('open-design:boot-install-status', async () => {
    const { getBootInstallStatus } =
      await import('../open-design/boot-installer');
    return getBootInstallStatus();
  });

  ipcMain.handle('open-design:boot-install-retry', async () => {
    try {
      const { retryBootInstall } = await import('../open-design/boot-installer');
      return await retryBootInstall();
    } catch (err) {
      logger.error({ err }, 'open-design:boot-install-retry failed');
      return {
        kind: 'failed',
        error: String(err),
        failedAt: new Date().toISOString(),
      };
    }
  });

  // Sprint 2 (SPEC L591-737): session config + bootstrap.
  ipcMain.handle(
    'open-design:get-session-config',
    async (_event, projectId: string) => {
      try {
        const { getSessionConfig } =
          await import('../open-design/session-config');
        return getSessionConfig(projectId);
      } catch (err) {
        logger.error(
          { err, projectId },
          'open-design:get-session-config failed',
        );
        return null;
      }
    },
  );

  ipcMain.handle(
    'open-design:set-session-config',
    async (_event, projectId: string, cfg: unknown) => {
      try {
        const { setSessionConfig } =
          await import('../open-design/session-config');
        // setSessionConfig valida o shape e rejeita secrets.
        setSessionConfig(
          projectId,
          cfg as Parameters<typeof setSessionConfig>[1],
        );
        return { ok: true } as const;
      } catch (err) {
        logger.warn(
          { err, projectId },
          'open-design:set-session-config rejected',
        );
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    'open-design:ensure-session',
    async (_event, projectId: string) => {
      try {
        // (A2) O gate { blocked: 'drive-pending-go' } foi DESARMADO: ensure-session
        // nunca mais retorna blocked. Sob drive engajado com o GO pendente, quem
        // segura a geracao e o renderer (Phase4Container), que NAO auto-dispara
        // ensureSession e mostra o CTA "Iniciar sessao de design" (decisao via o
        // canal open-design:get-start-status). O GO do orquestrador
        // (design_session_config -> ensureSession main-side) ou o clique do dono
        // disparam a geracao. Fora de drive o auto-inicio do renderer segue como
        // hoje.
        const { ensureSession } = await import('../open-design/bootstrap');
        return await ensureSession(projectId);
      } catch (err) {
        logger.error({ err, projectId }, 'open-design:ensure-session failed');
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  // (A2-bis / A3) Status de inicio da fase OD para o renderer decidir entre
  // auto-iniciar e mostrar o CTA. Devolve os PREDICADOS CANONICOS do main
  // (single source of truth, mesmo predicado do antigo gate): driveEngaged =
  // isDriveEngaged (db.ts: driver === 'orchestrator' && status !== 'stopped'),
  // startPending = isDriveStartPending. PROIBIDO reexpor conversationId/
  // initialPromptSentAt crus: o renderer so precisa dos dois booleanos.
  ipcMain.handle(
    'open-design:get-start-status',
    async (_event, projectId: string) => {
      try {
        const { isDriveEngaged } = await import('../db');
        const { isDriveStartPending } = await import('../open-design/drive-autostart');
        return {
          driveEngaged: isDriveEngaged(projectId),
          startPending: isDriveStartPending(projectId),
        };
      } catch (err) {
        logger.error({ err, projectId }, 'open-design:get-start-status failed');
        // Falha defensiva: trata como "fora de drive" para nao travar a fase
        // (renderer cai no auto-inicio, fluxo humano intocado).
        return { driveEngaged: false, startPending: false };
      }
    },
  );

  ipcMain.handle('open-design:start', async (_event, projectId: string) => {
    try {
      const { start } = await import('../open-design/manager');
      return start(projectId);
    } catch (err) {
      logger.error({ err, projectId }, 'open-design:start failed');
      return { error: String(err) };
    }
  });

  ipcMain.handle('open-design:stop', async (_event, projectId: string) => {
    try {
      const { stop } = await import('../open-design/manager');
      return stop(projectId);
    } catch (err) {
      logger.error({ err, projectId }, 'open-design:stop failed');
      return { error: String(err) };
    }
  });

  ipcMain.handle('open-design:restart', async (_event, projectId: string) => {
    try {
      const { restart } = await import('../open-design/manager');
      return restart(projectId);
    } catch (err) {
      logger.error({ err, projectId }, 'open-design:restart failed');
      return { error: String(err) };
    }
  });

  ipcMain.handle('open-design:status', async (_event, projectId: string) => {
    try {
      const { status } = await import('../open-design/manager');
      return status(projectId);
    } catch (err) {
      logger.error({ err, projectId }, 'open-design:status failed');
      return { error: String(err) };
    }
  });

  // Sprint 4: initial prompt builder
  ipcMain.handle(
    'open-design:build-initial-prompt',
    async (_event, projectId: string) => {
      try {
        const { buildInitialPrompt } =
          await import('../open-design/prompt-builder');
        return await buildInitialPrompt(projectId);
      } catch (err) {
        logger.error(
          { err, projectId },
          'open-design:build-initial-prompt failed',
        );
        return { error: String(err) };
      }
    },
  );

  // Sprint 4: inject initial prompt — MVP writes to clipboard (OD has no public inject API)
  ipcMain.handle(
    'open-design:inject-initial-prompt',
    async (_event, projectId: string) => {
      try {
        const { buildInitialPrompt } =
          await import('../open-design/prompt-builder');
        const result = await buildInitialPrompt(projectId);
        if ('error' in result) return result;
        // Write to OS clipboard so the user can paste into OD
        const { clipboard } = await import('electron');
        clipboard.writeText(result.prompt);
        return { ok: true, mode: 'clipboard', prompt: result.prompt } as const;
      } catch (err) {
        logger.error(
          { err, projectId },
          'open-design:inject-initial-prompt failed',
        );
        return { error: String(err) };
      }
    },
  );

  // Sprint 4: snapshot
  ipcMain.handle('open-design:snapshot', async (_event, projectId: string) => {
    try {
      const { captureSnapshot } = await import('../open-design/snapshot');
      return await captureSnapshot(projectId);
    } catch (err) {
      logger.error({ err, projectId }, 'open-design:snapshot failed');
      return { error: String(err) };
    }
  });

  // Sprint 4 (SPEC L858-869): `open-design:lock` foi REMOVIDO do preload publico.
  // O lock e interno do PipelineEngine — chamado quando fase 5 do
  // `development-v2` recebe `pipeline:approve` com `{ action: 'lock-and-continue' }`.
  //
  // Mantemos handler aqui apenas para retornar erro fixo (renderer/DevTools que
  // ainda chamem `open-design:lock` diretamente recebem mensagem clara). Renderer
  // legitimo NAO chama mais este canal — `window.lionclaw.openDesign.lock` nao
  // existe mais no preload (ver electron/preload/index.ts).
  ipcMain.handle('open-design:lock', () => {
    return {
      error:
        'Use pipeline:approve na fase 5; open-design:lock e interno do PipelineEngine',
    };
  });

  // Sprint 5: get locked snapshot paths (only when locked=true)
  ipcMain.handle(
    'open-design:get-locked-snapshot',
    async (_event, projectId: string) => {
      try {
        const { getOpenDesignConfig } = await import('../open-design/config');
        const cfg = getOpenDesignConfig(projectId);
        if (!cfg?.runDir) return { error: 'not-locked' };
        if (!cfg.locked) return { error: 'not-locked' };

        const snapshotDir = path.join(
          cfg.runDir,
          'open-design',
          'snapshots',
          'latest',
        );
        const manifestPath =
          cfg.manifestPath ?? path.join(snapshotDir, 'manifest.json');
        const contractPath =
          cfg.contractPath ?? path.join(snapshotDir, 'design-contract.json');
        const artifactHtmlPath =
          cfg.artifactHtmlPath ??
          path.join(snapshotDir, 'artifact', 'index.html');

        if (!fs.existsSync(artifactHtmlPath)) return { error: 'not-locked' };

        return {
          ok: true,
          paths: { snapshotDir, manifestPath, contractPath, artifactHtmlPath },
          lockedAt: cfg.lockedAt ?? null,
        };
      } catch (err) {
        logger.error(
          { err, projectId },
          'open-design:get-locked-snapshot failed',
        );
        return { error: String(err) };
      }
    },
  );

  // Sprint 5: destructive unlock (escape hatch)
  ipcMain.handle(
    'open-design:destructive-unlock',
    async (_event, projectId: string, confirmation: string) => {
      try {
        const { destructiveUnlock } =
          await import('../open-design/escape-hatch');
        return await destructiveUnlock(projectId, confirmation);
      } catch (err) {
        logger.error(
          { err, projectId },
          'open-design:destructive-unlock failed',
        );
        return { error: String(err) };
      }
    },
  );

  // Sprint 4: open artifact — returns path of latest snapshot HTML for iframe preview
  ipcMain.handle(
    'open-design:open-artifact',
    async (_event, projectId: string) => {
      try {
        const { getOpenDesignConfig } = await import('../open-design/config');
        const cfg = getOpenDesignConfig(projectId);
        if (!cfg?.runDir) return { error: 'not-locked' };
        const htmlPath =
          cfg.artifactHtmlPath ??
          path.join(
            cfg.runDir,
            'open-design',
            'snapshots',
            'latest',
            'artifact',
            'index.html',
          );
        if (!fs.existsSync(htmlPath)) return { error: 'not-locked' };
        return { ok: true, htmlPath } as const;
      } catch (err) {
        logger.error({ err, projectId }, 'open-design:open-artifact failed');
        return { error: String(err) };
      }
    },
  );

  // LockedDesignViewer: le o HTML do snapshot travado para renderizar no
  // iframe via `srcdoc`. Restringido aos paths do snapshot do projeto pra
  // nao virar leitura arbitraria de filesystem.
  ipcMain.handle(
    'open-design:read-locked-html',
    async (_event, projectId: string) => {
      try {
        const { getOpenDesignConfig } = await import('../open-design/config');
        const cfg = getOpenDesignConfig(projectId);
        if (!cfg?.runDir) return { error: 'not-locked' };
        const htmlPath =
          cfg.artifactHtmlPath ??
          path.join(
            cfg.runDir,
            'open-design',
            'snapshots',
            'latest',
            'artifact',
            'index.html',
          );
        // Restringe a leitura ao snapshotDir do projeto — defensivo contra
        // injection via projectId malicioso (mesmo em single-user).
        const snapshotDir =
          cfg.snapshotDir ??
          path.join(cfg.runDir, 'open-design', 'snapshots', 'latest');
        const resolvedHtml = path.resolve(htmlPath);
        const resolvedDir = path.resolve(snapshotDir);
        if (
          !resolvedHtml.startsWith(resolvedDir + path.sep) &&
          resolvedHtml !== resolvedDir
        ) {
          return { error: 'path fora do snapshotDir do projeto' };
        }
        if (!fs.existsSync(resolvedHtml)) return { error: 'not-locked' };
        const content = fs.readFileSync(resolvedHtml, 'utf-8');
        return { ok: true, html: content, htmlPath: resolvedHtml } as const;
      } catch (err) {
        logger.error({ err, projectId }, 'open-design:read-locked-html failed');
        return { error: String(err) };
      }
    },
  );

  // Sprint 3: WebContentsView bridge
  // Renderer sends desired bounds for the OD area; main positions the view.
  ipcMain.handle(
    'open-design:set-view-bounds',
    (
      _event,
      bounds: { x: number; y: number; width: number; height: number },
    ) => {
      try {
        setODViewBounds(bounds);
        return { ok: true };
      } catch (err) {
        logger.error({ err }, 'open-design:set-view-bounds failed');
        return { error: String(err) };
      }
    },
  );

  // Show the OD WebContentsView at the given URL + bounds.
  ipcMain.handle(
    'open-design:show-view',
    (
      _event,
      url: string,
      bounds: { x: number; y: number; width: number; height: number },
    ) => {
      try {
        const win = getMainWindow();
        if (!win || win.isDestroyed()) return { error: 'no-main-window' };
        showODView(win, url, bounds);
        return { ok: true };
      } catch (err) {
        logger.error({ err }, 'open-design:show-view failed');
        return { error: String(err) };
      }
    },
  );

  // Hide the OD WebContentsView without destroying it (sidecar keeps running).
  ipcMain.handle('open-design:hide-view', () => {
    try {
      hideODView();
      return { ok: true };
    } catch (err) {
      logger.error({ err }, 'open-design:hide-view failed');
      return { error: String(err) };
    }
  });

  // pricing:calculate — calcula custo em USD dado runtime/provider/model + tokens.
  // Source of truth: pricing.ts -> pricingCalculate().
  // Retorna { costUsd: number } para providers conhecidos, { costUsd: 0 } para
  // local (ollama/lmstudio), { costUsd: null } para custom sem tabela.
  ipcMain.handle(
    'pricing:calculate',
    (
      _event,
      input: {
        runtime: OrchestratorRuntime;
        provider: OrchestratorProvider;
        model: string;
        presetId?: OpenAiCompatiblePreset | string;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens?: number;
        cacheCreationTokens?: number;
      },
    ) => {
      return pricingCalculate(input);
    },
  );
}
