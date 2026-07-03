// SPEC-001 §12.1 (SP-11.8): Lion-SDK execution path entry point.
//
// `executeLionSdkQuery` is invoked by the orchestrator router when the user
// selected runtime=lion-sdk in Settings. The implementation:
//   1. Resolves the adapter by `selection.provider`
//      (ollama / lmstudio / openai-compatible).
//   2. Builds the system prompt by concatenating LION_SDK_SYSTEM_PROMPT_V1
//      with dynamic catalogs (tools, MCPs, skills, chat-eligible subagents).
//   3. Builds the tool registry payload.
//   4. Runs the 7-step Lion-SDK loop (`runLionLoop`).
//   5. Persists user/assistant messages, emits StreamChunks, audits tool calls.
//
// Cross-sprint reviewer guarantees:
//   - mcp_call delegates to `callMCPTool` from `mcp-tool-bridge.ts` via
//     `tools/mcp.ts` (single stdout listener per MCP).
//   - StreamChunk emissions go through `stream-translator.ts` which uses
//     only the types listed in `src/types/index.ts:78`.
//   - The router (`orchestrator.ts`) is NOT modified by this sprint.

import crypto from 'crypto';
import type { BrowserWindow } from 'electron';
import { createLogger } from '../logger';
import {
  createSession,
  getActiveChatSession,
  getAllAgents,
  getSessionMessages,
  insertMessage,
  getTurnIndexForUserMessage,
  getLatestUserTurnIndex,
  getSetting,
} from '../db';
import { ensureInitialSessionTitle } from '../title-generator';
import { listSkills } from '../skills';
import { getMCPConfigForAgent, getMCPToolsFromRegistry } from '../mcp-manager';
import { setupMCPsForSession, teardownMCPsForSession } from '../mcp-tool-bridge';
import type { McpServerSpec, McpSessionClient } from '../mcp-tool-bridge';
import type { QueryOptions } from '../orchestrator';
import type { OrchestratorSelection } from '../orchestrator-selection';
import type { StreamChunk } from '../../../src/types';

import {
  LION_SDK_SYSTEM_PROMPT_V1,
  buildLionMcpCatalogPrompt,
  buildLionSkillCatalogPrompt,
  buildLionSubagentCatalogPrompt,
  buildLionToolCatalogPrompt,
  parsePrefixedMcpName,
} from './prompt';
import { buildLionRuntimeContextPrompt } from './runtime-context';
import type { LionMcpToolEntry } from './prompt';
import { LION_TOOL_SCHEMAS } from './tool-registry';
import { createLionStreamTranslator, mcpToolLabel } from './stream-translator';
import { MAX_TOOL_TURNS, runLionLoop, type LionToolDispatcher } from './runtime';
import type { LionChatMessage } from './adapters/types';
import type { LionAdapter } from './adapters/types';
import { createOllamaAdapter } from './adapters/ollama';
import { createLmStudioAdapter } from './adapters/lmstudio';
import { createOpenAiCompatibleAdapter } from './adapters/openai-compatible';
import { createGoogleGenAiAdapter } from './adapters/google-genai';
import { compactIfNeeded } from './compaction';
import { buildSystemPrompt, buildPipelineControlSection } from '../prompt-builder';
// (A2) secao condicional do repo ativo do turno (SPEC spec-chat-repo-codegraph.md).
import { getRepoGraphPromptSection } from '../prompt-builder-repo-graph';
import {
  completeOnboardingFromConversationMessages,
  completeOnboardingFromUserProfileMessage,
  extractAndProcessOnboardingData,
  resolveOnboardingCompletedFromState,
} from '../onboarding';

import {
  createSessionFsState,
  lionEdit,
  lionGlob,
  lionGrep,
  lionRead,
  lionWrite,
} from './tools/filesystem';
import { lionBash } from './tools/bash';
import { lionSkillLoad } from './tools/skill';
import { lionAgentDispatch, PIPELINE_INTERNAL_SQUADS } from './tools/agent';
import { lionMcpCall } from './tools/mcp';
import { lionAskUserQuestion } from './tools/ask-user';
import { lionMemorySearch } from './tools/memory';
import { LionTodoStore, lionTodoWrite } from './tools/todo';
import { maybeGenerateLionSessionTitle } from './title';
import { recordCompletedMainChatTurn } from '../dreaming-turn-engine';

