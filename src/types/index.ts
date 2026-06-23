// ---- Pipeline types (re-exported from pipeline.ts) ----
export * from './pipeline';

// ---- Open Design types ----
export * from './open-design';

// ---- Dynamic Workflow types (SPEC-010) ----
export * from './dynamic-workflow';

// Imports tipados pra usar dentro deste arquivo (ex: window.lionclaw.pipeline API).
// `export *` apenas re-expoe; nao introduz binding local.
import type { DynamicWorkflowAPI } from './dynamic-workflow';
import type {
  PipelineProject,
  PipelineMessage,
  PipelineMetricsResult,
  PipelineStreamChunk,
  PipelinePhaseChangedEvent,
  PipelineProjectUpdatedEvent,
  PipelineNotesUpdatedEvent,
  PipelineSprintCompleteEvent,
  PipelineSprintMessage,
  SecurityAgentStatus,
} from './pipeline';

// ---- Chat ----

export interface ChatAttachment {
  id: string;
  type: 'image' | 'audio';
  filename: string;
  mimeType:
    | 'image/jpeg'
    | 'image/png'
    | 'image/gif'
    | 'image/webp'
    | 'audio/webm'
    | 'audio/mpeg';
  data: string; // base64
  size: number; // bytes
  preview?: string; // thumbnail base64 (images) or transcription text (audio)
}

export interface ChatMessage {
  id: number;
  sessionId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  subagent?: string;
  attachments?: ChatAttachment[];
  messageType?: 'text' | 'ask_question' | 'confirm_action';
  metadata?: MessageMetadata;
  createdAt: string;
}

export interface MessageMetadata {
  model?: string;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  toolCalls?: ToolCallSummary[];
  askQuestions?: AskQuestion[];
  askAnswers?: Record<string, string | string[]>;
  artifacts?: ArtifactData[];
  /** K1 chat-push: origem da mensagem empurrada pelo drive do orquestrador. */
  source?: 'pipeline-drive';
}

export interface ToolCallSummary {
  tool: string;
  input: string;
  durationMs: number;
}

export interface ChatSession {
  id: string;
  sdkSessionId?: string;
  subagent?: string;
  title?: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  status: 'active' | 'archived' | 'compacted' | 'trashed';
  type: 'chat' | 'scheduled' | 'manual' | 'telegram';
  taskId?: string;
  createdAt: string;
  updatedAt: string;
}

// SPEC K2 (barra lateral de atividade do orquestrador). Prefixo `Live` para nao
// colidir com o "Activity Board" do scheduler.
// SPEC-010 (S16): 'workflow' ADITIVO ao union (13.3.3/AC-18: o bloco do Dynamic
// Workflow Pipe na activity bar do orquestrador). Nenhum kind existente muda;
// PipelineType e demais unions permanecem intocados.
export type LiveActivityKind = 'subagent' | 'tool' | 'pipeline' | 'workflow'; // 'pipeline' reservado p/ v2
export type LiveActivityPhase = 'start' | 'update' | 'end';
export type LiveActivityStatus = 'running' | 'done' | 'error' | 'stopped';

/** Evento de atividade ao vivo (wire), emitido no canal chat:stream como StreamChunk.activity. */
export interface LiveActivityEvent {
  /** id estavel. subagente: tool_use_id. tool: id gerado no emit (ver SPEC 5.2c). */
  id: string;
  /** id da atividade pai, para arvore (tool de um subagente). best-effort. */
  parentId?: string;
  kind: LiveActivityKind;
  phase: LiveActivityPhase;
  label: string; // nome do agente, nome da tool, etc.
  status?: LiveActivityStatus;
  agentId?: string | null;
  model?: string;
  toolName?: string;
  tokens?: { input: number; output: number; cacheRead?: number; cacheCreation?: number };
  costUsd?: number;
  durationMs?: number;
  summary?: string;
  startedAt?: string; // ISO, gerado no main
  endedAt?: string;
  // ---- v2 (aditivo, todos opcionais) ----
  /** bloco/turno a que pertence (derivado do DB no backend). */
  turnIndex?: number;
  /** subagente: a TAREFA; tool: detalhe curto. */
  description?: string;
  /** file_path (Read/Edit/Write/MultiEdit). */
  file?: string;
  /** Bash command. */
  command?: string;
  /** paths alterados (codex patch / edit). */
  filesChanged?: string[];
  /** a tool modificou arquivo? */
  changed?: boolean;
  /** exit code do Bash. */
  exitCode?: number;
  /** subagente: nº de tools que ele usou. */
  toolUses?: number;
  // ---- I2 (drive-ux): clique do bloco de fase navega ----
  /** projeto do pipeline dirigido. SEMPRE setado quando kind === 'pipeline'. */
  projectId?: string;
}

/** Estado da atividade no renderer (derivado do stream via upsert por id). */
export interface LiveActivity {
  id: string;
  parentId?: string;
  kind: LiveActivityKind;
  label: string;
  status: LiveActivityStatus;
  agentId?: string | null;
  toolName?: string;
  tokens?: LiveActivityEvent['tokens'];
  costUsd?: number;
  durationMs?: number;
  summary?: string;
  startedAt?: string;
  endedAt?: string;
  // ---- v2 (aditivo, todos opcionais) ----
  turnIndex?: number;
  description?: string;
  file?: string;
  command?: string;
  filesChanged?: string[];
  changed?: boolean;
  exitCode?: number;
  toolUses?: number;
  // ---- I2 (drive-ux): clique do bloco de fase navega ----
  /** projeto do pipeline dirigido. SEMPRE setado quando kind === 'pipeline'. */
  projectId?: string;
}

/**
 * Bloco de atividade agrupado por turno (renderer). Arvore achatada de
 * subagentes + tools (por parentId), com totais do turno. v2.
 */
export interface ActivityTurnBlock {
  turnIndex: number;
  sessionId: string;
  /** ex.: primeira linha do user message do turno. */
  title?: string;
  /** arvore achatada (subagentes + tools), por parentId. */
  items: LiveActivity[];
  startedAt: string;
  endedAt?: string;
  totals: { tokens: number; costUsd: number; subagents: number; tools: number };
  status: 'running' | 'done' | 'error' | 'stopped';
}

/**
 * (A2) Payload do chunk `repo_graph` (SPEC spec-chat-repo-codegraph.md, secao
 * 8). Politica anti-ruido: 1 chunk por chamada de tool USADA (com metrica),
 * runtime-limited 1x/turno, progresso de build throttled (source 'build',
 * UI-only — Z3: NUNCA persiste em repo_graph_turn_usage).
 */
export interface RepoGraphChunkPayload {
  sessionId: string;
  /** OPCIONAL (Z3): undefined em chunks source 'build' emitidos fora de turno. */
  turnIndex?: number;
  repositoryId: string;
  /** Status do graph do repo no momento do evento (badge 12.1). */
  status: import('./repo-graph').LocalRepositoryStatus;
  used: boolean;
  source: import('./repo-graph').RepoGraphUsageSource;
  runtime?: string | null;
  toolName?: string;
  reason?: string;
  resultCount?: number;
  bytesReturned?: number;
  durationMs?: number;
  buildProgress?: string;
}

export interface StreamChunk {
  type:
    | 'text'
    | 'tool_call'
    | 'tool_result'
    | 'error'
    | 'done'
    | 'confirm_request'
    | 'ask_question'
    | 'usage'
    | 'session'
    | 'onboarding_completed'
    | 'replace_content'
    | 'artifact'
    | 'context_usage'
    | 'compacting'
    | 'dreaming_status'
    | 'activity'
    | 'assistant_pushed'
    | 'drive_paused'
    | 'repo_graph';
  sessionId?: string;
  content?: string;
  tool?: string;
  input?: unknown;
  result?: string;
  error?: string;
  confirmId?: string;
  confirmAction?: ConfirmAction;
  askRequest?: AskQuestionRequest;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  };
  contextUsage?: {
    contextTokens: number;
    contextWindowTokens: number;
    compactionThresholdPercent: number;
    source?: 'estimate' | 'provider';
  };
  artifact?: ArtifactData;
  isCompacting?: boolean;
  /** true quando turn-based dreaming esta executando em background. NAO bloqueia input. */
  isDreaming?: boolean;
  /** Number of messages still queued after this one. Present on 'done' chunks when the
   *  message queue has pending messages, so the renderer can keep isStreaming=true. */
  queueRemaining?: number;
  /** SPEC K2: evento de atividade ao vivo (subagente / tool). */
  activity?: LiveActivityEvent;
  /** K1 chat-push (orchestrator pipeline drive): mensagem completa de assistant empurrada
   *  fora de um stream em curso. Presente apenas em chunks `type:'assistant_pushed'`. */
  message?: ChatMessage;
  /** (A2) uso do repo-graph no turno (badge "usado no turno"). Presente apenas
   *  em chunks `type:'repo_graph'` (SPEC spec-chat-repo-codegraph.md, secao 8). */
  repoGraph?: RepoGraphChunkPayload;
}

export interface ArtifactData {
  id: string;
  type: 'excalidraw' | 'image' | 'html' | 'mermaid' | 'mcp_app' | 'audio';
  title: string;
  toolName: string;
  data: Record<string, unknown>;
}

export interface ConfirmAction {
  id: string;
  tool: string;
  description: string;
  input: unknown;
  risk: 'medium' | 'high' | 'critical';
}

// ---- AskUserQuestion ----

export interface AskQuestionOption {
  label: string;
  description: string;
  preview?: string;
}

export interface AskQuestion {
  question: string;
  header: string;
  options: AskQuestionOption[];
  multiSelect?: boolean;
}

export interface AskQuestionRequest {
  id: string;
  questions: AskQuestion[];
}

export interface AskQuestionResponse {
  id: string;
  answers: Record<string, string | string[]>;
  annotations?: Record<
    string,
    {
      preview?: string;
      notes?: string;
    }
  >;
}

// ---- SubAgents ----

export type LocalLLMProvider = 'ollama' | 'lmstudio' | 'openai-compatible';

export type ExternalProvider =
  | 'openrouter'
  | 'openai'
  | 'openai-compatible'
  | 'kimi'
  | 'deepseek'
  | 'qwen'
  | 'minimax-payg'
  | 'gemini-agent-platform';

/**
 * Wire protocol used by external-executor to route to the correct HTTP client.
 * Absent means 'openai-compatible' (default, backward-compat).
 */
export type ExternalProtocol = 'openai-compatible' | 'google-genai';

export type LLMProvider = LocalLLMProvider | ExternalProvider;

export interface ExternalConfig {
  provider: ExternalProvider;
  /**
   * Wire protocol. Absent = 'openai-compatible' (default).
   * Required for Gemini Agent Platform: set to 'google-genai'.
   */
  protocol?: ExternalProtocol;
  /**
   * Base URL for the HTTP endpoint.
   * REQUIRED when protocol is 'openai-compatible' (default).
   * Optional / unused for 'google-genai' (SDK handles endpoint internally).
   */
  baseUrl?: string;
  model: string;
  /** Vault key name (e.g. "HARNESS_OPENROUTER_KEY"). Never the key itself. */
  apiKeyRef: string;
  temperature?: number;
  maxTokens?: number;
  /** Custom headers (e.g. HTTP-Referer for OpenRouter). */
  extraHeaders?: Record<string, string>;
  /**
   * Context window in tokens.
   * Manual input only for provider 'openai-compatible' (Custom).
   * For OpenRouter/OpenAI, derived from MODEL_CATALOG at runtime and not persisted.
   */
  contextWindow?: number;
  /** Gemini Agent Platform only: GCP region (e.g. 'us-central1'). */
  location?: string;
  /** Gemini Agent Platform only: GCP project ID. */
  projectId?: string;
}

