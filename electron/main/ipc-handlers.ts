import { ipcMain, BrowserWindow, shell, dialog } from 'electron';
import fs from 'fs';
import path from 'path';
import { createLogger } from './logger';
import { getLionClawHome } from './paths';
import { resolveOnboardingCompletedFromState } from './onboarding';
import crypto from 'crypto';
import {
  getAllSessions,
  getSessionMessages,
  deleteSessionById,
  trashSession,
  getScheduledSessions,
  deleteScheduledSessions,
  updateSessionStatus,
  getActiveChatSession,
  getAllAgents,
  getAgent,
  insertAgent,
  updateAgent,
  deleteAgent,
  queryAuditLog,
  getSetting,
  setSetting,
  seedDefaultAgents,
  getDailySummaries,
  clearAllSessions,
  getToolSettings,
  setToolEnabled,
  getEnabledTools,
  getPermissionBypass,
  setPermissionBypass,
  createSession,
  getSession,
  getAuthRow,
  createAuthRow,
  getDb,
  getDreamingTurnInterval,
} from './db';
import {
  submitMessage,
  stopCurrentQuery,
  resetSdkSessionState,
} from './orchestrator';
import {
  spawnCodeburn,
  writeCodeburn,
  resizeCodeburn,
  killCodeburn,
} from './codeburn-pty';
import { resolveConfirmation } from './permission-guard';
import { resolveAskQuestion } from './ask-question';
// Imports estaticos: o bundle main (electron-vite) nao resolve `require` dinamico
// em runtime — usar import direto evita MODULE_NOT_FOUND no dist.
import { setODViewBounds, showODView, hideODView } from './open-design/webview';
import { runCompaction, searchSemanticMemories } from './memory-pipeline';
import {
  listSkills,
  getSkill,
  createSkill,
  updateSkill,
  updateSkillRaw,
  deleteSkill,
} from './skills';
import type { SkillCreateInput } from './skills';
import {
  getAllScheduledTasks,
  createScheduledTask,
  updateScheduledTask,
  deleteScheduledTask,
  getTaskRuns,
  reviewTaskRun,
  getPendingReviewCount,
  getActivities,
  getActivityStats,
  getAllTags,
} from './scheduler';
import {
  getAllMCPServers,
  createMCPServer,
  updateMCPServer,
  deleteMCPServer,
  testServer,
  restartServer,
  startServer,
  stopServer,
} from './mcp-manager';
import {
  discoverSDKMcpServers,
  refreshSDKMcpServers,
  getCachedSDKMcpServers,
  getDisabledSDKMcps,
  setSDKMcpDisabled,
} from './mcp-discovery';
import * as auth from './auth';
import {
  DEFAULT_ELEVENLABS_VOICE_ID,
  downloadLocalWhisperModel,
  generateSpeech,
  getLocalWhisperModelStatus,
  getLocalWhisperRuntimeStatus,
  installLocalWhisperRuntime,
  transcribeAudio,
} from './voice-engine';
import {
  DEFAULT_CARTESIA_MODEL,
  DEFAULT_CARTESIA_SPEED,
  DEFAULT_CARTESIA_VOICE_ID,
  generateCartesiaSpeech,
  generateLiveSpeech,
  listCartesiaVoices,
} from './cartesia-engine';
import { generateImage, editImage } from './image-engine';
import {
  runOAuthFlow,
  getGoogleAuthStatus,
  revokeGoogleAuth,
} from './google-auth';
import {
  getVaultEntries,
  setVaultSecret,
  deleteVaultSecret,
  checkVaultSecret,
  invalidateVaultStatusCache,
  registerVaultEntry,
  getSecret,
  type VaultEntry,
} from './vault-registry';
import { PROVIDER_PRESETS } from '../../src/lib/provider-presets';
import {
  getAllChannels,
  getChannel,
  upsertChannel,
  toggleChannel,
} from './channels-db';
import {
  startTelegramBot,
  stopTelegramBot,
  isTelegramRunning,
  onTelegramSessionCompacted,
} from './telegram-bridge';
import TelegramBot from 'node-telegram-bot-api';
import {
  acquireProjectLock,
  ensureProjectLock,
  releaseProjectLock,
} from './pipeline-shared/lock';
import { setProjectStatus } from './pipeline-shared/status';
import {
  withHarnessEngine,
  withPipelineEngine,
} from './pipeline-shared/ipc-helpers';
import { mapPipelineProject } from './pipeline-shared/project-mapper';
import { loadSoul, saveSoul, loadUser, saveUser } from './prompt-builder';
import { checkOllamaAvailable } from './ollama-client';
import {
  ingestDocument,
  reprocessDocument,
  hybridKnowledgeSearch,
} from './knowledge-engine';
import { runBenchmarkPipeline } from './knowledge-benchmark';
import {
  getAllTasks,
  getTask,
  insertTask,
  updateTask as updateTaskDb,
  deleteTask as deleteTaskDb,
  getTaskCategories,
  getPendingTasksDueCount,
} from './db';
import {
  getKnowledgeSources,
  getKnowledgeSource,
  deleteKnowledgeSource,
  getKnowledgeAgentConfig,
  upsertKnowledgeAgentConfig,
  insertKnowledgeBenchmark,
  getKnowledgeBenchmark,
  updateKnowledgeBenchmark,
} from './db';
import type {
  AppSettings,
  LogFilters,
  AskQuestionResponse,
  HarnessConfig,
  SyncAgentsToOrchestratorRequest,
} from '../../src/types';
import {
  DEFAULT_VOICE_TRANSCRIPTION_MODEL,
  isVoiceTranscriptionModel,
} from '../../src/constants/transcription-models';
import {
  buildGraphData,
  readVaultNote,
  searchVault,
  createVaultStructure,
  getVaultStats,
  seedVault,
  listNotesByType,
  findBacklinks,
  deleteVaultNote,
} from './mgraph-engine';
import {
  ingestFile,
  ingestUrl,
  ingestText,
  resumeIngestJob,
  cancelIngest,
  discardPartialJob,
  acceptPartialJob,
  getIngestHistory,
  estimateIngestFile,
} from './graph-ingest';
import {
  insertHarnessProject,
  updateHarnessProject,
  getHarnessProject,
  listHarnessProjects,
  getSecurityAgentStatuses,
  getAuditAgentsState,
  deleteHarnessProject,
  getHarnessSprints,
  getHarnessRounds,
  getHarnessSprintAggregateMetrics,
  getHarnessProjectMetrics,
  getHarnessSprintByIndex,
  insertEnrichSession,
  getEnrichSession,
  listEnrichSessions,
  getEnrichMessages,
  deleteEnrichSession,
  getPipelinePhaseMessages,
  updateHarnessProjectPipelineMeta,
  listPipelineMessagesForSprint,
} from './db';
import type { HarnessEngine } from './harness-engine';
import { syncAgentsToOrchestrator } from './agent-sync';
import { listSeedAgentIds } from './seed-agents';
import { readHarnessSprintsJson } from './harness-planner';
import type { EnrichSessionRow } from './db';
import type { EnrichSession } from '../../src/types';
import type { PipelineEngine } from './pipeline-engine';
import {
  SECURITY_CONVERSATION_PHASES,
  DEV_CONVERSATION_PHASES,
  ARCHITECTURE_CONVERSATION_PHASES,
} from './pipeline-engine';
import { DEVELOPMENT_V2_CONVERSATION_PHASES } from '../../src/types/pipeline';
import { getPipelineMetrics, getSecuritySummaryJson } from './db';
import {
  generatePipelineReport,
  exportReport as exportPipelineReport,
} from './pipeline-report';
import {
  findConsolidatedSecurityReport,
  findHarnessSprintsReadPath,
  findPipelineDocReadPath,
  generatePipelineDocsId,
  getLegacyHarnessSprintArtifactDir,
  getPipelineDocsContext,
  migrateHarnessSprintsToPipelineDocs,
  resolveOpenDesignPromptPath,
  resolveHarnessProjectDir,
  resolveHarnessSprintArtifactDir,
} from './pipeline-paths';
import { getArchitectureReviewContext } from './architecture-review-paths';
// SPEC-001 §15 (S12): provider availability + secrets vault for provider:* handlers.
import {
  listProviderStatuses,
  checkProvider,
  invalidateProviderStatusCache,
  probeOpenAiCompatibleModels,
} from './provider-availability';
import { setSecret, deleteSecret } from './secrets-vault';
import { syncCodexMcpConfig } from './codex-sdk/mcp-config-sync';
import {
  connectHiggsfield,
  deleteHiggsfieldSession,
  getHiggsfieldAuthStatus,
  HIGGSFIELD_SESSION_SECRET_KEY,
} from './higgsfield-auth';
import { pricingCalculate } from './pricing';
import type {
  OrchestratorProvider,
  OrchestratorRuntime,
  OpenAiCompatiblePreset,
} from '../../src/types';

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

const logger = createLogger('ipc');

// SPEC-004 §5.8: 3-level naming convention for claude-compat-sdk providers.
// Setting key (DB, snake_case) -> AppSettings field (camelCase) -> Vault key (UPPER_SNAKE).
// This table is the single source of truth for the (settingKey, vaultKey) pair
// used by provider:connect / provider:disconnect handlers below.
const COMPAT_VAULT_REFS: Record<
  'zai' | 'minimax',
  { vaultKey: string; settingKey: string }
> = {
  zai: {
    vaultKey: 'ORCHESTRATOR_ZAI_API_KEY',
    settingKey: 'orchestrator_zai_api_key_ref',
  },
  minimax: {
    vaultKey: 'ORCHESTRATOR_MINIMAX_API_KEY',
    settingKey: 'orchestrator_minimax_api_key_ref',
  },
};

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

const KB_PROMPT_MARKER = '<!-- kb-agent-id-instruction -->';

function injectKbInstruction(
  agentId: string,
  updates: Record<string, unknown>,
): Record<string, unknown> {
  const mcpServers = updates['mcpServers'] as string[] | undefined;
  if (!Array.isArray(mcpServers)) return updates;

  const hasKb = mcpServers.includes('knowledge-base');
  const currentPrompt = (updates['systemPrompt'] as string) || '';
  const alreadyInjected = currentPrompt.includes(KB_PROMPT_MARKER);

  if (hasKb && !alreadyInjected) {
    const instruction = `\n${KB_PROMPT_MARKER}\nAo chamar knowledge_base_search, SEMPRE passe agent_id="${agentId}" como parametro.`;
    return { ...updates, systemPrompt: currentPrompt + instruction };
  }

  if (!hasKb && alreadyInjected) {
    // Remove a instrução se knowledge-base foi removido
    const cleaned = currentPrompt.replace(
      new RegExp(`\\n${KB_PROMPT_MARKER}\\n.*`),
      '',
    );
    return { ...updates, systemPrompt: cleaned };
  }

  return updates;
}

function getLionClawPath(): string {
  return getLionClawHome();
}

/**
 * Limpa os arquivos JSONL de sessao do Agent SDK (~/.claude/projects/{path}/*.jsonl)
 * para que `continue: true` nao retome a conversa anterior.
 * Usado em: compaction manual, clear session, factory reset.
 */
