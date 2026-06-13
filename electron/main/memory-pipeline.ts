import fs from 'fs';
import path from 'path';
import { getDb, getSessionMessages, getSession, getSetting, insertChunkWithEmbedding, insertChunkPlainWithFTS, searchBM25, searchVector, setLastGateRunAt } from './db';
import { createLogger } from './logger';
import { getLionClawHome } from './paths';
import type { GateOutputApplyItem, MemorySection, DreamingGateResult } from './dreaming-gate';
import { runDreamingGate, saveDreamingReport } from './dreaming-gate';
import { generateEmbedding as generateEmbeddingProvider } from './embedding-provider';
import { ollamaChat } from './ollama-client';
import { executeVaultOperation, regenerateVaultIndex, updateVaultHot, appendVaultLog, getExistingVaultFilesList } from './mgraph-engine';
import { BrowserWindow } from 'electron';
import type { OrchestratorProvider, VaultOperation } from '../../src/types';
import type { LionAdapter, LionChatMessage } from './lion-sdk/adapters/types';
import { createLmStudioAdapter } from './lion-sdk/adapters/lmstudio';
import { createOllamaAdapter } from './lion-sdk/adapters/ollama';
import { createOpenAiCompatibleAdapter } from './lion-sdk/adapters/openai-compatible';
import { createGoogleGenAiAdapter } from './lion-sdk/adapters/google-genai';

const logger = createLogger('memory');

// ---------------------------------------------------------------------------
// Mutex in-process para a janela read MEMORY -> gate -> write MEMORY.
// Serializa chamadas concorrentes (manual compaction + scheduler + troca de
// orquestrador). Singleton por modulo. Cross-process (lock-file) out of scope
// desta SPEC — assumimos main process unico.
// ---------------------------------------------------------------------------
let memoryGateMutex: Promise<void> = Promise.resolve();

// Flag que indica se ha um holder ativo (executando fn dentro do lock).
// Diferente de memoryGateMutex (que pode estar pendente por conta de
// chamadas enfileiradas), este flag e true APENAS durante a execucao de fn.
let memoryGateActive = false;

// Reserva sincrona usada SO por tryWithMemoryGateLock. Necessario porque
// memoryGateActive so vira true APOS o `await prev` em withMemoryGateLock,
// e duas chamadas tryWithMemoryGateLock no MESMO tick passariam o check
// antes do flag subir e a segunda entraria na fila em vez de retornar null.
// memoryGateReserved e setado SINCRONAMENTE pelo try-caller e liberado
// no finally apos withMemoryGateLock retornar.
let memoryGateReserved = false;

/**
 * Envolve `fn` em um mutex in-process que garante execucao serial da janela
 * read MEMORY -> gate -> write MEMORY. Chamadas concorrentes ficam na fila
 * (FIFO) e executam uma por vez. Release e garantido mesmo em caso de throw
 * dentro de `fn`.
 *
 * Sprint 5 envelopa a janela gate+updateWorkingMemory dentro deste lock.
 * Cross-process (lock-file) esta fora de escopo desta SPEC.
 */
export async function withMemoryGateLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = memoryGateMutex;
  let release!: () => void;
  memoryGateMutex = new Promise<void>(resolve => {
    release = resolve;
  });
  await prev;
  memoryGateActive = true;
  try {
    return await fn();
  } finally {
    memoryGateActive = false;
    release();
  }
}

/**
 * Tenta adquirir o memory-gate-lock SEM enfileirar. Retorna `null` se ja houver
 * holder ativo. Diferente de `withMemoryGateLock` que enfileira e espera.
 *
 * Usado pelo turn-based dreaming (SPEC §4.3.1) que aborta silenciosamente se lock ocupado.
 */
export async function tryWithMemoryGateLock<T>(fn: () => Promise<T>): Promise<T | null> {
  // Check em DUAS variaveis (active = fn rodando agora; reserved = alguem ja
  // delegou para withMemoryGateLock mas o await prev ainda nao resolveu).
  // Sem o reserved, 2 chamadas same-tick passariam o check de active=false e
  // a segunda enfileiraria — quebrando a semantica try-or-skip.
  if (memoryGateActive || memoryGateReserved) {
    return null;
  }
  // Reserva SINCRONA: o set acontece antes de qualquer await, garantindo que
  // a proxima tryWithMemoryGateLock no mesmo tick veja o flag e retorne null.
  memoryGateReserved = true;
  try {
    return await withMemoryGateLock(fn);
  } finally {
    memoryGateReserved = false;
  }
}

function getLionClawPath(): string {
  return getLionClawHome();
}

/**
 * Retorna a data atual em formato YYYY-MM-DD (timezone local da maquina).
 * Injetado em prompts LLM que pedem `[YYYY-MM-DD]` em entradas de memoria —
 * sem isso o modelo alucina a data (chuta knowledge cutoff).
 */
