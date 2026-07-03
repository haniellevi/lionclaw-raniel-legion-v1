import { ipcMain, shell } from 'electron';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { createLogger } from '../logger';
import type { IpcContext } from './context';
import {
  insertEnrichSession,
  getEnrichSession,
  listEnrichSessions,
  getEnrichMessages,
  deleteEnrichSession,
} from '../db';
import type { EnrichSessionRow } from '../db';
import type { EnrichSession } from '../../../src/types';

const logger = createLogger('ipc');

function mapEnrichSessionRowToApi(row: EnrichSessionRow): EnrichSession {
  return {
    id: row.id,
    name: row.name,
    specPath: row.specPath,
    projectPath: row.projectPath ?? undefined,
    prdPath: row.prdPath ?? undefined,
    userMessage: row.userMessage ?? undefined,
    validatorAgentId: row.validatorAgentId,
    enricherAgentId: row.enricherAgentId,
    phase: row.phase,
    status: row.status,
    finalSpecPath: row.finalSpecPath ?? undefined,
    validatorMetrics: {
      inputTokens: row.validatorInputTokens,
      outputTokens: row.validatorOutputTokens,
      cacheReadTokens: row.validatorCacheReadTokens,
      cacheCreationTokens: row.validatorCacheCreationTokens,
      costUsd: row.validatorCostUsd,
      durationMs: row.validatorDurationMs,
      toolUses: row.validatorToolUses,
      apiRequests: row.validatorApiRequests,
      messages: row.validatorMessages,
    },
    enricherMetrics: {
      inputTokens: row.enricherInputTokens,
      outputTokens: row.enricherOutputTokens,
      cacheReadTokens: row.enricherCacheReadTokens,
      cacheCreationTokens: row.enricherCacheCreationTokens,
      costUsd: row.enricherCostUsd,
      durationMs: row.enricherDurationMs,
      toolUses: row.enricherToolUses,
      apiRequests: row.enricherApiRequests,
      messages: row.enricherMessages,
    },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * registerEnrichHandlers - cobre enrich:* (10 canais). Movimento puro (INV-1):
 * corpos verbatim do monolito, so re-root de imports (+1 nivel) e a closure
 * getHarnessEngine trocada para ctx.getHarnessEngine. Nenhuma outra alteracao de
 * logica. Engine intocado (INV-2): Enrich NAO tem engine proprio - roda DENTRO da
 * HarnessEngine; handlers continuam delegando via getHarnessEngine() e
 * engine.hasActiveEnrichSession()/startEnrichSession()/... exatamente como antes.
 * Move mapEnrichSessionRowToApi (helper local).
 */
export function registerEnrichHandlers(ctx: IpcContext): void {
  const { getHarnessEngine } = ctx;

  // ---- Enrich Pipeline ----

  ipcMain.handle(
    'enrich:start',
    async (
      _event,
      config: {
        name: string;
        specPath: string;
        projectPath?: string;
        prdPath?: string;
        message?: string;
        validatorAgentId: string;
      },
    ) => {
      if (!config || typeof config.name !== 'string' || !config.name.trim()) {
        return { error: 'Campo name e obrigatorio' };
      }
      if (typeof config.specPath !== 'string' || !config.specPath.trim()) {
        return { error: 'Campo specPath e obrigatorio' };
      }
      if (
        typeof config.validatorAgentId !== 'string' ||
        !config.validatorAgentId.trim()
      ) {
        return { error: 'Campo validatorAgentId e obrigatorio' };
      }
      if (!fs.existsSync(config.specPath)) {
        return { error: `Arquivo de spec nao encontrado: ${config.specPath}` };
      }

      // Concurrency check: reject if another session is already active
      const engine = getHarnessEngine();
      if (!engine) {
        logger.error(
          {},
          'HarnessEngine not initialized - cannot start enrich session',
        );
        return { error: 'HarnessEngine nao inicializado' };
      }

      if (engine.hasActiveEnrichSession()) {
        logger.warn(
          { name: config.name },
          'Enrich start rejected: another session already active',
        );
        return {
          error: 'already_active',
          message:
            'Ja existe uma sessao de enrich ativa. Finalize ou aborte a sessao atual antes de iniciar uma nova.',
        };
      }

      const sessionId = crypto.randomUUID();

      try {
        const session = insertEnrichSession({
          id: sessionId,
          name: config.name.trim(),
          specPath: config.specPath,
          projectPath: config.projectPath,
          prdPath: config.prdPath,
          userMessage: config.message,
          validatorAgentId: config.validatorAgentId,
        });
        logger.info(
          { sessionId, name: config.name },
          'Enrich session created - launching engine',
        );

        // Fire-and-forget: the engine streams back to the renderer via IPC
        engine
          .startEnrichSession({
            sessionId: session.id,
            name: config.name.trim(),
            specPath: config.specPath,
            projectPath: config.projectPath,
            prdPath: config.prdPath,
            message: config.message,
            validatorAgentId: config.validatorAgentId,
          })
          .catch((err) => {
            logger.error({ err, sessionId }, 'Enrich session failed');
          });

        return { sessionId: session.id };
      } catch (err) {
        logger.error({ err, config }, 'Failed to create enrich session');
        return { error: (err as Error).message };
      }
    },
  );

  ipcMain.handle(
    'enrich:send',
    async (_event, args: { sessionId: string; message: string }) => {
      if (
        !args ||
        typeof args.sessionId !== 'string' ||
        !args.sessionId.trim()
      ) {
        return { error: 'Campo sessionId e obrigatorio' };
      }
      if (typeof args.message !== 'string' || !args.message.trim()) {
        return { error: 'Campo message e obrigatorio' };
      }

      const session = getEnrichSession(args.sessionId);
      if (!session) {
        return { error: `Sessao enrich nao encontrada: ${args.sessionId}` };
      }

      const engine = getHarnessEngine();
      if (!engine) {
        return { error: 'HarnessEngine nao inicializado' };
      }

      logger.info(
        { sessionId: args.sessionId, messageLen: args.message.length },
        'Enrich message received',
      );

      // Fire-and-forget: engine streams the response back via IPC
      engine.sendEnrichMessage(args.sessionId, args.message).catch((err) => {
        logger.error(
          { err, sessionId: args.sessionId },
          'Enrich sendMessage failed',
        );
      });

      return { ok: true };
    },
  );

  ipcMain.handle(
    'enrich:approve-phase',
    async (_event, args: { sessionId: string }) => {
      if (
        !args ||
        typeof args.sessionId !== 'string' ||
        !args.sessionId.trim()
      ) {
        return { error: 'Campo sessionId e obrigatorio' };
      }

      const session = getEnrichSession(args.sessionId);
      if (!session) {
        return { error: `Sessao enrich nao encontrada: ${args.sessionId}` };
      }
      if (session.phase !== 'validator') {
        return {
          error: `Fase invalida para aprovacao. Fase atual: ${session.phase}`,
        };
      }

      const engine = getHarnessEngine();
      if (!engine) {
        return { error: 'HarnessEngine nao inicializado' };
      }

      logger.info(
        { sessionId: args.sessionId },
        'Enrich phase approved - transitioning to enricher',
      );

      // Fire-and-forget: engine handles the phase transition and streams back
      engine.approveEnrichPhase(args.sessionId).catch((err) => {
        logger.error(
          { err, sessionId: args.sessionId },
          'Enrich approvePhase failed',
        );
      });

      return { ok: true };
    },
  );

  ipcMain.handle(
    'enrich:finalize',
    async (_event, args: { sessionId: string }) => {
      if (
        !args ||
        typeof args.sessionId !== 'string' ||
        !args.sessionId.trim()
      ) {
        return { error: 'Campo sessionId e obrigatorio' };
      }

      const session = getEnrichSession(args.sessionId);
      if (!session) {
        return { error: `Sessao enrich nao encontrada: ${args.sessionId}` };
      }
      if (session.phase !== 'enricher') {
        return {
          error: `Fase invalida para finalizacao. Fase atual: ${session.phase}`,
        };
      }

      const engine = getHarnessEngine();
      if (!engine) {
        return { error: 'HarnessEngine nao inicializado' };
      }

      logger.info({ sessionId: args.sessionId }, 'Enrich finalize requested');

      try {
        const finalSpecPath = engine.finalizeEnrichSession(args.sessionId);
        logger.info(
          { sessionId: args.sessionId, finalSpecPath },
          'Enrich session finalized',
        );
        return { ok: true, finalSpecPath };
      } catch (err) {
        logger.error(
          { err, sessionId: args.sessionId },
          'Enrich finalize failed',
        );
        return { error: (err as Error).message };
      }
    },
  );

  ipcMain.handle('enrich:get-spec', (_event, args: { sessionId: string }) => {
    if (!args || typeof args.sessionId !== 'string' || !args.sessionId.trim()) {
      return { error: 'Campo sessionId e obrigatorio' };
    }

    const session = getEnrichSession(args.sessionId);
    if (!session) {
      return { error: `Sessao enrich nao encontrada: ${args.sessionId}` };
    }

    return { finalSpecPath: session.finalSpecPath };
  });

  ipcMain.handle('enrich:list-sessions', () => {
    return listEnrichSessions().map(mapEnrichSessionRowToApi);
  });

  ipcMain.handle(
    'enrich:abort',
    async (_event, args: { sessionId: string }) => {
      if (!args?.sessionId) {
        return { error: 'sessionId obrigatorio' };
      }
      const engine = getHarnessEngine();
      if (!engine) {
        return { error: 'Engine nao inicializada' };
      }
      try {
        engine.abortEnrichSession(args.sessionId);
        logger.info(
          { sessionId: args.sessionId },
          'Enrich session aborted via IPC',
        );
        return { ok: true as const };
      } catch (err) {
        logger.error(
          { err, sessionId: args.sessionId },
          'Failed to abort enrich session',
        );
        return { error: (err as Error).message };
      }
    },
  );

  ipcMain.handle(
    'enrich:delete',
    async (_event, args: { sessionId: string }) => {
      if (!args?.sessionId) {
        return { error: 'sessionId obrigatorio' };
      }
      const engine = getHarnessEngine();
      // If this session is active, abort it first
      if (engine) {
        try {
          engine.abortEnrichSession(args.sessionId);
        } catch {
          // Not active, that's fine
        }
      }
      try {
        deleteEnrichSession(args.sessionId);
        logger.info({ sessionId: args.sessionId }, 'Enrich session deleted');
        return { ok: true as const };
      } catch (err) {
        logger.error(
          { err, sessionId: args.sessionId },
          'Failed to delete enrich session',
        );
        return { error: (err as Error).message };
      }
    },
  );

  ipcMain.handle(
    'enrich:open-spec',
    async (_event, args: { sessionId: string }) => {
      if (!args?.sessionId) {
        return { error: 'sessionId obrigatorio' };
      }
      const session = getEnrichSession(args.sessionId);
      if (!session) {
        return { error: 'Sessao nao encontrada' };
      }
      const targetPath = session.finalSpecPath || session.specPath;
      const resolved = path.resolve(targetPath);
      if (!fs.existsSync(resolved)) {
        return { error: 'Arquivo nao encontrado' };
      }
      shell.showItemInFolder(resolved);
      return { ok: true };
    },
  );

  ipcMain.handle(
    'enrich:get-messages',
    (_event, args: { sessionId: string; phase?: string }) => {
      if (
        !args ||
        typeof args.sessionId !== 'string' ||
        !args.sessionId.trim()
      ) {
        return { error: 'Campo sessionId e obrigatorio' };
      }
      return getEnrichMessages(args.sessionId, args.phase);
    },
  );
}
