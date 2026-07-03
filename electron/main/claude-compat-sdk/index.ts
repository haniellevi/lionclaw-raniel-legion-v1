// SPEC-001 §10: Claude-compat SDK execution path (Z.ai today, future
// Anthropic-API-emulating hosts).
//
// This is structurally a COPY of `executeClaudeSdkQuery` in
// `electron/main/orchestrator.ts`. The duplication is INTENTIONAL per SPEC
// §10.5 ("copy is intentional to keep Rule #1 enforceable"). Sharing a helper
// between the two paths would force touching orchestrator.ts, which violates
// the Rule #1 / SPEC §15 guardrail that demands the Claude SDK body remain
// verbatim. The two functions live in parallel.
//
// The ONLY material differences vs the Claude SDK path:
//   1. `env` merges the current process env plus ANTHROPIC_BASE_URL,
//      ANTHROPIC_AUTH_TOKEN, and API_TIMEOUT_MS to redirect the SDK to the
//      compat host without dropping PATH.
//   2. The API key comes from the Vault entry pointed at by
//      `preset.apiKeyVaultRef` (not `getApiKey()`).
//   3. MCP server config is filtered with `surface: 'claude-compat-sdk'`.
//   4. `model` is whatever the caller selected (e.g. `glm-4.7`) and is sent to
//      the compat host as-is.
//   5. Session state lives in a module-private "lane" object scoped to the
//      compat path, since the router dispatches here only on the chat lane and
//      `desktopLane` from orchestrator.ts is not exported.
//
// Stream handling, audit, cost calculation, subagent token bookkeeping, and
// session resume/continue logic mirror `executeClaudeSdkQuery` line by line.

import { BrowserWindow } from 'electron';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { createLogger } from '../logger';
import {
  getAllAgents,
  getAgent,
  insertMessage,
  insertAuditEntry,
  createSession,
  getSetting,
  updateSessionTokens,
  getActiveChatSession,
  getSession,
  getEnabledTools,
  getSessionMessages,
  insertTaskExecution,
  getTurnIndexForUserMessage,
  getLatestUserTurnIndex,
} from '../db';
import { recordActivity, isWriteTool, deriveToolDetail } from '../activity-log';
import { setActiveAgentId } from '../knowledge-state';
import {
  completeOnboardingFromUserProfileMessage,
  extractAndProcessOnboardingData,
} from '../onboarding';
import { calculateCost } from '../pricing';
import { getSecret } from '../secrets-vault';
import { createPermissionGuard, GUARD_GATED_TOOLS } from '../permission-guard';
import { getMCPConfigForAgent } from '../mcp-manager';
import { resolveAgentQueryConfig } from '../agent-config-resolver';
import { getCachedSDKMcpServers, getDisabledSDKMcps } from '../mcp-discovery';
import {
  captureToolUse,
  captureToolResult,
  resetArtifactDetector,
} from '../artifact-detector';
import { buildSystemPrompt } from '../prompt-builder';
// (A2) secao condicional do repo ativo do turno ('' sem repo, AC-1; setada
// pelo hook F6 do orchestrator antes do despacho).
import { appendRepoGraphSection } from '../prompt-builder-repo-graph';
import { getAgentCwd, getLionClawHome } from '../paths';
import { getCodexAgentsServer } from '../codex-agents-mcp';
import {
  ensureNodeInPath,
  getClaudeCodeExecutablePath,
} from '../pipeline-shared/sdk-bootstrap';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import {
  ensureInitialSessionTitle,
  generateSessionTitle,
} from '../title-generator';
import type {
  StreamChunk,
  AuditEntry,
  AgentConfig,
  ArtifactData,
  LiveActivityEvent,
} from '../../../src/types';
import type { QueryOptions } from '../orchestrator';
import type { OrchestratorSelection } from '../orchestrator-selection';
import { makeScopedSdkSessionId } from '../sdk-session-id';
import { getClaudeCompatPreset } from './provider-presets';
import { recordCompletedMainChatTurn } from '../dreaming-turn-engine';

const logger = createLogger('claude-compat-sdk');
const COMPAT_DEFAULT_MAX_TURNS = 30;
const TOOL_INPUT_LOG_LIMIT = 1000;
const ZAI_SERVER_TOOL_REPEAT_LIMIT = 3;
const ZAI_LOOP_PRONE_SERVER_TOOLS = new Set(['webReader']);

/**
 * SPEC-008 §5.4b / §10 (F4): builds the SANITIZED child env for a Claude-compat
 * (Z.ai / MiniMax) `query()` subprocess from a resolved OrchestratorSelection.
 *
 * Shared by the compat chat session (this module) and the memory pipeline's
 * one-shot subscription invoker (`memory-pipeline/oneshot-subscription.ts`).
 *
 * SANITIZATION is the critical part (precedent: `buildZaiEnv` in
 * `agent-runtime/zai-executor.ts:52-57`): we copy `baseEnv` but DROP every
 * inherited `ANTHROPIC_*` key and `API_TIMEOUT_MS` BEFORE re-injecting the
 * subscription's own values. Without this, a stray `ANTHROPIC_API_KEY` in
 * `process.env` would leak into the subprocess and could OVERRIDE the
 * `ANTHROPIC_AUTH_TOKEN` of the subscription — silently dropping back to the
 * Anthropic API key, exactly what SPEC-008 avoids.
 *
 * The model slug is passed verbatim. MiniMax additionally needs
 * `ANTHROPIC_MODEL` + `ANTHROPIC_DEFAULT_*_MODEL` (its router keys off them);
 * Z.ai does not. `selection.baseUrl`/`selection.apiKey` are pre-populated by
 * the resolver for `runtime === 'claude-compat-sdk'`.
 */
export function buildCompatEnv(
  selection: OrchestratorSelection,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const preset = getClaudeCompatPreset(selection.provider);
  const baseUrl = selection.baseUrl ?? preset.baseUrl;
  const authToken = selection.apiKey;
  if (!authToken) {
    throw new Error(
      `buildCompatEnv: missing auth token for compat provider "${selection.provider}". ` +
        'The resolver must populate selection.apiKey for runtime=claude-compat-sdk.',
    );
  }

  // Step 1 — sanitize: copy everything EXCEPT inherited Anthropic auth/config.
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key === 'API_TIMEOUT_MS') continue;
    if (key.startsWith('ANTHROPIC_')) continue;
    sanitized[key] = value;
  }

  // Step 2 — re-inject the subscription's compat env.
  return {
    ...sanitized,
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: authToken,
    API_TIMEOUT_MS: '3000000',
    ...(selection.provider === 'minimax'
      ? {
          ANTHROPIC_MODEL: selection.model,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          ANTHROPIC_DEFAULT_SONNET_MODEL: selection.model,
          ANTHROPIC_DEFAULT_OPUS_MODEL: selection.model,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: selection.model,
        }
      : {}),
  };
}