function formatToday(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Lee MEMORY.md do diretorio home do LionClaw.
 * Retorna string vazia se o arquivo nao existir.
 */
function readMemoryMd(): string {
  const memoryPath = path.join(getLionClawPath(), 'MEMORY.md');
  try {
    return fs.readFileSync(memoryPath, 'utf-8');
  } catch {
    return '';
  }
}

/**
 * Le USER.md do diretorio home do LionClaw.
 * Retorna string vazia se o arquivo nao existir.
 */
function readUserMd(): string {
  const userPath = path.join(getLionClawPath(), 'USER.md');
  try {
    return fs.readFileSync(userPath, 'utf-8');
  } catch {
    return '';
  }
}

/**
 * Run memory compaction for a given time period.
 * Summarizes messages, extracts facts, updates working memory,
 * creates semantic chunks with embeddings.
 */
export async function runCompaction(periodStart: Date, periodEnd: Date, sessionId?: string): Promise<void> {
  const db = getDb();

  // 1. Read raw messages - prefer sessionId if provided, fallback to date range
  let messages: Array<Record<string, unknown>>;
  if (sessionId) {
    messages = db.prepare(`
      SELECT m.*, s.title as session_title
      FROM messages m
      JOIN sessions s ON m.session_id = s.id
      WHERE m.session_id = ?
      ORDER BY m.created_at ASC
    `).all(sessionId) as Array<Record<string, unknown>>;
  } else {
    // Date range fallback - format dates to match SQLite CURRENT_TIMESTAMP format (no T, no Z)
    const formatForSQLite = (d: Date) => d.toISOString().replace('T', ' ').replace('Z', '');
    messages = db.prepare(`
      SELECT m.*, s.title as session_title
      FROM messages m
      JOIN sessions s ON m.session_id = s.id
      WHERE m.created_at >= ? AND m.created_at <= ?
      ORDER BY m.created_at ASC
    `).all(formatForSQLite(periodStart), formatForSQLite(periodEnd)) as Array<Record<string, unknown>>;
  }

  if (messages.length === 0) {
    logger.info('No messages to compact');
    return;
  }

  logger.info({ count: messages.length }, 'Compacting messages');

  // 2. Build message text for summarization
  const messageText = messages.map((m) => {
    const role = m['role'] as string;
    const content = (m['content'] as string).substring(0, 2000);
    return `[${role}] ${content}`;
  }).join('\n\n');

  // 3. Summarize via Anthropic API
  let summary: CompactionResult;
  try {
    summary = await summarizeMessages(messageText);
  } catch (error) {
    logger.error({ error }, 'Summarization failed');
    throw error;
  }

  // 3.5. Dreaming Gate — OBRIGATORIO antes de escrever no MEMORY.md (SPEC §4.4)
  // Leitura de MEMORY.md e USER.md DENTRO do lock para garantir consistencia.
  // Em fail-safe (gateResult.failSafeTriggered=true), gateResult.apply.add/remove
  // sao [] -> updateWorkingMemory no-op -> MEMORY.md intocado. Tudo vai para
  // quarentena no relatorio. Resto do pipeline continua normalmente.
  let gateResult: DreamingGateResult | undefined;
  await withMemoryGateLock(async () => {
    const memoryMd = readMemoryMd();
    const userMd = readUserMd();
    // Defesa contra JSON parcial do summarizer: se working_memory_updates ou suas
    // chaves vierem ausentes, trata como listas vazias em vez de throw — assim o gate
    // ainda roda (com 0 candidatos) e o pipeline (embeddings/vault/daily/archive) continua.
    const wmu = summary.working_memory_updates;
    const candidateAdds = Array.isArray(wmu?.add) ? wmu.add : [];
    const candidateRemoves = Array.isArray(wmu?.remove) ? wmu.remove : [];
    gateResult = await runDreamingGate({
      candidates: [
        ...candidateAdds.map(text => ({ kind: 'add' as const, text })),
        ...candidateRemoves.map(text => ({ kind: 'remove' as const, text })),
      ],
      currentMemoryMd: memoryMd,
      currentUserMd: userMd,
      conversationExcerpt: messageText.slice(0, 8000),
    });
    // Se failSafeTriggered=true, apply.add=[] e apply.remove=[] -> no-op
    await updateWorkingMemory(gateResult.apply);
  });
  // gateResult sempre definido aqui: o callback do mutex nunca pula o assign por design

  // 4.5. Salva dreaming report (sempre — mesmo em fail-safe; FORA do lock — IO independente)
  await saveDreamingReport(gateResult!);
  // 4.6. Marca timestamp do gate para o cooldown do turn-based dreaming (SPEC §4.5.1).
  setLastGateRunAt(Date.now());

  // 4b. USER.md continua sendo aplicado direto (SEM gate, FORA do lock — Fase 2 futura)
  // Gate pode consultar USER.md (anti-duplicata) mas NAO escreve nele.
  if (summary.user_profile_updates && summary.user_profile_updates.length > 0) {
    await updateUserProfile(summary.user_profile_updates);
  }

  // 5. Save semantic chunks (with embeddings via OpenAI/Ollama fallback)
  for (const chunk of summary.semantic_chunks) {
    try {
      const result = await generateEmbeddingProvider(chunk.content);
      if (result) {
        insertChunkWithEmbedding(chunk.content, chunk.topic, result.embedding);
        logger.debug({ provider: result.provider, model: result.model, dims: result.dimensions }, 'Chunk embedded');
        continue;
      }
    } catch (err) {
      logger.warn({ err }, 'Embedding generation failed, saving chunk without vector');
    }
    insertChunkPlainWithFTS(chunk.content, chunk.topic);
  }

  // 5b. Execute vault operations when mgraph_mode is active
  if (getSetting('mgraph_mode') === 'true' && summary.vault_operations && summary.vault_operations.length > 0) {
    let opsProcessed = 0;
    for (const op of summary.vault_operations) {
      try {
        const result = executeVaultOperation(op);
        if (result.success) {
          opsProcessed++;
          appendVaultLog(`[${new Date().toISOString()}] ${op.action.toUpperCase()} ${op.path} "${op.title}" (source:compaction)`);
        } else {
          logger.warn({ path: op.path, error: result.error }, 'Vault operation failed');
          appendVaultLog(`[${new Date().toISOString()}] FAILED ${op.path} "${op.title}" error:${result.error}`);
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        logger.warn({ path: op.path, error: errMsg }, 'Vault operation threw error');
        appendVaultLog(`[${new Date().toISOString()}] ERROR ${op.path} "${op.title}" error:${errMsg}`);
      }
    }

    regenerateVaultIndex();
    updateVaultHot();

    const mainWindow = BrowserWindow.getAllWindows()[0];
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('mgraph:updated');
    }

    logger.info({ operations: opsProcessed }, 'Memory graph updated');
  }

  // 6. Save daily summary
  const dateStr = periodStart.toISOString().split('T')[0];
  db.prepare(`
    INSERT OR REPLACE INTO daily_summaries
    (date, summary, decisions, tasks_created, facts_extracted, message_count, subagents_used)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    dateStr,
    summary.executive_summary,
    JSON.stringify(summary.decisions),
    JSON.stringify(summary.tasks_created),
    JSON.stringify(summary.facts),
    messages.length,
    JSON.stringify([...new Set(messages.map((m) => m['subagent']).filter(Boolean))]),
  );

  // 7. Log compaction
  db.prepare(`
    INSERT INTO compaction_log (period_start, period_end, messages_processed, chunks_created, facts_updated)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    periodStart.toISOString(),
    periodEnd.toISOString(),
    messages.length,
    summary.semantic_chunks.length,
    summary.facts.length,
  );

  // 8. Archive transcript
  archiveTranscript(messages, dateStr, summary.executive_summary);

  logger.info({
    messages: messages.length,
    chunks: summary.semantic_chunks.length,
    facts: summary.facts.length,
  }, 'Compaction complete');
}

interface CompactionResult {
  executive_summary: string;
  decisions: string[];
  tasks_created: string[];
  facts: string[];
  semantic_chunks: Array<{ topic: string; content: string }>;
  user_profile_updates: Array<{ action: 'add' | 'remove'; section: string; fact: string }>;
  working_memory_updates: {
    add: string[];
    remove: string[];
  };
  vault_operations?: VaultOperation[];
}

const COMPACTION_PROMPT = `You are a memory management system. Analyze the following conversation messages and produce a structured summary.

TODAY (use this exact date in any [YYYY-MM-DD] tag you write): {{TODAY}}

MESSAGES:
{{MESSAGES}}

Separe os fatos em duas categorias:

1. **user_profile_updates**: Fatos sobre o USUARIO que devem ir no USER.md
   - Nome, profissao, stack tecnologico, preferencias de trabalho
   - Projetos em que esta trabalhando
   - Habitos e preferencias descobertos
   Formato: { action: 'add' | 'remove', section: string, fact: string }

2. **working_memory_updates**: Fatos sobre o CONTEXTO ATUAL que devem ir no MEMORY.md
   - Decisoes tomadas na conversa
   - Tarefas em andamento
   - Contexto temporario relevante

Produce a JSON response with this exact structure:
{
  "executive_summary": "3-5 sentence summary of the session",
  "decisions": ["Decision 1", "Decision 2"],
  "tasks_created": ["Task 1", "Task 2"],
  "facts": ["Fact about user or project 1", "Fact 2"],
  "semantic_chunks": [
    {
      "topic": "Short topic label",
      "content": "200-500 token summary of this topic with key details"
    }
  ],
  "user_profile_updates": [
    { "action": "add", "section": "Perfil profissional", "fact": "Desenvolve com TypeScript" }
  ],
  "working_memory_updates": {
    "add": ["New fact to add to working memory"],
    "remove": ["Stale fact to remove from working memory"]
  }
}

Rules:
- Facts should be atomic, one concept per fact
- Semantic chunks should be self-contained
- user_profile_updates: facts about the USER (relatively static info like role, preferences, tools)
- working_memory_updates: facts about CURRENT CONTEXT (temporary, situational)
- Always respond in Brazilian Portuguese
- Output ONLY the JSON, no markdown fences, no explanation`;

function buildVaultInstructionsBlock(): string {
  const existingFiles = getExistingVaultFilesList();
  return `

VAULT INSTRUCTIONS:
Alem do JSON principal, inclua um campo "vault_operations" no JSON de resposta.
Gere operacoes para alimentar o memory graph com informacoes significativas da conversa.

EXISTING_VAULT_FILES:
${existingFiles || '(nenhuma nota existente)'}

Regras para vault_operations:
- Use backlinks com [[filename-sem-extensao]] em kebab-case para conectar notas relacionadas
- Para notas que ja existem em EXISTING_VAULT_FILES, use action "update" com append:true
- Conteudo deve ser conciso, autocontido e em portugues
- Path format: {type}/{slug}.md onde type e: entities, meetings, decisions, projects, references
- Slug: lowercase, apenas a-z 0-9 hyphens, max 50 chars
- Somente crie notas para informacoes SIGNIFICATIVAS (entidades recorrentes, decisoes explicitas, projetos detalhados)
- Se nao houver informacao significativa, retorne "vault_operations": []

Formato de cada operacao:
{
  "action": "create" | "update",
  "path": "type/slug.md",
  "type": "entity" | "meeting" | "decision" | "project" | "reference",
  "title": "Titulo legivel",
  "tags": ["tag1", "tag2"],
  "content": "Conteudo markdown com [[backlinks]]",
  "append": true  // apenas para updates
}`;
}

async function summarizeMessages(messageText: string): Promise<CompactionResult> {
  const selection = await resolveCompactionSelection();

  if (selection.kind === 'lion-sdk') {
    // Preserve original LionCompactionSelection shape for internal summarizer
    const lionSel: LionCompactionSelection = {
      provider: selection.provider,
      model: selection.model,
      baseUrl: selection.baseUrl,
      apiKey: selection.apiKey,
      source: selection.source,
    };
    return await summarizeWithLionSdk(lionSel, messageText);
  }

  const ollamaEnabled = getSetting('ollama_enabled') === 'true';
  const ollamaBaseUrl = getSetting('ollama_base_url') || 'http://localhost:11434';
  const compactionModel = getSetting('ollama_compaction_model') || '';

  if (ollamaEnabled && compactionModel) {
    try {
      return await summarizeWithOllama(ollamaBaseUrl, compactionModel, messageText);
    } catch (err) {
      logger.warn({ err }, 'Ollama compaction failed, falling back to Claude');
    }
  }

  return await summarizeWithClaude(messageText, selection.model);
}

// ---------------------------------------------------------------------------
// Provider / selection types
// ---------------------------------------------------------------------------

type LionCompactionProvider = Extract<OrchestratorProvider, 'ollama' | 'lmstudio' | 'openai-compatible' | 'vertex-ai'>;

interface LionCompactionSelection {
  provider: LionCompactionProvider;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  source: 'chat' | 'explicit';
}

/**
 * Discriminated union representing which backend will handle a memory LLM call.
 * Returned by resolveCompactionSelection (never null — always has a fallback).
 */
export type CompactionSelection =
  | { kind: 'lion-sdk'; provider: LionCompactionProvider; model: string; baseUrl?: string; apiKey?: string; source: 'chat' | 'explicit' }
  | { kind: 'legacy-ollama'; baseUrl: string; model: string }
  | { kind: 'claude'; model: string };

function isLionCompactionProvider(provider: string | undefined): provider is LionCompactionProvider {
  return provider === 'ollama'
    || provider === 'lmstudio'
    || provider === 'openai-compatible'
    || provider === 'vertex-ai';
}

/**
 * Generalised resolver — never returns null.
 *
 * Priority (mirrors the original resolveLionSdkCompactionSelection logic):
 *  1. orchestrator_compaction_provider + orchestrator_compaction_model set:
 *     - Lion-SDK provider  -> { kind: 'lion-sdk', ... }
 *     - Any other provider -> { kind: 'claude', model: compactionModel } (custom model via Anthropic)
 *  2. Both empty + runtime === 'lion-sdk'  -> { kind: 'lion-sdk', ... } inherited from chat
 *  3. Both empty + runtime === 'codex-sdk'          -> { kind: 'claude', model: 'claude-sonnet-4-6' } (Option B)
 *  4. Both empty + runtime === 'claude-compat-sdk'  -> { kind: 'claude', model: 'claude-sonnet-4-6' } (Option B)
 *  5. Anything else (claude-sdk / unknown / empty)  -> { kind: 'claude', model: 'claude-sonnet-4-6' }
 *
 * Legacy Ollama path: if ollama_enabled=true and ollama_compaction_model is set AND none of 1-2
 * apply, summarizeMessages still tries the legacy path separately. resolveCompactionSelection does
 * NOT return kind:'legacy-ollama' for the summarizeMessages flow (that legacy branch is kept in
 * summarizeMessages for backward compat). runStructuredMemoryLlm DOES honour kind:'legacy-ollama'
 * when returned from an override scenario.
 */
export async function resolveCompactionSelection(): Promise<CompactionSelection> {
  const compactionProvider = getSetting('orchestrator_compaction_provider') || '';
  const compactionModel = getSetting('orchestrator_compaction_model') || '';
  const runtime = getSetting('orchestrator_runtime') || '';

  // Case 1 — explicit compaction provider + model set
  if (compactionProvider.trim() && compactionModel.trim()) {
    if (isLionCompactionProvider(compactionProvider)) {
      const lionSel = await resolveLionSdkBaseUrl(compactionProvider, compactionModel.trim(), 'explicit');
      return { kind: 'lion-sdk', ...lionSel };
    }
    // Non-lion provider explicitly set (e.g. anthropic) — use Claude with that model
    return { kind: 'claude', model: compactionModel.trim() };
  }

  // Case 2 — inherit from Lion-SDK chat runtime
  if (runtime === 'lion-sdk') {
    const chatProvider = getSetting('orchestrator_provider') || '';
    const chatModel = getSetting('orchestrator_model') || '';
    if (!isLionCompactionProvider(chatProvider) || !chatModel.trim()) {
      throw new Error(
        'Lion-SDK compaction Auto(chat) nao conseguiu resolver o provider/modelo atual do chat.',
      );
    }
    const lionSel = await resolveLionSdkBaseUrl(chatProvider, chatModel.trim(), 'chat');
    return { kind: 'lion-sdk', ...lionSel };
  }

  // Case 2.5 — legacy Ollama settings (ollama_enabled + ollama_compaction_model)
  // Honra o caminho usado por summarizeMessages pra evitar inconsistencia entre
  // compactacao e Dreaming Gate (gate cair em Sonnet enquanto compaction roda em Ollama).
  const ollamaEnabled = getSetting('ollama_enabled') === 'true';
  const ollamaCompactionModel = (getSetting('ollama_compaction_model') || '').trim();
  if (ollamaEnabled && ollamaCompactionModel) {
    const ollamaBaseUrl = getSetting('ollama_base_url') || 'http://localhost:11434';
    return { kind: 'legacy-ollama', baseUrl: ollamaBaseUrl, model: ollamaCompactionModel };
  }

  // Case 3 — Anthropic chat runtime: Auto(chat) means use the selected chat model.
  if (runtime === 'claude-sdk') {
    const chatProvider = getSetting('orchestrator_provider') || '';
    const chatModel = (getSetting('orchestrator_model') || '').trim();
    if (chatProvider === 'anthropic' && chatModel) {
      return { kind: 'claude', model: chatModel };
    }
  }

  // Cases 4-5 — Codex, Claude-compat and any other runtime fall back to Sonnet
  return { kind: 'claude', model: 'claude-sonnet-4-6' };
}

/**
 * Internal helper: builds the baseUrl/apiKey portion for a Lion-SDK selection.
 * Extracted to avoid duplication between the explicit-provider and auto-chat branches.
 */
async function resolveLionSdkBaseUrl(
  provider: LionCompactionProvider,
  model: string,
  source: 'chat' | 'explicit',
): Promise<LionCompactionSelection> {
  let baseUrl = '';
  let apiKey: string | undefined;

  if (provider === 'ollama') {
    baseUrl = getSetting('orchestrator_ollama_base_url') || 'http://localhost:11434';
  } else if (provider === 'lmstudio') {
    baseUrl = getSetting('orchestrator_lmstudio_base_url') || 'http://localhost:1234';
  } else if (provider === 'openai-compatible') {
    baseUrl = getSetting('orchestrator_openai_compat_base_url') || '';
    if (!baseUrl.trim()) {
      throw new Error('Lion-SDK OpenAI-compatible compaction requer orchestrator_openai_compat_base_url.');
    }
    const apiKeyRef = getSetting('orchestrator_openai_compat_api_key_ref') || '';
    if (!apiKeyRef.trim()) {
      throw new Error('Lion-SDK OpenAI-compatible compaction requer orchestrator_openai_compat_api_key_ref.');
    }
    const { getSecret } = await import('./secrets-vault');
    apiKey = (await getSecret(apiKeyRef)) ?? undefined;
    if (!apiKey) {
      throw new Error(`Lion-SDK OpenAI-compatible compaction nao encontrou API key no vault (${apiKeyRef}).`);
    }
  } else {
    // vertex-ai
    const apiKeyRef = getSetting('orchestrator_vertex_api_key_ref') || '';
    if (!apiKeyRef.trim()) {
      throw new Error('Lion-SDK Vertex Gemini compaction requer orchestrator_vertex_api_key_ref.');
    }
    const { getSecret } = await import('./secrets-vault');
    apiKey = (await getSecret(apiKeyRef)) ?? undefined;
    if (!apiKey) {
      throw new Error(`Lion-SDK Vertex Gemini compaction nao encontrou API key no vault (${apiKeyRef}).`);
    }
  }

  return { provider, model, baseUrl, apiKey, source };
}

// ---------------------------------------------------------------------------
// Adapter helpers (internal)
// ---------------------------------------------------------------------------

function createLionCompactionAdapter(selection: LionCompactionSelection): LionAdapter {
  if (selection.provider === 'ollama') {
    return createOllamaAdapter({ baseUrl: selection.baseUrl || 'http://localhost:11434' });
  }
  if (selection.provider === 'lmstudio') {
    return createLmStudioAdapter({ baseUrl: selection.baseUrl || 'http://localhost:1234' });
  }
  if (selection.provider === 'openai-compatible') {
    return createOpenAiCompatibleAdapter({
      baseUrl: selection.baseUrl || '',
      apiKey: selection.apiKey,
    });
  }
  // Vertex AI sempre tem apiKey resolvido pelo resolveLionSdkBaseUrl
  // (faz throw se ausente). Assert garante contrato com GoogleGenAiAdapterOptions.
  if (!selection.apiKey) {
    throw new Error('Vertex Gemini compaction sem apiKey resolvido.');
  }
  return createGoogleGenAiAdapter({
    apiKey: selection.apiKey,
  });
}

function lionCompactionExtraFor(adapter: LionAdapter): Record<string, unknown> {
  if (adapter.name === 'ollama') {
    return { num_predict: 8192, temperature: 0.1 };
  }
  return { max_tokens: 20000, temperature: 0.1 };
}

// ---------------------------------------------------------------------------
// Camada BAIXA — low-level invokers (one backend each, no selection logic)
// ---------------------------------------------------------------------------

/**
 * Calls Claude with a raw prompt and returns the raw text response.
 * Does NOT build COMPACTION_PROMPT, does NOT parse JSON.
 * Default: claude-sonnet-4-6, max_tokens: 20000.
 *
 * Auth: prefere a assinatura Claude (OAuth via `claude login`, ~/.claude) — a
 * MESMA credencial usada pelo chat/orquestrador (via Agent SDK) — para nao
 * depender de creditos da API key paga. So cai no cliente HTTP direto (API key
 * do Vault) quando nao ha OAuth disponivel.
 */
export async function runClaudePrompt(
  prompt: string,
  opts?: { maxTokens?: number; model?: string },
): Promise<string> {
  const model = opts?.model ?? 'claude-sonnet-4-6';
  const maxTokens = opts?.maxTokens ?? 20000;

  const { hasClaudeOAuth } = await import('./pipeline-shared/sdk-bootstrap');

  // Caminho preferido: assinatura Claude (OAuth/Max) via Agent SDK, igual ao chat.
  if (hasClaudeOAuth()) {
    return runClaudePromptViaSDK(prompt, model);
  }

  // Fallback legado: cliente HTTP direto com API key paga do Vault.
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const { getApiKey } = await import('./secrets-vault');
  const apiKey = await getApiKey();
  if (!apiKey) {
    throw new Error(
      'Sem credencial para compactacao: conecte a assinatura Claude (rode "claude login") ou configure uma API key no Vault.',
    );
  }

  const client = new Anthropic({ apiKey });
  logger.info({ model, promptLength: prompt.length }, 'runClaudePrompt: calling Anthropic via API key');

  const response = await client.messages.create({
    model,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: prompt }],
  });

  const text = response.content
    .filter((b) => b.type === 'text')
    .map((b) => ('text' in b ? (b as { text: string }).text : ''))
    .join('');

  const cleaned = stripCodeFences(text);
  logger.info({ responseLength: cleaned.length }, 'runClaudePrompt: response received (API key)');
  return cleaned;
}