function clearSDKSessionFiles(): void {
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

type CompactActiveChatSessionResult = {
  success: boolean;
  reason?: string;
  error?: string;
  newSessionId?: string;
};

let activeChatCompaction: Promise<CompactActiveChatSessionResult> | null = null;

async function compactActiveChatSession(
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

    try {
      await runCompaction(
        new Date(activeSession.createdAt),
        new Date(),
        activeSession.id,
      );
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logger.error(
        { trigger, sessionId: activeSession.id, err: error },
        'Active session compaction failed',
      );
      return { success: false, reason: 'compaction_failed', error };
    }

    updateSessionStatus(activeSession.id, 'compacted');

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

export function registerIPCHandlers(
  getMainWindow: () => BrowserWindow | null,
  getHarnessEngine: () => HarnessEngine | null = () => null,
  getPipelineEngine: () => PipelineEngine | null = () => null,
): void {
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

  // ---- Agents ----
  ipcMain.handle('agents:list', () => {
    return getAllAgents();
  });

  ipcMain.handle('agents:get', (_event, id: string) => {
    return getAgent(id);
  });

  ipcMain.handle('agents:create', (_event, agent) => {
    const withKbInstruction = injectKbInstruction(agent.id, agent);
    return insertAgent(withKbInstruction);
  });

  ipcMain.handle('agents:update', (_event, id: string, updates) => {
    const withKbInstruction = injectKbInstruction(id, updates);
    return updateAgent(id, withKbInstruction);
  });

  ipcMain.handle('agents:delete', (_event, id: string) => {
    deleteAgent(id);
  });

  ipcMain.handle(
    'agents:sync-to-orchestrator',
    async (_event, req: SyncAgentsToOrchestratorRequest = {}) => {
      try {
        return await syncAgentsToOrchestrator(req, { getHarnessEngine });
      } catch (err) {
        logger.error(
          { err: err instanceof Error ? err.message : String(err) },
          'agents:sync-to-orchestrator failed',
        );
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  // ---- Skills ----
  ipcMain.handle('skills:list', () => {
    return listSkills();
  });

  ipcMain.handle('skills:get', (_event, name: string) => {
    return getSkill(name);
  });

  ipcMain.handle('skills:create', (_event, skill: SkillCreateInput) => {
    return createSkill(skill);
  });

  ipcMain.handle(
    'skills:update',
    (_event, name: string, skill: SkillCreateInput) => {
      return updateSkill(name, skill);
    },
  );

  ipcMain.handle(
    'skills:update-raw',
    (_event, name: string, content: string) => {
      return updateSkillRaw(name, content);
    },
  );

  ipcMain.handle('skills:delete', (_event, name: string) => {
    deleteSkill(name);
  });

  // ---- MCP Servers ----
  ipcMain.handle('mcp:list', () => {
    return getAllMCPServers();
  });

  ipcMain.handle('mcp:create', (_event, config) => {
    return createMCPServer(config);
  });

  ipcMain.handle('mcp:update', (_event, id: string, updates) => {
    return updateMCPServer(id, updates);
  });

  ipcMain.handle('mcp:delete', (_event, id: string) => {
    deleteMCPServer(id);
  });

  ipcMain.handle('mcp:test', async (_event, id: string) => {
    return testServer(id);
  });

  ipcMain.handle('mcp:restart', async (_event, id: string) => {
    await restartServer(id);
  });

  ipcMain.handle('mcp:toggle', async (_event, id: string, active: boolean) => {
    const updated = updateMCPServer(id, { isActive: active });
    if (active) {
      await restartServer(id);
    } else {
      stopServer(id);
    }
    return updated;
  });

  // ---- MCP SDK Discovery ----
  ipcMain.handle('mcp:list-sdk', async () => {
    let servers = getCachedSDKMcpServers();
    if (servers.length === 0) {
      servers = await discoverSDKMcpServers();
    }
    const disabled = new Set(getDisabledSDKMcps());
    return servers.map((s) => ({
      ...s,
      isDisabledLocally: disabled.has(s.name),
    }));
  });

  ipcMain.handle('mcp:refresh-sdk', async () => {
    return refreshSDKMcpServers();
  });

  ipcMain.handle(
    'mcp:toggle-sdk',
    (_event, serverName: string, enabled: boolean) => {
      setSDKMcpDisabled(serverName, !enabled);
    },
  );

  // ---- Scheduler ----
  ipcMain.handle('scheduler:list', () => {
    return getAllScheduledTasks();
  });

  ipcMain.handle('scheduler:create', (_event, task) => {
    return createScheduledTask(task);
  });

  ipcMain.handle('scheduler:update', (_event, id: string, updates) => {
    return updateScheduledTask(id, updates);
  });

  ipcMain.handle('scheduler:delete', (_event, id: string) => {
    deleteScheduledTask(id);
  });

  ipcMain.handle('scheduler:pause', (_event, id: string) => {
    return updateScheduledTask(id, { status: 'paused' });
  });

  ipcMain.handle('scheduler:resume', (_event, id: string) => {
    return updateScheduledTask(id, { status: 'active' });
  });

  ipcMain.handle('scheduler:get-runs', (_event, taskId: string) => {
    return getTaskRuns(taskId);
  });

  ipcMain.handle(
    'scheduler:review-run',
    (
      _event,
      runId: number,
      status: 'validated' | 'rejected',
      note?: string,
    ) => {
      reviewTaskRun(runId, status, note);
    },
  );

  ipcMain.handle('scheduler:pending-count', () => {
    return getPendingReviewCount();
  });

  ipcMain.handle('scheduler:get-sessions', () => {
    return getScheduledSessions();
  });

  ipcMain.handle('scheduler:delete-session', (_event, sessionId: string) => {
    deleteSessionById(sessionId);
  });

  ipcMain.handle('scheduler:cleanup-sessions', () => {
    deleteScheduledSessions();
  });

  // ---- Activity Board ----
  ipcMain.handle(
    'scheduler:get-activities',
    (
      _event,
      filters: {
        from: string;
        to: string;
        subagent?: string;
        status?: string;
        tags?: string[];
      },
    ) => {
      return getActivities(filters);
    },
  );

  ipcMain.handle(
    'scheduler:get-activity-stats',
    (_event, from: string, to: string) => {
      return getActivityStats(from, to);
    },
  );

  ipcMain.handle('scheduler:get-all-tags', () => {
    return getAllTags();
  });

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

  ipcMain.handle('tools:get-settings', toolsGetSettings);
  ipcMain.handle('tools:getSettings', toolsGetSettings); // DEPRECATED — remove in vNext
  ipcMain.handle('tools:set-enabled', toolsSetEnabled);
  ipcMain.handle('tools:setEnabled', toolsSetEnabled); // DEPRECATED — remove in vNext
  ipcMain.handle('tools:get-enabled', toolsGetEnabled);
  ipcMain.handle('tools:get-bypass', toolsGetBypass);
  ipcMain.handle('tools:set-bypass', toolsSetBypass);
  ipcMain.handle('tools:getEnabled', toolsGetEnabled); // DEPRECATED — remove in vNext

  // ---- Settings ----
  ipcMain.handle('settings:get', async (): Promise<AppSettings> => {
    // SPEC-001 §5: orchestrator_* keys (added in S12). The values are populated
    // by migration v63; reading via getSetting falls back to the SPEC defaults
    // when a fresh DB has not run migrations yet.
    const orchestratorRuntime =
      (getSetting(
        'orchestrator_runtime',
      ) as AppSettings['orchestratorRuntime']) || 'claude-sdk';
    const orchestratorProvider =
      (getSetting(
        'orchestrator_provider',
      ) as AppSettings['orchestratorProvider']) || 'anthropic';
    const orchestratorModel =
      getSetting('orchestrator_model') || 'claude-opus-4-7';
    const orchestratorEffort =
      (getSetting('orchestrator_effort') as AppSettings['orchestratorEffort']) ||
      'high';
    const orchestratorOllamaBaseUrl =
      getSetting('orchestrator_ollama_base_url') || undefined;
    const orchestratorLmStudioBaseUrl =
      getSetting('orchestrator_lmstudio_base_url') || undefined;
    const orchestratorOpenAiCompatPresetRaw = getSetting(
      'orchestrator_openai_compat_preset',
    );
    const orchestratorOpenAiCompatPreset =
      (orchestratorOpenAiCompatPresetRaw as AppSettings['orchestratorOpenAiCompatPreset']) ||
      undefined;
    const orchestratorOpenAiCompatBaseUrl =
      getSetting('orchestrator_openai_compat_base_url') || undefined;
    const orchestratorOpenAiCompatApiKeyRef =
      getSetting('orchestrator_openai_compat_api_key_ref') || undefined;
    const orchestratorZaiApiKeyRef =
      getSetting('orchestrator_zai_api_key_ref') || undefined;
    // SPEC-004 §5.8: MiniMax Token Plan vault ref (claude-compat-sdk).
    const orchestratorMinimaxApiKeyRef =
      getSetting('orchestrator_minimax_api_key_ref') || undefined;
    const orchestratorVertexApiKeyRef =
      getSetting('orchestrator_vertex_api_key_ref') || undefined;
    const orchestratorVertexLocation =
      getSetting('orchestrator_vertex_location') || undefined;
    const orchestratorVertexProjectId =
      getSetting('orchestrator_vertex_project_id') || undefined;
    const orchestratorVertexAuthMode =
      (getSetting('orchestrator_vertex_auth_mode') as AppSettings['orchestratorVertexAuthMode']) ||
      undefined;
    const orchestratorCompactionRuntime =
      (getSetting('orchestrator_compaction_runtime') as AppSettings['orchestratorCompactionRuntime']) ||
      undefined;
    const orchestratorCompactionProvider =
      (getSetting('orchestrator_compaction_provider') as AppSettings['orchestratorCompactionProvider']) ||
      undefined;
    const orchestratorCompactionModel =
      getSetting('orchestrator_compaction_model') || undefined;
    const orchestratorContextWindowTokensRaw = parseInt(
      getSetting('orchestrator_context_window_tokens') || '',
      10,
    );
    const orchestratorCompactionThresholdPercentRaw = parseInt(
      getSetting('orchestrator_compaction_threshold_percent') || '70',
      10,
    );
    const orchestratorContextWindowTokens =
      Number.isFinite(orchestratorContextWindowTokensRaw) &&
      orchestratorContextWindowTokensRaw > 0
        ? orchestratorContextWindowTokensRaw
        : undefined;
    const orchestratorCompactionThresholdPercent =
      Number.isFinite(orchestratorCompactionThresholdPercentRaw)
        ? Math.min(95, Math.max(50, orchestratorCompactionThresholdPercentRaw))
        : 70;
    const voiceTranscriptionModelRaw =
      getSetting('voice_transcription_model') || DEFAULT_VOICE_TRANSCRIPTION_MODEL;
    const voiceTranscriptionModel = isVoiceTranscriptionModel(voiceTranscriptionModelRaw)
      ? voiceTranscriptionModelRaw
      : DEFAULT_VOICE_TRANSCRIPTION_MODEL;

    // Tri-state reading for orchestratorSetupCompleted (SPEC-onboarding §11):
    // - 'true'     -> true  (wizard completed)
    // - ''         -> false (wizard in progress; seeded by auth:setup-password)
    // - undefined  -> compat: if auth row exists, assume pre-SPEC install with SDK
    //                 already configured; otherwise false (fresh install).
    const orchestratorSetupCompletedRaw = getSetting('orchestrator_setup_completed');
    let orchestratorSetupCompleted: boolean;
    if (orchestratorSetupCompletedRaw === 'true') {
      orchestratorSetupCompleted = true;
    } else if (orchestratorSetupCompletedRaw === '') {
      orchestratorSetupCompleted = false;
    } else {
      // Key never written: compat with pre-SPEC installs.
      orchestratorSetupCompleted = getAuthRow() != null;
    }

    return {
      defaultModel: getSetting('default_model') || 'claude-sonnet-4-6',
      orchestratorRuntime,
      orchestratorProvider,
      orchestratorModel,
      orchestratorEffort,
      orchestratorOllamaBaseUrl,
      orchestratorLmStudioBaseUrl,
      orchestratorOpenAiCompatPreset,
      orchestratorOpenAiCompatBaseUrl,
      orchestratorOpenAiCompatApiKeyRef,
      orchestratorZaiApiKeyRef,
      orchestratorMinimaxApiKeyRef,
      orchestratorVertexApiKeyRef,
      orchestratorVertexLocation,
      orchestratorVertexProjectId,
      orchestratorVertexAuthMode,
      orchestratorCompactionRuntime,
      orchestratorCompactionProvider,
      orchestratorCompactionModel,
      orchestratorContextWindowTokens,
      orchestratorCompactionThresholdPercent,
      orchestratorSetupCompleted,
      language: 'pt-BR',
      sessionTimeoutMinutes: parseInt(
        getSetting('session_timeout') || '60',
        10,
      ),
      compactionSchedule: getSetting('compaction_schedule') || '0 23 * * *',
      maxWorkingMemoryTokens: parseInt(
        getSetting('max_memory_tokens') || '2000',
        10,
      ),
      rawMessageRetentionDays: parseInt(
        getSetting('message_retention_days') || '7',
        10,
      ),
      maxSessionTokens: parseInt(
        getSetting('max_session_tokens') || '200000',
        10,
      ),
      voiceResponseEnabled: getSetting('voice_response_enabled') === 'true',
      voiceId: getSetting('voice_id') || DEFAULT_ELEVENLABS_VOICE_ID,
      voiceLiveProvider: getSetting('voice_live_provider') === 'cartesia' ? 'cartesia' : 'elevenlabs',
      cartesiaVoiceId: getSetting('cartesia_voice_id') || DEFAULT_CARTESIA_VOICE_ID,
      cartesiaModel: getSetting('cartesia_model') || DEFAULT_CARTESIA_MODEL,
      cartesiaSpeed: Number.parseFloat(getSetting('cartesia_speed') || String(DEFAULT_CARTESIA_SPEED)) || DEFAULT_CARTESIA_SPEED,
      voiceTranscriptionModel,
      ollamaEnabled: getSetting('ollama_enabled') === 'true',
      ollamaBaseUrl: getSetting('ollama_base_url') || 'http://localhost:11434',
      ollamaEmbeddingModel:
        getSetting('ollama_embedding_model') || 'nomic-embed-text',
      ollamaCompactionModel: getSetting('ollama_compaction_model') || '',
      mgraphMode: getSetting('mgraph_mode') === 'true',
      dreamingTurnBasedEnabled: getSetting('dreaming_turn_based_enabled') === 'true',
      dreamingTurnBasedInterval: getDreamingTurnInterval(),
      dreamingTurnBasedModel: getSetting('dreaming_turn_based_model') || '',
    };
  });

  ipcMain.handle(
    'settings:update',
    async (_event, settings: Partial<AppSettings>) => {
      const previousRuntime =
        (getSetting(
          'orchestrator_runtime',
        ) as AppSettings['orchestratorRuntime']) || 'claude-sdk';
      const previousProvider =
        (getSetting(
          'orchestrator_provider',
        ) as AppSettings['orchestratorProvider']) || 'anthropic';
      const nextRuntime = settings.orchestratorRuntime ?? previousRuntime;
      const nextProvider = settings.orchestratorProvider ?? previousProvider;
      const updatesOrchestratorSelection =
        settings.orchestratorRuntime !== undefined ||
        settings.orchestratorProvider !== undefined;
      const runtimeBoundaryChanged =
        updatesOrchestratorSelection &&
        (nextRuntime !== previousRuntime || nextProvider !== previousProvider);
      let switchCompaction: CompactActiveChatSessionResult | undefined;

      if (runtimeBoundaryChanged) {
        switchCompaction = await compactActiveChatSession(
          getMainWindow,
          'orchestrator-switch',
        );
        if (switchCompaction.reason === 'compaction_failed') {
          throw new Error(
            `Falha ao compactar a sessao antes de trocar o SDK: ${switchCompaction.error || 'erro desconhecido'}`,
          );
        }
      }

      if (settings.defaultModel)
        setSetting('default_model', settings.defaultModel);
      if (settings.sessionTimeoutMinutes)
        setSetting('session_timeout', String(settings.sessionTimeoutMinutes));
      if (settings.compactionSchedule)
        setSetting('compaction_schedule', settings.compactionSchedule);
      if (settings.maxWorkingMemoryTokens)
        setSetting(
          'max_memory_tokens',
          String(settings.maxWorkingMemoryTokens),
        );
      if (settings.rawMessageRetentionDays)
        setSetting(
          'message_retention_days',
          String(settings.rawMessageRetentionDays),
        );
      if (
        (settings as Record<string, unknown>).maxSessionTokens !== undefined
      ) {
        setSetting(
          'max_session_tokens',
          String((settings as Record<string, unknown>).maxSessionTokens),
        );
      }
      if (settings.voiceResponseEnabled !== undefined) {
        setSetting(
          'voice_response_enabled',
          settings.voiceResponseEnabled ? 'true' : 'false',
        );
      }
      if (settings.voiceId !== undefined) {
        setSetting('voice_id', settings.voiceId || '');
      }
      if (settings.voiceLiveProvider !== undefined) {
        setSetting(
          'voice_live_provider',
          settings.voiceLiveProvider === 'cartesia' ? 'cartesia' : 'elevenlabs',
        );
      }
      if (settings.cartesiaVoiceId !== undefined) {
        setSetting('cartesia_voice_id', settings.cartesiaVoiceId || '');
      }
      if (settings.cartesiaModel !== undefined) {
        setSetting('cartesia_model', settings.cartesiaModel || DEFAULT_CARTESIA_MODEL);
      }
      if (settings.cartesiaSpeed !== undefined) {
        const speed = Number(settings.cartesiaSpeed);
        const safeSpeed = Number.isFinite(speed)
          ? Math.min(1.5, Math.max(0.6, speed))
          : DEFAULT_CARTESIA_SPEED;
        setSetting('cartesia_speed', String(safeSpeed));
      }
      if (settings.voiceTranscriptionModel !== undefined) {
        const model = isVoiceTranscriptionModel(settings.voiceTranscriptionModel)
          ? settings.voiceTranscriptionModel
          : DEFAULT_VOICE_TRANSCRIPTION_MODEL;
        setSetting('voice_transcription_model', model);
      }
      if (settings.ollamaEnabled !== undefined) {
        setSetting('ollama_enabled', settings.ollamaEnabled ? 'true' : 'false');
      }
      if (settings.ollamaBaseUrl !== undefined) {
        setSetting('ollama_base_url', settings.ollamaBaseUrl);
      }
      if (settings.ollamaEmbeddingModel !== undefined) {
        setSetting('ollama_embedding_model', settings.ollamaEmbeddingModel);
      }
      if (settings.ollamaCompactionModel !== undefined) {
        setSetting('ollama_compaction_model', settings.ollamaCompactionModel);
      }
      if (settings.mgraphMode !== undefined) {
        setSetting('mgraph_mode', settings.mgraphMode ? 'true' : 'false');
      }
      // SPEC-001 §5 orchestrator_* keys.
      if (settings.orchestratorRuntime !== undefined) {
        setSetting('orchestrator_runtime', settings.orchestratorRuntime);
      }
      if (settings.orchestratorProvider !== undefined) {
        setSetting('orchestrator_provider', settings.orchestratorProvider);
      }
      if (settings.orchestratorModel !== undefined) {
        setSetting('orchestrator_model', settings.orchestratorModel);
      }
      if (settings.orchestratorEffort !== undefined) {
        setSetting('orchestrator_effort', settings.orchestratorEffort);
      }
      if (settings.orchestratorOllamaBaseUrl !== undefined) {
        setSetting(
          'orchestrator_ollama_base_url',
          settings.orchestratorOllamaBaseUrl,
        );
      }
      if (settings.orchestratorLmStudioBaseUrl !== undefined) {
        setSetting(
          'orchestrator_lmstudio_base_url',
          settings.orchestratorLmStudioBaseUrl,
        );
      }
      if (settings.orchestratorOpenAiCompatPreset !== undefined) {
        setSetting(
          'orchestrator_openai_compat_preset',
          settings.orchestratorOpenAiCompatPreset,
        );
      }
      if (settings.orchestratorOpenAiCompatBaseUrl !== undefined) {
        setSetting(
          'orchestrator_openai_compat_base_url',
          settings.orchestratorOpenAiCompatBaseUrl,
        );
      }
      if (settings.orchestratorOpenAiCompatApiKeyRef !== undefined) {
        setSetting(
          'orchestrator_openai_compat_api_key_ref',
          settings.orchestratorOpenAiCompatApiKeyRef,
        );
      }
      if (settings.orchestratorZaiApiKeyRef !== undefined) {
        setSetting(
          'orchestrator_zai_api_key_ref',
          settings.orchestratorZaiApiKeyRef,
        );
      }
      // SPEC-004 §5.8: MiniMax Token Plan vault ref (claude-compat-sdk).
      if (settings.orchestratorMinimaxApiKeyRef !== undefined) {
        setSetting(
          'orchestrator_minimax_api_key_ref',
          settings.orchestratorMinimaxApiKeyRef,
        );
      }
      // SPEC-002 §5.9 compaction model keys.
      if (settings.orchestratorCompactionRuntime !== undefined) {
        setSetting(
          'orchestrator_compaction_runtime',
          settings.orchestratorCompactionRuntime ?? '',
        );
      }
      if (settings.orchestratorCompactionProvider !== undefined) {
        setSetting(
          'orchestrator_compaction_provider',
          settings.orchestratorCompactionProvider ?? '',
        );
      }
      if (settings.orchestratorCompactionModel !== undefined) {
        setSetting(
          'orchestrator_compaction_model',
          settings.orchestratorCompactionModel ?? '',
        );
      }
      if (settings.orchestratorContextWindowTokens !== undefined) {
        const value = Number(settings.orchestratorContextWindowTokens);
        setSetting(
          'orchestrator_context_window_tokens',
          Number.isFinite(value) && value > 0 ? String(Math.floor(value)) : '',
        );
      }
      if (settings.orchestratorCompactionThresholdPercent !== undefined) {
        const value = Number(settings.orchestratorCompactionThresholdPercent);
        const clamped = Number.isFinite(value)
          ? Math.min(95, Math.max(50, Math.floor(value)))
          : 70;
        setSetting('orchestrator_compaction_threshold_percent', String(clamped));
      }
      // SPEC-onboarding §11 + SPEC-AGENTS-FILTERS-SYNC §2.5.1 (I1): persist wizard
      // completion flag AND, on the '' -> 'true' transition only, fire the one-shot
      // seed-agent sync to align subagents with the freshly chosen orchestrator runtime.
      // Persist-then-sync (Issue 11): the flag persist runs FIRST and is never gated
      // by sync success — sync failure must NOT block the wizard. I2 reforced: NO other
      // settings:update branch (orchestrator_runtime, orchestrator_provider, orchestrator_model,
      // etc.) calls syncAgentsToOrchestrator. Only this transition does.
      if (settings.orchestratorSetupCompleted !== undefined) {
        const wasCompleted = getSetting('orchestrator_setup_completed') === 'true';
        const willBeCompleted = !!settings.orchestratorSetupCompleted;

        // 1. Persist SEMPRE, primeiro. Sync is best-effort downstream.
        setSetting('orchestrator_setup_completed', willBeCompleted ? 'true' : '');

        // 2. I1: fire one-shot sync ONLY on '' -> 'true' transition AND if flag not yet set.
        if (!wasCompleted && willBeCompleted) {
          const alreadySynced =
            getSetting('seed_agents_initial_runtime_sync_completed') === 'true';
          if (!alreadySynced) {
            try {
              const seedIds = listSeedAgentIds();
              const result = await syncAgentsToOrchestrator(
                { agentIds: seedIds, mode: 'initial-onboarding' },
                { getHarnessEngine },
              );
              if (!result.blocked && result.summary.failed === 0) {
                setSetting('seed_agents_initial_runtime_sync_completed', 'true');
              } else {
                logger.warn(
                  {
                    blocked: result.blocked,
                    summary: !result.blocked ? result.summary : undefined,
                  },
                  'Initial seed sync did not fully succeed; flag NOT persisted, user can retry via manual button',
                );
              }
            } catch (err) {
              logger.error(
                { err: err instanceof Error ? err.message : String(err) },
                'Initial seed sync threw; user must use manual button',
              );
            }
          }
        }
      }
      // SPEC-DREAMING-TURN-BASED §4.10: dreaming turn-based settings.
      if (settings.dreamingTurnBasedEnabled !== undefined) {
        setSetting(
          'dreaming_turn_based_enabled',
          settings.dreamingTurnBasedEnabled ? 'true' : 'false',
        );
      }
      if (settings.dreamingTurnBasedInterval !== undefined) {
        const raw = settings.dreamingTurnBasedInterval;
        const parsed = Number.isFinite(raw) ? Math.trunc(raw) : NaN;
        const clamped = Number.isNaN(parsed) ? 20 : Math.min(500, Math.max(10, parsed));
        if (clamped !== raw) {
          logger.warn({ raw, clamped }, 'dreaming_turn_based_interval clamped on settings:update');
        }
        setSetting('dreaming_turn_based_interval', String(clamped));
      }
      if (settings.dreamingTurnBasedModel !== undefined) {
        setSetting('dreaming_turn_based_model', settings.dreamingTurnBasedModel);
      }

      return { success: true, compaction: switchCompaction };
    },
  );

  ipcMain.handle('settings:set-api-key', async (_event, key: string) => {
    const { setApiKey } = await import('./secrets-vault');
    await setApiKey(key);
  });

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

  // ---- Vault ----
  ipcMain.handle('vault:list', async () => {
    return getVaultEntries();
  });

  ipcMain.handle('vault:set', async (_event, key: string, value: string) => {
    await setVaultSecret(key, value);
  });

  ipcMain.handle('vault:delete', async (_event, key: string) => {
    await deleteVaultSecret(key);
  });

  ipcMain.handle('vault:check', async (_event, key: string) => {
    return checkVaultSecret(key);
  });

  ipcMain.handle(
    'vault:register-and-set',
    async (_event, entry: Omit<VaultEntry, 'configured'>, value: string) => {
      try {
        registerVaultEntry(entry);
        await setVaultSecret(entry.key, value);
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { error: message };
      }
    },
  );

  ipcMain.handle('higgsfield:auth-status', async () => {
    return getHiggsfieldAuthStatus();
  });

  ipcMain.handle('higgsfield:connect', async (_event, options?: { force?: boolean }) => {
    const result = await connectHiggsfield(options);
    invalidateVaultStatusCache(HIGGSFIELD_SESSION_SECRET_KEY);
    if (result.ok) {
      const higgsfield = getAllMCPServers().find((server) => server.id === 'higgsfield');
      if (higgsfield?.isActive) {
        try {
          await restartServer('higgsfield');
        } catch (error) {
          logger.warn({ error }, 'Failed to restart Higgsfield MCP after auth');
        }
      }
      await syncCodexMcpConfig();
    }
    return result;
  });

  ipcMain.handle('higgsfield:disconnect', async () => {
    stopServer('higgsfield');
    await deleteHiggsfieldSession();
    invalidateVaultStatusCache(HIGGSFIELD_SESSION_SECRET_KEY);
    await syncCodexMcpConfig();
    return { ok: true, status: await getHiggsfieldAuthStatus() };
  });

  // ---- Image ----
  ipcMain.handle(
    'image:generate',
    async (_event, prompt: string, options?: { aspectRatio?: string }) => {
      return generateImage(
        prompt,
        options as { aspectRatio?: '1:1' | '3:4' | '4:3' | '9:16' | '16:9' },
      );
    },
  );

  ipcMain.handle(
    'image:edit',
    async (
      _event,
      prompt: string,
      imageBase64: string,
      imageMimeType: string,
      options?: { aspectRatio?: string },
    ) => {
      return editImage(
        prompt,
        imageBase64,
        imageMimeType,
        options as { aspectRatio?: '1:1' | '3:4' | '4:3' | '9:16' | '16:9' },
      );
    },
  );

  // ---- Voice ----
  ipcMain.handle('voice:transcribe', async (_event, audioBase64: string) => {
    return transcribeAudio(audioBase64);
  });

  ipcMain.handle(
    'voice:get-transcription-model-status',
    async (_event, model: string) => {
      if (!isVoiceTranscriptionModel(model)) {
        return { error: `Modelo de transcricao invalido: ${model}` };
      }
      return getLocalWhisperModelStatus(model);
    },
  );

  ipcMain.handle(
    'voice:download-transcription-model',
    async (_event, model: string) => {
      if (!isVoiceTranscriptionModel(model)) {
        return { error: `Modelo de transcricao invalido: ${model}` };
      }
      return downloadLocalWhisperModel(model);
    },
  );

  ipcMain.handle('voice:get-transcription-runtime-status', async () => {
    return getLocalWhisperRuntimeStatus();
  });

  ipcMain.handle('voice:install-transcription-runtime', async () => {
    try {
      return await installLocalWhisperRuntime();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        installed: false,
        path: '',
        managedPath: '',
        alreadyInstalled: false,
        source: 'build',
        error: message,
      };
    }
  });

  ipcMain.handle(
    'voice:speak',
    async (_event, text: string, voiceId?: string) => {
      const result = await generateSpeech(text, voiceId);
      return result;
    },
  );

  ipcMain.handle('voice:speak-live', async (_event, text: string) => {
    return generateLiveSpeech(text);
  });

  ipcMain.handle('voice:speak-cartesia', async (_event, text: string, voiceId?: string) => {
    return generateCartesiaSpeech(text, voiceId);
  });

  ipcMain.handle('voice:list-voices', async () => {
    const apiKey = await (
      await import('./secrets-vault')
    ).getSecret('ELEVENLABS_API_KEY');
    if (!apiKey) throw new Error('ELEVENLABS_API_KEY nao configurada');

    const response = await fetch('https://api.elevenlabs.io/v1/voices', {
      headers: { 'xi-api-key': apiKey },
    });

    if (!response.ok) throw new Error(`ElevenLabs failed: ${response.status}`);

    const data = (await response.json()) as {
      voices: Array<{
        voice_id: string;
        name: string;
        category: string;
        labels: Record<string, string>;
        preview_url: string;
      }>;
    };
    return data.voices.map((v) => ({
      voice_id: v.voice_id,
      name: v.name,
      category: v.category,
      labels: v.labels || {},
      preview_url: v.preview_url || '',
    }));
  });

  ipcMain.handle(
    'voice:list-cartesia-voices',
    async (_event, options?: { q?: string; language?: string; limit?: number }) => {
      return listCartesiaVoices(options);
    },
  );

  ipcMain.handle('voice:read-audio-file', async (_event, filePath: string) => {
    const buffer = fs.readFileSync(filePath);
    return buffer.toString('base64');
  });

  // ---- Google OAuth ----
  ipcMain.handle(
    'google:setup',
    async (_event, config: { clientId: string; clientSecret: string }) => {
      const { setSecret } = await import('./secrets-vault');
      await setSecret('GOOGLE_CLIENT_ID', config.clientId);
      await setSecret('GOOGLE_CLIENT_SECRET', config.clientSecret);
      return { success: true };
    },
  );

  ipcMain.handle('google:authenticate', async () => {
    const result = await runOAuthFlow();

    if (result.success) {
      const googleMcps = ['google-gmail', 'google-drive', 'google-sheets'];
      for (const id of googleMcps) {
        try {
          updateMCPServer(id, { isActive: true });
          await startServer(id);
        } catch (err) {
          logger.warn({ id, err }, 'Failed to start Google MCP after OAuth');
        }
      }
    }

    return result;
  });

  ipcMain.handle('google:status', async () => {
    return getGoogleAuthStatus();
  });

  ipcMain.handle('google:revoke', async () => {
    const googleMcps = ['google-gmail', 'google-drive', 'google-sheets'];
    for (const id of googleMcps) {
      stopServer(id);
      updateMCPServer(id, { isActive: false });
    }
    await revokeGoogleAuth();
  });

  // ---- Channels (Telegram, etc.) ----
  ipcMain.handle('channels:list', () => {
    return getAllChannels();
  });

  ipcMain.handle('channels:get', (_event, type: string) => {
    return getChannel(type);
  });

  ipcMain.handle(
    'channels:save-telegram',
    async (
      _event,
      config: {
        botToken: string;
        allowedUserId: number;
        allowedUserName: string;
        notifyOnSchedulerTasks: boolean;
      },
    ) => {
      if (config.botToken && config.botToken !== '__keep__') {
        const { setSecret } = await import('./secrets-vault');
        await setSecret('TELEGRAM_BOT_TOKEN', config.botToken);
      }

      upsertChannel('telegram', {
        allowedUserId: config.allowedUserId,
        allowedUserName: config.allowedUserName,
        sessionMode: 'continuous',
        notifyOnSchedulerTasks: config.notifyOnSchedulerTasks,
      });

      await stopTelegramBot();
      await startTelegramBot(getMainWindow);

      return getChannel('telegram');
    },
  );

  ipcMain.handle(
    'channels:toggle',
    async (_event, type: string, active: boolean) => {
      toggleChannel(type, active);
      if (type === 'telegram') {
        await stopTelegramBot();
        if (active) await startTelegramBot(getMainWindow);
      }
    },
  );

  ipcMain.handle('channels:test-telegram', async () => {
    const { getSecret } = await import('./secrets-vault');
    const token = await getSecret('TELEGRAM_BOT_TOKEN');
    if (!token) return { success: false, error: 'Token nao configurado' };

    try {
      const testBot = new TelegramBot(token, { polling: false });
      const me = await testBot.getMe();
      return {
        success: true,
        botUsername: me.username,
        botName: me.first_name,
      };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle('channels:telegram-status', () => {
    return { running: isTelegramRunning() };
  });

  // ---- Local LLM (Ollama / LM Studio / OpenAI-compatible) ----
  ipcMain.handle(
    'ollama:check',
    async (
      _event,
      baseUrl: string,
      model: string,
      provider?: string,
      authHeaders?: Record<string, string>,
    ) => {
      return checkOllamaAvailable(
        baseUrl,
        model,
        (provider as 'ollama' | 'lmstudio' | 'openai-compatible') || 'ollama',
        authHeaders,
      );
    },
  );

  // S7.3: novo canal em kebab-case + alias retrocompatible.
  const ollamaListModels = async (
    _event: unknown,
    provider: string,
    baseUrl: string,
    authHeaders?: Record<string, string>,
  ) => {
    try {
      if (provider === 'ollama') {
        const res = await fetch(`${baseUrl}/api/tags`, {
          method: 'GET',
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) return { models: [], error: `HTTP ${res.status}` };
        const json = (await res.json()) as { models?: Array<{ name: string }> };
        return { models: (json.models || []).map((m) => m.name) };
      } else {
        const res = await fetch(`${baseUrl}/v1/models`, {
          method: 'GET',
          signal: AbortSignal.timeout(15000),
          headers: { ...authHeaders },
        });
        if (!res.ok) return { models: [], error: `HTTP ${res.status}` };
        const json = (await res.json()) as { data?: Array<{ id: string }> };
        return { models: (json.data || []).map((m) => m.id) };
      }
    } catch (err) {
      return {
        models: [],
        error: err instanceof Error ? err.message : 'Erro desconhecido',
      };
    }
  };
  ipcMain.handle('ollama:list-models', ollamaListModels);
  ipcMain.handle('ollama:listModels', ollamaListModels); // DEPRECATED — remove in vNext

  ipcMain.handle(
    'provider:test-connection',
    async (
      _event,
      providerName: string,
      baseUrl: string,
      apiKeyRef: string,
    ) => {
      try {
        const resolvedApiKeyRef =
          providerName === 'gemini-agent-platform' &&
          apiKeyRef === 'orchestrator_vertex_api_key_ref'
            ? getSetting('orchestrator_vertex_api_key_ref') || apiKeyRef
            : apiKeyRef;
        const apiKey = await getSecret(resolvedApiKeyRef);
        if (!apiKey)
          return { ok: false, error: 'API key nao configurada no Vault.' };

        if (providerName === 'gemini-agent-platform') {
          const { GoogleGenAI } = await import('@google/genai');
          const { normalizeGoogleGenAiError } = await import(
            './lion-sdk/adapters/google-genai-errors'
          );
          const { VERTEX_DEFAULT_MODEL } = await import(
            '../../src/constants/vertex-gemini-models'
          );

          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 15_000);
          try {
            const client = new GoogleGenAI({ apiKey, vertexai: true });
            await client.models.generateContent({
              model: VERTEX_DEFAULT_MODEL,
              contents: 'Respond with OK.',
              config: {
                maxOutputTokens: 8,
                abortSignal: controller.signal,
              },
            });
            return { ok: true };
          } catch (err) {
            const normalized = normalizeGoogleGenAiError(err);
            logger.warn(
              {
                provider: 'gemini-agent-platform',
                model: VERTEX_DEFAULT_MODEL,
                code: normalized.code,
                status: normalized.status,
              },
              'provider:test-connection gemini-agent-platform failed',
            );
            return { ok: false, error: normalized.userMessage };
          } finally {
            clearTimeout(timeout);
          }
        }

        const preset = PROVIDER_PRESETS[providerName];

        const headers: Record<string, string> = {
          ...(preset?.extraHeaders ?? {}),
          Authorization: `Bearer ${apiKey}`,
        };

        if (preset?.testEndpoint) {
          const testUrl = `${baseUrl}${preset.testEndpoint}`;
          const res = await fetch(testUrl, {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(15000),
          });
          if (!res.ok) {
            return {
              ok: false,
              error: `HTTP ${res.status}: Key invalida ou expirada.`,
            };
          }
          return { ok: true };
        }

        // Fallback: hit the models endpoint. baseUrl already includes /v1 for known
        // providers, so concatenate just the modelsEndpoint (default '/models').
        // Concatenating '/v1/models' here causes a double-/v1/ for providers like
        // OpenAI whose baseUrl is already https://api.openai.com/v1.
        const modelsEndpoint = preset?.modelsEndpoint ?? '/models';
        const res = await fetch(`${baseUrl}${modelsEndpoint}`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(15000),
        });

        if (res.status === 401 || res.status === 403) {
          return {
            ok: false,
            error: `HTTP ${res.status}: Key invalida ou sem permissao.`,
          };
        }
        if (!res.ok) {
          return { ok: false, error: `HTTP ${res.status}` };
        }

        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Erro desconhecido',
        };
      }
    },
  );

  // SPEC-001 §15 / S12: provider:* handlers used by ExternalProvidersPanel and
  // OrchestratorSelector. The four handlers below wrap provider-availability
  // (S4) plus vault writes for connect/disconnect flows.

  ipcMain.handle('provider:list-statuses', async () => {
    try {
      return await listProviderStatuses();
    } catch (err) {
      logger.error({ err }, 'provider:list-statuses failed');
      return {
        error: err instanceof Error ? err.message : 'Erro desconhecido',
      };
    }
  });

  ipcMain.handle(
    'provider:check',
    async (
      _event,
      payload: { runtime: OrchestratorRuntime; provider: OrchestratorProvider },
    ) => {
      try {
        // Manual check invalidates the cache so the next list-statuses sees
        // fresh data (SPEC §6 cache invalidation triggers).
        invalidateProviderStatusCache();
        return await checkProvider(payload.runtime, payload.provider);
      } catch (err) {
        logger.error({ err }, 'provider:check failed');
        return {
          error: err instanceof Error ? err.message : 'Erro desconhecido',
        };
      }
    },
  );

  ipcMain.handle(
    'provider:test-openai-compatible',
    async (
      _event,
      payload: {
        baseUrl?: string;
        apiKey?: string;
        preset?: string;
      },
    ) => {
      try {
        const baseUrl = (payload.baseUrl ?? '').trim();
        const apiKey = (payload.apiKey ?? '').trim();
        if (!baseUrl) return { ok: false, error: 'baseUrl obrigatorio.' };
        if (!apiKey) return { ok: false, error: 'apiKey obrigatorio.' };

        const preset = payload.preset
          ? (payload.preset as OpenAiCompatiblePreset)
          : undefined;
        const probe = await probeOpenAiCompatibleModels(baseUrl, apiKey, preset);
        if (!probe.ok) {
          return {
            ok: false,
            error: probe.error ?? `HTTP ${probe.status ?? 'unknown'} on ${probe.url}.`,
          };
        }

        return { ok: true, models: probe.models?.length ?? 0 };
      } catch (err) {
        logger.error({ err }, 'provider:test-openai-compatible failed');
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Erro desconhecido',
        };
      }
    },
  );

  ipcMain.handle(
    'provider:connect',
    async (
      _event,
      payload: {
        provider: OrchestratorProvider;
        apiKey?: string;
        baseUrl?: string;
        preset?: string; // OpenAI-compatible preset id
      },
    ) => {
      try {
        let mustSyncCodex = false;

        if (payload.provider === 'zai' || payload.provider === 'minimax') {
          if (!payload.apiKey || payload.apiKey.trim().length === 0) {
            const label = payload.provider === 'zai' ? 'Z.ai' : 'MiniMax';
            return { error: `apiKey obrigatorio para ${label}.` };
          }
          // SPEC-004 §5.8: claude-compat-sdk vault ref convention (3-level naming).
          // Both Z.ai and MiniMax share the same write pattern; only the keys differ.
          const cfg = COMPAT_VAULT_REFS[payload.provider];
          await setSecret(cfg.vaultKey, payload.apiKey.trim());
          setSetting(cfg.settingKey, cfg.vaultKey);
          // Anthropic-compat hosts: no Codex wrapper depends on them.
        } else if (payload.provider === 'ollama') {
          const baseUrl =
            (payload.baseUrl ?? '').trim() || 'http://localhost:11434';
          setSetting('orchestrator_ollama_base_url', baseUrl);
        } else if (payload.provider === 'lmstudio') {
          const baseUrl =
            (payload.baseUrl ?? '').trim() || 'http://localhost:1234';
          setSetting('orchestrator_lmstudio_base_url', baseUrl);
        } else if (payload.provider === 'openai-compatible') {
          if (!payload.apiKey || payload.apiKey.trim().length === 0) {
            return { error: 'apiKey obrigatorio para OpenAI-compatible.' };
          }
          if (!payload.baseUrl || payload.baseUrl.trim().length === 0) {
            return { error: 'baseUrl obrigatorio para OpenAI-compatible.' };
          }
          const presetSafe =
            payload.preset && payload.preset.length > 0
              ? payload.preset
              : 'custom';
          const vaultRef = 'ORCHESTRATOR_OPENAI_COMPAT_API_KEY';
          await setSecret(vaultRef, payload.apiKey.trim());
          setSetting('orchestrator_openai_compat_api_key_ref', vaultRef);
          setSetting(
            'orchestrator_openai_compat_base_url',
            payload.baseUrl.trim(),
          );
          setSetting('orchestrator_openai_compat_preset', presetSafe);
          // OpenAI-compatible secrets may be exposed via Codex MCP wrappers if
          // the user has configured downstream MCPs that depend on them, so we
          // re-sync the Codex config (SPEC #57).
          mustSyncCodex = true;
        } else if (payload.provider === 'vertex-ai') {
          // SPEC-003 §7.2 / §7.3: store key under ORCHESTRATOR_VERTEX_API_KEY
          // and persist auth mode. No baseUrl, location, or projectId is needed
          // for Agent Platform / Vertex express-mode API-key auth.
          // apiKey is REQUIRED on first connect, OPTIONAL on update (when a vault
          // ref already exists).
          const vaultRef = 'ORCHESTRATOR_VERTEX_API_KEY';
          const existingRef = getSetting('orchestrator_vertex_api_key_ref');
          const hasNewKey =
            typeof payload.apiKey === 'string' && payload.apiKey.trim().length > 0;
          if (!hasNewKey && !existingRef) {
            return { error: 'apiKey obrigatorio para Vertex Gemini.' };
          }
          if (hasNewKey) {
            await setSecret(vaultRef, payload.apiKey!.trim());
            setSetting('orchestrator_vertex_api_key_ref', vaultRef);
          }
          // Clear legacy values from the first implementation. Passing these
          // with apiKey causes @google/genai to throw before the request starts.
          setSetting('orchestrator_vertex_location', '');
          setSetting('orchestrator_vertex_project_id', '');
          // R4 / SPEC §7.1: only one auth mode supported today; ensure the
          // settings row carries it so future code paths can read a value.
          const existingAuthMode = getSetting('orchestrator_vertex_auth_mode');
          if (!existingAuthMode || existingAuthMode.trim().length === 0) {
            setSetting('orchestrator_vertex_auth_mode', 'api-key');
          }
        } else if (payload.provider === 'anthropic') {
          // Anthropic auth lives outside this SPEC (existing getApiKey path).
          return {
            error:
              'Anthropic auth is managed via the Vault page, not this handler.',
          };
        } else if (payload.provider === 'codex') {
          // Codex OAuth happens via `codex login` (existing CodexSection flow).
          return {
            error:
              'Codex login is handled by the Codex CLI; use codex:open-login.',
          };
        } else {
          return { error: `Unknown provider: ${String(payload.provider)}` };
        }

        invalidateProviderStatusCache();
        if (mustSyncCodex) {
          try {
            await syncCodexMcpConfig();
          } catch (err) {
            logger.warn(
              { err },
              'syncCodexMcpConfig failed after provider:connect',
            );
          }
        }
        return { ok: true };
      } catch (err) {
        logger.error({ err }, 'provider:connect failed');
        return {
          error: err instanceof Error ? err.message : 'Erro desconhecido',
        };
      }
    },
  );

  ipcMain.handle(
    'provider:disconnect',
    async (_event, payload: { provider: OrchestratorProvider }) => {
      try {
        let mustSyncCodex = false;

        if (payload.provider === 'zai' || payload.provider === 'minimax') {
          // SPEC-004 §5.8: claude-compat-sdk disconnect (mirror of connect path).
          const cfg = COMPAT_VAULT_REFS[payload.provider];
          const vaultRef = getSetting(cfg.settingKey);
          if (vaultRef) {
            await deleteSecret(vaultRef);
          }
          setSetting(cfg.settingKey, '');
        } else if (payload.provider === 'ollama') {
          setSetting('orchestrator_ollama_base_url', '');
        } else if (payload.provider === 'lmstudio') {
          setSetting('orchestrator_lmstudio_base_url', '');
        } else if (payload.provider === 'openai-compatible') {
          const vaultRef = getSetting('orchestrator_openai_compat_api_key_ref');
          if (vaultRef) {
            await deleteSecret(vaultRef);
          }
          setSetting('orchestrator_openai_compat_api_key_ref', '');
          setSetting('orchestrator_openai_compat_base_url', '');
          setSetting('orchestrator_openai_compat_preset', '');
          mustSyncCodex = true;
        } else if (payload.provider === 'vertex-ai') {
          // SPEC-003 §7.3 line 355: drop vault entry + clear the 3 settings;
          // auth_mode stays 'api-key' (it's the only supported value today).
          const vaultRef = getSetting('orchestrator_vertex_api_key_ref');
          if (vaultRef) {
            await deleteSecret(vaultRef);
          }
          setSetting('orchestrator_vertex_api_key_ref', '');
          setSetting('orchestrator_vertex_location', '');
          setSetting('orchestrator_vertex_project_id', '');
        } else if (payload.provider === 'anthropic') {
          return {
            error:
              'Anthropic auth is managed via the Vault page, not this handler.',
          };
        } else if (payload.provider === 'codex') {
          return {
            error:
              'Codex disconnect is handled by `codex logout`; not via this handler.',
          };
        } else {
          return { error: `Unknown provider: ${String(payload.provider)}` };
        }

        invalidateProviderStatusCache();
        if (mustSyncCodex) {
          try {
            await syncCodexMcpConfig();
          } catch (err) {
            logger.warn(
              { err },
              'syncCodexMcpConfig failed after provider:disconnect',
            );
          }
        }
        return { ok: true };
      } catch (err) {
        logger.error({ err }, 'provider:disconnect failed');
        return {
          error: err instanceof Error ? err.message : 'Erro desconhecido',
        };
      }
    },
  );

  // SPEC-003 §7.3 / §8 (Sprint 1, S1.7): explicit Vertex Gemini test handler.
  //
  // Contract: { ok: true; models?: number } | { ok: false; error: string }.
  // The handler:
  //   - resolves an API key from payload or vault (never logs it);
  //   - sends a minimal non-tool prompt with maxOutputTokens=8;
  //   - bounds the wall clock with a 15s AbortController;
  //   - normalizes errors via normalizeGoogleGenAiError (no raw SDK error
  //     bleeding through to the user, R4).
  ipcMain.handle(
    'provider:test-vertex-ai',
    async (
      _event,
      payload: {
        apiKey?: string;
        model?: string;
      },
    ): Promise<
      { ok: true; models?: number } | { ok: false; error: string }
    > => {
      // Lazy-load both modules so a renderer typecheck never pulls them in.
      const { GoogleGenAI } = await import('@google/genai');
      const { normalizeGoogleGenAiError } = await import(
        './lion-sdk/adapters/google-genai-errors'
      );

      try {
        // Resolve API key: explicit payload wins, fall back to vault.
        let apiKey = (payload.apiKey ?? '').trim();
        if (!apiKey) {
          const vaultRef = getSetting('orchestrator_vertex_api_key_ref');
          if (vaultRef) {
            const stored = await getSecret(vaultRef);
            if (stored) apiKey = stored;
          }
        }
        if (!apiKey) {
          return {
            ok: false,
            error: 'Google API key not configured. Connect Vertex Gemini first.',
          };
        }

        const model =
          (payload.model ?? '').trim().length > 0
            ? payload.model!.trim()
            : 'gemini-3-flash-preview';

        // 15 second wall clock per SPEC §8 line 393.
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15_000);
        try {
          // Agent Platform / Vertex express-mode API-key auth. Do not pass
          // location/project with apiKey: @google/genai treats them as mutually
          // exclusive and fails before issuing the request.
          const client = new GoogleGenAI({
            apiKey,
            vertexai: true,
          });
          await client.models.generateContent({
            model,
            contents: 'Respond with OK.',
            config: {
              maxOutputTokens: 8,
              abortSignal: controller.signal,
            },
          });
          // Per SPEC §8 lines 364-378, status checks use the static catalog;
          // we report the catalog size for parity with test-openai-compatible.
          const { VERTEX_MODEL_CATALOG } = await import(
            '../../src/constants/vertex-gemini-models'
          );
          return { ok: true, models: VERTEX_MODEL_CATALOG.length };
        } finally {
          clearTimeout(timeout);
        }
      } catch (err) {
        const normalized = normalizeGoogleGenAiError(err);
        // R4: NEVER log apiKey or auth headers. We only log normalized fields.
        logger.warn(
          {
            provider: 'vertex-ai',
            model: payload.model,
            code: normalized.code,
            status: normalized.status,
          },
          'provider:test-vertex-ai failed',
        );
        return { ok: false, error: normalized.userMessage };
      }
    },
  );

  // ---- Knowledge Base ----
  ipcMain.handle(
    'knowledge:upload',
    async (
      _event,
      payload: {
        agentId: string;
        filePath: string;
        config: {
          strategy: string;
          chunkSize: number;
          chunkOverlap: number;
          title?: string;
        };
      },
    ) => {
      const win = getMainWindow();
      const emitProgress = (data: {
        sourceId: string;
        stage: string;
        progress: number;
      }) => {
        win?.webContents.send('knowledge:ingestion:progress', data);
      };
      return ingestDocument(
        {
          ...payload,
          config: {
            ...payload.config,
            strategy: payload.config.strategy as
              | 'recursive'
              | 'semantic'
              | 'page'
              | 'markdown'
              | 'csv'
              | 'agentic',
          },
        },
        emitProgress,
      );
    },
  );

  ipcMain.handle(
    'knowledge:reprocess',
    async (
      _event,
      payload: {
        sourceId: string;
        strategy: string;
        chunkSize: number;
        chunkOverlap: number;
      },
    ) => {
      const win = getMainWindow();
      const emitProgress = (data: {
        sourceId: string;
        stage: string;
        progress: number;
      }) => {
        win?.webContents.send('knowledge:ingestion:progress', data);
      };
      await reprocessDocument(
        payload.sourceId,
        payload.strategy as
          | 'recursive'
          | 'semantic'
          | 'page'
          | 'markdown'
          | 'csv'
          | 'agentic',
        payload.chunkSize,
        payload.chunkOverlap,
        emitProgress,
      );
      return getKnowledgeSource(payload.sourceId);
    },
  );

  ipcMain.handle(
    'knowledge:delete',
    async (_event, payload: { sourceId: string }) => {
      deleteKnowledgeSource(payload.sourceId);
      return { success: true };
    },
  );

  ipcMain.handle(
    'knowledge:list',
    async (_event, payload: { agentId: string }) => {
      return getKnowledgeSources(payload.agentId);
    },
  );

  ipcMain.handle(
    'knowledge:search',
    async (_event, payload: { agentId: string; query: string }) => {
      return hybridKnowledgeSearch(payload.agentId, payload.query);
    },
  );

  ipcMain.handle(
    'knowledge:benchmark:start',
    async (
      _event,
      payload: {
        sourceIds: string[];
        agentId: string;
        config: {
          totalQuestions: number;
          modelJudge: 'sonnet' | 'opus';
          threshold: number;
        };
      },
    ) => {
      const benchmarkId = crypto.randomUUID();
      // Create benchmark record
      insertKnowledgeBenchmark({
        id: benchmarkId,
        sourceId: payload.sourceIds[0],
        agentId: payload.agentId,
        status: 'running',
        totalQuestions: payload.config.totalQuestions,
        modelJudge: payload.config.modelJudge,
        questions: [],
        results: {},
      });

      // Fire and forget - runs in background
      const win = getMainWindow();
      runBenchmarkPipeline(benchmarkId, payload, win).catch((err) => {
        logger.error({ err, benchmarkId }, 'Benchmark pipeline failed');
        updateKnowledgeBenchmark(benchmarkId, {
          status: 'failed',
          completedAt: new Date().toISOString(),
        });
        win?.webContents.send('knowledge:benchmark:progress', {
          benchmarkId,
          stage: `Erro: ${err instanceof Error ? err.message : String(err)}`,
          current: 0,
          total: 0,
          done: true,
        });
      });

      return { benchmarkId };
    },
  );

  ipcMain.handle(
    'knowledge:benchmark:status',
    async (_event, payload: { benchmarkId: string }) => {
      const benchmark = getKnowledgeBenchmark(payload.benchmarkId);
      if (!benchmark)
        return { status: 'failed', progress: 0, currentStage: 'not_found' };
      return {
        status: benchmark.status,
        progress: benchmark.status === 'completed' ? 100 : 0,
        currentStage: benchmark.status,
        result:
          benchmark.status === 'completed' ? benchmark.results : undefined,
      };
    },
  );

  ipcMain.handle(
    'knowledge:config:get',
    async (_event, payload: { agentId: string }) => {
      const config = getKnowledgeAgentConfig(payload.agentId);
      if (!config) {
        return {
          agentId: payload.agentId,
          hydeEnabled: true,
          hydeThreshold: 0.5,
          minScore: 0.4,
          defaultStrategy: 'recursive',
          rerankEnabled: true,
          rerankTopK: 3,
          searchTopK: 20,
        };
      }
      return config;
    },
  );

  ipcMain.handle(
    'knowledge:config:update',
    async (
      _event,
      payload: {
        agentId: string;
        config: Partial<{
          hydeEnabled: boolean;
          hydeThreshold: number;
          minScore: number;
          defaultStrategy: string;
          rerankEnabled: boolean;
          rerankTopK: number;
          searchTopK: number;
        }>;
      },
    ) => {
      upsertKnowledgeAgentConfig(payload.agentId, payload.config);
      return getKnowledgeAgentConfig(payload.agentId);
    },
  );

  // ---- Personal Tasks ----
  ipcMain.handle(
    'tasks:list',
    (
      _event,
      filters?: {
        status?: string;
        category?: string;
        priority?: string;
        period?: 'last30' | 'last90' | 'all';
      },
    ) => {
      return getAllTasks(filters);
    },
  );

  ipcMain.handle('tasks:get', (_event, id: string) => {
    return getTask(id);
  });

  ipcMain.handle(
    'tasks:create',
    (
      _event,
      task: {
        title: string;
        description?: string;
        category?: string;
        priority?: string;
        due_date?: string;
      },
    ) => {
      return insertTask(task);
    },
  );

  ipcMain.handle(
    'tasks:update',
    (_event, id: string, updates: Record<string, unknown>) => {
      return updateTaskDb(id, updates);
    },
  );

  ipcMain.handle('tasks:delete', (_event, id: string) => {
    deleteTaskDb(id);
  });

  ipcMain.handle('tasks:categories', () => {
    return getTaskCategories();
  });

  ipcMain.handle('tasks:pending-due-count', () => {
    return getPendingTasksDueCount();
  });

  // ---- Harness ----
  ipcMain.handle(
    'harness:create-project',
    async (
      _event,
      data: {
        name: string;
        description?: string;
        projectPath: string;
        specText?: string;
        specFilePath?: string;
        config: {
          maxRoundsPerSprint: number;
          usePlaywright: boolean;
          evaluatorAgentId: string;
          plannerAgentId: string;
          stack: string[];
          plannerOutputFormat?: 'json' | 'markdown';
        };
      },
    ) => {
      // Validate project path exists before creating
      if (!fs.existsSync(data.projectPath)) {
        return {
          error: `Caminho do projeto nao existe: ${data.projectPath}. Crie o diretorio primeiro.`,
        };
      }

      // Resolve spec content: from file path or inline text
      let specContent: string;
      if (data.specFilePath) {
        if (!fs.existsSync(data.specFilePath)) {
          return {
            error: `Arquivo da SPEC nao encontrado: ${data.specFilePath}`,
          };
        }
        specContent = fs.readFileSync(data.specFilePath, 'utf-8');
      } else if (data.specText) {
        specContent = data.specText;
      } else {
        return {
          error: 'Informe o caminho do arquivo da SPEC ou o conteudo da SPEC.',
        };
      }

      const project = insertHarnessProject({
        name: data.name,
        description: data.description,
        projectPath: data.projectPath,
        specPath: '',
        config: data.config,
      });

      const projectDir = resolveHarnessProjectDir(project);
      const specPath = path.join(projectDir, 'spec.md');
      fs.writeFileSync(specPath, specContent, 'utf-8');

      updateHarnessProject(project.id, { specPath });

      return { projectId: project.id };
    },
  );

  ipcMain.handle('harness:plan', (_event, projectId: string) => {
    return withHarnessEngine(getHarnessEngine, (engine) => {
      engine.plan(projectId).catch((err) => {
        logger.error({ err, projectId }, 'Plan failed');
      });
    });
  });

  ipcMain.handle('harness:approve-sprints', (_event, projectId: string) => {
    // F5: status puro vai por setProjectStatus (emit IPC + tipo seguro).
    setProjectStatus(projectId, 'ready');
    // Automatically start execution after approval
    return withHarnessEngine(getHarnessEngine, (engine) => {
      engine.run(projectId).catch((err) => {
        logger.error({ err, projectId }, 'Run after approval failed');
      });
    });
  });

  ipcMain.handle(
    'harness:regenerate-sprints',
    (_event, projectId: string, feedback: string) => {
      return withHarnessEngine(getHarnessEngine, (engine) => {
        engine.regenerate(projectId, feedback).catch((err) => {
          logger.error({ err, projectId }, 'Regenerate failed');
        });
      });
    },
  );

  ipcMain.handle('harness:run', (_event, projectId: string) => {
    return withHarnessEngine(getHarnessEngine, (engine) => {
      engine.run(projectId).catch((err) => {
        logger.error({ err, projectId }, 'Run failed');
      });
    });
  });

  ipcMain.handle('harness:pause', (_event, projectId: string) => {
    return withHarnessEngine(getHarnessEngine, (engine) => {
      engine.pause(projectId);
    });
  });

  ipcMain.handle('harness:resume', (_event, projectId: string) => {
    return withHarnessEngine(getHarnessEngine, (engine) => {
      engine.resume(projectId);
    });
  });

  ipcMain.handle('harness:abort', (_event, projectId: string) => {
    return withHarnessEngine(getHarnessEngine, (engine) => {
      engine.abort(projectId);
    });
  });

  ipcMain.handle('harness:delete-project', (_event, projectId: string) => {
    // Abort if running
    const engine = getHarnessEngine();
    if (engine) {
      try {
        engine.abort(projectId);
      } catch {
        /* not running, that's fine */
      }
    }
    // Delete from DB (rounds, sprints, project). Project-owned docs/artifacts are left in place.
    deleteHarnessProject(projectId);
    logger.info({ projectId }, 'Harness project deleted via IPC');
  });

  ipcMain.handle('harness:get-project', (_event, projectId: string) => {
    return getHarnessProject(projectId);
  });

  ipcMain.handle('harness:list-projects', () => {
    return listHarnessProjects();
  });

  ipcMain.handle('harness:get-sprints', (_event, projectId: string) => {
    return getHarnessSprints(projectId);
  });

  ipcMain.handle('harness:get-rounds', (_event, sprintId: string) => {
    return getHarnessRounds(sprintId);
  });

  ipcMain.handle(
    'harness:get-evaluation',
    (_event, projectId: string, sprintId: string) => {
      const project = getHarnessProject(projectId);
      if (!project) return null;
      const evalPath = path.join(
        resolveHarnessSprintArtifactDir(project, sprintId),
        'evaluation.json',
      );
      const legacyEvalPath = path.join(
        getLegacyHarnessSprintArtifactDir(projectId, sprintId),
        'evaluation.json',
      );
      // Read-only compatibility fallback for evaluations written before Sprint 1.
      // New evaluation writes stay under resolveHarnessSprintArtifactDir(project, ...).
      const resolvedPath = fs.existsSync(evalPath) ? evalPath : legacyEvalPath;
      try {
        const content = fs.readFileSync(resolvedPath, 'utf-8');
        return JSON.parse(content);
      } catch {
        return null;
      }
    },
  );

  ipcMain.handle(
    'harness:get-sprint-json',
    (_event, projectId: string, sprintJsonId: string) => {
      const project = getHarnessProject(projectId);
      if (!project) return null;
      const sprintsJson = readHarnessSprintsJson(project);
      if (!sprintsJson) return null;
      const sprint = sprintsJson.sprints.find(
        (s: { id: string }) => s.id === sprintJsonId,
      );
      return sprint ?? null;
    },
  );

  ipcMain.handle('harness:get-sprints-json', (_event, projectId: string) => {
    const project = getHarnessProject(projectId);
    if (!project) return null;
    return readHarnessSprintsJson(project);
  });

  ipcMain.handle('harness:get-metrics', (_event, projectId: string) => {
    return getHarnessProjectMetrics(projectId);
  });

  ipcMain.handle(
    'harness:get-stream-log',
    (_event, projectId: string, sprintId: string) => {
      const engine = getHarnessEngine();
      if (!engine) return { coder: [], evaluator: [], round: 0 };
      return engine.getLatestStreamLogs(projectId, sprintId);
    },
  );

  ipcMain.handle(
    'harness:get-feedback-audit',
    (_event, projectId: string, sprintId: string) => {
      const project = getHarnessProject(projectId);
      if (!project) return [];
      const filePath = path.join(
        resolveHarnessSprintArtifactDir(project, sprintId),
        'feedback-audit.jsonl',
      );
      const legacyFilePath = path.join(
        getLegacyHarnessSprintArtifactDir(projectId, sprintId),
        'feedback-audit.jsonl',
      );
      // Read-only compatibility fallback for audits written before Sprint 1.
      // New feedback audit writes stay under resolveHarnessSprintArtifactDir(project, ...).
      const resolvedPath = fs.existsSync(filePath) ? filePath : legacyFilePath;
      if (!fs.existsSync(resolvedPath)) return [];
      try {
        return fs
          .readFileSync(resolvedPath, 'utf-8')
          .split('\n')
          .filter((line) => line.trim())
          .map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
  );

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

  // ---- Memory Graph ----
  // S7.4: handlers sempre registrados, check de flag interno em cada um.
  // Antes eram condicionalmente registrados, o que retornava
  // "channel not registered" generico no renderer quando flag desabilitada.
  const mgraphDisabled = () => ({
    error: 'mgraph desabilitado nesta build' as const,
  });
  const isMgraphEnabled = () => getSetting('mgraph_mode') === 'true';

  ipcMain.handle('mgraph:graph', () => {
    if (!isMgraphEnabled()) return mgraphDisabled();
    try {
      return buildGraphData();
    } catch (err) {
      logger.error({ err }, 'mgraph:graph failed');
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('mgraph:read', (_event, notePath: string) => {
    if (!isMgraphEnabled()) return mgraphDisabled();
    try {
      return readVaultNote(notePath);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('mgraph:search', (_event, query: string) => {
    if (!isMgraphEnabled()) return mgraphDisabled();
    try {
      return searchVault(query);
    } catch (err) {
      logger.error({ err }, 'mgraph:search failed');
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('mgraph:seed', async (_event, forceReseed?: boolean) => {
    if (!isMgraphEnabled()) return mgraphDisabled();
    const win = getMainWindow();
    try {
      const result = await seedVault(win, forceReseed === true);
      logger.info(
        { notes: result.notes, connections: result.connections },
        'Vault seed completed',
      );
    } catch (err) {
      logger.error({ err }, 'Vault seed failed');
      if (win && !win.isDestroyed()) {
        win.webContents.send('mgraph:seed-progress', {
          processed: 0,
          total: 0,
          notesCreated: 0,
        });
      }
    }
  });

  ipcMain.handle('mgraph:stats', () => {
    if (!isMgraphEnabled()) return mgraphDisabled();
    try {
      return getVaultStats();
    } catch (err) {
      logger.error({ err }, 'mgraph:stats failed');
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('mgraph:list-notes', (_event, type: string) => {
    if (!isMgraphEnabled()) return mgraphDisabled();
    try {
      return listNotesByType(type);
    } catch (err) {
      logger.error({ err }, 'mgraph:list-notes failed');
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(
    'mgraph:delete-note',
    (_event, notePath: string, options?: { force?: boolean }) => {
      if (!isMgraphEnabled()) return mgraphDisabled();
      try {
        return deleteVaultNote(notePath, options);
      } catch (err) {
        logger.error({ err }, 'mgraph:delete-note failed');
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  ipcMain.handle('mgraph:note-backlinks', (_event, notePath: string) => {
    if (!isMgraphEnabled()) return mgraphDisabled();
    try {
      return findBacklinks(notePath);
    } catch (err) {
      logger.error({ err }, 'mgraph:note-backlinks failed');
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ---- Ingest ----

  ipcMain.handle(
    'mgraph:ingest-file',
    async (_event, filePath: string, fileName: string) => {
      if (!isMgraphEnabled()) return mgraphDisabled();
      try {
        return await ingestFile(filePath, fileName);
      } catch (err) {
        logger.error({ err }, 'mgraph:ingest-file failed');
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle('mgraph:ingest-url', async (_event, url: string) => {
    if (!isMgraphEnabled()) return mgraphDisabled();
    try {
      return await ingestUrl(url);
    } catch (err) {
      logger.error({ err }, 'mgraph:ingest-url failed');
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(
    'mgraph:ingest-text',
    async (_event, text: string, title?: string) => {
      if (!isMgraphEnabled()) return mgraphDisabled();
      try {
        return await ingestText(text, title);
      } catch (err) {
        logger.error({ err }, 'mgraph:ingest-text failed');
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle('mgraph:ingest-resume', async (_event, jobId: string) => {
    if (!isMgraphEnabled()) return mgraphDisabled();
    try {
      return await resumeIngestJob(jobId);
    } catch (err) {
      logger.error({ err }, 'mgraph:ingest-resume failed');
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('mgraph:ingest-history', () => {
    if (!isMgraphEnabled()) return [];
    try {
      return getIngestHistory();
    } catch (err) {
      logger.error({ err }, 'mgraph:ingest-history failed');
      return [];
    }
  });

  ipcMain.handle('mgraph:ingest-cancel', (_event, jobId: string) => {
    if (!isMgraphEnabled()) return mgraphDisabled();
    cancelIngest(jobId);
    return { ok: true as const };
  });

  ipcMain.handle('mgraph:ingest-estimate', async (_event, filePath: string) => {
    if (!isMgraphEnabled()) return mgraphDisabled();
    try {
      return await estimateIngestFile(filePath);
    } catch (err) {
      logger.error({ err }, 'mgraph:ingest-estimate failed');
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('mgraph:ingest-discard', (_event, jobId: string) => {
    if (!isMgraphEnabled()) return mgraphDisabled();
    try {
      discardPartialJob(jobId);
      return { ok: true as const };
    } catch (err) {
      logger.error({ err }, 'mgraph:ingest-discard failed');
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('mgraph:ingest-accept', (_event, jobId: string) => {
    if (!isMgraphEnabled()) return mgraphDisabled();
    try {
      acceptPartialJob(jobId);
      return { ok: true as const };
    } catch (err) {
      logger.error({ err }, 'mgraph:ingest-accept failed');
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('mgraph:ingest-settings', () => {
    if (!isMgraphEnabled()) return mgraphDisabled();
    return {
      visionModel:
        (getSetting('ingest_vision_model') as string) || 'claude-sonnet-4-6',
      extractionModel:
        (getSetting('ingest_extraction_model') as string) ||
        'claude-sonnet-4-6',
      sttProvider: (getSetting('ingest_stt_provider') as string) || 'whisper',
      maxFileSizeMb: Number(getSetting('ingest_max_file_size_mb')) || 100,
      maxChunks: Number(getSetting('ingest_max_chunks')) || 30,
      autoConfirm: getSetting('ingest_auto_confirm') === 'true',
      pdfExtractor: (getSetting('ingest_pdf_extractor') as string) || 'auto',
      urlLevel: Number(getSetting('ingest_url_level')) || 3,
    };
  });

  ipcMain.handle(
    'mgraph:ingest-settings-update',
    (_event, settings: Record<string, string>) => {
      if (!isMgraphEnabled()) return mgraphDisabled();
      for (const [key, value] of Object.entries(settings)) {
        const settingKey = `ingest_${key.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())}`;
        setSetting(settingKey, String(value));
      }
      return { ok: true as const };
    },
  );

  // Ensure vault structure exists if mgraph is enabled (one-time bootstrap).
  if (isMgraphEnabled()) {
    createVaultStructure();
    logger.info('Memory Graph handlers registered (enabled)');
  } else {
    logger.info(
      'Memory Graph handlers registered (disabled — handlers return error)',
    );
  }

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

  ipcMain.handle('pipeline:get-conversation-phases', () => {
    // dev-v2: importado de src/types/pipeline.ts (mesmo set usado pelo
    // engine em getConversationPhases(project)). Sem este campo, o renderer
    // caia no fallback DEV_CONVERSATION_PHASES e bloqueava o input em fases
    // como 11/13/15 que existem so no dev-v2.
    return {
      security: Array.from(SECURITY_CONVERSATION_PHASES),
      dev: Array.from(DEV_CONVERSATION_PHASES),
      architecture: Array.from(ARCHITECTURE_CONVERSATION_PHASES),
      developmentV2: Array.from(DEVELOPMENT_V2_CONVERSATION_PHASES),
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
        const resolvedType = data.pipelineType ?? 'development';
        const needsDocsId =
          resolvedType === 'feature' ||
          resolvedType === 'security' ||
          resolvedType === 'development-v2';
        const pipelineDocsId = needsDocsId ? generatePipelineDocsId() : null;

        const baseConfig: HarnessConfig = {
          maxRoundsPerSprint: 3,
          usePlaywright: false,
          evaluatorAgentId: 'harness-evaluator',
          plannerAgentId: 'harness-planner',
          stack: [],
        };

        if (resolvedType === 'development-v2' && pipelineDocsId) {
          baseConfig.openDesign = {
            enabled: true,
            runId: pipelineDocsId,
            pipelineDocsId,
          };
        }

        const project = insertHarnessProject({
          name: data.name,
          description: data.description ?? '',
          projectPath: data.projectPath,
          specPath: data.specPath ?? '',
          config: baseConfig,
          pipelineType: resolvedType,
          pipelineDocsId,
        });
        if (pipelineDocsId) {
          const sprintsMigration = migrateHarnessSprintsToPipelineDocs(
            project,
            pipelineDocsId,
          );
          if (sprintsMigration.status !== 'source-missing') {
            updateHarnessProject(project.id, {
              sprintsJsonPath: sprintsMigration.pathToPersist,
            });
          }
          logger.info(
            { projectId: project.id, pipelineDocsId, sprintsMigration },
            'pipeline:create-project applied sprints path migration/registration',
          );
        }
        updateHarnessProjectPipelineMeta(project.id, {
          pipelineStartPhase: data.startPhase,
          pipelineCurrentPhase: data.startPhase,
          prdPath: data.prdPath ?? null,
          status: 'idle',
        });
        getPipelineDocsContext(data.projectPath, pipelineDocsId);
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
        deleteHarnessProject(projectId);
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
      // BUG-19 (extensao): dev-v2 tem fase 14 (Sprint Validator) que nao
      // existe nas outras pipelines. Sem este case explicito caia no
      // DEV_CONVERSATION_PHASES e o `awaitingUser` virava false no rehydrate,
      // escondendo o botao "Aprovar" mesmo apos o agente terminar.
      const conversationSet =
        p.pipelineType === 'security'
          ? SECURITY_CONVERSATION_PHASES
          : p.pipelineType === 'architecture-review'
            ? ARCHITECTURE_CONVERSATION_PHASES
            : p.pipelineType === 'development-v2'
              ? DEVELOPMENT_V2_CONVERSATION_PHASES
              : DEV_CONVERSATION_PHASES;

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

  // ---- Codex CLI ----
  ipcMain.handle('codex:status', async () => {
    const { isCodexAvailable } = await import('./codex-bridge');
    return isCodexAvailable();
  });

  ipcMain.handle('codex:test', async () => {
    const { spawn } = await import('child_process');
    const { resolveCodexBinary } = await import('./codex-bridge');
    const resolvedPath = await resolveCodexBinary();
    const customPath =
      resolvedPath || getSetting('codex_binary_path') || 'codex';
    const useShell =
      process.platform === 'win32' && customPath.toLowerCase().endsWith('.cmd');

    return new Promise<{ ok: boolean; message: string }>((resolve) => {
      const child = spawn(customPath, ['login', 'status'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: useShell,
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString();
      });
      child.stderr.on('data', (d: Buffer) => {
        err += d.toString();
      });
      const timeout = setTimeout(() => {
        child.kill();
        resolve({ ok: false, message: 'Timeout — codex nao respondeu' });
      }, 10_000);
      child.on('close', (code: number | null) => {
        clearTimeout(timeout);
        if (code === 0)
          resolve({ ok: true, message: out.trim() || 'Logged in' });
        else
          resolve({
            ok: false,
            message: (err || out).trim() || `codex login status exited ${code}`,
          });
      });
      child.on('error', (e: Error) => {
        clearTimeout(timeout);
        resolve({ ok: false, message: `Erro ao executar codex: ${e.message}` });
      });
    });
  });

  ipcMain.handle('codex:open-login', async () => {
    // SPEC-onboarding §11.5 — respect codex_binary_path and escape per platform.
    const { spawn } = await import('child_process');
    const {
      resolveCodexBinary,
      shellEscapePOSIX,
      appleScriptEscape,
      cmdQuote,
    } = await import('./codex-bridge');

    const resolvedPath = await resolveCodexBinary();
    const binaryPath = resolvedPath || getSetting('codex_binary_path') || 'codex';
    const platform = process.platform;

    if (platform === 'darwin') {
      // Two-layer escape: POSIX (for the shell inside Terminal) then AppleScript
      // (for the osascript "..." string literal).
      const shellCmd = `${shellEscapePOSIX(binaryPath)} login`;
      const asExpr = `tell application "Terminal" to do script "${appleScriptEscape(shellCmd)}"`;
      spawn('osascript', ['-e', asExpr]);
    } else if (platform === 'win32') {
      // `start ""` uses an empty title so cmd.exe does not misinterpret the
      // next quoted argument as the window title.
      // shell: false always — we spawn cmd.exe directly with explicit argv;
      // setting shell: true would wrap the whole call in another `cmd /c`,
      // double-interpreting the cmdQuote(binaryPath) escaping. The `.cmd`
      // distinction in codex:test exists because there Node spawns the binary
      // itself (which may BE a .cmd, requiring shell resolution); here the
      // program is always cmd.exe and the .cmd is just an argument.
      spawn(
        'cmd',
        ['/c', 'start', '""', 'cmd', '/k', `${cmdQuote(binaryPath)} login`],
        { detached: true, shell: false },
      );
    } else {
      // Linux: POSIX-escape for bash; fallback to xterm if gnome-terminal absent.
      const shellCmd = `${shellEscapePOSIX(binaryPath)} login; exec bash`;
      const term = spawn('gnome-terminal', ['--', 'bash', '-c', shellCmd], {
        detached: true,
      });
      term.on('error', () => {
        spawn('xterm', ['-e', 'bash', '-c', shellCmd], { detached: true });
      });
    }
    return { ok: true };
  });

  ipcMain.handle('codex:set-binary-path', async (_event, path: string) => {
    setSetting('codex_binary_path', path);
    return { ok: true };
  });

  // SPEC-codex-windows-fix.md Camada 2: handlers do fluxo de consent + prep.
  ipcMain.handle(
    'codex:check-prep-needed',
    async (_event, projectPath: string) => {
      const { checkProjectNeedsPrep } = await import('./codex-windows-prep');
      return checkProjectNeedsPrep(projectPath);
    },
  );

  ipcMain.handle('codex:apply-prep', async (_event, repoRoot: string) => {
    const { applyPrepWithConsent } = await import('./codex-windows-prep');
    return applyPrepWithConsent(repoRoot);
  });

  ipcMain.handle(
    'codex:grant-consent',
    async (_event, payload: { repoRoot: string; action: 'skip' }) => {
      const { grantSkipConsent } = await import('./codex-windows-prep');
      if (payload.action === 'skip') {
        grantSkipConsent(payload.repoRoot);
        return { ok: true };
      }
      return { ok: false, error: 'Unsupported action' };
    },
  );

  // ---- Open Design ----
  ipcMain.handle('open-design:preflight', async () => {
    const { preflight } = await import('./open-design/installer');
    return preflight();
  });

  ipcMain.handle(
    'open-design:setup',
    async (_event, projectId: string, payload: Record<string, unknown>) => {
      try {
        const { setOpenDesignConfig } = await import('./open-design/config');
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
      await import('./open-design/boot-installer');
    return getBootInstallStatus();
  });

  ipcMain.handle('open-design:boot-install-retry', async () => {
    try {
      const { retryBootInstall } = await import('./open-design/boot-installer');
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
          await import('./open-design/session-config');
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
          await import('./open-design/session-config');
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
        const { ensureSession } = await import('./open-design/bootstrap');
        return await ensureSession(projectId);
      } catch (err) {
        logger.error({ err, projectId }, 'open-design:ensure-session failed');
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle('open-design:start', async (_event, projectId: string) => {
    try {
      const { start } = await import('./open-design/manager');
      return start(projectId);
    } catch (err) {
      logger.error({ err, projectId }, 'open-design:start failed');
      return { error: String(err) };
    }
  });

  ipcMain.handle('open-design:stop', async (_event, projectId: string) => {
    try {
      const { stop } = await import('./open-design/manager');
      return stop(projectId);
    } catch (err) {
      logger.error({ err, projectId }, 'open-design:stop failed');
      return { error: String(err) };
    }
  });

  ipcMain.handle('open-design:restart', async (_event, projectId: string) => {
    try {
      const { restart } = await import('./open-design/manager');
      return restart(projectId);
    } catch (err) {
      logger.error({ err, projectId }, 'open-design:restart failed');
      return { error: String(err) };
    }
  });

  ipcMain.handle('open-design:status', async (_event, projectId: string) => {
    try {
      const { status } = await import('./open-design/manager');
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
          await import('./open-design/prompt-builder');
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
          await import('./open-design/prompt-builder');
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
      const { captureSnapshot } = await import('./open-design/snapshot');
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
        const { getOpenDesignConfig } = await import('./open-design/config');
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
          await import('./open-design/escape-hatch');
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
        const { getOpenDesignConfig } = await import('./open-design/config');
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
        const { getOpenDesignConfig } = await import('./open-design/config');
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

  logger.info('All IPC handlers registered');
}
