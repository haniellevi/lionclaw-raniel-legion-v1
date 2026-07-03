import type { BrowserWindow } from 'electron';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { createLogger } from '../../logger';
import { getLionClawHome } from '../../paths';
import {
  getActiveChatSession,
  getSessionMessages,
  updateSessionStatus,
  createSession,
  getSession,
  purgeActivityLog,
} from '../../db';
import {
  runCompaction,
  resolveCompactionSelection,
  type CompactionSelection,
} from '../../memory-pipeline';
import { humanizeModelLabel } from '../../memory-pipeline/oneshot-subscription';
import { resetSdkSessionState } from '../../orchestrator';
import { onTelegramSessionCompacted } from '../../telegram-bridge';

const logger = createLogger('ipc');

/**
 * Limpa os arquivos JSONL de sessao do Agent SDK (~/.claude/projects/{path}/*.jsonl)
 * para que `continue: true` nao retome a conversa anterior.
 * Usado em: compaction manual, clear session, factory reset.
 */
export function clearSDKSessionFiles(): void {
  const os = require('os');
  const homedir = os.homedir();
  const possibleCwds = [process.cwd(), getLionClawHome(), homedir];
  for (const cwd of possibleCwds) {
    const sanitized = cwd.replace(/\//g, '-').replace(/^-/, '-');
    const projectDir = path.join(homedir, '.claude', 'projects', sanitized);
    if (fs.existsSync(projectDir)) {
      for (const file of fs.readdirSync(projectDir)) {
        if (file.endsWith('.jsonl')) {
          fs.unlinkSync(path.join(projectDir, file));
          logger.info({ file }, 'Cleared SDK session file');
        }
      }
    }
  }
}

export type CompactActiveChatSessionResult = {
  success: boolean;
  reason?: string;
  error?: string;
  newSessionId?: string;
};

let activeChatCompaction: Promise<CompactActiveChatSessionResult> | null = null;

export async function compactActiveChatSession(
  getMainWindow: () => BrowserWindow | null,
  trigger: 'manual' | 'orchestrator-switch',
): Promise<CompactActiveChatSessionResult> {
  if (activeChatCompaction) return activeChatCompaction;

  activeChatCompaction = (async () => {
    const activeSession = getActiveChatSession();
    if (!activeSession) {
      logger.warn({ trigger }, 'No active session to compact');
      return { success: false, reason: 'no_active_session' };
    }

    const messages = getSessionMessages(activeSession.id);
    if (messages.length === 0) {
      logger.info(
        { trigger, sessionId: activeSession.id },
        'Active session has no messages to compact',
      );
      return { success: false, reason: 'empty_session' };
    }

    const totalTokens = activeSession.inputTokens + activeSession.outputTokens;
    logger.info(
      { trigger, sessionId: activeSession.id, totalTokens },
      trigger === 'manual'
        ? 'Manual compaction triggered'
        : 'Orchestrator switch compaction triggered',
    );

    // SPEC-008 §8 (D2-A2): emit the compaction badge ONLY from this chokepoint —
    // exclusive to the desktop chat. `runCompaction`/Telegram/deprecated paths
    // stay silent. Re-fetch the window inside the helper so a late re-emit (the
    // fallback callback) still finds it.
    const emitCompaction = (payload: { isActive: boolean; modelLabel?: string; source?: 'lionclaw' }) => {
      const w = getMainWindow();
      if (w && !w.isDestroyed()) w.webContents.send('compaction:active', payload);
    };

    // Optimistic initial label (best-effort): an explicit offline Lion provider
    // makes resolveCompactionSelection() THROW (D-lion-offline) — never crash the
    // flow, just fall back to an empty label.
    const labelFor = (sel: CompactionSelection): string => {
      switch (sel.kind) {
        case 'subscription':
          return humanizeModelLabel(sel.selection);
        case 'lion-sdk':
          return sel.model; // raw slug — lion models are not in the catalogs
        case 'claude':
          return 'Sonnet 4.6';
      }
    };
    let initialLabel = '';
    try {
      initialLabel = labelFor(await resolveCompactionSelection());
    } catch (err) {
      logger.warn(
        { trigger, sessionId: activeSession.id, err: err instanceof Error ? err.message : String(err) },
        'Compaction initial-label resolution failed; badge starts label-less',
      );
    }
    emitCompaction({ isActive: true, modelLabel: initialLabel, source: 'lionclaw' });

    // De-facto model that answered (subscription path re-emits both fallback and
    // non-fallback via onModelLabel).
    const onModelLabel = (label: string, _fallbackUsed: boolean) =>
      emitCompaction({ isActive: true, modelLabel: label, source: 'lionclaw' });

    try {
      await runCompaction(
        new Date(activeSession.createdAt),
        new Date(),
        activeSession.id,
        { onModelLabel },
      );
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logger.error(
        { trigger, sessionId: activeSession.id, err: error },
        'Active session compaction failed',
      );
      return { success: false, reason: 'compaction_failed', error };
    } finally {
      emitCompaction({ isActive: false });
    }

    updateSessionStatus(activeSession.id, 'compacted');

    // Activity Log v2 (SPEC K2 secao 5.6 / AC-6): clear-on-compaction. A sessao
    // velha foi compactada e uma nova sera criada abaixo; purga o activity_log
    // da velha para a sessao nova comecar vazia. Robusto: nunca trava o fluxo.
    try {
      purgeActivityLog(activeSession.id);
    } catch (err) {
      logger.warn(
        { trigger, sessionId: activeSession.id, err: err instanceof Error ? err.message : String(err) },
        'purgeActivityLog falhou na compaction (fluxo nao afetado)',
      );
    }

    // Limpar session files do SDK (JSONL) para que `continue: true` nao retome sessao antiga
    clearSDKSessionFiles();
    resetSdkSessionState();

    const newSessionId = crypto.randomUUID();
    const fullActiveSession = getSession(activeSession.id);
    createSession(newSessionId, '', fullActiveSession?.subagent, {
      type: fullActiveSession?.type,
      taskId: fullActiveSession?.taskId,
    });

    if (fullActiveSession?.type === 'telegram') {
      onTelegramSessionCompacted(activeSession.id, newSessionId);
    }

    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('chat:sessions-updated');
    }

    return { success: true, newSessionId };
  })().finally(() => {
    activeChatCompaction = null;
  });

  return activeChatCompaction;
}