/**
 * Roda o prompt via Claude Agent SDK (`query()`), que usa a assinatura Claude
 * (OAuth) quando disponivel — exatamente como o orquestrador do chat. Chamada
 * one-shot: sem ferramentas, sem MCP, sem subagents, sem settings de projeto.
 */
async function runClaudePromptViaSDK(prompt: string, model: string): Promise<string> {
  const { ensureAuthForSDK, ensureNodeInPath, getClaudeCodeExecutablePath } = await import(
    './pipeline-shared/sdk-bootstrap'
  );

  // Mesmo bootstrap do chat: garante node no PATH e resolve a auth (env > OAuth).
  ensureNodeInPath();
  await ensureAuthForSDK();

  const cliPath = getClaudeCodeExecutablePath();
  if (!fs.existsSync(cliPath)) {
    throw new Error(`Claude Agent SDK cli.js nao encontrado em ${cliPath}. Rode "npm install".`);
  }

  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  logger.info({ model, promptLength: prompt.length }, 'runClaudePrompt: calling via Agent SDK (OAuth)');

  const q = query({
    prompt,
    options: {
      pathToClaudeCodeExecutable: cliPath,
      model,
      systemPrompt: '',
      allowedTools: [],
      maxTurns: 1,
      settingSources: [],
      env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
      stderr: (text: string) => {
        logger.warn({ stderr: text.substring(0, 800) }, 'runClaudePrompt SDK subprocess stderr');
      },
    },
  });

  let output = '';
  let accumulated = '';

  // Sem includePartialMessages: o SDK emite mensagens 'assistant' completas e
  // uma 'result' final. Coleta defensiva espelhando stream-processor.ts.
  for await (const msg of q) {
    const type = (msg as { type?: string }).type;
    if (type === 'assistant') {
      const content = (msg as { message?: { content?: unknown[] } }).message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          const b = block as { type?: string; text?: unknown };
          if (b.type === 'text' && typeof b.text === 'string') {
            accumulated += b.text;
          }
        }
      }
    } else if (type === 'result') {
      const r = (msg as Record<string, unknown>)['result'];
      if (typeof r === 'string') output = r;
    }
  }

  if (!output && accumulated) output = accumulated;

  const cleaned = stripCodeFences(output);
  logger.info({ responseLength: cleaned.length }, 'runClaudePrompt: response received (Agent SDK)');
  return cleaned;
}