interface CompatRunMetrics {
  sdkMessages: number;
  toolUses: number;
  mcpToolUses: number;
  serverToolUses: number;
  toolResults: number;
  compactions: number;
  lastToolName: string | null;
  serverToolUseCounts: Record<string, number>;
}

function getInputKeys(input: unknown): string[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return [];
  }
  return Object.keys(input as Record<string, unknown>);
}

function serializeToolInput(input: unknown): string {
  if (input === undefined) return '';
  try {
    return JSON.stringify(input).substring(0, TOOL_INPUT_LOG_LIMIT);
  } catch {
    return String(input).substring(0, TOOL_INPUT_LOG_LIMIT);
  }
}

function normalizeSdkMcpToggleName(name: string): string {
  if (!name.startsWith('claude.ai ')) return name;
  return name.replace(/^claude\.ai\s+/, 'claude_ai_').replace(/\s+/g, '_');
}

function getCompatDisabledSdkMcps(
  provider: OrchestratorSelection['provider'],
): string[] {
  const disabled = new Set(getDisabledSDKMcps());

  if (provider === 'zai' || provider === 'minimax') {
    for (const server of getCachedSDKMcpServers()) {
      if (!server.name.startsWith('claude.ai ')) continue;
      disabled.add(server.name);
      disabled.add(normalizeSdkMcpToggleName(server.name));
    }
  }

  return [...disabled];
}

function bumpServerToolUse(
  metrics: CompatRunMetrics,
  toolName: string,
): number {
  const count = (metrics.serverToolUseCounts[toolName] ?? 0) + 1;
  metrics.serverToolUseCounts[toolName] = count;
  return count;
}

// Module-private lane state for the Claude-compat chat path. The router only
// dispatches here on the desktop chat lane, and `desktopLane` from
// orchestrator.ts is not exported (Rule #1 forbids touching that file), so we
// maintain a parallel lane scoped to this runtime.
interface CompatLane {
  sdkActiveSessionId: string | null;
  currentAbortController: AbortController | null;
}

const compatLane: CompatLane = {
  sdkActiveSessionId: null,
  currentAbortController: null,
};

function buildCompatRuntimeSection(
  provider: OrchestratorSelection['provider'],
  providerName: string,
  model: string,
): string {
  return [
    '# Runtime ativo do orquestrador',
    '',
    '- Runtime: claude-compat-sdk',
    `- Provider: ${providerName} (${provider})`,
    `- Modelo selecionado: ${model}`,
    '',
    'Esta secao tem prioridade sobre qualquer linha generica de Runtime/Modelo em CLAUDE.md.',
    'O Claude Code / Claude Agent SDK e usado aqui apenas como transporte de orquestracao.',
    `O modelo efetivo deste turno e ${model} via ${providerName}.`,
    ...(provider === 'zai'
      ? [
          '',
          'Regras especificas para Z.ai/GLM:',
          '- Nao use ferramentas server-side embutidas do Z.ai como webReader.',
          '- Para pesquisa web, use as ferramentas normais do Claude Code quando disponiveis.',
          '- Para artefatos visuais, use os MCPs locais do LionClaw, como Excalidraw, e finalize no chat.',
          '- Nao use MCPs remotos claude.ai_* neste runtime; eles sao reservados ao Claude SDK principal.',
        ]
      : []),
    ...(provider === 'minimax'
      ? [
          '',
          'Regras especificas para MiniMax (Token Plan):',
          '- Voce esta consumindo cota de assinatura (reset 5h). Seja conciso em respostas longas.',
          '- Nao use ferramentas server-side embutidas do MiniMax se houver; use ferramentas Claude Code.',
          '- Para artefatos visuais, use MCPs locais do LionClaw (Excalidraw, etc).',
        ]
      : []),
  ].join('\n');
}

function sendStream(
  getWindow: () => BrowserWindow | null,
  silent: boolean | undefined,
  chunk: StreamChunk,
): void {
  if (silent) return;
  try {
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('chat:stream', chunk);
    }
  } catch {
    // Render frame disposed (e.g. GPU crash, window reload)
  }
}

function sendLogEntry(
  getWindow: () => BrowserWindow | null,
  entry: Omit<AuditEntry, 'id' | 'createdAt'>,
): void {
  try {
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      const liveEntry: AuditEntry = {
        id: -1,
        createdAt: new Date().toISOString(),
        ...entry,
      };
      win.webContents.send('logs:entry', liveEntry);
    }
  } catch {
    // Render frame disposed (e.g. GPU crash, window reload)
  }
}

function serializeError(error: unknown): {
  name?: string;
  message: string;
  stack?: string;
  code?: unknown;
  errno?: unknown;
  syscall?: unknown;
} {
  if (error instanceof Error) {
    const err = error as Error & {
      code?: unknown;
      errno?: unknown;
      syscall?: unknown;
    };
    return {
      name: err.name,
      message: err.message,
      stack: err.stack,
      code: err.code,
      errno: err.errno,
      syscall: err.syscall,
    };
  }

  if (typeof error === 'object' && error !== null) {
    try {
      return { message: JSON.stringify(error) };
    } catch {
      return { message: String(error) };
    }
  }

  return { message: String(error) };
}

// Exported for testing (SPEC-004 §5.6.4). The export is purely for the
// `__tests__/claude-compat-minimax-env.test.ts` suite that validates the
// MiniMax subagent model override; production callers stay within this file.
export async function buildAgentDefinitions(
  provider: OrchestratorSelection['provider'],
): Promise<Record<string, Record<string, unknown>>> {
  // Only CLOUD agents become SDK subagents.
  const agents = getAllAgents().filter(
    (a: AgentConfig) => a.isActive && a.runtime === 'cloud',
  );
  const definitions: Record<string, Record<string, unknown>> = {};

  for (const agent of agents) {
    const config = await resolveAgentQueryConfig(agent.id);

    definitions[agent.id] = {
      description: agent.description,
      tools: config.allowedTools.length > 0 ? config.allowedTools : undefined,
      prompt: config.systemPrompt || undefined,
      // MiniMax so expoe MiniMax-*; forcar undefined faz o SDK usar o model
      // top-level (MiniMax-M2.7) tambem para os subagents. Z.ai mantem
      // comportamento atual (passa model claude-* que o endpoint substitui
      // internamente). Ver SPEC-004 §5.6.4.
      model:
        provider === 'minimax'
          ? undefined
          : agent.model !== 'default'
            ? agent.model
            : undefined,
      maxTurns: config.maxTurns || undefined,
      mcpServers: config.mcpServers.length > 0 ? config.mcpServers : [],
    };
  }

  return definitions;
}

/**
 * SPEC-001 §10.4: Claude-compat SDK chat execution.
 *
 * Resolves the compat preset, reads the API key from the Vault, and runs the
 * Anthropic Agent SDK with `env` redirected to the compat host. Everything
 * else (system prompt, tools, MCPs, subagents, permissions, hooks, session
 * resume/continue, audit, cost) mirrors `executeClaudeSdkQuery`.
 */