export interface CodexConfig {
  model: string;
  sandbox?: 'workspace-write' | 'read-only' | 'danger-full-access';
  reasoningEffort?: 'low' | 'medium' | 'high';
}

export interface AgentConfig {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  model: string;
  allowedTools: string[];
  mcpServers: string[];
  isActive: boolean;
  sortOrder: number;
  effort: 'low' | 'medium' | 'high' | 'max';
  thinking: 'adaptive' | 'enabled' | 'disabled';
  thinkingBudget?: number;
  maxTurns?: number;
  skills: string[];
  runtime: 'cloud' | 'local' | 'external' | 'codex' | 'zai' | 'minimax-tp' | 'kimi';
  localConfig?: {
    provider: LocalLLMProvider;
    baseUrl: string;
    model: string;
    temperature?: number;
    maxTokens?: number;
  };
  externalConfig?: ExternalConfig;
  codexConfig?: CodexConfig;
  localMode?: 'simple' | 'smart';
  maxToolRounds?: number;
  squad?: string;
}

// ---- Skills ----

export interface Skill {
  name: string;
  description: string;
  category?: string;
  allowedTools?: string[];
  model?: string;
  disableModelInvocation: boolean;
  userInvocable: boolean;
  argumentHint?: string;
  context?: 'fork';
  agent?: string;
  content: string;
  rawContent: string;
  path: string;
  hasAuxFiles: boolean;
}

export interface SkillInput {
  name: string;
  description: string;
  category?: string;
  content: string;
  allowedTools?: string[];
  model?: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  context?: 'fork';
  agent?: string;
}

// ---- MCP Servers ----

export interface MCPServerConfig {
  id: string;
  name: string;
  description?: string;
  command: string;
  args: string[];
  envKeys: string[];
  isActive: boolean;
  status?: 'running' | 'stopped' | 'error';
  // SPEC-001 §9: per-server visibility flag.
  // - 'all' (default): visible to every runtime (Claude SDK, Claude-compat, Codex SDK, Lion-SDK).
  // - 'codex-lion-only': visible only to Codex SDK and Lion-SDK (used by the 3 helper MCPs).
  // Optional in TS because callers of createMCPServer/updateMCPServer may omit it; the DB column
  // has NOT NULL DEFAULT 'all' (migration v62), and readers MUST coerce undefined to 'all'.
  visibleTo?: 'all' | 'codex-lion-only';
}

/** MCP Server herdado do Claude Code SDK */
export interface SDKMcpServer {
  name: string;
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';
  serverInfo?: {
    name: string;
    version: string;
  };
  error?: string;
  scope?: string;
  tools?: Array<{
    name: string;
    description?: string;
    annotations?: {
      readOnly?: boolean;
      destructive?: boolean;
      openWorld?: boolean;
    };
  }>;
  isDisabledLocally: boolean;
}

// ---- Scheduler ----

export interface ScheduledTask {
  id: string;
  name: string;
  prompt: string;
  subagent?: string;
  scheduleType: 'cron' | 'interval' | 'once';
  scheduleValue: string;
  status: 'active' | 'paused' | 'completed';
  lastRun?: string;
  nextRun?: string;
  runCount: number;
  notify: boolean;
  tags: string[];
}

export interface TaskRun {
  id: number;
  taskId: string;
  startedAt: string;
  completedAt?: string;
  status: 'running' | 'success' | 'error';
  result?: string;
  error?: string;
  tokensUsed: number;
  costUsd: number;
  sessionId?: string;
  reviewStatus?: 'pending_review' | 'validated' | 'rejected';
  reviewNote?: string;
  reviewedAt?: string;
}

export type TaskInput = Omit<
  ScheduledTask,
  'id' | 'lastRun' | 'nextRun' | 'runCount'
>;

// ---- Activity Board ----

export interface ActivityItem {
  runId: number;
  taskId: string;
  taskName: string;
  prompt: string;
  subagent: string | null;
  tags: string[];
  scheduledFor: string;
  startedAt: string | null;
  completedAt: string | null;
  status: 'scheduled' | 'running' | 'success' | 'error';
  reviewStatus: 'pending_review' | 'validated' | 'rejected' | null;
  sessionId: string | null;
  error: string | null;
}

export interface ActivityFilters {
  from: string;
  to: string;
  subagent?: string;
  status?: 'scheduled' | 'running' | 'success' | 'error';
  tags?: string[];
}

export interface ActivityStats {
  scheduled: number;
  running: number;
  success: number;
  error: number;
}

// ---- Personal Tasks ----

export interface PersonalTask {
  id: string;
  title: string;
  description: string | null;
  category: string | null;
  status: 'pending' | 'in_progress' | 'done';
  priority: 'low' | 'normal' | 'high';
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
  doneAt: string | null;
  doneComment: string | null;
}

export interface PersonalTaskInput {
  title: string;
  description?: string;
  category?: string;
  priority?: string;
  dueDate?: string;
}

export interface PersonalTaskFilters {
  status?: string;
  category?: string;
  priority?: string;
  period?: 'last30' | 'last90' | 'all';
}

// ---- Memory ----

export interface SemanticMemory {
  id: number;
  content: string;
  sourceSession?: string;
  topic?: string;
  subagent?: string;
  createdAt: string;
  similarity?: number;
}

export interface DailySummary {
  id: number;
  date: string;
  summary: string;
  decisions: string[];
  tasksCreated: string[];
  factsExtracted: string[];
  messageCount: number;
  subagentsUsed: string[];
  tokensUsed: number;
  costUsd: number;
}

// ---- Channels ----

export interface Channel {
  id: string;
  type: 'telegram' | 'slack' | 'discord' | 'whatsapp';
  name: string;
  config: Record<string, unknown>;
  isActive: boolean;
  status: 'connected' | 'disconnected' | 'error';
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TelegramSaveConfig {
  botToken: string;
  allowedUserId: number;
  allowedUserName: string;
  notifyOnSchedulerTasks: boolean;
  notifyOnDriveHandoff: boolean;
}

// ---- Audit ----

export interface AuditEntry {
  id: number;
  sessionId?: string;
  subagent?: string;
  eventType:
    | 'tool_call'
    | 'tool_result'
    | 'tool_blocked'
    | 'error'
    | 'confirm_request'
    | 'confirm_response';
  toolName?: string;
  input?: string;
  output?: string;
  durationMs?: number;
  approved?: boolean;
  createdAt: string;
}

// ---- Settings ----

// ---- Onboarding SDK wizard (SPEC-onboarding §16 Sprint 1) ----

// The 4 SDK options shown in the sdk-choice step.
export type SdkChoice = 'claude-anthropic' | 'codex' | 'claude-compat' | 'lion-sdk';

// Contract between AuthPage and child SDK config panels (§6 contrato).
// The panel builds patch + optional providerConnect and calls onComplete.
// AuthPage handles setIsSubmitting, providerConnect invocation, settings:update,
// and finishSdkSetup internally -- panels never touch password or auth:login.
export type SdkCompleteHandler = (
  patch: Partial<AppSettings>,
  providerConnect?: () => Promise<{ ok: true } | { error: string }>
) => Promise<{ ok: true } | { error: string }>;

// SPEC-001 §5: Quad-SDK orchestrator runtime/provider model.
// These unions are the single source of truth for runtime selection across
// the resolver, router, settings UI, and provider availability checks.
export type OrchestratorRuntime =
  | 'claude-sdk'
  | 'claude-compat-sdk'
  | 'codex-sdk'
  | 'lion-sdk'
  // SPEC-011 §5: Kimi CLI-native orchestrator runtime (subscription auth via CLI).
  // Reached ONLY by explicit selection; kimi-* model ids stay on lion-sdk (the
  // frozen HTTP preset).
  | 'kimi-sdk';

export type OrchestratorProvider =
  // Claude SDK
  | 'anthropic'
  // Claude-compat SDK (Anthropic-API-emulating providers)
  | 'zai'
  | 'minimax'
  // Codex SDK
  | 'codex'
  // Codex official driver health probe (SPEC-011 §5). Additive availability-reporting label only;
  // NOT a selectable runtime - the public Codex runtime stays 'codex' / 'codex-sdk'.
  | 'codex-official'
  // Kimi CLI (subscription)
  | 'kimi'
  // Lion-SDK (non-Anthropic-compat providers)
  | 'ollama'
  | 'lmstudio'
  | 'openai-compatible'
  | 'vertex-ai';

export type OpenAiCompatiblePreset =
  | 'kimi' // Moonshot global
  | 'kimi-cn' // Moonshot China
  | 'qwen' // Aliyun
  | 'deepseek'
  | 'minimax'
  | 'custom';

export type VoiceTranscriptionModel =
  | 'whisper-1'
  | 'gpt-4o-mini-transcribe'
  | 'gpt-4o-transcribe'
  | 'local-whisper-small'
  | 'local-whisper-medium'
  | 'local-whisper-large-v3-turbo-q5_0'
  | 'local-whisper-large-v3-turbo'
  | 'local-whisper-large-v3';

export interface LocalWhisperRuntimeStatus {
  installed: boolean;
  path?: string;
  managedPath: string;
  bundledPath?: string;
  externalPath?: string;
  source?: 'custom' | 'managed' | 'bundled' | 'path';
}

export interface LocalWhisperRuntimeInstallResult {
  installed: boolean;
  path: string;
  managedPath: string;
  alreadyInstalled: boolean;
  source: 'custom' | 'managed' | 'bundled' | 'download' | 'build' | 'path';
  error?: string;
}

// SPEC-001 §6: provider availability check result. Mirrors the shape returned
// by electron/main/provider-availability.ts (ProviderStatus). Defined here so
// the renderer can consume it without importing main-process modules.
export interface ProviderModelEntry {
  id: string;
  displayName: string;
  contextWindow?: number;
}

export interface ProviderStatusEntry {
  runtime: OrchestratorRuntime;
  provider: OrchestratorProvider;
  connected: boolean;
  reason?: string;
  models?: ProviderModelEntry[];
}

export interface AppSettings {
  // legacy (preserved for back-compat)
  defaultModel: string;

  // quad-sdk core (SPEC-001 §5)
  orchestratorRuntime: OrchestratorRuntime;
  orchestratorProvider: OrchestratorProvider;
  orchestratorModel: string;

  // Reasoning effort do orquestrador. Aplica APENAS ao runtime claude-sdk
  // (Anthropic) -- compat/codex/lion ignoram. 'max' e o tier mais alto
  // (acima de 'xhigh', que so existe em SDK >=0.3.x). Default 'high'.
  orchestratorEffort?: 'low' | 'medium' | 'high' | 'max';