/**
 * Remove cercas de codigo (```json ... ```) que o modelo as vezes adiciona ao
 * redor de respostas JSON.
 */
function stripCodeFences(raw: string): string {
  let text = (raw ?? '').trim();
  if (text.startsWith('```')) {
    text = text.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
  }
  return text;
}

/**
 * Calls a Lion-SDK provider (ollama/lmstudio/openai-compatible/vertex-ai) with a raw prompt
 * and returns the raw text response. Does NOT build COMPACTION_PROMPT, does NOT parse JSON.
 */
export async function runLionSdkPrompt(
  prompt: string,
  selection: LionCompactionSelection,
  opts?: { maxTokens?: number },
): Promise<string> {
  const adapter = createLionCompactionAdapter(selection);
  const messages: LionChatMessage[] = [{ role: 'user', content: prompt }];
  let text = '';

  const extra = lionCompactionExtraFor(adapter);
  if (opts?.maxTokens !== undefined && adapter.name !== 'ollama') {
    (extra as Record<string, unknown>)['max_tokens'] = opts.maxTokens;
  }

  logger.info(
    { provider: selection.provider, model: selection.model, source: selection.source, promptLength: prompt.length },
    'runLionSdkPrompt: calling Lion-SDK provider',
  );

  for await (const ev of adapter.streamCompletion({
    model: selection.model,
    messages,
    tools: [],
    extra,
  })) {
    if (ev.type === 'text') {
      text += ev.delta;
    } else if (ev.type === 'error') {
      throw new Error(`Lion-SDK compaction adapter error: ${ev.error}`);
    } else if (ev.type === 'done') {
      break;
    }
  }

  text = text.trim();
  if (text.startsWith('```')) {
    text = text.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
  }

  logger.info({ responseLength: text.length }, 'runLionSdkPrompt: response received');
  return text;
}

