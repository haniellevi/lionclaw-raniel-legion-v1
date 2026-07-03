import { ipcMain, BrowserWindow } from 'electron';
import crypto from 'crypto';
import { createLogger } from '../logger';
import type { IpcContext } from './context';
import {
  getAllSessions,
  getSessionMessages,
  trashSession,
  updateSessionStatus,
  getActiveChatSession,
  getDesktopActiveSessionById,
  createSession,
  getSetting,
  insertMessage,
} from '../db';
import {
  submitMessage,
  stopCurrentQuery,
  resetSdkSessionState,
} from '../orchestrator';
import { getPipelineDriveCoordinator } from '../pipeline-drive-coordinator';
import {
  spawnCodeburn,
  writeCodeburn,
  resizeCodeburn,
  killCodeburn,
} from '../codeburn-pty';
import { resolveConfirmation } from '../permission-guard';
import { resolveAskQuestion } from '../ask-question';
import {
  compactActiveChatSession,
  clearSDKSessionFiles,
} from './_shared/chat-compaction';
import type { AskQuestionResponse } from '../../../src/types';

const logger = createLogger('ipc');
const onboardingAutostartInFlight = new Set<string>();
const FIRST_ONBOARDING_SESSION_KEY = '__first_onboarding_session__';

function normalizeAutostartMessage(message: string): string {
  return message
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

function isOnboardingAutostart(message: string): boolean {
  return normalizeAutostartMessage(message) === 'ola! vamos comecar.';
}

function claimOnboardingAutostart(message: string, sessionId?: string): boolean {
  if (getSetting('onboarding_completed') === 'true') return true;
  if (!isOnboardingAutostart(message)) return true;

  const activeSession = sessionId ? undefined : getActiveChatSession();
  const key = sessionId || activeSession?.id || FIRST_ONBOARDING_SESSION_KEY;
  const existingSessionId = sessionId || activeSession?.id;

  if (existingSessionId && getSessionMessages(existingSessionId).length > 0) {
    logger.info({ sessionId: existingSessionId }, 'Ignoring onboarding autostart: session already has messages');
    return false;
  }

  if (
    onboardingAutostartInFlight.has(FIRST_ONBOARDING_SESSION_KEY) ||
    onboardingAutostartInFlight.has(key)
  ) {
    logger.warn({ sessionId: key }, 'Ignoring duplicate onboarding autostart');
    return false;
  }

  onboardingAutostartInFlight.add(FIRST_ONBOARDING_SESSION_KEY);
  onboardingAutostartInFlight.add(key);
  const timeout = setTimeout(() => {
    onboardingAutostartInFlight.delete(FIRST_ONBOARDING_SESSION_KEY);
    onboardingAutostartInFlight.delete(key);
  }, 30_000);
  timeout.unref?.();
  return true;
}

/**
 * registerChatHandlers - cobre chat:* (11) + codeburn:* (4) = 15 canais.
 * Movimento puro (INV-1): corpos verbatim do monolito, so re-root de imports e
 * closure getMainWindow -> ctx.getMainWindow. compactActiveChatSession recebe
 * getMainWindow por parametro (singleton do mutex em _shared/chat-compaction).
 */
export function registerChatHandlers(ctx: IpcContext): void {
  const getMainWindow = ctx.getMainWindow;

  // ---- Chat (via Orchestrator) ----
  ipcMain.handle(
    'chat:send',
    async (
      _event,
      message: string,
      options?: {
        sessionId?: string;
        agentId?: string;
        attachments?: Array<{
          id: string;
          type: string;
          filename: string;
          mimeType: string;
          data: string;
          size: number;
        }>;
      },
    ) => {
      if (!claimOnboardingAutostart(message, options?.sessionId)) return;

      // (C-07) RETOMADA multi-canal de awaiting-human pelo CHAT PRINCIPAL. Se a
      // sessao ativa tem um drive de orquestrador pausado (awaiting-human), a
      // mensagem do humano e o sinal de retomada (mesmo canal do clique "Retomar"/
      // resposta na fase). O coordinator roteia pelo human-interject (resumeDrive),
      // entao NAO chamamos submitMessage (evita resposta dupla: chat normal + turno
      // de drive). Persistimos a bolha do humano direto no historico para nao sumir
      // no reload (o renderer ja a mostrou otimisticamente no sendMessage). So
      // intercepta drive em awaiting-human na sessao ativa; nunca drive stopped/
      // assumido (tryInterceptChatForDrive retorna false e o fluxo normal segue).
      const activeSessionId =
        options?.sessionId ?? getActiveChatSession()?.id ?? null;
      if (
        activeSessionId &&
        getPipelineDriveCoordinator()?.tryInterceptChatForDrive(activeSessionId, message)
      ) {
        try {
          insertMessage(activeSessionId, 'user', message);
        } catch (err) {
          logger.error(
            { err: err instanceof Error ? err.message : String(err), sessionId: activeSessionId },
            'chat:send: falha ao persistir mensagem humana interceptada pelo drive',
          );
        }
        return;
      }

      // Fluxo normal via submitMessage()
      submitMessage(message, options || {}, getMainWindow);
    },
  );

  ipcMain.handle('chat:stop', () => {
    stopCurrentQuery();
  });

  ipcMain.handle(
    'chat:confirm-response',
    (_event, id: string, approved: boolean) => {
      resolveConfirmation(id, approved);
    },
  );

  ipcMain.handle(
    'chat:ask-response',
    (_event, response: AskQuestionResponse) => {
      resolveAskQuestion(response);
    },
  );

  ipcMain.handle('chat:get-sessions', () => {
    return getAllSessions();
  });

  ipcMain.handle('chat:get-messages', (_event, sessionId: string) => {
    return getSessionMessages(sessionId);
  });

  ipcMain.handle('chat:delete-session', (_event, sessionId: string) => {
    try {
      const result = trashSession(sessionId);
      if (!result.success) {
        logger.warn(
          { sessionId, error: result.error },
          'Trash session rejected',
        );
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err: message, sessionId }, 'Failed to trash session');
      return { success: false, error: message };
    }
  });

  ipcMain.handle('chat:archive-session', (_event, sessionId: string) => {
    updateSessionStatus(sessionId, 'archived');
    return true;
  });

  ipcMain.handle('chat:get-active-session', () => {
    return getActiveChatSession();
  });

  ipcMain.handle('chat:compact-session', async () => {
    return compactActiveChatSession(getMainWindow, 'manual');
  });

  ipcMain.handle('chat:clear-session', async () => {
    const activeSession = getActiveChatSession();
    if (!activeSession) {
      logger.warn('No active session to clear');
      return { success: false, reason: 'no_active_session' };
    }

    logger.info(
      { sessionId: activeSession.id },
      'Session clear triggered (no compaction)',
    );

    updateSessionStatus(activeSession.id, 'archived');

    // Limpar session files do SDK (JSONL) para que a proxima conversa comece do zero
    clearSDKSessionFiles();
    resetSdkSessionState();

    const newSessionId = crypto.randomUUID();
    createSession(newSessionId, '');

    return { success: true, newSessionId };
  });

  // chat:ensure-session - garante uma sessao de chat concreta ANTES do attach/send
  // do handoff (D1). REUSA as primitivas getActiveChatSession/createSession/
  // crypto.randomUUID; NAO segue o fluxo de chat:clear-session (que ARQUIVA a
  // sessao ativa). Caminho feliz: ja existe sessao ativa -> retorna o id dela SEM
  // tocar status/SDK files. So cria nova quando nao ha ativa. NUNCA telegram/
  // scheduler (D5: getActiveChatSession e getDesktopActiveSessionById filtram
  // chat/manual e excluem [Scheduler]%). Idempotente.
  ipcMain.handle(
    'chat:ensure-session',
    (
      _event,
      req?: { preferredSessionId?: string },
    ): { sessionId: string } | { error: string } => {
      try {
        const preferred = req?.preferredSessionId;
        if (preferred) {
          const ok = getDesktopActiveSessionById(preferred);
          if (ok) return { sessionId: ok.id };
        }
        const active = getActiveChatSession();
        if (active) return { sessionId: active.id };
        const sessionId = crypto.randomUUID();
        createSession(sessionId, '');
        return { sessionId };
      } catch (err) {
        logger.error({ err }, 'chat:ensure-session falhou');
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  // ---- Codeburn (TUI embed via node-pty) ----
  ipcMain.handle(
    'codeburn:spawn',
    (event, payload: { cols?: number; rows?: number } = {}) => {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window) return { ok: false, error: 'janela nao encontrada' };
      return spawnCodeburn(window, payload.cols ?? 120, payload.rows ?? 30);
    },
  );

  ipcMain.handle('codeburn:write', (event, data: string) => {
    writeCodeburn(event.sender.id, data);
  });

  ipcMain.handle(
    'codeburn:resize',
    (event, payload: { cols: number; rows: number }) => {
      resizeCodeburn(event.sender.id, payload.cols, payload.rows);
    },
  );

  ipcMain.handle('codeburn:kill', (event) => {
    killCodeburn(event.sender.id);
  });
}