  // Lion-SDK local providers
  orchestratorOllamaBaseUrl?: string;
  orchestratorLmStudioBaseUrl?: string;

  // Lion-SDK OpenAI-compatible providers
  orchestratorOpenAiCompatPreset?: OpenAiCompatiblePreset;
  orchestratorOpenAiCompatBaseUrl?: string;
  orchestratorOpenAiCompatApiKeyRef?: string; // vault key reference, not raw value

  // Claude-compat SDK provider keys (one per compat host)
  orchestratorZaiApiKeyRef?: string; // vault key reference for Z.ai
  orchestratorMinimaxApiKeyRef?: string; // vault key reference for MiniMax Token Plan (NOT pay-as-you-go)

  // Lion-SDK Gemini Agent Platform provider (SPEC-003 §7.1)
  orchestratorVertexApiKeyRef?: string;       // vault key ref (ORCHESTRATOR_VERTEX_API_KEY)
  orchestratorVertexLocation?: string;        // legacy; unused in API-key mode
  orchestratorVertexProjectId?: string;       // legacy; unused in API-key mode
  orchestratorVertexAuthMode?: 'api-key';     // reserved for future, only one value now

  // Lion-SDK compaction model (SPEC-002 §5.9) -- all optional; empty = use chat model
  orchestratorCompactionRuntime?: OrchestratorRuntime;
  orchestratorCompactionProvider?: OrchestratorProvider;
  orchestratorCompactionModel?: string;
  orchestratorContextWindowTokens?: number;
  orchestratorCompactionThresholdPercent?: number;

  // Onboarding SDK wizard gate (SPEC-onboarding §11)
  orchestratorSetupCompleted: boolean;


  language: 'pt-BR';
  sessionTimeoutMinutes: number;
  compactionSchedule: string;
  maxWorkingMemoryTokens: number;
  rawMessageRetentionDays: number;
  maxSessionTokens?: number;
  voiceResponseEnabled: boolean;
  voiceId?: string;
  voiceLiveProvider?: 'elevenlabs' | 'cartesia';
  cartesiaVoiceId?: string;
  cartesiaVoiceLanguage?: string;
  cartesiaModel?: string;
  cartesiaSpeed?: number;
  voiceTranscriptionModel: VoiceTranscriptionModel;
  ollamaEnabled: boolean;
  ollamaBaseUrl: string;
  ollamaEmbeddingModel: string;
  ollamaCompactionModel: string;
  mgraphMode: boolean;

  // SPEC-DREAMING-TURN-BASED §4.10
  dreamingTurnBasedEnabled?: boolean;
  dreamingTurnBasedInterval?: number;
  dreamingTurnBasedModel?: string;