/**
 * Calls the legacy Ollama API (ollama_enabled / ollama_compaction_model settings path) with a
 * raw prompt and returns the raw text response. Does NOT build COMPACTION_PROMPT, does NOT parse JSON.
 */
export async function runLegacyOllamaPrompt(
  prompt: string,
  selection: { baseUrl: string; model: string },
  opts?: { maxTokens?: number },
): Promise<string> {
  void opts; // maxTokens not yet supported by ollamaChat; kept for API uniformity

  logger.info({ model: selection.model, promptLength: prompt.length }, 'runLegacyOllamaPrompt: calling legacy Ollama');

  const raw = await ollamaChat(selection.baseUrl, selection.model, prompt);

  let text = raw.trim();
  if (text.startsWith('```')) {
    text = text.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
  }

  logger.info({ responseLength: text.length }, 'runLegacyOllamaPrompt: response received');
  return text;
}

// ---------------------------------------------------------------------------
// Camada ALTA — resolves backend, dispatches, does NOT parse JSON
// ---------------------------------------------------------------------------

export interface RunStructuredMemoryLlmOptions {
  modelOverride?: string;
  providerOverride?: 'claude' | 'lion' | 'ollama-legacy';
  maxTokens?: number;
}

/**
 * High-level helper: resolves the compaction backend via resolveCompactionSelection and
 * dispatches to the appropriate low-level invoker. Returns raw text (no JSON parsing).
 *
 * Selection order (same as summarizeMessages):
 *   1. Lion-SDK (resolveCompactionSelection returns kind:'lion-sdk')
 *   2. Legacy Ollama (kind:'legacy-ollama')
 *   3. Claude fallback (kind:'claude')
 *
 * opts.modelOverride replaces the model in the resolved selection.
 * opts.providerOverride forces a specific backend ('claude' | 'lion' | 'ollama-legacy').
 */