const logger = createLogger('lion-sdk');

let currentAbortController: AbortController | null = null;

export function stopLionSdkQuery(): void {
  if (currentAbortController) {
    currentAbortController.abort();
    currentAbortController = null;
  }
}

export function isLionSdkQueryActive(): boolean {
  return currentAbortController !== null;
}

export function resetLionSdkSessionState(): void {
  stopLionSdkQuery();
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
    // Render frame disposed; drop silently.
  }
}

function resolveSessionId(options: QueryOptions): { sessionId: string; created: boolean } {
  if (options.sessionId) return { sessionId: options.sessionId, created: false };
  const active = getActiveChatSession();
  if (active) return { sessionId: active.id, created: false };
  const sessionId = crypto.randomUUID();
  createSession(sessionId, '');
  return { sessionId, created: true };
}

function resolveAdapter(selection: OrchestratorSelection): LionAdapter {
  switch (selection.provider) {
    case 'ollama':
      return createOllamaAdapter({
        baseUrl: selection.baseUrl ?? '',
      });
    case 'lmstudio':
      return createLmStudioAdapter({
        baseUrl: selection.baseUrl ?? '',
      });
    case 'openai-compatible':
      return createOpenAiCompatibleAdapter({
        baseUrl: selection.baseUrl ?? '',
        apiKey: selection.apiKey,
      });
    case 'vertex-ai':
      // Agent Platform / Vertex express-mode API key. This does not use baseUrl,
      // project, or location. The SDK rejects apiKey + project/location together.
      return createGoogleGenAiAdapter({
        apiKey: selection.apiKey ?? '',
      });
    default:
      throw new Error(`Lion-SDK: provider nao suportado "${selection.provider}".`);
  }
}

function isKimiSelection(selection: OrchestratorSelection): boolean {
  if (selection.provider !== 'openai-compatible') return false;
  return /kimi|moonshot/i.test(`${selection.model} ${selection.baseUrl ?? ''}`);
}

function listChatEligibleAgents() {
  return getAllAgents().filter((a) => {
    if (!a.isActive) return false;
    const squad = (a.squad ?? '').trim().toLowerCase();
    return !squad || !PIPELINE_INTERNAL_SQUADS.has(squad);
  });
}