  // SPEC-011 §10 / SPEC-009 §5.3 - Codex official dual-path flags (default OFF).
  // Additive optional fields only; the flag-off / keys-absent path is byte-identical
  // to today (legacy bridge stays 100% in control). No existing field changes type.
  codexOfficialEnabled?: boolean;          // default false
  codexOfficialDriver?: string;            // 'official-app-server' | 'official-sdk-ts'
  codexOfficialSurfaces?: string;          // CSV of enabled surfaces
  codexOfficialFallbackToBridge?: boolean; // default true
  codexOfficialCanaryPercent?: number;     // default 0
}

export interface SettingsUpdateResult {
  success: boolean;
  compaction?: {
    success: boolean;
    newSessionId?: string;
    reason?: string;
    error?: string;
  };
}

// ---- Log Filters ----

export interface LogFilters {
  sessionId?: string;
  subagent?: string;
  eventType?: string;
  from?: string;
  to?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

// ---- Tool Catalog ----

export const TOOL_CATALOG = [
  {
    id: 'Read',
    name: 'Ler Arquivos',
    description: 'Le arquivos do filesystem',
    category: 'filesystem',
    risk: 'low',
    extraCost: false,
  },
  {
    id: 'Write',
    name: 'Criar Arquivos',
    description: 'Cria arquivos novos',
    category: 'filesystem',
    risk: 'medium',
    extraCost: false,
  },
  {
    id: 'Edit',
    name: 'Editar Arquivos',
    description: 'Edita arquivos existentes',
    category: 'filesystem',
    risk: 'medium',
    extraCost: false,
  },
  {
    id: 'Glob',
    name: 'Buscar Arquivos',
    description: 'Busca arquivos por pattern',
    category: 'filesystem',
    risk: 'low',
    extraCost: false,
  },
  {
    id: 'Grep',
    name: 'Buscar Conteudo',
    description: 'Busca conteudo dentro de arquivos',
    category: 'filesystem',
    risk: 'low',
    extraCost: false,
  },
  {
    id: 'NotebookEdit',
    name: 'Editar Notebooks',
    description: 'Edita notebooks Jupyter',
    category: 'filesystem',
    risk: 'medium',
    extraCost: false,
  },
  {
    id: 'Bash',
    name: 'Terminal',
    description: 'Executa comandos no terminal',
    category: 'system',
    risk: 'high',
    extraCost: false,
  },
  {
    id: 'WebSearch',
    name: 'Busca Web',
    description: 'Pesquisa na internet (~$0.01/busca)',
    category: 'internet',
    risk: 'medium',
    extraCost: true,
  },
  {
    id: 'WebFetch',
    name: 'Acessar URL',
    description: 'Acessa e le conteudo de URLs',
    category: 'internet',
    risk: 'medium',
    extraCost: false,
  },
  {
    id: 'Agent',
    name: 'SubAgentes',
    description: 'Delega tarefas para subagentes',
    category: 'orchestration',
    risk: 'low',
    extraCost: false,
  },
  {
    id: 'TodoWrite',
    name: 'Lista de Tarefas',
    description: 'Gerencia lista de tarefas interna',
    category: 'utility',
    risk: 'none',
    extraCost: false,
  },
  {
    id: 'AskUserQuestion',
    name: 'Perguntar ao Usuario',
    description: 'Faz perguntas com opcoes',
    category: 'interaction',
    risk: 'none',
    extraCost: false,
  },
] as const;

export type ToolId = (typeof TOOL_CATALOG)[number]['id'];

export type ToolCategory = (typeof TOOL_CATALOG)[number]['category'];

export const TOOL_CATEGORY_LABELS: Record<ToolCategory, string> = {
  filesystem: 'Filesystem',
  system: 'Sistema',
  internet: 'Internet',
  orchestration: 'Orquestracao',
  utility: 'Utilidade',
  interaction: 'Interacao',
};

// ---- Agent Sync (SubAgents <-> Orchestrator) ----

// Alias canonico do status persistido em harness_projects. Mantemos uma unica
// fonte de verdade aqui (shared); o tipo nomeado em
// electron/main/pipeline-shared/status.ts faz re-export desta declaracao.
export type HarnessProjectStatus = HarnessProject['status'];

// Snapshot leve do orquestrador, seguro pro renderer (sem apiKey resolvida do vault).
export interface OrchestratorSelectionSnapshot {
  runtime: OrchestratorRuntime;
  provider: OrchestratorProvider;
  model: string;
  baseUrl?: string;
}

// Snapshot dos campos que o sync TOCA num agent. Subset estrito de AgentConfig,
// sem null (o null e detalhe de persistencia main-only — projetado para undefined aqui).
export interface AgentSyncPatchSnapshot {
  runtime: AgentConfig['runtime'];
  model: string;
  localConfig?: AgentConfig['localConfig'];
  externalConfig?: AgentConfig['externalConfig'];
  codexConfig?: AgentConfig['codexConfig'];
  localMode?: AgentConfig['localMode'];
  allowedTools?: string[];
  mcpServers?: string[];
  skills?: string[];
}

export interface SyncAgentsToOrchestratorRequest {
  // Se omitido, aplica a todos os agents.
  agentIds?: string[];
  // Se true, retorna diff sem persistir.
  dryRun?: boolean;
  // Distingue o caller (so afeta logging/telemetria — comportamento e o mesmo).
  mode?: 'initial-onboarding' | 'manual-button';
}

export interface AgentSyncResult {
  agentId: string;
  before: AgentSyncPatchSnapshot;
  after: AgentSyncPatchSnapshot;
  changed: boolean;
  // Quais campos (allowedTools/mcpServers/skills) foram repopulados a partir do
  // seed registry porque estavam vazios E o agent veio de runtime que zera tools.
  restoredFromSeed?: Array<'allowedTools' | 'mcpServers' | 'skills'>;
  // Warning nao-fatal (ex: agente custom sem tools, MCP cloud em runtime local).
  warning?: string;
  // Mensagem de erro quando o update falhou (sync continua nos demais agents).
  error?: string;
}

export interface AgentSyncSuccessResponse {
  blocked: false;
  orchestrator: OrchestratorSelectionSnapshot;
  results: AgentSyncResult[];
  summary: { updated: number; skipped: number; failed: number };
}

export interface AgentSyncBlockedResponse {
  blocked: true;
  reason: 'pipeline-running' | 'enrich-active' | 'project-locked';
  active: {
    projects: Array<{ id: string; name: string; status: HarnessProjectStatus }>;
    enrich: boolean;
  };
}

// Discriminated union — cobre os 2 caminhos finais do handler.
export type SyncAgentsToOrchestratorResponse =
  | AgentSyncSuccessResponse
  | AgentSyncBlockedResponse;

// Forma do retorno do canal IPC quando o handler captura exception no main.
// Convencao do projeto (CLAUDE.md secao 9): "Errors em fluxo normal: retornar
// `{ error: string }` em vez de throw". O bridge IPC pode retornar isso em vez
// de SyncAgentsToOrchestratorResponse quando syncAgentsToOrchestrator lanca.
// Fix P4: o tipo do bridge deve refletir essa realidade pra todos os callers,
// nao apenas o SyncAgentsModal que fazia cast manual.
export interface AgentSyncIpcError {
  error: string;
}

export type SyncAgentsToOrchestratorIpcResult =
  | SyncAgentsToOrchestratorResponse
  | AgentSyncIpcError;

// Type guard publico para o renderer discriminar a uniao.
export function isAgentSyncIpcError(
  result: SyncAgentsToOrchestratorIpcResult,
): result is AgentSyncIpcError {
  return 'error' in result && typeof result.error === 'string';
}

// ---- IPC API ----

export interface LionClawAPI {
  app: {
    getVersion: () => Promise<{ version: string; label: string }>;
  };
  chat: {
    send: (
      message: string,
      options?: {
        sessionId?: string;
        agentId?: string;
        attachments?: ChatAttachment[];
      },
    ) => Promise<void>;
    stop: () => Promise<void>;
    onStream: (cb: (chunk: StreamChunk) => void) => () => void;
    onConfirmRequest: (cb: (action: ConfirmAction) => void) => () => void;
    confirmResponse: (id: string, approved: boolean) => Promise<void>;
    onAskQuestion: (cb: (request: AskQuestionRequest) => void) => () => void;
    askResponse: (response: AskQuestionResponse) => Promise<void>;
    getSessions: () => Promise<ChatSession[]>;
    getMessages: (sessionId: string) => Promise<ChatMessage[]>;
    deleteSession: (
      sessionId: string,
    ) => Promise<{ success: boolean; error?: string }>;
    archiveSession: (sessionId: string) => Promise<boolean>;
    getActiveSession: () => Promise<{
      id: string;
      createdAt: string;
      inputTokens: number;
      outputTokens: number;
    } | null>;
    // Handoff (D1): garante uma sessao concreta do orquestrador ANTES do
    // attach/send. Canal aditivo `chat:ensure-session`; nunca devolve telegram/
    // scheduler (D5). Retorna { error } no catch (sem throw).
    ensureSession: (
      preferredSessionId?: string,
    ) => Promise<{ sessionId: string } | { error: string }>;
    compactSession: () => Promise<{
      success: boolean;
      newSessionId?: string;
      reason?: string;
      error?: string;
    }>;
    clearSession: () => Promise<{
      success: boolean;
      newSessionId?: string;
      reason?: string;
    }>;
    onSessionsUpdated: (cb: () => void) => () => void;
    onCompactionActive: (cb: (payload: { isActive: boolean; modelLabel?: string; source?: 'lionclaw' }) => void) => () => void;
  };
  activity: {
    /** Activity Log v2 (SPEC K2): blocos por turno da sessao, para hidratar o painel no load/switch. */
    getBlocks: (sessionId: string) => Promise<ActivityTurnBlock[]>;
  };
  agents: {
    list: () => Promise<AgentConfig[]>;
    get: (id: string) => Promise<AgentConfig>;
    create: (agent: Omit<AgentConfig, 'sortOrder'>) => Promise<AgentConfig>;
    update: (id: string, agent: Partial<AgentConfig>) => Promise<AgentConfig>;
    delete: (id: string) => Promise<void>;
    // Sincroniza runtime/model/configs de subagents com a selecao atual do
    // orquestrador. `Partial<AgentConfig>` em `update` permanece estruturalmente
    // compativel com o `AgentUpdatePatch` interno do main — so o sync precisa
    // mandar `null` para limpar configs antigos, esse poder nao vaza pro renderer.
    // Fix P4: tipo do retorno alargado para refletir o fato de o handler main
    // poder retornar `{ error: string }` em catch (convencao CLAUDE.md §9).
    // Callers devem usar `isAgentSyncIpcError(result)` para discriminar.
    syncToOrchestrator: (
      req?: SyncAgentsToOrchestratorRequest,
    ) => Promise<SyncAgentsToOrchestratorIpcResult>;
  };
  skills: {
    list: () => Promise<Skill[]>;
    get: (name: string) => Promise<Skill>;
    create: (skill: SkillInput) => Promise<Skill>;
    update: (name: string, skill: SkillInput) => Promise<Skill>;
    updateRaw: (name: string, content: string) => Promise<Skill>;
    delete: (name: string) => Promise<void>;
  };
  mcp: {
    list: () => Promise<MCPServerConfig[]>;
    create: (
      config: Omit<MCPServerConfig, 'status'>,
    ) => Promise<MCPServerConfig>;
    update: (
      id: string,
      config: Partial<MCPServerConfig>,
    ) => Promise<MCPServerConfig>;
    delete: (id: string) => Promise<void>;
    test: (id: string) => Promise<{ success: boolean; error?: string }>;
    restart: (id: string) => Promise<void>;
    toggle: (id: string, active: boolean) => Promise<MCPServerConfig>;
    listSDK: () => Promise<SDKMcpServer[]>;
    refreshSDK: () => Promise<SDKMcpServer[]>;
    toggleSDK: (name: string, enabled: boolean) => Promise<void>;
  };
  scheduler: {
    list: () => Promise<ScheduledTask[]>;
    create: (
      task: Omit<ScheduledTask, 'id' | 'lastRun' | 'nextRun' | 'runCount'>,
    ) => Promise<ScheduledTask>;
    update: (
      id: string,
      task: Partial<ScheduledTask>,
    ) => Promise<ScheduledTask>;
    delete: (id: string) => Promise<void>;
    pause: (id: string) => Promise<void>;
    resume: (id: string) => Promise<void>;
    getRuns: (taskId: string) => Promise<TaskRun[]>;
    reviewRun: (
      runId: number,
      status: 'validated' | 'rejected',
      note?: string,
    ) => Promise<void>;
    getPendingReviewCount: () => Promise<number>;
    getSessions: () => Promise<ChatSession[]>;
    deleteSession: (sessionId: string) => Promise<void>;
    cleanupSessions: () => Promise<void>;
    getActivities: (filters: ActivityFilters) => Promise<ActivityItem[]>;
    getActivityStats: (from: string, to: string) => Promise<ActivityStats>;
    getAllTags: () => Promise<string[]>;
  };
  tasks: {
    list: (filters?: PersonalTaskFilters) => Promise<PersonalTask[]>;
    get: (id: string) => Promise<PersonalTask>;
    create: (task: PersonalTaskInput) => Promise<PersonalTask>;
    update: (
      id: string,
      updates: Partial<PersonalTask>,
    ) => Promise<PersonalTask>;
    delete: (id: string) => Promise<void>;
    getCategories: () => Promise<string[]>;
    getPendingDueCount: () => Promise<number>;
  };
  memory: {
    getWorkingMemory: () => Promise<string>;
    updateWorkingMemory: (content: string) => Promise<void>;
    searchSemantic: (
      query: string,
      limit?: number,
    ) => Promise<SemanticMemory[]>;
    getDailySummaries: (from?: string, to?: string) => Promise<DailySummary[]>;
    triggerCompaction: () => Promise<void>;
  };
  logs: {
    query: (filters: LogFilters) => Promise<AuditEntry[]>;
    stream: (cb: (entry: AuditEntry) => void) => () => void;
    exportCSV: (filters: LogFilters) => Promise<string>;
    exportJSON: (filters: LogFilters) => Promise<string>;
  };
  tools: {
    getSettings: () => Promise<Record<string, boolean>>;
    setEnabled: (
      tool: string,
      enabled: boolean,
    ) => Promise<Record<string, boolean>>;
    getEnabled: () => Promise<string[]>;
    getBypass: () => Promise<boolean>;
    setBypass: (enabled: boolean) => Promise<boolean>;
    getTelegramArmed: () => Promise<boolean>;
    setTelegramArmed: (enabled: boolean) => Promise<boolean>;
  };
  settings: {
    get: () => Promise<AppSettings>;
    update: (settings: Partial<AppSettings>) => Promise<SettingsUpdateResult>;
    setApiKey: (key: string) => Promise<void>;
  };
  auth: {
    login: (password: string, totpCode?: string) => Promise<{ token: string }>;
    logout: () => Promise<void>;
    isAuthenticated: () => Promise<boolean>;
    isFirstRun: () => Promise<boolean>;
    setupPassword: (password: string) => Promise<void>;
    enableTOTP: () => Promise<{ secret: string; qrCode: string }>;
    verifyTOTP: (code: string) => Promise<boolean>;
    onLocked: (cb: () => void) => () => void;
  };
  codeburn: {
    spawn: (
      cols: number,
      rows: number,
    ) => Promise<{ ok: true } | { ok: false; error: string }>;
    write: (data: string) => Promise<void>;
    resize: (cols: number, rows: number) => Promise<void>;
    kill: () => Promise<void>;
    onData: (cb: (chunk: string) => void) => () => void;
    onExit: (
      cb: (info: { exitCode: number; signal: number | null }) => void,
    ) => () => void;
  };
  soul: {
    get: () => Promise<string>;
    update: (content: string) => Promise<boolean>;
  };
  user: {
    get: () => Promise<string>;
    update: (content: string) => Promise<boolean>;
  };
  rules: {
    getGlobal: () => Promise<string>;
    updateGlobal: (content: string) => Promise<void>;
    getAgent: (agentId: string) => Promise<string>;
    updateAgent: (agentId: string, content: string) => Promise<void>;
  };
  onboarding: {
    isCompleted: () => Promise<boolean>;
    markCompleted: () => Promise<void>;
    reset: () => Promise<void>;
  };
  vault: {
    list: () => Promise<
      Array<{
        key: string;
        label: string;
        description: string;
        service: string;
        required: boolean;
        configured: boolean;
        placeholder?: string;
        docsUrl?: string;
      }>
    >;
    set: (key: string, value: string) => Promise<void>;
    delete: (key: string) => Promise<void>;
    check: (key: string) => Promise<boolean>;
    /** Registers a new vault entry (if not already registered) and stores the value. */
    registerAndSet: (
      entry: {
        key: string;
        label: string;
        description: string;
        service: string;
        required: boolean;
        placeholder?: string;
        docsUrl?: string;
      },
      value: string,
    ) => Promise<{ ok: true } | { error: string }>;
  };
  higgsfield: {
    authStatus: () => Promise<{
      configured: boolean;
      localSession: boolean;
      authDir: string;
      wrapperPath: string;
      lastCapturedAt?: string;
    }>;
    connect: (options?: { force?: boolean }) => Promise<
      | {
          ok: true;
          status: {
            configured: boolean;
            localSession: boolean;
            authDir: string;
            wrapperPath: string;
            lastCapturedAt?: string;
          };
        }
      | {
          ok: false;
          error: string;
          status: {
            configured: boolean;
            localSession: boolean;
            authDir: string;
            wrapperPath: string;
            lastCapturedAt?: string;
          };
        }
    >;
    disconnect: () => Promise<{
      ok: true;
      status: {
        configured: boolean;
        localSession: boolean;
        authDir: string;
        wrapperPath: string;
        lastCapturedAt?: string;
      };
    }>;
  };
  provider: {
    /** Tests connectivity using the stored vault key for the given provider. */
    testConnection: (
      providerName: string,
      baseUrl: string,
      apiKeyRef: string,
    ) => Promise<{ ok: true } | { ok: false; error: string }>;
    /** Tests an OpenAI-compatible endpoint with a raw key before/without saving. */
    testOpenAiCompatible: (payload: {
      baseUrl: string;
      apiKey: string;
      preset?: OpenAiCompatiblePreset | 'custom';
    }) => Promise<{ ok: true; models: number } | { ok: false; error: string }>;
    /** SPEC-001 §15 / S12: list availability for every (runtime, provider) pair. */
    listStatuses: () => Promise<ProviderStatusEntry[] | { error: string }>;
    /** Manual re-check of a single (runtime, provider); also invalidates cache. */
    check: (payload: {
      runtime: OrchestratorRuntime;
      provider: OrchestratorProvider;
    }) => Promise<ProviderStatusEntry | { error: string }>;
    /** Writes vault key (when applicable) + settings; invalidates availability cache. */
    connect: (payload: {
      provider: OrchestratorProvider;
      apiKey?: string;
      baseUrl?: string;
      preset?: OpenAiCompatiblePreset | 'custom';
    }) => Promise<{ ok: true } | { error: string }>;
    /** Removes vault key + clears settings + invalidates availability cache. */
    disconnect: (payload: {
      provider: OrchestratorProvider;
    }) => Promise<{ ok: true } | { error: string }>;
    /** SPEC-003 §7.3 / §8: explicit Vertex Gemini connectivity test. */
    testVertexAi: (payload: {
      apiKey?: string;
      model?: string;
    }) => Promise<{ ok: true; models?: number } | { ok: false; error: string }>;
  };
  image: {
    generate: (
      prompt: string,
      options?: { aspectRatio?: string },
    ) => Promise<{ base64: string; mimeType: string; prompt: string }>;
    edit: (
      prompt: string,
      imageBase64: string,
      imageMimeType: string,
      options?: { aspectRatio?: string },
    ) => Promise<{ base64: string; mimeType: string; prompt: string }>;
  };
  voice: {
    transcribe: (audioBase64: string) => Promise<string>;
    getTranscriptionModelStatus: (
      model: VoiceTranscriptionModel,
    ) => Promise<{
      model: VoiceTranscriptionModel;
      local: boolean;
      installed: boolean;
      path?: string;
      sizeBytes?: number;
      downloadUrl?: string;
      error?: string;
    }>;
    downloadTranscriptionModel: (
      model: VoiceTranscriptionModel,
    ) => Promise<{
      model: VoiceTranscriptionModel;
      path: string;
      sizeBytes: number;
      alreadyInstalled: boolean;
      error?: string;
    }>;
    getTranscriptionRuntimeStatus: () => Promise<LocalWhisperRuntimeStatus>;
    installTranscriptionRuntime: () => Promise<LocalWhisperRuntimeInstallResult>;
    speak: (
      text: string,
      voiceId?: string,
    ) => Promise<{ base64: string; format: 'mp3' | 'opus' }>;
    speakLive: (
      text: string,
    ) => Promise<{ base64: string; format: 'mp3' | 'opus'; provider: 'elevenlabs' | 'cartesia' }>;
    speakCartesia: (
      text: string,
      voiceId?: string,
      language?: string,
    ) => Promise<{ base64: string; format: 'mp3' }>;
    readAudioFile: (path: string) => Promise<string>;
    listVoices: () => Promise<
      Array<{
        voice_id: string;
        name: string;
        category: string;
        labels: Record<string, string>;
        preview_url: string;
      }>
    >;
    listCartesiaVoices: (options?: {
      q?: string;
      language?: string;
      limit?: number;
    }) => Promise<
      Array<{
        id: string;
        name: string;
        description: string;
        gender?: string;
        language?: string;
        country?: string;
        isOwner: boolean;
        isPublic: boolean;
        previewUrl?: string;
      }>
    >;
  };
  channels: {
    list: () => Promise<Channel[]>;
    get: (type: string) => Promise<Channel | null>;
    saveTelegram: (config: TelegramSaveConfig) => Promise<Channel>;
    toggle: (type: string, active: boolean) => Promise<void>;
    testTelegram: () => Promise<{
      success: boolean;
      error?: string;
      botUsername?: string;
      botName?: string;
    }>;
    telegramStatus: () => Promise<{ running: boolean }>;
  };