export async function runStructuredMemoryLlm(
  prompt: string,
  options?: RunStructuredMemoryLlmOptions,
): Promise<string> {
  let selection = await resolveCompactionSelection();

  // Apply provider override if requested
  if (options?.providerOverride === 'claude') {
    selection = { kind: 'claude', model: options.modelOverride ?? 'claude-sonnet-4-6' };
  } else if (options?.providerOverride === 'ollama-legacy') {
    const baseUrl = getSetting('ollama_base_url') || 'http://localhost:11434';
    const model = options.modelOverride ?? getSetting('ollama_compaction_model') ?? '';
    selection = { kind: 'legacy-ollama', baseUrl, model };
  } else if (options?.modelOverride) {
    // Model override without provider override — apply to whatever was resolved
    if (selection.kind === 'claude') {
      selection = { kind: 'claude', model: options.modelOverride };
    } else if (selection.kind === 'legacy-ollama') {
      selection = { ...selection, model: options.modelOverride };
    } else if (selection.kind === 'lion-sdk') {
      selection = { ...selection, model: options.modelOverride };
    }
  }

  switch (selection.kind) {
    case 'lion-sdk': {
      const lionSel: LionCompactionSelection = {
        provider: selection.provider,
        model: selection.model,
        baseUrl: selection.baseUrl,
        apiKey: selection.apiKey,
        source: selection.source,
      };
      return runLionSdkPrompt(prompt, lionSel, { maxTokens: options?.maxTokens });
    }
    case 'legacy-ollama':
      return runLegacyOllamaPrompt(prompt, selection, { maxTokens: options?.maxTokens });
    case 'claude':
      return runClaudePrompt(prompt, { maxTokens: options?.maxTokens, model: selection.model });
    default: {
      const _exhaustive: never = selection;
      throw new Error(`runStructuredMemoryLlm: unhandled CompactionSelection kind — ${JSON.stringify(_exhaustive)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Thin summarizer wrappers — delegate to low-level invokers, parse JSON here
// ---------------------------------------------------------------------------

async function summarizeWithLionSdk(
  selection: LionCompactionSelection,
  messageText: string,
): Promise<CompactionResult> {
  let basePrompt = COMPACTION_PROMPT
    .replace('{{TODAY}}', formatToday())
    .replace('{{MESSAGES}}', messageText.substring(0, 50000));
  if (getSetting('mgraph_mode') === 'true') {
    basePrompt += buildVaultInstructionsBlock();
  }
  const prompt = 'CRITICAL: respond ONLY with valid JSON, no markdown, no explanation.\n\n' + basePrompt;

  logger.info(
    { provider: selection.provider, model: selection.model, source: selection.source, messageLength: messageText.length },
    'Calling Lion-SDK provider for memory summarization',
  );

  const text = await runLionSdkPrompt(prompt, selection);

  try {
    return JSON.parse(text) as CompactionResult;
  } catch (parseError) {
    const debugPath = path.join(getLionClawPath(), 'data', 'last-compaction-response-lion-sdk.txt');
    fs.mkdirSync(path.dirname(debugPath), { recursive: true });
    fs.writeFileSync(debugPath, text, 'utf-8');
    logger.error(
      {
        parseError: (parseError as Error).message,
        debugPath,
        provider: selection.provider,
        model: selection.model,
        first200: text.substring(0, 200),
      },
      'JSON parse failed on Lion-SDK compaction response',
    );
    throw parseError;
  }
}

async function summarizeWithOllama(
  baseUrl: string,
  model: string,
  messageText: string,
): Promise<CompactionResult> {
  let basePrompt = COMPACTION_PROMPT
    .replace('{{TODAY}}', formatToday())
    .replace('{{MESSAGES}}', messageText.substring(0, 30000));
  if (getSetting('mgraph_mode') === 'true') {
    basePrompt += buildVaultInstructionsBlock();
  }
  const prompt = 'CRITICAL: respond ONLY with valid JSON, no markdown, no explanation.\n\n' + basePrompt;

  logger.info({ model, messageLength: messageText.length }, 'Calling Ollama for summarization');

  const text = await runLegacyOllamaPrompt(prompt, { baseUrl, model });

  try {
    return JSON.parse(text) as CompactionResult;
  } catch (parseError) {
    const debugPath = path.join(getLionClawPath(), 'data', 'last-compaction-response-ollama.txt');
    fs.writeFileSync(debugPath, text, 'utf-8');
    logger.error(
      { parseError: (parseError as Error).message, debugPath, first200: text.substring(0, 200) },
      'JSON parse failed on Ollama compaction response',
    );
    throw parseError;
  }
}

async function summarizeWithClaude(messageText: string, model?: string): Promise<CompactionResult> {
  try {
    let prompt = COMPACTION_PROMPT
      .replace('{{TODAY}}', formatToday())
      .replace('{{MESSAGES}}', messageText.substring(0, 50000));
    if (getSetting('mgraph_mode') === 'true') {
      prompt += buildVaultInstructionsBlock();
    }

    logger.info({ messageLength: messageText.length, promptLength: prompt.length }, 'Calling Anthropic for summarization');

    const text = await runClaudePrompt(prompt, model ? { model } : undefined);

    logger.info({ responseLength: text.length }, 'Summarization response received');

    try {
      return JSON.parse(text) as CompactionResult;
    } catch (parseError) {
      const debugPath = path.join(getLionClawPath(), 'data', 'last-compaction-response.txt');
      fs.writeFileSync(debugPath, text, 'utf-8');
      logger.error({ parseError: (parseError as Error).message, debugPath, first200: text.substring(0, 200) }, 'JSON parse failed on summarization response');
      throw parseError;
    }
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    logger.error({ error: errMsg, stack: error instanceof Error ? error.stack : undefined }, 'Anthropic summarization call failed');
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Section-aware working memory update (Sprint 3 — SPEC §4.3)
// ---------------------------------------------------------------------------

const MEMORY_SKELETON = [
  '## Decisoes ativas',
  '',
  '## Workarounds e bugs conhecidos',
  '',
  '## Estado de projetos',
  '',
  '## Referencias externas',
].join('\n');

const SECTION_HEADERS: Record<MemorySection, string> = {
  decisoes_ativas: '## Decisoes ativas',
  workarounds: '## Workarounds e bugs conhecidos',
  estado_de_projetos: '## Estado de projetos',
  referencias_externas: '## Referencias externas',
};

// Canonical section order — used when creating a missing header
const SECTION_ORDER: MemorySection[] = [
  'decisoes_ativas',
  'workarounds',
  'estado_de_projetos',
  'referencias_externas',
];

/** Count non-empty lines (formal definition from SPEC §4.3). */
function countNonEmptyLines(content: string): number {
  return content.split('\n').filter(l => l.trim().length > 0).length;
}

/**
 * Split `content` into sections.
 * Returns an array of { header: string | null, lines: string[] }.
 * The first block (before any ## header) has header = null.
 */
function splitIntoSections(content: string): Array<{ header: string | null; lines: string[] }> {
  const lines = content.split('\n');
  const blocks: Array<{ header: string | null; lines: string[] }> = [];
  let current: { header: string | null; lines: string[] } = { header: null, lines: [] };

  for (const line of lines) {
    if (line.startsWith('## ')) {
      blocks.push(current);
      current = { header: line, lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  blocks.push(current);
  return blocks;
}

/**
 * Reassemble sections back into a string.
 * Trims trailing blank lines from each section body and adds a blank separator
 * between sections so the format stays consistent.
 */
function joinSections(blocks: Array<{ header: string | null; lines: string[] }>): string {
  const parts: string[] = [];
  for (const block of blocks) {
    const bodyLines = block.lines;
    // Trim trailing blank lines from section body
    while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === '') {
      bodyLines.pop();
    }

    if (block.header !== null) {
      parts.push(block.header);
    }
    if (bodyLines.length > 0) {
      parts.push(...bodyLines);
    }
    // Blank line after each section
    parts.push('');
  }
  // Remove trailing blank lines at end of file, then add a single newline
  while (parts.length > 0 && parts[parts.length - 1].trim() === '') {
    parts.pop();
  }
  return parts.join('\n') + '\n';
}

/**
 * Rewrite updateWorkingMemory — section-aware with <=50 non-empty-line pruning.
 *
 * SPEC §4.3:
 *  1. Read MEMORY.md; create skeleton if missing.
 *  2. Remove lines that match remove[] exactly.
 *  3. Insert add[] items at the END of their target section (preserves chron order).
 *  4. Prune from the BEGINNING of ## Estado de projetos until non-empty count <= 50.
 *  5. Write back with fs.writeFileSync.
 */
async function updateWorkingMemory(input: {
  add: GateOutputApplyItem[];
  remove: string[];
}): Promise<void> {
  // True no-op when gate passes empty arrays (fail-safe path). MEMORY.md untouched.
  if (input.add.length === 0 && input.remove.length === 0) {
    return;
  }

  const memoryPath = path.join(getLionClawPath(), 'MEMORY.md');

  // Step 1 — read or create skeleton
  let rawContent: string;
  try {
    rawContent = fs.readFileSync(memoryPath, 'utf-8');
    if (rawContent.trim().length === 0) {
      rawContent = MEMORY_SKELETON;
    }
  } catch {
    rawContent = MEMORY_SKELETON;
  }

  // Step 2 — remove lines (exact text match)
  if (input.remove.length > 0) {
    const fileLines = rawContent.split('\n');
    const removedSet = new Set(input.remove);
    const filtered = fileLines.filter(line => !removedSet.has(line));
    rawContent = filtered.join('\n');
  }

  // Parse into sections
  let blocks = splitIntoSections(rawContent);

  // SPEC §6 criterio 4: MEMORY.md final tem entradas APENAS nas 4 secoes obrigatorias.
  // Descarta blocos com headers desconhecidos (e bloco null antes do primeiro header
  // se tiver conteudo nao-vazio). Loga warning pra cada descarte — usuario tem o git.
  const CANONICAL_HEADERS = new Set<string>(SECTION_ORDER.map(s => SECTION_HEADERS[s]));
  const beforeFilter = blocks.length;
  blocks = blocks.filter(block => {
    if (block.header === null) {
      // Bloco antes do primeiro header: descarta SE tiver conteudo nao-vazio
      const hasContent = block.lines.some(l => l.trim().length > 0);
      if (hasContent) {
        logger.warn(
          { lineCount: block.lines.filter(l => l.trim().length > 0).length },
          'updateWorkingMemory: descartado conteudo orfao antes do primeiro header',
        );
        return false;
      }
      return true; // bloco vazio antes de header e ok
    }
    if (!CANONICAL_HEADERS.has(block.header)) {
      logger.warn(
        { header: block.header, lineCount: block.lines.filter(l => l.trim().length > 0).length },
        'updateWorkingMemory: descartado header desconhecido (apenas 4 secoes canonicas sao permitidas)',
      );
      return false;
    }
    return true;
  });
  if (blocks.length !== beforeFilter) {
    logger.warn(
      { discarded: beforeFilter - blocks.length, remaining: blocks.length },
      'updateWorkingMemory: limpou MEMORY.md para conter apenas as 4 secoes canonicas',
    );
  }

  // Helper: find block index by header text
  const findBlock = (header: string): number =>
    blocks.findIndex(b => b.header === header);

  // Ensure all 4 canonical sections exist (SPEC: if header missing, create it)
  for (const section of SECTION_ORDER) {
    const header = SECTION_HEADERS[section];
    if (findBlock(header) === -1) {
      // Insert at end (after all current blocks)
      blocks.push({ header, lines: [] });
    }
  }

  // Step 3 — insert add[] items at the END of the target section
  const grouped = new Map<MemorySection, string[]>();
  for (const item of input.add) {
    const existing = grouped.get(item.section) ?? [];
    existing.push(item.text);
    grouped.set(item.section, existing);
  }

  for (const [section, texts] of grouped) {
    const header = SECTION_HEADERS[section];
    let idx = findBlock(header);
    if (idx === -1) {
      // Create the section (should have been created above, but guard anyway)
      blocks.push({ header, lines: [] });
      idx = blocks.length - 1;
    }
    const block = blocks[idx];
    // Trim trailing blanks before appending so items are tightly grouped
    while (block.lines.length > 0 && block.lines[block.lines.length - 1].trim() === '') {
      block.lines.pop();
    }
    for (const text of texts) {
      block.lines.push(text);
    }
  }

  // Step 4 — prune from the beginning of ## Estado de projetos until count <= 50
  const PRUNE_SECTION: MemorySection = 'estado_de_projetos';
  const pruneHeader = SECTION_HEADERS[PRUNE_SECTION];

  let content = joinSections(blocks);
  let nonEmptyCount = countNonEmptyLines(content);

  if (nonEmptyCount > 50) {
    const pruneIdx = blocks.findIndex(b => b.header === pruneHeader);
    if (pruneIdx === -1 || blocks[pruneIdx].lines.filter(l => l.trim().length > 0).length === 0) {
      // Section doesn't exist or is empty — cannot prune, log warning and leave as-is
      logger.warn(
        { nonEmptyCount, limit: 50 },
        'updateWorkingMemory: MEMORY.md over 50 non-empty lines but "Estado de projetos" is empty — cannot prune other sections',
      );
    } else {
      // Remove non-empty entries from the start of the section one at a time
      const pruneBlock = blocks[pruneIdx];
      while (nonEmptyCount > 50) {
        // Find first non-empty line in the section
        const firstNonEmpty = pruneBlock.lines.findIndex(l => l.trim().length > 0);
        if (firstNonEmpty === -1) {
          // No more content to prune in this section
          logger.warn(
            { nonEmptyCount, limit: 50 },
            'updateWorkingMemory: "Estado de projetos" exhausted but still over 50 non-empty lines — stopping prune',
          );
          break;
        }
        const removed = pruneBlock.lines.splice(firstNonEmpty, 1)[0];
        logger.warn(
          { prunedLine: removed, remaining: nonEmptyCount - 1 },
          'updateWorkingMemory: pruned oldest entry from "Estado de projetos"',
        );
        content = joinSections(blocks);
        nonEmptyCount = countNonEmptyLines(content);
      }
    }
  }

  fs.writeFileSync(memoryPath, content, 'utf-8');
  logger.info({ added: input.add.length, removed: input.remove.length, nonEmptyCount }, 'Working memory updated (section-aware)');
}

/**
 * Wrapper publico sobre `updateWorkingMemory` (privada).
 * Permite que modulos externos (ex: dreaming-turn-engine) apliquem REMOVE/UPDATE
 * no MEMORY.md respeitando 4 secoes obrigatorias e poda de 50 linhas, sem precisar
 * tornar `updateWorkingMemory` publica.
 */
export async function applyMemoryUpdates(input: {
  add: GateOutputApplyItem[];
  remove: string[];
}): Promise<void> {
  return updateWorkingMemory(input);
}

async function updateUserProfile(
  updates: Array<{ action: 'add' | 'remove'; section: string; fact: string }>,
): Promise<void> {
  const userPath = path.join(getLionClawPath(), 'USER.md');
  let content: string;

  try {
    content = fs.readFileSync(userPath, 'utf-8');
  } catch {
    content = '# Sobre o Usuario\n';
  }

  for (const update of updates) {
    if (update.action === 'remove') {
      content = content.replace(`- ${update.fact}\n`, '');
    } else if (update.action === 'add') {
      const sectionHeader = `## ${update.section}`;
      if (content.includes(sectionHeader)) {
        // Find the section and append the fact after it
        const sectionIndex = content.indexOf(sectionHeader);
        const nextSectionIndex = content.indexOf('\n## ', sectionIndex + sectionHeader.length);
        const insertPos = nextSectionIndex !== -1 ? nextSectionIndex : content.length;
        const factLine = `- ${update.fact}\n`;

        // Avoid duplicates
        if (!content.includes(factLine)) {
          content = content.slice(0, insertPos) + factLine + content.slice(insertPos);
        }
      } else {
        // Section doesn't exist, create it
        content += `\n${sectionHeader}\n- ${update.fact}\n`;
      }
    }
  }

  fs.writeFileSync(userPath, content, 'utf-8');
  logger.info({ updates: updates.length }, 'User profile updated');
}

function archiveTranscript(
  messages: Array<Record<string, unknown>>,
  dateStr: string,
  summary: string,
): void {
  const archiveDir = path.join(getLionClawPath(), 'conversations');
  fs.mkdirSync(archiveDir, { recursive: true });

  const lines = [
    `# Conversa ${dateStr}`,
    '',
    `## Resumo`,
    summary,
    '',
    `## Mensagens`,
    '',
  ];

  for (const msg of messages) {
    const role = msg['role'] as string;
    const content = (msg['content'] as string).substring(0, 5000);
    const time = (msg['created_at'] as string).split('T')[1]?.substring(0, 5) || '';
    lines.push(`### [${time}] ${role}`);
    lines.push(content);
    lines.push('');
  }

  const filename = `${dateStr}.md`;
  fs.writeFileSync(path.join(archiveDir, filename), lines.join('\n'), 'utf-8');
  logger.info({ filename }, 'Transcript archived');
}

/**
 * Reciprocal Rank Fusion (RRF) - combines rankings from multiple retrieval methods.
 * RRF score = sum(1 / (k + rank_i)) for each method i where the doc appears.
 * Higher score = more relevant.
 */
function reciprocalRankFusion(
  rankedLists: Array<Array<{ id: number; content: string; topic: string; created_at: string }>>,
  k: number = 60,
): Array<{ id: number; content: string; topic: string; created_at: string; rrf_score: number }> {
  const scores = new Map<number, { score: number; item: { id: number; content: string; topic: string; created_at: string } }>();

  for (const list of rankedLists) {
    for (let rank = 0; rank < list.length; rank++) {
      const item = list[rank];
      const rrfContribution = 1.0 / (k + rank + 1); // rank is 0-indexed, so +1
      const existing = scores.get(item.id);
      if (existing) {
        existing.score += rrfContribution;
      } else {
        scores.set(item.id, { score: rrfContribution, item });
      }
    }
  }

  return Array.from(scores.values())
    .sort((a, b) => b.score - a.score)
    .map(({ score, item }) => ({ ...item, rrf_score: score }));
}

export interface HybridSearchResult {
  id: number;
  content: string;
  topic: string;
  created_at: string;
  rrf_score: number;
  sources: string[];
}

/**
 * Hybrid search combining BM25 (keyword) + vector (semantic) with RRF fusion.
 * Falls back gracefully: if Ollama is off, uses BM25 only. If FTS5 fails, uses vector only.
 */
export async function hybridMemorySearch(query: string, limit: number = 10): Promise<HybridSearchResult[]> {
  const candidateLimit = Math.max(limit * 3, 30); // fetch more candidates for better fusion
  const rankedLists: Array<Array<{ id: number; content: string; topic: string; created_at: string }>> = [];
  const sourceMap = new Map<number, Set<string>>();

  // 1. BM25 search via FTS5
  try {
    const bm25Results = searchBM25(query, candidateLimit);
    if (bm25Results.length > 0) {
      rankedLists.push(bm25Results);
      for (const r of bm25Results) {
        const s = sourceMap.get(r.id) || new Set();
        s.add('bm25');
        sourceMap.set(r.id, s);
      }
      logger.info({ count: bm25Results.length }, 'BM25 search returned results');
    }
  } catch (err) {
    logger.warn({ err }, 'BM25 search failed');
  }

  // 2. Vector search via embedding-provider (OpenAI -> Ollama fallback)
  try {
    const embResult = await generateEmbeddingProvider(query);
    if (embResult) {
      const queryBuf = Buffer.from(new Float32Array(embResult.embedding).buffer);
      const vecResults = searchVector(queryBuf, candidateLimit);
      if (vecResults.length > 0) {
        rankedLists.push(vecResults);
        for (const r of vecResults) {
          const s = sourceMap.get(r.id) || new Set();
          s.add(`vector:${embResult.provider}`);
          sourceMap.set(r.id, s);
        }
        logger.info({ count: vecResults.length, provider: embResult.provider }, 'Vector search returned results');
      }
    }
  } catch (err) {
    logger.warn({ err }, 'Vector search failed');
  }

  // 3. If no results from either method, fallback to LIKE
  if (rankedLists.length === 0) {
    logger.info('No BM25 or vector results, falling back to LIKE search');
    const db = getDb();
    const rows = db.prepare(`
      SELECT id, content, topic, created_at
      FROM semantic_memories
      WHERE content LIKE ?
      ORDER BY created_at DESC
      LIMIT ?
    `).all(`%${query}%`, limit) as Array<{ id: number; content: string; topic: string; created_at: string }>;

    return rows.map(r => ({ ...r, rrf_score: 0, sources: ['like'] }));
  }

  // 4. Fuse with RRF
  const fused = reciprocalRankFusion(rankedLists);

  // 5. Annotate sources and return top-K
  return fused.slice(0, limit).map(r => ({
    ...r,
    sources: Array.from(sourceMap.get(r.id) || []),
  }));
}

/**
 * Legacy search - kept for IPC backward compatibility.
 * Now delegates to hybridMemorySearch.
 */
export async function searchSemanticMemories(query: string, limit: number = 10) {
  return hybridMemorySearch(query, limit);
}

/**
 * Clean old raw messages beyond retention period.
 */
export function cleanOldMessages(retentionDays: number): void {
  const db = getDb();
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();

  const result = db.prepare(`
    DELETE FROM messages WHERE created_at < ? AND session_id IN (
      SELECT id FROM sessions WHERE updated_at < ?
    )
  `).run(cutoff, cutoff);

  if ((result.changes as number) > 0) {
    logger.info({ deleted: result.changes, cutoff }, 'Old messages cleaned');
  }
}

/**
 * Archive a single conversation session to a markdown file in .lionclaw/conversations/.
 * Returns the absolute path of the written file.
 */
export function archiveConversation(sessionId: string): string {
  const session = getSession(sessionId);
  const messages = getSessionMessages(sessionId);

  const dateStr = session
    ? session.createdAt.split('T')[0]
    : new Date().toISOString().split('T')[0];

  const rawTitle = session?.title || sessionId;
  const titleSlug = rawTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 60);

  const frontmatter = [
    '---',
    `date: ${dateStr}`,
    `session_id: ${sessionId}`,
    `message_count: ${messages.length}`,
    `title: "${rawTitle.replace(/"/g, '\\"')}"`,
    '---',
    '',
  ].join('\n');

  const lines: string[] = [
    frontmatter,
    `# ${rawTitle}`,
    '',
  ];

  for (const msg of messages) {
    const time = msg.createdAt.split('T')[1]?.substring(0, 5) || '';
    const label = msg.subagent ? `${msg.role} (${msg.subagent})` : msg.role;
    lines.push(`### [${time}] ${label}`);
    lines.push('');
    lines.push(msg.content.substring(0, 5000));
    lines.push('');
  }

  const archiveDir = path.join(getLionClawPath(), 'conversations');
  fs.mkdirSync(archiveDir, { recursive: true });

  const filename = `${dateStr}-${titleSlug}.md`;
  const filePath = path.join(archiveDir, filename);
  fs.writeFileSync(filePath, lines.join('\n'), 'utf-8');

  logger.info({ sessionId, filename, messageCount: messages.length }, 'Conversation archived');
  return filePath;
}