export async function executeLionSdkQuery(
  message: string,
  options: QueryOptions,
  getWindow: () => BrowserWindow | null,
  selection: OrchestratorSelection,
): Promise<void> {
  const { sessionId } = resolveSessionId(options);
  const emit = (chunk: StreamChunk) => sendStream(getWindow, options.silent, { ...chunk, sessionId });

  emit({ type: 'session', content: sessionId });

  let isOnboarding = getSetting('onboarding_completed') !== 'true';
  if (isOnboarding && resolveOnboardingCompletedFromState()) {
    emit({ type: 'onboarding_completed' });
    isOnboarding = false;
  }

  const displayContent = options.displayMessage ?? message;
  // SPEC K2 v2 (secao 5.2): turnIndex DERIVADO DO DB (fonte unica = backend). No
  // insert da user message usamos getTurnIndexForUserMessage (posicao 1-based);
  // numa falha de persistencia, fallback p/ getLatestUserTurnIndex.
  // K1/R3 (pipe-control): turno semeado pelo drive do orquestrador NAO vira bolha de
  // user; so a resposta do assistant streama. Reutiliza o ultimo turno (NAO incrementa).
  const skipUserPersistence =
    options.origin === 'system-event' || options.skipUserMessagePersistence === true;
  let currentTurnIndex = 0;
  if (skipUserPersistence) {
    try {
      currentTurnIndex = getLatestUserTurnIndex(sessionId);
    } catch {
      currentTurnIndex = 0;
    }
  } else {
    try {
      const userMessageId = insertMessage(sessionId, 'user', displayContent);
      currentTurnIndex = getTurnIndexForUserMessage(sessionId, userMessageId);
      ensureInitialSessionTitle(sessionId, displayContent);
    } catch (e) {
      logger.warn({ err: e, sessionId }, 'failed to persist user message');
      try {
        currentTurnIndex = getLatestUserTurnIndex(sessionId);
      } catch {
        currentTurnIndex = 0;
      }
    }
  }

  let adapter: LionAdapter;
  try {
    adapter = resolveAdapter(selection);
  } catch (e) {
    emit({ type: 'error', error: (e as Error).message });
    return;
  }

  const abortController = new AbortController();
  currentAbortController = abortController;

  // Gemini-specific MCP behavior: for vertex-ai, build the catalog from the
  // persisted registry and spawn an MCP process lazily only if `mcp_call` is
  // actually invoked. Other Lion-SDK providers keep the established eager setup
  // path to avoid changing their behavior in a Gemini bugfix.
  const useLazyMcpSetup = !isOnboarding && selection.provider === 'vertex-ai';
  let mcpConfig: Record<string, McpServerSpec> | undefined;
  let mcpClient: McpSessionClient = { connections: [] };
  let mcpCatalog: LionMcpToolEntry[] = [];
  try {
    if (isOnboarding) {
      logger.info('Onboarding: text-only prompt, no tools');
    } else {
      mcpConfig = await getMCPConfigForAgent(options.agentId, { surface: 'lion-sdk' });
      if (mcpConfig && Object.keys(mcpConfig).length > 0) {
        if (useLazyMcpSetup) {
          const activeServerIds = Object.keys(mcpConfig);
          const registeredTools = getMCPToolsFromRegistry(activeServerIds);
          const entries: LionMcpToolEntry[] = [];
          for (const name of registeredTools) {
            const parsed = parsePrefixedMcpName(name);
            if (!parsed) continue;
            entries.push({
              serverId: parsed.serverId,
              toolName: parsed.toolName,
            });
          }
          mcpCatalog = entries;
        } else {
          const setup = await setupMCPsForSession(mcpConfig);
          mcpClient = setup.client;
          const rawEntries: LionMcpToolEntry[] = [];
          for (const t of setup.tools) {
            const parsed = parsePrefixedMcpName(t.function.name);
            if (!parsed) continue;
            const required = (t.function.parameters?.required ?? []) as string[];
            const props = (t.function.parameters?.properties ?? {}) as Record<string, { type?: string; description?: string }>;
            rawEntries.push({
              serverId: parsed.serverId,
              toolName: parsed.toolName,
              description: t.function.description,
              args: Object.entries(props).map(([name, prop]) => ({
                name,
                type: prop?.type,
                description: prop?.description,
                required: required.includes(name),
              })),
              requiredArgs: required.map((name) => ({
                name,
                type: props[name]?.type,
                description: props[name]?.description,
              })),
            });
          }
          mcpCatalog = rawEntries;
        }
      }
    }
  } catch (e) {
    logger.warn({ err: e }, 'Lion-SDK: setup/catalogo MCP falhou');
  }

  async function ensureMcpConnection(serverId: string): Promise<boolean> {
    if (!mcpConfig || !mcpConfig[serverId]) return false;
    if (mcpClient.connections.some((c) => c.serverId === serverId)) return true;
    const setup = await setupMCPsForSession({ [serverId]: mcpConfig[serverId] });
    mcpClient.connections.push(...setup.client.connections);
    return mcpClient.connections.some((c) => c.serverId === serverId);
  }

  // Build catalogs + system prompt. During onboarding, keep Lion-SDK aligned
  // with Claude/Codex paths: plain interview prompt, no tools, no MCP catalog.
  // pipeline-control (I6, cleanup "um MCP so"): as tools `pipeline_*` nao sao
  // mais nativas no Lion; o orquestrador as invoca via mcp_call no subprocess
  // `lionclaw-pipeline-control` (anuncio via buildPipelineControlSection abaixo).
  const orchestratorToolSchemas = [...LION_TOOL_SCHEMAS];
  const toolSchemas = isOnboarding ? [] : orchestratorToolSchemas;
  const systemPrompt = isOnboarding
    ? buildSystemPrompt(undefined, { mode: 'full', isOnboarding: true })
    : (() => {
        const skills = listSkills().map((s) => ({
          name: s.name,
          description: s.description,
          category: s.category,
        }));
        const agents = listChatEligibleAgents();
        const systemPromptParts = [
          LION_SDK_SYSTEM_PROMPT_V1,
          buildLionRuntimeContextPrompt(),
          buildLionToolCatalogPrompt(
            orchestratorToolSchemas.map((t) => ({ name: t.name, description: t.description })),
          ),
          buildPipelineControlSection(),
          // (A2) secao condicional do repo ativo do turno ('' sem repo, AC-1;
          // filtrada abaixo). Setada pelo hook F6 do orchestrator.
          getRepoGraphPromptSection(),
          buildLionMcpCatalogPrompt(mcpCatalog),
          buildLionSkillCatalogPrompt(skills),
          buildLionSubagentCatalogPrompt(agents),
        ];
        return systemPromptParts.filter((part) => part.trim() !== '').join('\n\n---\n\n');
      })();

  // Resolver adapter/modelo de compactacao (pode ser diferente do primario).
  const compactionRuntimeRaw = getSetting('orchestrator_compaction_runtime') || '';
  const compactionProviderRaw = getSetting('orchestrator_compaction_provider') || '';
  const compactionModelRaw = getSetting('orchestrator_compaction_model') || '';
  const maxContextTokensRaw = parseInt(
    getSetting('orchestrator_context_window_tokens') || '',
    10,
  );
  const compactionThresholdPercentRaw = parseInt(
    getSetting('orchestrator_compaction_threshold_percent') || '70',
    10,
  );
  const maxContextTokens =
    Number.isFinite(maxContextTokensRaw) && maxContextTokensRaw > 0
      ? maxContextTokensRaw
      : undefined;
  const contextWindowTokens =
    selection.provider === 'ollama' || selection.provider === 'lmstudio'
      ? maxContextTokens
      : undefined;
  const compactionThresholdPercent = Number.isFinite(compactionThresholdPercentRaw)
    ? Math.min(95, Math.max(50, compactionThresholdPercentRaw))
    : undefined;
  const thresholdRatio = compactionThresholdPercent
    ? compactionThresholdPercent / 100
    : undefined;

  let compactionAdapter: LionAdapter | undefined;
  let compactionModel: string | undefined;

  if (compactionProviderRaw && compactionModelRaw) {
    try {
      // Resolve baseUrl/apiKey do PROVIDER DE COMPACTACAO, nao do primary.
      // NAO usar ...selection (evita herdar baseUrl/apiKey do provider primario).
      let compBaseUrl: string | undefined;
      let compApiKey: string | undefined;
      if (compactionProviderRaw === 'ollama') {
        compBaseUrl = getSetting('orchestrator_ollama_base_url') ?? 'http://localhost:11434';
      } else if (compactionProviderRaw === 'lmstudio') {
        compBaseUrl = getSetting('orchestrator_lmstudio_base_url') ?? 'http://localhost:1234';
      } else if (compactionProviderRaw === 'openai-compatible') {
        compBaseUrl = getSetting('orchestrator_openai_compat_base_url') ?? undefined;
        const apiKeyRef = getSetting('orchestrator_openai_compat_api_key_ref');
        if (apiKeyRef) {
          const { getSecret } = await import('../secrets-vault');
          compApiKey = (await getSecret(apiKeyRef)) ?? undefined;
        }
      } else if (compactionProviderRaw === 'vertex-ai') {
        // SPEC-003 §10.3 lines 729-735: dedicated Vertex branch. Reads the
        // Vertex-specific settings + vault ref so compaction never falls
        // through to one of the other Lion-SDK adapters.
        const apiKeyRef = getSetting('orchestrator_vertex_api_key_ref');
        if (apiKeyRef) {
          const { getSecret } = await import('../secrets-vault');
          compApiKey = (await getSecret(apiKeyRef)) ?? undefined;
        }
      }

      const compSelection: OrchestratorSelection = {
        runtime: (compactionRuntimeRaw || 'lion-sdk') as OrchestratorSelection['runtime'],
        provider: compactionProviderRaw as OrchestratorSelection['provider'],
        model: compactionModelRaw,
        source: 'settings',
        baseUrl: compBaseUrl,
        apiKey: compApiKey,
      };
      compactionAdapter = resolveAdapter(compSelection);
      compactionModel = compactionModelRaw;
    } catch (e) {
      logger.warn({ err: e }, 'Lion-SDK: falha ao resolver adapter de compactacao; usando adapter primario');
    }
  }

  // Initial messages: system prompt + historico compactado se necessario + nova msg.
  let compactedHistory: LionChatMessage[] = [];
  try {
    const compactResult = await compactIfNeeded({
      sessionId,
      newUserMsg: message,
      systemPrompt,
      primaryAdapter: adapter,
      primaryModel: selection.model,
      primaryProvider: selection.provider,
      maxContextTokens,
      thresholdRatio,
      compactionAdapter,
      compactionModel,
      emitChunk: (chunk) => emit(chunk),
    });
    compactedHistory = compactResult.messages;
  } catch (e) {
    // Compactacao falhou: propaga (sem fallback de truncamento, SPEC-002 §5.2 R0).
    logger.error({ err: e, sessionId }, 'Lion-SDK: compactIfNeeded falhou');
    emit({ type: 'error', error: `Compactacao de contexto falhou: ${(e as Error).message}` });
    return;
  }

  const initialMessages: LionChatMessage[] = [
    { role: 'system', content: systemPrompt },
    ...compactedHistory,
  ];

  // Per-turn state.
  const fsState = createSessionFsState();
  const todoStore = new LionTodoStore();

  const translator = createLionStreamTranslator({
    sessionId,
    turnIndex: currentTurnIndex,
    emit,
    subagent: options.agentId,
  });
  let shouldGenerateTitle = false;

  const dispatcher: LionToolDispatcher = async (call) => {
    if (isOnboarding) {
      return {
        content: 'Onboarding mode is text-only; tools are disabled.',
        isError: true,
      };
    }

    const raw = call.input as unknown;
    switch (call.name) {
      case 'Read': {
        const r = await lionRead(fsState, raw as Parameters<typeof lionRead>[1]);
        return r.isError ? { content: r.message, isError: true } : { content: r.value };
      }
      case 'Write': {
        const r = await lionWrite(fsState, raw as Parameters<typeof lionWrite>[1]);
        return r.isError ? { content: r.message, isError: true } : { content: r.value };
      }
      case 'Edit': {
        const r = await lionEdit(fsState, raw as Parameters<typeof lionEdit>[1]);
        return r.isError ? { content: r.message, isError: true } : { content: r.value };
      }
      case 'Glob': {
        const r = await lionGlob(raw as Parameters<typeof lionGlob>[0]);
        return r.isError ? { content: r.message, isError: true } : { content: r.value.join('\n') };
      }
      case 'Grep': {
        const r = await lionGrep(raw as Parameters<typeof lionGrep>[0]);
        return r.isError ? { content: r.message, isError: true } : { content: r.value };
      }
      case 'Bash': {
        const r = await lionBash(raw as Parameters<typeof lionBash>[0], { getWindow });
        const text = `exit=${r.exitCode} duration=${r.durationMs}ms\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
        return { content: text, isError: r.exitCode !== 0 || !!r.blocked };
      }
      case 'TodoWrite': {
        const r = lionTodoWrite(todoStore, raw as Parameters<typeof lionTodoWrite>[1]);
        if (!r.ok) return { content: r.error ?? 'TodoWrite falhou', isError: true };
        return { content: JSON.stringify({ todos: r.todos }) };
      }
      case 'AskUserQuestion': {
        const r = await lionAskUserQuestion(
          raw as Parameters<typeof lionAskUserQuestion>[0],
          { getWindow },
        );
        if (!r.ok) return { content: r.error ?? 'AskUserQuestion falhou', isError: true };
        return { content: JSON.stringify({ answers: r.answers, annotations: r.annotations }) };
      }
      case 'memory_search': {
        const r = await lionMemorySearch(raw as Parameters<typeof lionMemorySearch>[0]);
        if (!r.ok) return { content: r.error ?? 'memory_search falhou', isError: true };
        return { content: JSON.stringify({ results: r.results }) };
      }
      case 'mcp_call': {
        const input = raw as Parameters<typeof lionMcpCall>[1];
        const serverId = typeof input.server_id === 'string' ? input.server_id : '';
        if (!serverId) {
          return { content: 'mcp_call: server_id obrigatorio.', isError: true };
        }
        const connected = await ensureMcpConnection(serverId);
        if (!connected) {
          return {
            content: `mcp_call: nenhum MCP ativo com server_id=${serverId}`,
            isError: true,
          };
        }
        const r = await lionMcpCall(mcpClient, input);
        const label = r.prefixedName
          ? mcpToolLabel(input.server_id ?? '', input.tool ?? '')
          : 'mcp_call';
        if (!r.ok) return { content: r.error ?? 'mcp_call falhou', isError: true, displayName: label };
        return { content: r.content ?? '', displayName: label };
      }
      case 'Agent':
      case 'Task': {
        const r = await lionAgentDispatch(raw as Parameters<typeof lionAgentDispatch>[0]);
        if (!r.ok) return { content: r.error ?? 'Agent falhou', isError: true, displayName: 'Agent' };
        return {
          content: JSON.stringify({ summary: r.summary, output: r.output, usage: r.usage }),
          displayName: 'Agent',
        };
      }
      case 'Skill': {
        const r = await lionSkillLoad(raw as Parameters<typeof lionSkillLoad>[0]);
        if (!r.ok) {
          return {
            content: `${r.error ?? 'Skill falhou'} (path=${r.attemptedPath ?? 'unknown'})`,
            isError: true,
            displayName: 'Skill',
          };
        }
        return { content: r.body ?? '', displayName: 'Skill' };
      }
      default:
        return { content: `Unknown tool: ${call.name}`, isError: true };
    }
  };

  let assistantText = '';
  try {
    const result = await runLionLoop({
      adapter,
      model: selection.model,
      initialMessages,
      tools: toolSchemas,
      dispatcher,
      translator,
      abortSignal: abortController.signal,
      maxToolTurns: MAX_TOOL_TURNS,
      contextWindowTokens,
      compactionThresholdPercent,
      deferTextUntilToolParse: isKimiSelection(selection),
      dropTextWhenToolCalls: isKimiSelection(selection),
    });
    assistantText = result.finalText;
    if (assistantText.trim().length > 0) {
      const cleaned = extractAndProcessOnboardingData(assistantText, {
        sendStream: emit,
      });
      if (cleaned !== null) assistantText = cleaned;
      if (cleaned === null && isOnboarding) {
        const completedFromCurrentMessage = completeOnboardingFromUserProfileMessage(message, {
          sendStream: emit,
        });
        if (!completedFromCurrentMessage) {
          completeOnboardingFromConversationMessages(
            getSessionMessages(sessionId),
            message,
            { sendStream: emit },
          );
        }
      }

      try {
        insertMessage(sessionId, 'assistant', assistantText);
        recordCompletedMainChatTurn(sessionId, getWindow);
        shouldGenerateTitle = result.ok && !isOnboarding;
      } catch (e) {
        logger.warn({ err: e, sessionId }, 'failed to persist assistant message');
      }
    } else {
      logger.debug({ sessionId, ok: result.ok, errorReason: result.errorReason }, 'skipped empty Lion-SDK assistant message');
    }
  } catch (e) {
    logger.error({ err: e, sessionId }, 'Lion-SDK runtime falhou');
    emit({ type: 'error', error: (e as Error).message });
  } finally {
    if (mcpClient && mcpClient.connections.length > 0) {
      try {
        await teardownMCPsForSession(mcpClient);
      } catch (e) {
        logger.debug({ err: e }, 'teardownMCPsForSession threw');
      }
    }
    if (currentAbortController === abortController) {
      currentAbortController = null;
    }
  }

  if (shouldGenerateTitle) {
    maybeGenerateLionSessionTitle({
      sessionId,
      adapter,
      model: selection.model,
      getWindow,
    }).catch((err) => {
      logger.warn({ err, sessionId }, 'Lion-SDK title generation failed');
    });
  }
}