  google: {
    setup: (config: {
      clientId: string;
      clientSecret: string;
    }) => Promise<{ success: boolean }>;
    authenticate: () => Promise<{ success: boolean; error?: string }>;
    status: () => Promise<{
      hasCredentials: boolean;
      isAuthenticated: boolean;
    }>;
    revoke: () => Promise<void>;
  };
  ollama: {
    check: (
      baseUrl: string,
      model: string,
      provider?: string,
    ) => Promise<{ available: boolean; models: string[] }>;
    listModels: (
      provider: string,
      baseUrl: string,
    ) => Promise<{ models: string[]; error?: string }>;
  };
  knowledge: {
    upload: (payload: {
      agentId: string;
      filePath: string;
      config: {
        strategy: ChunkStrategy;
        chunkSize: number;
        chunkOverlap: number;
        title?: string;
      };
    }) => Promise<KnowledgeSource>;
    reprocess: (payload: {
      sourceId: string;
      strategy: ChunkStrategy;
      chunkSize: number;
      chunkOverlap: number;
    }) => Promise<KnowledgeSource>;
    delete: (payload: { sourceId: string }) => Promise<{ success: boolean }>;
    list: (payload: { agentId: string }) => Promise<KnowledgeSource[]>;
    search: (payload: {
      agentId: string;
      query: string;
    }) => Promise<KBSearchResult>;
    benchmark: {
      start: (payload: {
        sourceIds: string[];
        agentId: string;
        config: {
          totalQuestions: number;
          modelJudge: 'sonnet' | 'opus';
          threshold: number;
        };
      }) => Promise<{ benchmarkId: string }>;
      status: (payload: { benchmarkId: string }) => Promise<{
        status: string;
        progress: number;
        currentStage: string;
        result?: BenchmarkResult;
      }>;
    };
    config: {
      get: (payload: { agentId: string }) => Promise<KnowledgeAgentConfig>;
      update: (payload: {
        agentId: string;
        config: Partial<KnowledgeAgentConfig>;
      }) => Promise<KnowledgeAgentConfig>;
    };
    onIngestionProgress: (cb: (data: IngestionProgress) => void) => () => void;
    onBenchmarkProgress: (cb: (data: BenchmarkProgress) => void) => () => void;
  };
  harness: {
    createProject: (data: {
      name: string;
      description?: string;
      projectPath: string;
      // Aceita conteudo direto OU caminho pra um arquivo SPEC existente.
      specText?: string;
      specFilePath?: string;
      config: HarnessConfig;
    }) => Promise<{ projectId: string } | { error: string }>;
    plan: (projectId: string) => Promise<void | { error: string }>;
    approveSprints: (projectId: string) => Promise<void | { error: string }>;
    regenerateSprints: (
      projectId: string,
      feedback: string,
    ) => Promise<void | { error: string }>;
    run: (projectId: string) => Promise<void | { error: string }>;
    pause: (projectId: string) => Promise<void | { error: string }>;
    resume: (projectId: string) => Promise<void | { error: string }>;
    abort: (projectId: string) => Promise<void | { error: string }>;
    deleteProject: (projectId: string) => Promise<void>;
    getProject: (projectId: string) => Promise<HarnessProject | null>;
    listProjects: () => Promise<HarnessProject[]>;
    getSprints: (projectId: string) => Promise<HarnessSprint[]>;
    getSprintJson: (
      projectId: string,
      sprintJsonId: string,
    ) => Promise<SprintJsonDetail | null>;
    getSprintsJson: (projectId: string) => Promise<unknown>;
    getRounds: (sprintId: string) => Promise<HarnessRound[]>;
    getEvaluation: (
      projectId: string,
      sprintId: string,
    ) => Promise<EvaluationResult | null>;
    getMetrics: (projectId: string) => Promise<HarnessProjectMetrics>;
    getStreamLog: (
      projectId: string,
      sprintId: string,
    ) => Promise<{
      coder: { type: string; content?: string; tool?: string }[];
      evaluator: { type: string; content?: string; tool?: string }[];
      round: number;
    }>;
    getFeedbackAudit: (
      projectId: string,
      sprintId: string,
    ) => Promise<
      {
        timestamp: string;
        round: number;
        evaluatorVerdict: string;
        evaluatorSummary: string;
        failedCriteria: { description: string; justification: string }[];
        feedbackInjectedIntoCoder: string;
      }[]
    >;
    onProjectUpdate: (
      cb: (data: Record<string, unknown>) => void,
    ) => () => void;
    onSprintUpdate: (cb: (data: Record<string, unknown>) => void) => () => void;
    onAgentStream: (cb: (data: Record<string, unknown>) => void) => () => void;
    onMetricsUpdate: (
      cb: (data: Record<string, unknown>) => void,
    ) => () => void;
    onPlanningDone: (cb: (data: Record<string, unknown>) => void) => () => void;
    onError: (cb: (data: Record<string, unknown>) => void) => () => void;
  };
  mgraph: {
    graph: () => Promise<GraphData>;
    read: (path: string) => Promise<string>;
    search: (query: string) => Promise<MgraphSearchResult[]>;
    seed: (forceReseed?: boolean) => Promise<void>;
    stats: () => Promise<MgraphStats>;
    listNotes: (type: string) => Promise<NoteListItem[]>;
    deleteNote: (
      notePath: string,
      options?: { force?: boolean },
    ) => Promise<{
      success: boolean;
      backlinks?: BacklinkResult[];
      error?: string;
    }>;
    noteBacklinks: (notePath: string) => Promise<BacklinkResult[]>;
    onSeedProgress: (
      cb: (data: {
        processed: number;
        total: number;
        notesCreated: number;
      }) => void,
    ) => () => void;
    onUpdated: (cb: () => void) => () => void;
    ingestFile: (filePath: string, fileName: string) => Promise<IngestJob>;
    ingestUrl: (url: string) => Promise<IngestJob>;
    ingestText: (text: string, title?: string) => Promise<IngestJob>;
    ingestResume: (jobId: string) => Promise<IngestJob>;
    ingestHistory: () => Promise<IngestJob[]>;
    ingestCancel: (jobId: string) => Promise<void>;
    ingestEstimate: (filePath: string) => Promise<IngestEstimate>;
    ingestDiscard: (jobId: string) => Promise<void>;
    ingestAccept: (jobId: string) => Promise<void>;
    ingestSettings: () => Promise<IngestSettings>;
    ingestSettingsUpdate: (settings: Record<string, string>) => Promise<void>;
    onIngestProgress: (cb: (data: IngestJob) => void) => () => void;
  };
  shell: {
    showInFolder: (filePath: string) => Promise<void>;
    openPath: (dirPath: string) => Promise<void>;
    selectDirectory: () => Promise<string | null>;
  };
  utils: {
    getPathForFile: (file: File) => string;
  };
  enrich: {
    start: (
      config: CreateEnrichConfig,
    ) => Promise<{ sessionId: string } | { error: string }>;
    send: (
      sessionId: string,
      message: string,
    ) => Promise<{ ok: true } | { error: string }>;
    approvePhase: (
      sessionId: string,
    ) => Promise<{ ok: true } | { error: string }>;
    finalize: (
      sessionId: string,
    ) => Promise<{ ok: true; finalSpecPath: string } | { error: string }>;
    abort: (sessionId: string) => Promise<{ ok: true } | { error: string }>;
    delete: (sessionId: string) => Promise<{ ok: true } | { error: string }>;
    getSpec: (
      sessionId: string,
    ) => Promise<{ finalSpecPath: string | null } | { error: string }>;
    listSessions: () => Promise<EnrichSession[]>;
    getMessages: (
      sessionId: string,
      phase?: string,
    ) => Promise<EnrichMessage[]>;
    openSpec: (sessionId: string) => Promise<{ ok: true } | { error: string }>;
    onStream: (cb: (chunk: unknown) => void) => () => void;
    onMetrics: (cb: (data: unknown) => void) => () => void;
    onStatus: (cb: (status: unknown) => void) => () => void;
  };
  pipeline: {
    start: (
      projectId: string,
      startPhase: number,
    ) => Promise<{ ok: true } | { error: string }>;
    advance: (projectId: string) => Promise<{ ok: true } | { error: string }>;
    abort: (projectId: string) => Promise<{ ok: true } | { error: string }>;
    pause: (projectId: string) => Promise<{ ok: true } | { error: string }>;
    resume: (projectId: string) => Promise<{ ok: true } | { error: string }>;
    send: (
      projectId: string,
      message: string,
      attachments?: ChatAttachment[],
    ) => Promise<{ ok: true } | { error: string }>;
    getConversationPhases: () => Promise<PipelineConversationPhases>;
    approve: (
      projectId: string,
      metadata?: Record<string, unknown>,
    ) => Promise<{ ok: true } | { error: string }>;
    decided: (
      projectId: string,
      blockId: string,
    ) => Promise<{ ok: true } | { error: string }>;
    conclude: (projectId: string) => Promise<{ ok: true } | { error: string }>;
    retry: (projectId: string) => Promise<{ ok: true } | { error: string }>;
    confirmDevelopment: (
      projectId: string,
    ) => Promise<{ ok: true } | { error: string }>;
    createProject: (data: {
      name: string;
      description: string;
      projectPath: string;
      startPhase: number;
      specPath?: string;
      prdPath?: string;
      pipelineType?: string;
    }) => Promise<{ id: string } | { error: string }>;
    getSecurityAgentStatus: (
      projectId: string,
    ) => Promise<SecurityAgentStatus[]>;
    getAuditAgentsState: (projectId: string) => Promise<
      | {
          agents: Array<{
            agentId: string;
            agentName: string;
            status: string;
            findingsCount?: number;
            costUsd: number;
            durationMs: number;
            model: string | null;
            runtime: 'cloud' | 'local' | 'external' | 'codex' | 'zai' | 'minimax-tp' | 'kimi' | null;
            startedAt?: string | null;
            completedAt?: string | null;
            filesAnalyzed: number;
            additionalFilesAfterStart: number;
            toolCallsCount: number;
          }>;
        }
      | { error: string }
    >;
    deleteProject: (
      projectId: string,
    ) => Promise<{ ok: true } | { error: string }>;
    listProjects: () => Promise<PipelineProject[]>;
    getProject: (
      projectId: string,
    ) => Promise<PipelineProject | { error: string }>;
    getPhaseMessages: (
      projectId: string,
      phase: number,
    ) => Promise<PipelineMessage[]>;
    readPhaseDocument: (
      projectId: string,
      phase: number,
    ) => Promise<{ path: string; content: string } | { error: string }>;
    getMetrics: (
      projectId: string,
    ) => Promise<PipelineMetricsResult | { error: string }>;
    getReport: (
      projectId: string,
    ) => Promise<{ report: string } | { error: string }>;
    exportReport: (
      projectId: string,
      format: 'md',
    ) => Promise<{ ok: true; reportPath: string } | { error: string }>;
    openProjectFile: (
      projectId: string,
      relativePath: string,
    ) => Promise<{ ok: true } | { error: string }>;
    openSmokeTest: (
      projectId: string,
    ) => Promise<{ ok: true } | { error: string }>;
    getSmokeTestPath: (
      projectId: string,
    ) => Promise<{ exists: boolean; path?: string }>;
    onStream: (cb: (chunk: PipelineStreamChunk) => void) => () => void;
    onPhaseChanged: (
      cb: (event: PipelinePhaseChangedEvent) => void,
    ) => () => void;
    onProjectUpdated: (
      cb: (event: PipelineProjectUpdatedEvent) => void,
    ) => () => void;
    onNotesUpdated: (
      cb: (event: PipelineNotesUpdatedEvent) => void,
    ) => () => void;
    /**
     * (I1 - SPEC drive-ux-pack) Canal NOVO 'pipeline:messages-updated':
     * mensagens persistidas da fase mudaram (ex: reply do drive); o store
     * re-busca o historico da fase via loadPhaseHistory.
     */
    onMessagesUpdated: (
      cb: (data: { projectId: string; phase: number }) => void,
    ) => () => void;
    onSprintComplete: (
      cb: (event: PipelineSprintCompleteEvent) => void,
    ) => () => void;
    onSprintUpdated: (
      cb: (data: {
        sprintIndex: number;
        status: string;
        round: number;
      }) => void,
    ) => () => void;
    onAgentCompleted: (cb: (data: { projectId: string }) => void) => () => void;
    onDocumentUpdated: (
      cb: (data: { projectId: string; path: string; content: string }) => void,
    ) => () => void;
    onSprintsLoaded: (
      cb: (data: {
        projectId: string;
        sprints: Array<{
          index: number;
          name: string;
          status: string;
          coderAgentId?: string;
          evaluatorAgentId?: string;
          sprintJsonId?: string;
          sprintId?: string;
        }>;
      }) => void,
    ) => () => void;
    onSprintRound: (
      cb: (data: {
        projectId: string;
        sprintIndex: number;
        round: number;
        agent: string;
      }) => void,
    ) => () => void;
    resetPhase: (
      projectId: string,
      phase: number,
    ) => Promise<{ ok: boolean; error?: string }>;
    resetSprint: (
      projectId: string,
      sprintIndex: number,
    ) => Promise<{ ok: boolean; error?: string }>;
    getResetPreview: (
      projectId: string,
      target: { phase?: number; sprintIndex?: number },
    ) => Promise<{
      filesToDelete: string[];
      messagesToDelete: number;
      metricsToDelete: number;
      sprintsAffected: number[];
    }>;
    readPhaseArtifact: (
      projectId: string,
      phase: number,
    ) => Promise<PipelinePhaseArtifact>;
    getSprintHistory: (
      projectId: string,
      sprintIndex: number,
    ) => Promise<PipelineSprintMessage[]>;
    listSprints: (projectId: string) => Promise<HarnessSprint[]>;
    getSprintDetail: (
      projectId: string,
      sprintIndex: number,
    ) => Promise<{ sprint: HarnessSprint } | { error: string }>;
    onResetComplete: (
      cb: (data: {
        projectId: string;
        phase?: number;
        sprintIndex?: number;
      }) => void,
    ) => () => void;
    onSecurityAgentStatus: (
      cb: (data: {
        projectId: string;
        agentId: string;
        agentName: string;
        status: 'pending' | 'running' | 'completed' | 'failed';
        findingsCount?: number;
        error?: string;
      }) => void,
    ) => () => void;
    onAuditAgentProgress: (
      cb: (event: import('./pipeline').PipelineAuditAgentProgressEvent) => void,
    ) => () => void;
    onResolutionTrackerComplete: (
      cb: (data: { projectId: string }) => void,
    ) => () => void;
    readManifest: (
      projectId: string,
    ) => Promise<import('./pipeline').RepoManifest | null>;
    onManifest: (
      cb: (data: {
        projectId: string;
        manifest: import('./pipeline').RepoManifest;
      }) => void,
    ) => () => void;
    onStalled: (
      cb: (data: {
        projectId: string;
        phase: number;
        agentId: string;
        lastChunkAt: number;
        secondsSinceLastChunk: number;
      }) => void,
    ) => () => void;
    onAuthRequired: (
      cb: (data: {
        projectId: string;
        phaseNumber: number;
        agentId: string;
        message: string;
      }) => void,
    ) => () => void;
    resumeAfterAuth: (
      projectId: string,
    ) => Promise<{ ok: true } | { ok: false; message: string }>;
  };
  /**
   * Driver do orquestrador (SPEC orchestrator-pipeline-control, S8). Observa e
   * opera o drive de um pipeline: badge "dirigindo", Assumir, autonomia (semi/
   * full), Retomar. O coordenador (main) emite `drive:state-changed` sempre que o
   * DriveState muda; o store leve do renderer faz upsert por projectId.
   */
  drive: {
    getState: (projectId: string) => Promise<DriveState | null>;
    start: (
      projectId: string,
      mode: 'semi' | 'full',
    ) => Promise<{ ok: true; drive: DriveState } | { error: string }>;
    assumir: (
      projectId: string,
    ) => Promise<{ ok: true; drive: DriveState } | { error: string }>;
    stop: (projectId: string) => Promise<{ ok: true } | { error: string }>;
    resume: (
      projectId: string,
    ) => Promise<{ ok: true; drive: DriveState } | { error: string }>;
    setMode: (
      projectId: string,
      mode: 'semi' | 'full',
    ) => Promise<{ ok: true; drive: DriveState } | { error: string }>;
    onStateChanged: (
      cb: (payload: { projectId: string; drive: DriveState | null }) => void,
    ) => () => void;
  };
  dialog: {
    openFile: (
      filters?: Array<{ name: string; extensions: string[] }>,
    ) => Promise<string | null>;
    openDirectory: () => Promise<string | null>;
  };
  codex: {
    status: () => Promise<{
      installed: boolean;
      version: string | null;
      authenticated: boolean;
    }>;
    test: () => Promise<{ ok: boolean; message: string }>;
    openLogin: () => Promise<{ ok: boolean }>;
    setBinaryPath: (path: string) => Promise<{ ok: boolean }>;
    // SPEC-codex-windows-fix.md Camada 2 + 3 + 4
    checkPrepNeeded: (projectPath: string) => Promise<CodexPrepCheckResult>;
    applyPrep: (repoRoot: string) => Promise<CodexPrepApplyResult>;
    grantSkipConsent: (
      repoRoot: string,
    ) => Promise<{ ok: boolean; error?: string }>;
    onWindowsHealthWarning: (
      handler: (payload: CodexWindowsHealthWarning) => void,
    ) => () => void;
    onPatchFailureWarning: (
      handler: (payload: CodexPatchFailureWarning) => void,
    ) => () => void;
    onWindowsPrepSkipped: (
      handler: (payload: CodexWindowsPrepSkipped) => void,
    ) => () => void;
  };
  // SPEC-011 §10 / §6.4: runtime Kimi nativo. Espelha o shape de codex, com o
  // campo extra `authMode` (assinatura via /login). Kimi e full assinatura: sem
  // fallback de api-key.
  kimi: {
    status: () => Promise<{
      installed: boolean;
      version: string | null;
      authenticated: boolean;
      authMode: 'subscription' | 'none';
    }>;
    test: () => Promise<{ ok: boolean; message: string }>;
    openLogin: () => Promise<{ ok: boolean; url?: string }>;
    setBinaryPath: (path: string) => Promise<{ ok: boolean }>;
  };
  // runtime NATIVO Claude Code (diagnostico/config). authMode: OAuth de `claude login`
  // (assinatura) OU ANTHROPIC_API_KEY (env/Vault). resolvedPath = o cli.js que o SDK usa
  // (honra o path customizado quando configurado e existente).
  claudeCli: {
    status: () => Promise<{
      installed: boolean;
      version: string | null;
      authenticated: boolean;
      authMode: 'oauth' | 'api-key' | 'none';
      resolvedPath: string;
    }>;
    test: () => Promise<{ ok: boolean; message: string }>;
    openLogin: () => Promise<{ ok: boolean }>;
    setBinaryPath: (path: string) => Promise<{ ok: boolean }>;
  };
  openDesign: {
    preflight: (
      projectId: string,
    ) => Promise<import('./open-design').PreflightResult>;
    setup: (
      projectId: string,
      config: Record<string, unknown>,
    ) => Promise<{ ok: true } | { error: string }>;
    start: (
      projectId: string,
    ) => Promise<
      { ok: true; daemonUrl: string; webUrl: string } | { error: string }
    >;
    stop: (projectId: string) => Promise<{ ok: true } | { error: string }>;
    restart: (
      projectId: string,
    ) => Promise<
      { ok: true; daemonUrl: string; webUrl: string } | { error: string }
    >;
    status: (projectId: string) => Promise<
      | {
          running: boolean;
          daemonUrl: string | null;
          webUrl: string | null;
          daemonPort: number | null;
          webPort: number | null;
        }
      | { error: string }
    >;
    buildInitialPrompt: (projectId: string) => Promise<{ error: string }>;
    injectInitialPrompt: (projectId: string) => Promise<{ error: string }>;
    snapshot: (projectId: string) => Promise<{ error: string }>;
    // Sprint 4: `lock` REMOVIDO. Use `pipeline.approve(projectId, { action: 'lock-and-continue' })`
    // na fase 5 do pipeline development-v2 (SPEC L858-869).
    getLockedSnapshot: (projectId: string) => Promise<{ error: string }>;
    readLockedHtml: (
      projectId: string,
    ) => Promise<
      { ok: true; html: string; htmlPath: string } | { error: string }
    >;
    /**
     * Reverts a locked design to draft. Requires user typing a confirmation
     * phrase exposed via `destructiveUnlock` modal. Exposed via preload so the
     * modal can call it; lock-and-continue itself still routes through
     * `pipeline.approve` (Sprint 4) — this is the inverse operation, not a
     * bypass.
     */
    destructiveUnlock: (
      projectId: string,
      confirmation: string,
    ) => Promise<{ ok: true } | { error: string }>;
    openArtifact: (projectId: string) => Promise<{ error: string }>;
    // Sprint 3: WebContentsView bridge
    setViewBounds: (bounds: {
      x: number;
      y: number;
      width: number;
      height: number;
    }) => Promise<{ ok: true } | { error: string }>;
    showView: (
      url: string,
      bounds: { x: number; y: number; width: number; height: number },
    ) => Promise<{ ok: true } | { error: string }>;
    hideView: () => Promise<{ ok: true } | { error: string }>;
    // Sprint 1: boot installer (global, sem projectId)
    bootInstallStatus: () => Promise<import('./open-design').BootInstallStatus>;
    bootInstallRetry: () => Promise<import('./open-design').BootInstallStatus>;
    onBootInstallStream: (
      handler: (event: import('./open-design').BootInstallStreamEvent) => void,
    ) => () => void;
    onBootstrapProgress: (
      handler: (
        event: import('./open-design').OpenDesignBootstrapProgressEvent,
      ) => void,
    ) => () => void;
    // Sprint 2: session config + bootstrap (SPEC L591-737).
    getSessionConfig: (
      projectId: string,
    ) => Promise<import('./open-design').OpenDesignSessionConfig | null>;
    setSessionConfig: (
      projectId: string,
      cfg: import('./open-design').OpenDesignSessionConfig,
    ) => Promise<{ ok: true } | { error: string }>;
    ensureSession: (
      projectId: string,
    ) => Promise<import('./open-design').OpenDesignEnsureResult>;
    // (A2-bis) status de inicio da fase OD para o renderer decidir auto vs CTA.
    getStartStatus: (
      projectId: string,
    ) => Promise<import('./open-design').OpenDesignStartStatus>;
  };
  pricing: {
    calculate: (input: {
      runtime: OrchestratorRuntime;
      provider: OrchestratorProvider;
      model: string;
      presetId?: OpenAiCompatiblePreset | string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
    }) => Promise<{ costUsd: number | null }>;
  };
  /**
   * SPEC-010 Dynamic Workflow Pipe (secao 14): superficie completa do dominio
   * (23 invokes `dynamic-workflow:*` + onEvent do broadcast
   * `dynamic-workflow:stream`; P0-RECOVERY adicionou `delete` e `get-messages`).
   * As assinaturas vivem em DynamicWorkflowAPI (src/types/dynamic-workflow.ts),
   * fonte unica para preload e store.
   */
  dynamicWorkflow: DynamicWorkflowAPI;
}

// ---- pipeline IPC return types — sincronizar com handlers em ipc-handlers.ts ----

/**
 * Retorno de `pipeline:get-conversation-phases`. Cada chave mapeia para um
 * `pipelineType` e e derivada de `conversationPhasesOf(type)` (fonte unica em
 * src/types/pipeline.ts):
 * - `security`     → conversationPhasesOf('security')
 * - `dev`          → conversationPhasesOf('development')
 * - `feature`      → conversationPhasesOf('feature') (== dev via override feature-9, R-1)
 * - `architecture` → conversationPhasesOf('architecture-review')
 * - `developmentV2`→ conversationPhasesOf('development-v2')
 *
 * Sprint 5 (SPEC v3 §4.4 / INV-21): `feature` ganhou entrada propria e explicita
 * (antes herdava `dev`). O canal segue como passthrough de compat (R2); o
 * pipeline-store nao o consome mais — deriva localmente de conversationPhasesOf.
 */
export interface PipelineConversationPhases {
  security: number[];
  dev: number[];
  feature: number[];
  architecture: number[];
  developmentV2: number[];
}

/**
 * Retorno de `pipeline:read-phase-artifact`. Tipo discriminado por `type`:
 * - `markdown`     → conteudo de arquivo MD generico (PRD, SPEC, stories, etc).
 * - `sprints`      → lista de sprints persistidos no DB (planner output).
 * - `architecture` → fase 1-7 do architecture-review pipeline; renderer escolhe
 *                    entre rich view (1-4) e markdown view (5-7) baseado em `phase`.
 *                    `markdown` e `json` sao independentemente opcionais.
 * - `{ error }`    → projectId nao encontrado (handler retorna `{ error: 'Project not found' }`).
 */
export type PipelinePhaseArtifact =
  | { type: 'markdown'; content: string }
  | { type: 'sprints'; sprints: HarnessSprint[] }
  | {
      type: 'architecture';
      phase: number;
      markdown: string | null;
      json: string | null;
    }
  | { error: string };

// ---- SPEC-codex-windows-fix.md tipos compartilhados (renderer + main) ----

export type CodexWindowsIssueType =
  | 'autocrlf-true'
  | 'no-gitattributes'
  | 'mixed-line-endings'
  | 'powershell-5.1';

export interface CodexWindowsIssue {
  type: CodexWindowsIssueType;
  severity: 'low' | 'medium' | 'high';
  message: string;
  hint: string;
}

export interface CodexPrepCheckResult {
  needs: boolean;
  reason:
    | 'not-windows'
    | 'not-git-repo'
    | 'codex-not-authenticated'
    | 'no-codex-agents'
    | 'no-issues'
    | 'consent-current'
    | 'consent-skip-current'
    | 'needs-dialog';
  repoRoot?: string;
  issues?: CodexWindowsIssue[];
  consent?: {
    repoRoot: string;
    prepVersion: number;
    action: 'prepared' | 'skip';
    consentedAt: number;
    lastAppliedAt: number | null;
  } | null;
}

export type CodexPrepApplyResult =
  | { applied: true; filesAffected: number }
  | {
      applied: false;
      reason:
        | 'not-windows'
        | 'no-git-repo'
        | 'has-submodules'
        | 'dirty-tree'
        | 'error';
      message?: string;
    };

export interface CodexWindowsHealthWarning {
  projectId?: string;
  agentId: string;
  cwd: string;
  repoRoot: string;
  timestamp: number;
  issues: CodexWindowsIssue[];
}

export interface CodexPatchFailureWarning {
  projectId?: string;
  agentId: string;
  cwd: string;
  count: number;
  samples: Array<{ source: string; text: string; ts: number }>;
  timestamp: number;
}

export interface CodexWindowsPrepSkipped {
  projectId?: string;
  repoRoot: string;
  reason: string;
  timestamp: number;
}

declare global {
  interface Window {
    lionclaw: LionClawAPI;
  }
}

// ---- Knowledge Base ----

export type ChunkStrategy =
  | 'recursive'
  | 'semantic'
  | 'page'
  | 'csv'
  | 'agentic';

export interface KnowledgeSource {
  id: string;
  agentId: string;
  fileName: string;
  fileType: string;
  fileSize: number;
  filePath: string;
  title?: string;
  description?: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  chunksCount: number;
  chunkStrategy: string;
  chunkSize: number;
  chunkOverlap: number;
  qualityScore?: number;
  bestStrategy?: string;
  errorMessage?: string;
  createdAt: string;
  processedAt?: string;
  updatedAt: string;
}

export interface KnowledgeAgentConfig {
  agentId: string;
  hydeEnabled: boolean;
  hydeThreshold: number;
  minScore: number;
  defaultStrategy: ChunkStrategy;
  rerankEnabled: boolean;
  rerankTopK: number;
  searchTopK: number;
}

export interface KBSearchResult {
  found: boolean;
  strategy: 'hybrid_direct' | 'hyde_hybrid' | 'hybrid_fallback' | 'not_found';
  results: Array<{
    chunk_id: string;
    source_id: string;
    source_name: string;
    content: string;
    rerank_score: number;
    chunk_index: number;
    token_count: number;
    metadata: Record<string, unknown>;
  }>;
  query_used: string;
  latency_ms: number;
}

export interface BenchmarkResult {
  benchmark_id: string;
  winner: string;
  winner_score: number;
  execution_time_s: number;
  questions: string[];
  strategies: Record<
    string,
    Record<
      string,
      {
        avg_score: number;
        true_rate: number;
        llm_judge_avg: number;
        raw_scores: number[];
      }
    >
  >;
}

export interface IngestionProgress {
  sourceId: string;
  stage:
    | 'parsing'
    | 'chunking'
    | 'embedding'
    | 'indexing'
    | 'completed'
    | 'failed';
  progress: number;
}

export interface BenchmarkProgress {
  benchmarkId: string;
  stage: string;
  strategy?: string;
  mode?: string;
  current: number;
  total: number;
  done?: boolean;
}

// ---- Enrich Pipeline ----

export type EnrichPhase = 'validator' | 'enricher' | 'done';
export type EnrichStatus =
  | 'idle'
  | 'running'
  | 'waiting'
  | 'finalizing'
  | 'done';

export interface EnrichMetrics {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  durationMs: number;
  toolUses: number;
  apiRequests: number;
  messages: number;
}

export interface EnrichSession {
  id: string;
  name: string;
  specPath: string;
  projectPath?: string;
  prdPath?: string;
  userMessage?: string;
  validatorAgentId: string;
  enricherAgentId: string;
  phase: EnrichPhase;
  status: EnrichStatus;
  finalSpecPath?: string;
  validatorMetrics: EnrichMetrics;
  enricherMetrics: EnrichMetrics;
  createdAt: string;
  updatedAt: string;
}

export interface CreateEnrichConfig {
  name: string;
  specPath: string;
  projectPath?: string;
  prdPath?: string;
  message?: string;
  validatorAgentId: string;
}

export interface EnrichStatusEvent {
  sessionId: string;
  phase: EnrichPhase;
  status: EnrichStatus;
}

export interface EnrichMetricsEvent {
  sessionId: string;
  phase: EnrichPhase;
  metrics: EnrichMetrics;
}

export interface EnrichMessage {
  id: number;
  sessionId: string;
  phase: EnrichPhase;
  role: 'user' | 'assistant';
  content: string;
  toolCalls: Array<{ tool: string; input: unknown }> | null;
  createdAt: string;
}

// ---- Ingest & Notes ----

export interface IngestJob {
  id: string;
  fileName: string;
  sourceType: string;
  originalPath?: string;
  fileHash?: string;
  status:
    | 'extracting'
    | 'estimating'
    | 'waiting_confirm'
    | 'processing'
    | 'completed'
    | 'failed'
    | 'partial';
  totalChunks: number;
  processedChunks: number;
  lastProcessedChunk: number;
  notesCreated: number;
  notesUpdated: number;
  estimatedCostUsd?: number;
  truncated?: boolean;
  originalChunkCount?: number;
  error?: string;
  startedAt: string;
  completedAt?: string;
  createdNotePaths?: string[];
}

export interface IngestEstimate {
  totalChunks: number;
  estimatedTokens: number;
  estimatedCostUsd: number;
  requiresConfirmation: boolean;
  truncated: boolean;
  originalChunkCount: number;
}

export interface IngestSettings {
  visionModel: string;
  extractionModel: string;
  sttProvider: 'elevenlabs' | 'whisper';
  maxFileSizeMb: number;
  maxChunks: number;
  autoConfirm: boolean;
  pdfExtractor: 'auto' | 'pdfjs' | 'vision';
  urlLevel: 1 | 2 | 3;
}

export interface NoteListItem {
  path: string;
  title: string;
  type: string;
  tags: string[];
  snippet: string;
  updatedAt: string;
}

export interface BacklinkResult {
  path: string;
  title: string;
  linkContext: string;
}

// ---- Memory Graph (mgraph) ----

export interface VaultOperation {
  action: 'create' | 'update';
  path: string;
  type: 'entity' | 'meeting' | 'decision' | 'project' | 'reference';
  title: string;
  tags: string[];
  content: string;
  append?: boolean;
}

export interface MgraphSearchResult {
  path: string;
  title: string;
  type: string;
  snippet: string;
}

export interface MgraphStats {
  totalNotes: number;
  totalConnections: number;
  lastUpdated: string;
  notesByType: Record<string, number>;
}

export interface GraphNode {
  id: string;
  title: string;
  type: string;
  tags: string[];
  connections: number;
}

export interface GraphEdge {
  source: string;
  target: string;
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

// ---- Harness ----

export interface HarnessProject {
  id: string;
  name: string;
  description?: string;
  projectPath: string;
  specPath: string;
  sprintsJsonPath?: string;
  status:
    | 'idle'
    | 'planning'
    | 'reviewing'
    | 'ready'
    | 'running'
    | 'paused'
    | 'done'
    | 'failed'
    | 'aborted'
    | 'interrupted';
  config: HarnessConfig;
  currentSprintIndex: number;
  totalSprints: number;
  totalFeatures: number;
  plannerInputTokens: number;
  plannerOutputTokens: number;
  plannerCacheTokens: number;
  plannerCostUsd: number;
  plannerDurationMs: number;
  /**
   * SPEC-005: count of planner executions where costStatus was 'unknown'.
   * Set to 1 when the planner ran with a provider that does not have pricing data.
   * 0 when cost was known (or not yet run).
   */
  plannerUnknownCostCount?: number;
  createdAt: string;
  updatedAt: string;
  pipelineType?: import('./pipeline').PipelineType;
  pipelineDocsId?: string | null;
  // Pipeline progress fields (V37+, lidos pelo mapHarnessProject em db.ts).
  // Existem como colunas reais em harness_projects e sao consumidos pelo
  // pipeline-engine/handlers — declarados aqui pra eliminar drift type/DB.
  pipelineCurrentPhase?: number | null;
  pipelineStartPhase?: number | null;
  pipelineSprintIndex?: number;
  pipelineDiscoveryBlock?: number;
  // Caminhos opcionais persistidos no DB.
  prdPath?: string;
  discoveryNotesPath?: string;
  // Security pipeline summary (JSON serialized) — populado pos-fase 3.
  securitySummaryJson?: string | null;
}

export interface HarnessConfig {
  maxRoundsPerSprint: number;
  usePlaywright: boolean;
  evaluatorAgentId: string;
  plannerAgentId: string;
  stack: string[];
  plannerOutputFormat?: 'json' | 'markdown';
  /**
   * Per-pipelineType extension config.
   * Architecture review uses this to persist runId + selectedCandidateId
   * without needing a dedicated DB column (R10-friendly).
   */
  architectureReview?: {
    runId?: string;
    selectedCandidateId?: string | null;
  };
  /**
   * Development-v2 Open Design extension config.
   * Persisted as part of config JSON without a dedicated DB column (R10-friendly).
   *
   * Sprint 4 (SPEC L832-841): tipo completo agora vive em
   * `src/types/open-design.ts::OpenDesignConfig`. Re-exportado aqui para
   * evitar circular import em consumidores que importam apenas
   * `src/types/index.ts`.
   */
  openDesign?: import('./open-design').OpenDesignConfig;
  /**
   * Orchestrator pipeline-control drive state.
   * SPEC orchestrator-pipeline-control secao 4.5. Persisted as part of
   * config JSON without a dedicated DB column (R10-friendly). Modela QUEM
   * dirige o pipeline (orquestrador vs humano) e o estado do drive.
   */
  drive?: DriveState;
}

/**
 * DriveState (SPEC orchestrator-pipeline-control 4.5).
 *
 * Persistido em harness_projects.config.drive; coordena QUEM dirige o
 * pipeline. Independente do lock de execucao (pipeline-shared/lock.ts), que
 * so impede concorrencia de execucao no mesmo projeto.
 *
 * - driver: quem esta no volante (orquestrador ou humano).
 * - status: estado do drive (dirigindo / esperando humano / parado).
 * - handoff: tipo de cessao do volante (nenhuma / temporaria / permanente).
 * - mode: autonomia (semi = gated em todo gate; full = auto nos gates baixos).
 * - sessionId: sessao de chat que dirige (pra K1 chat-push).
 * - requiresHumanPhases: fases que o orquestrador nao faz e cede ao humano.
 * - startedAt: ISO do inicio do drive (B3.1). Campo ADITIVO, sem migration
 *   (DriveState e JSON em config.drive). Setado ATOMICAMENTE so em
 *   startDrive/resumeDrive; o renderer e READ-ONLY (deriva o elapsed do
 *   BackgroundPipeIndicator). Drives pre-existentes sem o campo: indicador
 *   mostra a fase sem relogio (graceful).
 */
export interface DriveState {
  driver: 'orchestrator' | 'human';
  status: 'driving' | 'awaiting-human' | 'stopped';
  handoff: 'none' | 'temporary' | 'permanent';
  mode: 'semi' | 'full';
  sessionId?: string;
  requiresHumanPhases: number[];
  startedAt?: string;
}

export interface HarnessSprint {
  id: string;
  projectId: string;
  sprintIndex: number;
  sprintJsonId: string;
  name: string;
  status:
    | 'pending'
    | 'running'
    | 'passed'
    | 'rejected'
    | 'failed'
    | 'interrupted'
    | 'skipped';
  verdict?: string | null;
  coderAgentId?: string;
  evaluatorAgentId?: string;
  roundsUsed: number;
  maxRounds: number;
  startedAt?: string;
  completedAt?: string;
  updatedAt?: string;
}

export interface SprintJsonDetail {
  id: string;
  index: number;
  name: string;
  description: string;
  coder_agent_id: string;
  stack: string[];
  features: {
    id: string;
    name: string;
    description: string;
    acceptance_criteria: string[];
  }[];
  hints: {
    existing_files: string[];
    key_interfaces: string[];
    architecture_notes: string;
  };
  dependencies: string[];
  complexity: 'low' | 'medium' | 'high';
  estimated_rounds: number;
}

export type CostSource =
  | 'sdk_anthropic'
  | 'reported'
  | 'calculated'
  | 'fallback_zero';

export interface HarnessRound {
  id: string;
  sprintId: string;
  roundNumber: number;
  coderSessionId?: string;
  coderInputTokens: number;
  coderOutputTokens: number;
  coderCacheTokens: number;
  coderCostUsd: number;
  coderDurationMs: number;
  coderToolUses: number;
  coderApiRequests: number;
  evaluatorSessionId?: string;
  evaluatorInputTokens: number;
  evaluatorOutputTokens: number;
  evaluatorCacheTokens: number;
  evaluatorCostUsd: number;
  evaluatorDurationMs: number;
  evaluatorToolUses: number;
  evaluatorApiRequests: number;
  verdict?: 'pass' | 'fail';
  feedbackSummary?: string;
  startedAt: string;
  completedAt?: string;
  /** How the cost was determined for this round. Null for rounds created before V44. */
  costSource?: CostSource | null;
  /** Runtime used to execute this round. Null for rounds created before V44. */
  runtimeUsed?: 'cloud' | 'local' | 'external' | 'codex' | 'zai' | 'minimax-tp' | 'kimi' | null;
  /** Provider slug used to execute this round. Null for rounds created before V44. */
  providerUsed?: string | null;
  /** Exact model slug executed in this round. Null for rounds created before V44. */
  modelUsed?: string | null;
  /** Free-form telemetry bag. Added in V46. */
  metadata?: Record<string, unknown>;
  /** SPEC-codex-windows-fix.md Camada 4: contagem de apply_patch verification
   *  failures observados durante este round. Sempre 0 pra runtimes nao-Codex.
   *  Adicionado em V51. */
  codexPatchFailures?: number;
  /**
   * SPEC-005 Sprint 2: 1 when either coder or evaluator in this round had
   * costStatus === 'unknown' (provider did not report usage or has no pricing).
   * 0 otherwise. Added in V72.
   */
  unknownCostCount?: number;
}

export interface HarnessProjectMetrics {
  totalCost: number;
  totalDuration: number;
  totalRounds: number;
  totalTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalApiRequests: number;
  passRate: number;
  coderCost: number;
  evaluatorCost: number;
  plannerCost: number;
  sprintMetrics: SprintMetrics[];
  /**
   * SPEC-005 Sprint 4: total count of rounds/phases where costStatus was 'unknown'.
   * Optional — 0 when all costs are estimated or field not yet populated by DB layer.
   */
  unknownCostCount?: number;
}

export interface SprintMetrics {
  sprintId: string;
  name: string;
  rounds: number;
  coderCost: number;
  evaluatorCost: number;
  totalCost: number;
  coderInputTokens: number;
  coderOutputTokens: number;
  evaluatorInputTokens: number;
  evaluatorOutputTokens: number;
  duration: number;
  verdict: 'passed' | 'failed';
  /**
   * SPEC-005 Sprint 4: count of rounds in this sprint where costStatus was 'unknown'.
   * Optional — 0 when all costs are estimated or field not yet populated.
   */
  unknownCostCount?: number;
}

export interface EvaluationResult {
  sprintId: string;
  round: number;
  verdict: 'pass' | 'fail';
  criteria: EvaluationCriterion[];
  summary: string;
  timestamp: string;
}

export interface EvaluationCriterion {
  id: string;
  featureId: string;
  description: string;
  result: 'pass' | 'fail';
  justification: string;
}