export async function executeClaudeCompatSdkQuery(
  message: string,
  options: QueryOptions,
  getWindow: () => BrowserWindow | null,
  selection: OrchestratorSelection,
): Promise<void> {
  // ---- Resolve preset + API key ----
  const preset = getClaudeCompatPreset(selection.provider);
  const apiKey = selection.apiKey ?? (await getSecret(preset.apiKeyVaultRef));
  if (!apiKey) {
    sendStream(getWindow, options.silent, {
      type: 'error',
      error: `API key do provedor "${preset.displayName}" nao configurada. Va em Settings > External Providers.`,
    });
    return;
  }

  // ---- Session management ----
  let sessionId = options.sessionId;
  let shouldContinueSession = false;

  if (!sessionId) {
    const activeSession = getActiveChatSession();
    if (activeSession) {
      sessionId = activeSession.id;
      shouldContinueSession = true;
    } else {
      sessionId = crypto.randomUUID();
      createSession(sessionId, '');
      shouldContinueSession = false;
    }
  } else {
    const existingMessages = getSessionMessages(sessionId);
    shouldContinueSession = existingMessages.length > 0;
    if (options._forceNewSession) {
      shouldContinueSession = false;
      logger.info(
        { sessionId },
        'Forced fresh SDK session (retry after resume failure)',
      );
    } else if (!shouldContinueSession) {
      logger.info(
        { sessionId },
        'Session has no messages, starting fresh SDK session (post-compaction)',
      );
    }
  }

  const sdkSessionId = makeScopedSdkSessionId(
    `claude-compat-sdk:${selection.provider}`,
    sessionId,
  );

  sendStream(getWindow, options.silent, {
    type: 'session',
    content: sessionId,
  });

  const sendSessionStream = (chunk: StreamChunk) => {
    sendStream(getWindow, options.silent, { ...chunk, sessionId });
  };

  // SPEC K2 v2 (secao 5.2): turnIndex DERIVADO DO DB (paridade com orchestrator.ts).
  let currentTurnIndex = 0;

  // SPEC K2: emit aditivo de atividade ao vivo. v2 (secao 5.1): o corpo DELEGA ao
  // sink recordActivity (stream + persistencia); sites inalterados.
  const emitActivity = (a: LiveActivityEvent) =>
    recordActivity(sessionId, currentTurnIndex, a, sendSessionStream);

  // K1/R3 (pipe-control): turno semeado pelo drive do orquestrador NAO vira bolha de
  // user; so a resposta do assistant streama. Reutiliza o ultimo turno (NAO incrementa).
  const skipUserPersistence =
    options.origin === 'system-event' || options.skipUserMessagePersistence === true;

  if (skipUserPersistence) {
    currentTurnIndex = getLatestUserTurnIndex(sessionId);
  } else if (!options._forceNewSession) {
    const visibleUserMessage = options.displayMessage ?? message;
    const userMessageId = insertMessage(sessionId, 'user', visibleUserMessage);
    currentTurnIndex = getTurnIndexForUserMessage(sessionId, userMessageId);
    ensureInitialSessionTitle(sessionId, visibleUserMessage);
  } else {
    // Retry / _forceNewSession: reutiliza o ultimo turno (NAO incrementa).
    currentTurnIndex = getLatestUserTurnIndex(sessionId);
  }

  const agent = options.agentId
    ? getAllAgents().find((a) => a.id === options.agentId)
    : undefined;
  // For the compat path the model comes from the selection (validated by the
  // resolver). The agent-level override remains a last-ditch fallback to mirror
  // executeClaudeSdkQuery's resolution order.
  const model =
    agent?.model ||
    selection.model ||
    options.model ||
    getSetting('default_model') ||
    selection.model;

  if (options.agentId) {
    setActiveAgentId(options.agentId);
  }

  const isOnboarding = getSetting('onboarding_completed') !== 'true';
  const baseSystemPrompt = buildSystemPrompt(options.agentId, {
    mode: 'full',
    isOnboarding,
    model,
  });
  const compatRuntimeSection = buildCompatRuntimeSection(
    selection.provider,
    preset.displayName,
    model,
  );
  const fullSystemPrompt = isOnboarding
    ? baseSystemPrompt
    : appendRepoGraphSection(`${baseSystemPrompt}\n\n---\n\n${compatRuntimeSection}`);

  const permissionGuard = createPermissionGuard(getWindow, { isOnboarding });
  compatLane.currentAbortController = new AbortController();

  // Process image attachments (same as Claude SDK path)
  let finalMessage = message;
  if (options.attachments && options.attachments.length > 0) {
    const imagePaths: string[] = [];
    for (const att of options.attachments) {
      if (att.type === 'image') {
        const ext = att.mimeType.split('/')[1] || 'png';
        const tmpPath = path.join(os.tmpdir(), `lionclaw-img-${att.id}.${ext}`);
        fs.writeFileSync(tmpPath, Buffer.from(att.data, 'base64'));
        imagePaths.push(tmpPath);
      }
    }
    if (imagePaths.length > 0) {
      const imageRefs = imagePaths
        .map((p, i) => `[Imagem ${i + 1}: ${p}]`)
        .join('\n');
      finalMessage = `${imageRefs}\n\n${message || 'O usuario enviou estas imagens. Use a ferramenta Read para visualizar cada uma e responda sobre elas.'}`;
    }
  }

  if (isOnboarding) {
    logger.info(
      { promptLength: fullSystemPrompt.length, hasTools: false },
      'Onboarding: text-only prompt, no tools',
    );
  }

  // Resolve MCP server config with the compat surface filter (excludes
  // helpers tagged `visible_to='codex-lion-only'`).
  let mcpServers: any = await getMCPConfigForAgent(options.agentId, {
    surface: 'claude-compat-sdk',
  });

  // Auto-inject local-agents MCP when any local/external agent is active.
  const allAgents = getAllAgents();
  const hasLocalAgent = allAgents.some(
    (a: AgentConfig) => a.isActive && a.runtime === 'local',
  );
  const hasExternalAgent = allAgents.some(
    (a: AgentConfig) => a.isActive && a.runtime === 'external',
  );

  if (hasLocalAgent || hasExternalAgent) {
    const localAgentsPath = path.join(
      __dirname,
      '../../mcp-servers/local-agents/dist/index.js',
    );
    const resolvedPath = fs.existsSync(localAgentsPath)
      ? localAgentsPath
      : path.join(process.cwd(), 'mcp-servers/local-agents/dist/index.js');

    const lionclawHome = getLionClawHome();

    const envVars: Record<string, string> = { LIONCLAW_HOME: lionclawHome };
    if (hasExternalAgent) {
      const externalAgents = allAgents.filter(
        (a: AgentConfig) =>
          a.isActive && a.runtime === 'external' && a.externalConfig,
      );
      const keyRefs = new Set<string>();
      for (const ag of externalAgents) {
        const ref = ag.externalConfig?.apiKeyRef;
        if (ref) keyRefs.add(ref);
      }
      for (const ref of keyRefs) {
        const value = await getSecret(ref);
        if (value) envVars[ref] = value;
      }
    }

    if (mcpServers) {
      if (!mcpServers['local-agents']) {
        mcpServers['local-agents'] = {
          command: 'node',
          args: [resolvedPath],
          env: envVars,
        };
      }
    } else {
      mcpServers = {
        'local-agents': {
          command: 'node',
          args: [resolvedPath],
          env: envVars,
        },
      };
    }
  }

  // Auto-inject codex-agents in-process MCP when any codex agent is active.
  const hasCodexAgent = allAgents.some(
    (a: AgentConfig) => a.isActive && a.runtime === 'codex',
  );
  if (hasCodexAgent) {
    const codexServerConfig: McpSdkServerConfigWithInstance =
      await getCodexAgentsServer();
    if (mcpServers) {
      if (!mcpServers['codex-agents']) {
        mcpServers['codex-agents'] = codexServerConfig;
      }
    } else {
      mcpServers = { 'codex-agents': codexServerConfig };
    }
  }

  // pipeline-control (I6, cleanup "um MCP so"): a porta in-process foi removida.
  // As tools pipeline_* chegam ao orquestrador compat via o subprocess MCP
  // `lionclaw-pipeline-control` (visibleTo 'all', seam unico para todos os
  // runtimes); o gate de WRITE/caller vive em local-ipc/jsonrpc-methods.ts.

  const agentDefinitions = isOnboarding
    ? {}
    : await buildAgentDefinitions(selection.provider);
  const metrics: CompatRunMetrics = {
    sdkMessages: 0,
    toolUses: 0,
    mcpToolUses: 0,
    serverToolUses: 0,
    toolResults: 0,
    compactions: 0,
    lastToolName: null,
    serverToolUseCounts: {},
  };
  const startedAt = Date.now();

  try {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    ensureNodeInPath();
    const pathToClaudeCodeExecutable = getClaudeCodeExecutablePath();

    resetArtifactDetector();
    logger.info(
      {
        provider: selection.provider,
        model,
        sessionId,
        sdkSessionId,
        forceNewSession: !!options._forceNewSession,
        maxTurns: COMPAT_DEFAULT_MAX_TURNS,
      },
      'Claude-compat SDK query started',
    );

    let assistantContent = '';
    let inTool = false;
    let currentToolName: string | null = null;
    // SPEC K2: bookkeeping da arvore de atividade (tools + aninhamento sob o subagente ativo).
    let currentParentToolUseId: string | null = null;
    let currentToolActivityId: string | null = null;
    let toolActivitySeq = 0;
    // SPEC K2 v2 (secao 5.3): mapa tool_use_id -> toolName, preenchido no
    // assistant-block (onde nome+input existem) e usado no resultado da tool p/
    // derivar `changed`.
    const toolNameById = new Map<string, string>();
    const collectedArtifacts: ArtifactData[] = [];
    let turnInputTokens = 0;
    let turnOutputTokens = 0;
    let turnCacheReadTokens = 0;
    let turnCacheCreationTokens = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCacheReadTokens = 0;
    let totalCacheCreationTokens = 0;

    const subagentTokens = new Map<
      string,
      {
        agentId: string | null;
        agentName: string | null;
        model: string;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheCreationTokens: number;
        requestCount: number;
      }
    >();

    const taskMap = new Map<
      string,
      {
        taskId: string;
        description: string;
        agentId: string | null;
      }
    >();

    let pendingAgentId: string | null = null;
    const shouldContinueSdkSession =
      shouldContinueSession && compatLane.sdkActiveSessionId === sdkSessionId;

    // KEY DIFFERENCE vs executeClaudeSdkQuery: `env` injection redirects the
    // SDK subprocess to the compat host. The env field is documented in
    // node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts (SPEC §10.5).
    const q = query({
      prompt: finalMessage,
      options: {
        // SPEC-008 §5.4b (F4): env now built by the shared SANITIZED helper
        // `buildCompatEnv` (strips inherited ANTHROPIC_*/API_TIMEOUT_MS before
        // re-injecting). `model` is the agent/selection-resolved slug, which can
        // differ from selection.model (agent override); pass it through so the
        // MiniMax ANTHROPIC_MODEL keys stay identical to the previous behavior.
        env: buildCompatEnv({ ...selection, model, apiKey }),
        pathToClaudeCodeExecutable,
        cwd: getAgentCwd(isOnboarding),
        model,
        maxTurns: COMPAT_DEFAULT_MAX_TURNS,
        includePartialMessages: true,
        systemPrompt: isOnboarding
          ? fullSystemPrompt
          : {
              type: 'preset',
              preset: 'claude_code' as const,
              append: fullSystemPrompt,
            },
        ...(isOnboarding
          ? {
              allowedTools: [],
              settingSources: [],
            }
          : {
              // GUARD_GATED_TOOLS ficam FORA de allowedTools para roteamento ao
              // guard (ver orchestrator.ts e permission-guard.ts).
              allowedTools: getEnabledTools().filter((t) => !GUARD_GATED_TOOLS.includes(t)),
              // permissionMode 'default' (nao bypass): o bypass total agora
              // vive dentro do permission-guard (setting permission:bypass),
              // mesmo guard usado por claude-sdk e lion-sdk. Ver orchestrator.ts.
              permissionMode: 'default' as const,
              settingSources: ['project', 'user'],
              canUseTool: (tool: string, input: Record<string, unknown>) =>
                permissionGuard(tool, input),
              agents: agentDefinitions as any,
              hooks: {
                SubagentStart: [
                  {
                    hooks: [
                      async (input: Record<string, unknown>) => {
                        pendingAgentId = (input as { agent_id: string })
                          .agent_id;
                        return { continue: true };
                      },
                    ],
                  },
                ],
              },
            }),
        ...(shouldContinueSdkSession
          ? { continue: true }
          : shouldContinueSession
            ? { resume: sdkSessionId }
            : { sessionId: sdkSessionId }),
        abortController: compatLane.currentAbortController,
        stderr: (data: string) => {
          const chunk = data.trim();
          if (chunk) {
            logger.warn(
              { provider: selection.provider, model, sessionId, stderr: chunk },
              'Claude-compat SDK stderr',
            );
          }
        },
        ...(!isOnboarding && mcpServers ? { mcpServers } : {}),
      },
    });

    if (!isOnboarding) {
      const disabledSdkMcps = getCompatDisabledSdkMcps(selection.provider);
      const hasBuiltinExcalidraw =
        mcpServers && Object.keys(mcpServers).includes('excalidraw');
      if (hasBuiltinExcalidraw) {
        disabledSdkMcps.push('claude_ai_Excalidraw');
      }
      const uniqueDisabledSdkMcps = [...new Set(disabledSdkMcps)];
      if (selection.provider === 'zai' && uniqueDisabledSdkMcps.length > 0) {
        logger.info(
          {
            sessionId,
            provider: selection.provider,
            disabledSdkMcps: uniqueDisabledSdkMcps,
          },
          'Claude-compat disabling SDK-managed remote MCPs',
        );
      }
      for (const name of uniqueDisabledSdkMcps) {
        try {
          await q.toggleMcpServer(name, false);
        } catch {
          // Server may not exist anymore, ignore
        }
      }
    }

    for await (const sdkMessage of q) {
      metrics.sdkMessages += 1;
      if (sdkMessage.type === 'stream_event') {
        const event = sdkMessage.event as unknown as Record<string, unknown>;

        if (event.type === 'content_block_start') {
          const contentBlock = event.content_block as Record<string, unknown>;
          if (
            contentBlock.type === 'tool_use' ||
            contentBlock.type === 'mcp_tool_use' ||
            contentBlock.type === 'server_tool_use'
          ) {
            const rawToolName =
              (contentBlock.name as string | undefined) || 'unknown';
            currentToolName =
              contentBlock.type === 'server_tool_use'
                ? `server:${rawToolName}`
                : rawToolName;
            metrics.lastToolName = currentToolName;
            inTool = true;
            sendSessionStream({
              type: 'tool_call',
              tool: currentToolName,
              input:
                contentBlock.input &&
                typeof contentBlock.input === 'object' &&
                !Array.isArray(contentBlock.input)
                  ? (contentBlock.input as Record<string, unknown>)
                  : {},
            });

            // SPEC K2: tool START. parentId = subagente ativo (best-effort, AC-2): se o
            // parent_tool_use_id casar com o id do subagente, aninha; senao vira no de topo.
            // O proprio Task compartilha tool_use_id com o no de subagente (ja emitido em
            // task_started), entao pular para nao colidir/duplicar.
            if (currentToolName === 'Task') {
              currentToolActivityId = null;
            } else {
              currentToolActivityId = (contentBlock.id as string) || `tool-${++toolActivitySeq}`;
              emitActivity({
                id: currentToolActivityId,
                parentId: currentParentToolUseId ?? undefined,
                kind: 'tool',
                phase: 'start',
                label: currentToolName,
                status: 'running',
                toolName: currentToolName,
                startedAt: new Date().toISOString(),
              });
            }

            if (contentBlock.type === 'server_tool_use') {
              logger.info(
                {
                  sessionId,
                  provider: selection.provider,
                  model,
                  toolUseId: contentBlock.id,
                  toolName: rawToolName,
                  inputKeys: getInputKeys(contentBlock.input),
                  sdkMessages: metrics.sdkMessages,
                },
                'Claude-compat server tool use started',
              );
            }
          }
        } else if (event.type === 'content_block_delta') {
          const delta = event.delta as Record<string, unknown>;
          if (delta.type === 'text_delta' && !inTool) {
            const text = delta.text as string;
            assistantContent += text;
            sendSessionStream({ type: 'text', content: text });
          }
        } else if (event.type === 'content_block_stop') {
          if (inTool && currentToolName) {
            inTool = false;
            currentToolName = null;
            // SPEC K2: tool END best-effort (fim de GERACAO, nao de execucao real - AC-2).
            if (currentToolActivityId) {
              emitActivity({
                id: currentToolActivityId,
                kind: 'tool',
                phase: 'end',
                label: '',
                status: 'done',
                endedAt: new Date().toISOString(),
              });
              currentToolActivityId = null;
            }
          }
        } else if (event.type === 'message_start') {
          const parentToolUseId = (sdkMessage as Record<string, unknown>)
            .parent_tool_use_id as string | null | undefined;
          // SPEC K2: rastreia o subagente ativo p/ aninhar as tools que vierem nesta message.
          currentParentToolUseId = parentToolUseId ?? null;

          totalInputTokens += turnInputTokens;
          totalOutputTokens += turnOutputTokens;
          totalCacheReadTokens += turnCacheReadTokens;
          totalCacheCreationTokens += turnCacheCreationTokens;
          turnOutputTokens = 0;
          turnCacheReadTokens = 0;
          turnCacheCreationTokens = 0;

          const msg = event.message as Record<string, unknown> | undefined;
          const usage = msg?.usage as Record<string, number> | undefined;
          if (usage) {
            const inputBase = usage.input_tokens || 0;
            const cacheRead = usage.cache_read_input_tokens || 0;
            const cacheCreation = usage.cache_creation_input_tokens || 0;
            turnInputTokens = inputBase + cacheRead + cacheCreation;
            turnCacheReadTokens = cacheRead;
            turnCacheCreationTokens = cacheCreation;

            if (parentToolUseId) {
              const msgModel = (msg?.model as string) || model;
              const existing = subagentTokens.get(parentToolUseId);
              if (existing) {
                existing.inputTokens += turnInputTokens;
                existing.cacheReadTokens += cacheRead;
                existing.cacheCreationTokens += cacheCreation;
                existing.requestCount += 1;
                if (msgModel && !existing.model) {
                  existing.model = msgModel;
                }
              } else {
                subagentTokens.set(parentToolUseId, {
                  agentId: null,
                  agentName: null,
                  model: msgModel,
                  inputTokens: turnInputTokens,
                  outputTokens: 0,
                  cacheReadTokens: cacheRead,
                  cacheCreationTokens: cacheCreation,
                  requestCount: 1,
                });
              }
            }

            sendSessionStream({
              type: 'usage',
              usage: {
                inputTokens: totalInputTokens + turnInputTokens,
                outputTokens: totalOutputTokens,
                cacheReadTokens: totalCacheReadTokens + cacheRead,
                cacheCreationTokens: totalCacheCreationTokens + cacheCreation,
              },
            });
          }
        } else if (event.type === 'message_delta') {
          const parentToolUseId = (sdkMessage as Record<string, unknown>)
            .parent_tool_use_id as string | null | undefined;
          const usage = event.usage as Record<string, number> | undefined;
          if (usage) {
            turnOutputTokens = usage.output_tokens || 0;

            if (parentToolUseId) {
              const existing = subagentTokens.get(parentToolUseId);
              if (existing) {
                existing.outputTokens += turnOutputTokens;
              }
            }

            sendSessionStream({
              type: 'usage',
              usage: {
                inputTokens: totalInputTokens + turnInputTokens,
                outputTokens: totalOutputTokens + turnOutputTokens,
                cacheReadTokens: totalCacheReadTokens + turnCacheReadTokens,
                cacheCreationTokens:
                  totalCacheCreationTokens + turnCacheCreationTokens,
              },
            });
          }
        }
      } else if (sdkMessage.type === 'assistant') {
        const blockTypes = sdkMessage.message.content.map(
          (b: any) => b.type,
        );
        logger.info({ blockTypes }, 'Assistant message block types');

        for (const block of sdkMessage.message.content) {
          const blockAny = block as unknown as Record<string, unknown>;

          if (block.type === 'tool_use' || blockAny.type === 'mcp_tool_use') {
            const toolName = (blockAny.name as string) || '';
            const toolInput = (blockAny.input as Record<string, unknown>) || {};
            const toolId = (blockAny.id as string) || crypto.randomUUID();
            metrics.toolUses += 1;
            if (blockAny.type === 'mcp_tool_use') {
              metrics.mcpToolUses += 1;
            }
            metrics.lastToolName = toolName;

            const toolCallEntry: Omit<AuditEntry, 'id' | 'createdAt'> = {
              sessionId,
              subagent: options.agentId,
              eventType: 'tool_call',
              toolName,
              input: JSON.stringify(toolInput).substring(0, 1000),
            };
            insertAuditEntry(toolCallEntry);
            sendLogEntry(getWindow, toolCallEntry);

            // SPEC K2 v2 (secao 5.3): detalhe de tool. O input COMPLETO so existe
            // neste assistant-block; enriquece o item ja criado no start (mesmo id)
            // via phase:'update'. O 'Task' nao tem no de tool proprio.
            if (toolName !== 'Task') {
              toolNameById.set(toolId, toolName);
              const detail = deriveToolDetail(toolName, toolInput);
              emitActivity({
                id: toolId,
                kind: 'tool',
                phase: 'update',
                label: toolName,
                toolName,
                file: detail.file,
                command: detail.command,
                description: detail.description,
              });
            }

            const artifact = captureToolUse(toolId, toolName, toolInput);
            if (artifact) {
              collectedArtifacts.push(artifact);
              sendSessionStream({ type: 'artifact', artifact });
            }
          }

          if (blockAny.type === 'server_tool_use') {
            const rawToolName =
              (blockAny.name as string | undefined) || 'unknown';
            const toolInput = blockAny.input;
            const toolId = (blockAny.id as string) || crypto.randomUUID();
            const toolName = `server:${rawToolName}`;
            metrics.serverToolUses += 1;
            metrics.lastToolName = toolName;
            const serverToolUseCount = bumpServerToolUse(metrics, rawToolName);

            const toolCallEntry: Omit<AuditEntry, 'id' | 'createdAt'> = {
              sessionId,
              subagent: options.agentId,
              eventType: 'tool_call',
              toolName,
              input: serializeToolInput(toolInput),
            };
            insertAuditEntry(toolCallEntry);
            sendLogEntry(getWindow, toolCallEntry);

            logger.info(
              {
                sessionId,
                provider: selection.provider,
                model,
                toolUseId: toolId,
                toolName: rawToolName,
                serverToolUseCount,
                inputKeys: getInputKeys(toolInput),
                metrics,
                elapsedMs: Date.now() - startedAt,
              },
              'Claude-compat server tool use captured',
            );

            if (
              selection.provider === 'zai' &&
              ZAI_LOOP_PRONE_SERVER_TOOLS.has(rawToolName) &&
              serverToolUseCount > ZAI_SERVER_TOOL_REPEAT_LIMIT
            ) {
              throw new Error(
                `Z.ai built-in server tool "${rawToolName}" repetiu ${serverToolUseCount} vezes sem finalizar o turno. Abortando para evitar loop; tente usar WebSearch/WebFetch ou um MCP local.`,
              );
            }
          }

          if (
            blockAny.type === 'mcp_tool_result' ||
            blockAny.type === 'tool_result'
          ) {
            metrics.toolResults += 1;
            const resultContent =
              typeof blockAny.content === 'string'
                ? blockAny.content
                : Array.isArray(blockAny.content)
                  ? (blockAny.content as Array<{ text?: string }>)
                      .map((b) => b.text || '')
                      .join('')
                  : '';
            // SPEC K2 v2 (secao 5.3): resultado da tool -> marca changed/status no
            // item ja existente (phase:'update').
            const resultToolUseId = blockAny.tool_use_id as string | undefined;
            if (resultToolUseId) {
              const isError = blockAny.is_error === true;
              const resultToolName = toolNameById.get(resultToolUseId);
              emitActivity({
                id: resultToolUseId,
                kind: 'tool',
                phase: 'update',
                label: resultToolName ?? '',
                status: isError ? 'error' : 'done',
                changed: !isError && isWriteTool(resultToolName),
                endedAt: new Date().toISOString(),
              });
            }

            const artifact = captureToolResult(
              blockAny.tool_use_id as string,
              resultContent,
              blockAny.is_error as boolean,
            );
            if (artifact) {
              collectedArtifacts.push(artifact);
              sendSessionStream({ type: 'artifact', artifact });
            }
          }
        }
        const fullText = sdkMessage.message.content
          .filter((b: { type: string }) => b.type === 'text')
          .map((b: { type: string; text?: string }) => b.text || '')
          .join('');
        if (fullText && fullText.length > assistantContent.length) {
          const missing = fullText.slice(assistantContent.length);
          if (missing) {
            sendSessionStream({ type: 'text', content: missing });
          }
          assistantContent = fullText;
        }
      } else if (sdkMessage.type === 'user') {
        const userMsg = sdkMessage.message as unknown as {
          content?: Array<Record<string, unknown>>;
        };
        const userContent = Array.isArray(userMsg?.content)
          ? userMsg.content
          : [];
        for (const block of userContent) {
          if (
            block.type === 'mcp_tool_result' ||
            block.type === 'tool_result'
          ) {
            metrics.toolResults += 1;
            const resultContent =
              typeof block.content === 'string'
                ? block.content
                : Array.isArray(block.content)
                  ? (block.content as Array<{ text?: string }>)
                      .map((b) => b.text || '')
                      .join('')
                  : '';
            // SPEC K2 v2 (secao 5.3): resultado da tool (message user) -> marca
            // changed/status no item ja existente (phase:'update').
            const resultToolUseId = block.tool_use_id as string | undefined;
            if (resultToolUseId) {
              const isError = block.is_error === true;
              const resultToolName = toolNameById.get(resultToolUseId);
              emitActivity({
                id: resultToolUseId,
                kind: 'tool',
                phase: 'update',
                label: resultToolName ?? '',
                status: isError ? 'error' : 'done',
                changed: !isError && isWriteTool(resultToolName),
                endedAt: new Date().toISOString(),
              });
            }

            const artifact = captureToolResult(
              block.tool_use_id as string,
              resultContent,
              block.is_error as boolean,
            );
            if (artifact) {
              collectedArtifacts.push(artifact);
              sendSessionStream({ type: 'artifact', artifact });
            }
          }
        }
      } else if (sdkMessage.type === 'result') {
        if (assistantContent.includes('ARQUIVO_AUDIO:')) {
          const audioMatches = assistantContent.matchAll(
            /ARQUIVO_AUDIO:\s*(.+?)(?:\n|$)/g,
          );
          for (const match of audioMatches) {
            const audioPath = match[1].trim();
            const artifact = captureToolResult(
              'text-detect',
              `ARQUIVO_AUDIO: ${audioPath}`,
              false,
            );
            if (artifact) {
              collectedArtifacts.push(artifact);
              sendSessionStream({ type: 'artifact', artifact });
            }
          }
        }
        sendSessionStream({ type: 'done', content: sessionId });
      } else {
        const msgAny = sdkMessage as Record<string, unknown>;
        if (msgAny.type === 'system') {
          const subtype = msgAny.subtype as string;

          if (subtype === 'status') {
            const status = msgAny.status as string | null;
            if (status === 'compacting') {
              metrics.compactions += 1;
              sendSessionStream({ type: 'compacting', isCompacting: true });
              logger.info(
                {
                  sessionId,
                  provider: selection.provider,
                  metrics,
                  elapsedMs: Date.now() - startedAt,
                },
                'SDK compaction started',
              );
            } else if (status === null) {
              sendSessionStream({ type: 'compacting', isCompacting: false });
              logger.info(
                {
                  sessionId,
                  provider: selection.provider,
                  metrics,
                  elapsedMs: Date.now() - startedAt,
                },
                'SDK compaction finished',
              );
            }
          }

          if (subtype === 'compact_boundary') {
            const metadata = msgAny.compact_metadata as {
              trigger: string;
              pre_tokens: number;
            };
            logger.info(
              {
                sessionId,
                trigger: metadata.trigger,
                preTokens: metadata.pre_tokens,
                provider: selection.provider,
                metrics,
                elapsedMs: Date.now() - startedAt,
              },
              'SDK compact boundary',
            );
            insertAuditEntry({
              sessionId,
              eventType: 'tool_call',
              toolName: 'system:sdk_compaction',
              output: `Compactacao ${metadata.trigger}: ${metadata.pre_tokens} tokens antes`,
            });
          }

          if (subtype === 'task_started') {
            const taskId = msgAny.task_id as string;
            const toolUseId = msgAny.tool_use_id as string;
            const description = (msgAny.description as string) || '';
            const taskType = (msgAny.task_type as string) || '';

            const capturedAgentId = pendingAgentId;
            pendingAgentId = null;

            let resolvedId: string | null = null;
            let resolvedName: string | null = null;

            if (capturedAgentId) {
              const agentRecord = getAgent(capturedAgentId);
              if (agentRecord) {
                resolvedId = capturedAgentId;
                resolvedName = agentRecord.name;
              }
            }

            if (!resolvedId && taskType) {
              const agentRecord = getAgent(taskType);
              if (agentRecord) {
                resolvedId = taskType;
                resolvedName = agentRecord.name;
              }
            }

            if (!resolvedName) {
              resolvedName = description || taskId;
            }

            taskMap.set(toolUseId, {
              taskId,
              description,
              agentId: resolvedId,
            });

            const tokenEntry = subagentTokens.get(toolUseId);
            if (tokenEntry) {
              tokenEntry.agentId = resolvedId;
              tokenEntry.agentName = resolvedName;
            }

            logger.info(
              {
                taskId,
                toolUseId,
                agentId: resolvedId,
                agentName: resolvedName,
                taskType,
                description,
              },
              'Task started',
            );

            // SPEC K2 (a): subagente START (identico ao orchestrator.ts).
            // v2 S2(d): acrescenta description (a TAREFA, ja no taskMap).
            emitActivity({
              id: toolUseId,
              kind: 'subagent',
              phase: 'start',
              label: resolvedName,
              status: 'running',
              agentId: resolvedId,
              description: description || undefined,
              startedAt: new Date().toISOString(),
            });
          }

          if (subtype === 'task_notification') {
            const toolUseId = msgAny.tool_use_id as string;
            const taskId = (msgAny.task_id as string) || '';
            const taskStatus = (msgAny.status as string) || 'completed';
            const summary = (msgAny.summary as string) || '';
            const notifUsage = msgAny.usage as
              | Record<string, number>
              | undefined;

            const taskMeta = taskMap.get(toolUseId);

            const tokenEntry =
              subagentTokens.get(toolUseId) ||
              (taskId ? subagentTokens.get(taskId) : undefined) ||
              (taskMeta?.taskId
                ? subagentTokens.get(taskMeta.taskId)
                : undefined);

            let fallbackTokenEntry: typeof tokenEntry | undefined;
            if (!tokenEntry && subagentTokens.size > 0) {
              for (const [key, entry] of subagentTokens) {
                if (
                  !taskMap.has(key) &&
                  (entry.inputTokens > 0 || entry.outputTokens > 0)
                ) {
                  fallbackTokenEntry = entry;
                  subagentTokens.delete(key);
                  break;
                }
              }
            }

            const effectiveTokens = tokenEntry || fallbackTokenEntry;

            const resolvedAgentId =
              taskMeta?.agentId ?? effectiveTokens?.agentId ?? null;
            let resolvedAgentName =
              effectiveTokens?.agentName ?? taskMeta?.description ?? '';
            if (!resolvedAgentName && resolvedAgentId) {
              const agentRecord = getAgent(resolvedAgentId);
              resolvedAgentName = agentRecord?.name ?? resolvedAgentId;
            }
            if (!resolvedAgentName) {
              resolvedAgentName = summary || taskId || toolUseId;
            }

            const resolvedModel = effectiveTokens?.model || model;
            const inputTokens = effectiveTokens?.inputTokens ?? 0;
            const outputTokens = effectiveTokens?.outputTokens ?? 0;
            const cacheReadTokens = effectiveTokens?.cacheReadTokens ?? 0;
            const cacheCreationTokens =
              effectiveTokens?.cacheCreationTokens ?? 0;
            const apiRequests = effectiveTokens?.requestCount ?? 0;
            const toolUsesCount = notifUsage?.tool_uses ?? 0;
            const durationMs = notifUsage?.duration_ms ?? 0;

            const costUsd = calculateCost(
              resolvedModel,
              inputTokens,
              outputTokens,
              cacheReadTokens,
              cacheCreationTokens,
            );

            // SPEC K2 (b): subagente END ANTES do try/catch (AC-11) — identico ao orchestrator.ts.
            // v2 S2(d): acrescenta toolUses (de notifUsage.tool_uses) + description preservada.
            emitActivity({
              id: toolUseId,
              kind: 'subagent',
              phase: 'end',
              label: resolvedAgentName,
              status: taskStatus === 'completed' ? 'done' : 'error',
              agentId: resolvedAgentId,
              model: resolvedModel,
              tokens: { input: inputTokens, output: outputTokens, cacheRead: cacheReadTokens, cacheCreation: cacheCreationTokens },
              costUsd,
              durationMs,
              summary,
              toolUses: toolUsesCount,
              description: taskMeta?.description || undefined,
              endedAt: new Date().toISOString(),
            });

            try {
              insertTaskExecution({
                sessionId,
                taskId: taskMeta?.taskId ?? toolUseId,
                toolUseId,
                agentId: resolvedAgentId,
                agentName: resolvedAgentName,
                model: resolvedModel,
                description: taskMeta?.description ?? '',
                status: taskStatus,
                summary,
                inputTokens,
                outputTokens,
                cacheReadTokens,
                cacheCreationTokens,
                costUsd,
                apiRequests,
                toolUses: toolUsesCount,
                durationMs,
              });

              insertAuditEntry({
                sessionId,
                subagent: resolvedAgentId ?? undefined,
                eventType: 'tool_call',
                toolName: 'system:task_execution',
                output: `Tarefa concluida (${taskStatus}): ${summary || taskMeta?.description || toolUseId} | tokens: ${inputTokens}in/${outputTokens}out | custo: $${costUsd.toFixed(6)}`,
              });
            } catch (err) {
              logger.error(
                { err, toolUseId },
                'Failed to insert task execution',
              );
            }

            taskMap.delete(toolUseId);
            subagentTokens.delete(toolUseId);
            if (taskId) subagentTokens.delete(taskId);
            if (taskMeta?.taskId) subagentTokens.delete(taskMeta.taskId);
          }
        }
      }
    }

    compatLane.sdkActiveSessionId = sdkSessionId;
    logger.info(
      {
        sessionId,
        sdkSessionId,
        provider: selection.provider,
        model,
        metrics,
        elapsedMs: Date.now() - startedAt,
      },
      'Claude-compat SDK query finished',
    );

    totalInputTokens += turnInputTokens;
    totalOutputTokens += turnOutputTokens;
    totalCacheReadTokens += turnCacheReadTokens;
    totalCacheCreationTokens += turnCacheCreationTokens;

    if (totalInputTokens > 0 || totalOutputTokens > 0) {
      const totalCost = calculateCost(
        model,
        totalInputTokens,
        totalOutputTokens,
        totalCacheReadTokens,
        totalCacheCreationTokens,
      );
      updateSessionTokens(
        sessionId,
        totalInputTokens,
        totalOutputTokens,
        totalCost,
      );
      sendSessionStream({
        type: 'usage',
        usage: {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          cacheReadTokens: totalCacheReadTokens,
          cacheCreationTokens: totalCacheCreationTokens,
        },
      });
    }

    if (assistantContent) {
      const recordOnboardingAudit = ({ toolName, input, output }: { toolName: string; input: string; output: string }) => {
        insertAuditEntry({
          sessionId,
          eventType: 'tool_call',
          toolName,
          input,
          output,
        });
        sendLogEntry(getWindow, {
          sessionId,
          eventType: 'tool_call',
          toolName,
          input,
          output,
        });
      };
      const cleaned = extractAndProcessOnboardingData(assistantContent, {
        sendStream: sendSessionStream,
        onAudit: recordOnboardingAudit,
      });
      if (cleaned !== null) assistantContent = cleaned;
      if (cleaned === null && isOnboarding) {
        completeOnboardingFromUserProfileMessage(finalMessage, {
          sendStream: sendSessionStream,
          onAudit: recordOnboardingAudit,
        });
      }

      const messageMetadata =
        collectedArtifacts.length > 0
          ? JSON.stringify({ artifacts: collectedArtifacts })
          : undefined;
      insertMessage(
        sessionId,
        'assistant',
        assistantContent,
        options.agentId,
        messageMetadata,
      );
      recordCompletedMainChatTurn(sessionId, getWindow);
    }

    if (sessionId) {
      const session = getSession(sessionId);
      if (
        session &&
        session.type !== 'scheduled' &&
        session.type !== 'telegram'
      ) {
        const msgs = getSessionMessages(session.id);
        const assistantCount = msgs.filter(
          (msg) => msg.role === 'assistant',
        ).length;
        const shouldGenerateTitle = !session.title || assistantCount === 1;

        if (shouldGenerateTitle && msgs.length >= 2) {
          generateSessionTitle(session.id).catch((err) => {
            logger.error({ err, sessionId }, 'Title generation failed');
          });
        }
      }
    }
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      sendStream(getWindow, options.silent, {
        type: 'done',
        content: sessionId,
        sessionId,
      });
      return;
    }
    const serializedError = serializeError(error);
    const errorMsg = serializedError.message || 'Erro desconhecido';
    logger.error(
      {
        err: serializedError,
        shouldContinueSession,
        sdkActiveSessionId: compatLane.sdkActiveSessionId,
        sdkSessionId,
        provider: selection.provider,
        model,
        metrics,
        elapsedMs: Date.now() - startedAt,
      },
      'Claude-compat orchestrator query failed',
    );

    if (
      shouldContinueSession &&
      compatLane.sdkActiveSessionId !== sdkSessionId &&
      !options._forceNewSession
    ) {
      compatLane.sdkActiveSessionId = null;
      logger.warn(
        {
          sessionId,
          sdkSessionId,
          provider: selection.provider,
          err: serializedError,
          metrics,
          elapsedMs: Date.now() - startedAt,
        },
        'Claude-compat resume failed, retrying with fresh SDK session',
      );
      compatLane.currentAbortController = null;
      await executeClaudeCompatSdkQuery(
        message,
        { ...options, sessionId, _forceNewSession: true },
        getWindow,
        selection,
      );
      return;
    }

    if (shouldContinueSession) {
      compatLane.sdkActiveSessionId = null;
    }

    sendStream(getWindow, options.silent, {
      type: 'error',
      error: errorMsg,
      sessionId,
    });
    const errorEntry: Omit<AuditEntry, 'id' | 'createdAt'> = {
      sessionId,
      eventType: 'error',
      output: errorMsg,
    };
    insertAuditEntry(errorEntry);
    sendLogEntry(getWindow, errorEntry);
  } finally {
    compatLane.currentAbortController = null;
  }
}

/**
 * Reset SDK session state for the Claude-compat chat lane. Mirrors
 * `resetSdkSessionState` in orchestrator.ts for the compat path so callers
 * that clear session files can drop the resume id here too.
 */
export function resetClaudeCompatSdkSessionState(): void {
  compatLane.sdkActiveSessionId = null;
  stopClaudeCompatQuery();
}

/**
 * Abort the in-flight Claude-compat query, if any. Mirrors `stopCurrentQuery`
 * in orchestrator.ts for the compat path.
 */
export function stopClaudeCompatQuery(): void {
  if (compatLane.currentAbortController) {
    compatLane.currentAbortController.abort();
    compatLane.currentAbortController = null;
  }
}

export function isClaudeCompatQueryActive(): boolean {
  return compatLane.currentAbortController !== null;
}
