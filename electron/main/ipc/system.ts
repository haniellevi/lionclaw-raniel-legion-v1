import { ipcMain, BrowserWindow, shell, dialog } from 'electron';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { createLogger } from '../logger';
import { getLionClawHome } from '../paths';
import { resolveOnboardingCompletedFromState } from '../onboarding';
import type { IpcContext } from './context';
import { getLionClawPath } from './_shared/lionclaw-path';
import { clearSDKSessionFiles } from './_shared/chat-compaction';
import { resetSdkSessionState } from '../orchestrator';
import { runCompaction, searchSemanticMemories } from '../memory-pipeline';
import {
  queryAuditLog,
  getDailySummaries,
  getActiveChatSession,
  updateSessionStatus,
  createSession,
  getToolSettings,
  setToolEnabled,
  getEnabledTools,
  getPermissionBypass,
  setPermissionBypass,
  getTelegramArmed,
  setTelegramArmed,
  getDb,
  createAuthRow,
  seedDefaultAgents,
  setSetting,
  clearAllSessions,
} from '../db';
import * as auth from '../auth';
import { loadSoul, saveSoul, loadUser, saveUser } from '../prompt-builder';
import type { LogFilters } from '../../../src/types';

const logger = createLogger('ipc');

function factoryResetOnboarding(): void {
  const lionclawPath = getLionClawHome();

  // 1. Reset DB setting
  setSetting('onboarding_completed', 'false');

  // 2. Reset .md files to clean defaults (onboarding-ready)
  const cleanUser =
    '# Sobre o Usuario\n\nNenhuma informacao coletada ainda. Execute o onboarding para conhecer o usuario.\n';
  const cleanMemory =
    '# Memoria de Trabalho\n\nNenhum contexto ativo. A memoria sera preenchida automaticamente conforme as conversas.\n';

  fs.writeFileSync(path.join(lionclawPath, 'USER.md'), cleanUser, 'utf-8');
  fs.writeFileSync(path.join(lionclawPath, 'MEMORY.md'), cleanMemory, 'utf-8');
  // SOUL.md NAO reseta - sera reescrito pelo onboarding
  // RULES.md NAO reseta - regras de seguranca devem persistir

  // 3. Limpar session files do SDK
  const sessionsDir = path.join(lionclawPath, 'data', 'sessions');
  if (fs.existsSync(sessionsDir)) {
    for (const file of fs.readdirSync(sessionsDir)) {
      const filePath = path.join(sessionsDir, file);
      if (fs.statSync(filePath).isFile()) {
        fs.unlinkSync(filePath);
      }
    }
  }

  // 4. Limpar auto-memory do Claude Code (~/.claude/projects/{path}/memory/)
  const os = require('os');
  const homedir = os.homedir();
  const possibleCwds = [process.cwd(), getLionClawHome(), homedir];
  for (const cwd of possibleCwds) {
    const sanitized = cwd.replace(/\//g, '-').replace(/^-/, '-');
    const projectDir = path.join(homedir, '.claude', 'projects', sanitized);
    const autoMemoryDir = path.join(projectDir, 'memory');
    if (fs.existsSync(autoMemoryDir)) {
      for (const file of fs.readdirSync(autoMemoryDir)) {
        fs.unlinkSync(path.join(autoMemoryDir, file));
      }
      logger.info({ dir: autoMemoryDir }, 'Cleared Claude Code auto-memory');
    }
  }

  // 5. Limpar session files do SDK (JSONL)
  clearSDKSessionFiles();
  resetSdkSessionState();

  // 6. Limpar sessoes e mensagens no DB
  clearAllSessions();

  logger.info('Factory reset completed - ready for fresh onboarding');
}

/**
 * registerSystemHandlers - cobre logs:* (3) + memory:* (5) + tools:* (8) +
 * auth:* (7) + identity (soul + user + rules) (8) + onboarding:* (3) +
 * shell:* (2) + dialog:* (2) = 38 canais.
 * Movimento puro (INV-1): corpos verbatim do monolito, so re-root de imports.
 * factoryResetOnboarding + closures tools* movem locais. getLionClawPath de
 * _shared/lionclaw-path; clearSDKSessionFiles de _shared/chat-compaction.
 */
export function registerSystemHandlers(_ctx: IpcContext): void {
  // ---- Logs ----
  ipcMain.handle('logs:query', (_event, filters: LogFilters) => {
    return queryAuditLog(filters);
  });

  ipcMain.handle('logs:export-csv', async (_event, filters: LogFilters) => {
    // Query all matching audit entries (no limit)
    const entries = queryAuditLog({ ...filters, limit: 10000, offset: 0 });
    // Convert to CSV string
    const headers = [
      'ID',
      'Timestamp',
      'Session',
      'SubAgent',
      'Event Type',
      'Tool',
      'Input',
      'Output',
      'Duration (ms)',
      'Approved',
    ];
    const rows = entries.map((e) =>
      [
        e.id,
        e.createdAt,
        e.sessionId || '',
        e.subagent || '',
        e.eventType,
        e.toolName || '',
        (e.input || '').replace(/"/g, '""'),
        (e.output || '').replace(/"/g, '""'),
        e.durationMs ?? '',
        e.approved !== undefined ? (e.approved ? 'Yes' : 'No') : '',
      ]
        .map((v) => `"${v}"`)
        .join(','),
    );
    return [headers.join(','), ...rows].join('\n');
  });

  ipcMain.handle('logs:export-json', async (_event, filters: LogFilters) => {
    const entries = queryAuditLog({ ...filters, limit: 10000, offset: 0 });
    return JSON.stringify(entries, null, 2);
  });

  // ---- Memory ----
  ipcMain.handle('memory:get-working', () => {
    const filePath = path.join(getLionClawPath(), 'MEMORY.md');
    try {
      return fs.readFileSync(filePath, 'utf-8');
    } catch {
      return '';
    }
  });

  ipcMain.handle('memory:update-working', (_event, content: string) => {
    const filePath = path.join(getLionClawPath(), 'MEMORY.md');
    fs.writeFileSync(filePath, content, 'utf-8');
  });

  ipcMain.handle(
    'memory:search-semantic',
    async (_event, query: string, limit?: number) => {
      return searchSemanticMemories(query, limit);
    },
  );

  ipcMain.handle(
    'memory:get-summaries',
    (_event, from?: string, to?: string) => {
      return getDailySummaries(from, to);
    },
  );

  ipcMain.handle('memory:trigger-compaction', async () => {
    // Deprecated - uses active session dates instead of arbitrary 24h window
    const activeSession = getActiveChatSession();
    if (!activeSession) return;

    await runCompaction(
      new Date(activeSession.createdAt),
      new Date(),
      activeSession.id,
    );
    updateSessionStatus(activeSession.id, 'compacted');

    const newSessionId = crypto.randomUUID();
    createSession(newSessionId, '');
  });

  // ---- Tools ----
  // S7.3: novos canais em kebab-case + aliases retrocompatives.
  // Alias DEPRECATED — remover em vNext apos confirmar zero consumers.
  const toolsGetSettings = () => getToolSettings();
  const toolsSetEnabled = (_e: unknown, tool: string, enabled: boolean) => {
    setToolEnabled(tool, enabled);
    return getToolSettings();
  };
  const toolsGetEnabled = () => getEnabledTools();
  // Bypass total de permissoes (confirmacao de acoes destrutivas). Default ON.
  const toolsGetBypass = () => getPermissionBypass();
  const toolsSetBypass = (_e: unknown, enabled: boolean) => {
    setPermissionBypass(enabled);
    return getPermissionBypass();
  };
  // Arm/disarm do push proativo para o Telegram. Default DESARMADO (gate
  // anti-spam): o tool telegram_notify so envia quando o icone esta armado.
  const toolsGetTelegramArmed = () => getTelegramArmed();
  const toolsSetTelegramArmed = (_e: unknown, enabled: boolean) => {
    setTelegramArmed(enabled);
    return getTelegramArmed();
  };

  ipcMain.handle('tools:get-settings', toolsGetSettings);
  ipcMain.handle('tools:getSettings', toolsGetSettings); // DEPRECATED — remove in vNext
  ipcMain.handle('tools:set-enabled', toolsSetEnabled);
  ipcMain.handle('tools:setEnabled', toolsSetEnabled); // DEPRECATED — remove in vNext
  ipcMain.handle('tools:get-enabled', toolsGetEnabled);
  ipcMain.handle('tools:get-bypass', toolsGetBypass);
  ipcMain.handle('tools:set-bypass', toolsSetBypass);
  ipcMain.handle('tools:get-telegram-armed', toolsGetTelegramArmed);
  ipcMain.handle('tools:set-telegram-armed', toolsSetTelegramArmed);
  ipcMain.handle('tools:getEnabled', toolsGetEnabled); // DEPRECATED — remove in vNext

  // ---- Auth ----
  ipcMain.handle(
    'auth:login',
    async (_event, password: string, totpCode?: string) => {
      return auth.login(password, totpCode);
    },
  );

  ipcMain.handle('auth:logout', () => {
    auth.logout();
  });

  ipcMain.handle('auth:is-authenticated', () => {
    return auth.isAuthenticated();
  });

  ipcMain.handle('auth:is-first-run', () => {
    return auth.isFirstRun();
  });

  ipcMain.handle('auth:setup-password', async (_event, password: string) => {
    // bcrypt.hash is async — runs outside the transaction (better-sqlite3
    // transactions are synchronous and cannot await async calls).
    const passwordHash = await auth.setupPassword(password);
    // Atomic transaction: either all 3 effects persist or none do.
    // Guards against crash between createAuthRow and setSetting leaving
    // the tri-state reader in an inconsistent state (SPEC-onboarding §11).
    getDb().transaction(() => {
      createAuthRow(passwordHash);
      seedDefaultAgents();                             // preserve: creates default agents
      setSetting('orchestrator_setup_completed', ''); // seed: marks wizard in progress
    })();
  });

  ipcMain.handle('auth:enable-totp', () => {
    return auth.enableTOTP();
  });

  ipcMain.handle('auth:verify-totp', (_event, code: string) => {
    return auth.verifyTOTP(code);
  });

  // ---- Soul ----
  ipcMain.handle('soul:get', () => {
    return loadSoul();
  });

  ipcMain.handle('soul:update', (_event, content: string) => {
    saveSoul(content);
    return true;
  });

  // ---- User Profile ----
  ipcMain.handle('user:get', () => {
    return loadUser();
  });

  ipcMain.handle('user:update', (_event, content: string) => {
    saveUser(content);
    return true;
  });

  // ---- Rules ----
  ipcMain.handle('rules:get-global', () => {
    const filePath = path.join(getLionClawPath(), 'RULES.md');
    try {
      return fs.readFileSync(filePath, 'utf-8');
    } catch {
      return '';
    }
  });

  ipcMain.handle('rules:update-global', (_event, content: string) => {
    const filePath = path.join(getLionClawPath(), 'RULES.md');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf-8');
  });

  ipcMain.handle('rules:get-agent', (_event, agentId: string) => {
    const filePath = path.join(
      getLionClawPath(),
      'agents',
      agentId,
      'RULES.md',
    );
    try {
      return fs.readFileSync(filePath, 'utf-8');
    } catch {
      return '';
    }
  });

  ipcMain.handle(
    'rules:update-agent',
    (_event, agentId: string, content: string) => {
      const dirPath = path.join(getLionClawPath(), 'agents', agentId);
      fs.mkdirSync(dirPath, { recursive: true });
      fs.writeFileSync(path.join(dirPath, 'RULES.md'), content, 'utf-8');
    },
  );

  // ---- Onboarding ----
  ipcMain.handle('onboarding:is-completed', () => {
    return resolveOnboardingCompletedFromState();
  });

  ipcMain.handle('onboarding:mark-completed', () => {
    setSetting('onboarding_completed', 'true');
  });

  ipcMain.handle('onboarding:reset', () => {
    factoryResetOnboarding();
  });

  // ---- Shell (Finder integration) ----

  ipcMain.handle('shell:show-in-folder', async (_event, filePath: string) => {
    const resolved = path.resolve(filePath);
    const lionclawDir = getLionClawPath();
    if (!resolved.startsWith(path.resolve(lionclawDir))) {
      return { error: 'Path fora do diretorio permitido' };
    }
    if (!fs.existsSync(resolved)) {
      return { error: 'Arquivo nao encontrado' };
    }
    shell.showItemInFolder(resolved);
    return { ok: true as const };
  });

  ipcMain.handle('shell:open-path', async (_event, dirPath: string) => {
    const resolved = path.resolve(dirPath);
    const lionclawDir = getLionClawPath();
    if (!resolved.startsWith(path.resolve(lionclawDir))) {
      return { error: 'Path fora do diretorio permitido' };
    }
    await shell.openPath(resolved);
    return { ok: true as const };
  });

  // ---- Dialog (native file/folder pickers) ----

  ipcMain.handle(
    'dialog:open-file',
    async (
      _event,
      args: { filters?: Array<{ name: string; extensions: string[] }> },
    ) => {
      const win = BrowserWindow.getFocusedWindow();
      const filters = args?.filters ?? [
        { name: 'Documents', extensions: ['md', 'json', 'txt'] },
      ];
      const result = await dialog.showOpenDialog(
        win ?? BrowserWindow.getAllWindows()[0],
        {
          properties: ['openFile'],
          filters,
        },
      );
      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }
      return result.filePaths[0];
    },
  );

  ipcMain.handle('dialog:open-directory', async () => {
    const win = BrowserWindow.getFocusedWindow();
    const result = await dialog.showOpenDialog(
      win ?? BrowserWindow.getAllWindows()[0],
      {
        properties: ['openDirectory', 'createDirectory'],
        title: 'Selecionar pasta do projeto',
      },
    );
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });
}
