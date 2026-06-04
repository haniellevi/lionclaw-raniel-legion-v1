/**
 * SPEC-002 §5.5 line 138-170.
 * Motor de compactacao Lion-SDK.
 *
 * Escopo restrito ao Lion-SDK. Codex SDK tem compactacao interna do Codex CLI;
 * Claude SDK e Claude-compat usam compactacao nativa do claude-agent-sdk.
 * NAO TOCAR esses paths.
 *
 * TODO: fallback futuro: LLM externa configurada como ultimo recurso quando
 * provider primario falha na compactacao. NAO implementar agora. (SPEC-002 §5.2)
 */

import { getSessionMessages } from '../../db';
import type { LionAdapter, LionChatMessage } from '../adapters/types';
import { COMPACTION_PROMPT_V1 } from './prompt';
import { estimateTokens, getMaxContext } from './token-estimate';
import { getCachedSummary, saveCachedSummary } from './db';

/** Numero de mensagens recentes mantidas verbatim apos compactacao. */
const KEEP_RECENT_TURNS = 12;

/** Threshold default: 70% do context window dispara compactacao. */
const THRESHOLD_RATIO = 0.70;

function hasUsableHistoryContent(message: { role: string; content: string }): boolean {
  return message.role !== 'assistant' || message.content.trim().length > 0;
}

export interface CompactIfNeededOptions {
  sessionId: string;
  /** Mensagem nova do usuario (ainda nao persistida). */
  newUserMsg: string;
  /** System prompt completo (para estimativa de tokens). */
  systemPrompt: string;
  /** Adapter primario do chat. */
  primaryAdapter: LionAdapter;
  /** Modelo primario do chat. */
  primaryModel: string;
  /** Provider string do chat (ex: 'ollama', 'lmstudio', 'openai-compatible'). */
  primaryProvider: string;
  /** Context window em tokens detectado/configurado pela UI. Vazio usa fallback por modelo. */
  maxContextTokens?: number;
  /** Percentual 0-1 em que a compactacao deve disparar. Default 0.70. */
  thresholdRatio?: number;
  /** Adapter opcional de compactacao (usa primaryAdapter se ausente). */
  compactionAdapter?: LionAdapter;
  /** Modelo opcional de compactacao (usa primaryModel se ausente). */
  compactionModel?: string;
  /** Callback para emitir StreamChunk para o renderer (ex: 'compacting'). */
  emitChunk: (chunk: { type: 'compacting'; isCompacting: boolean }) => void;
}

export interface CompactResult {
  /** Array de mensagens pronto para ser usado como initialMessages (sem o system). */
  messages: LionChatMessage[];
  /** true se compactacao foi executada neste turno. */
  compacted: boolean;
}

/**
 * Chama o adapter para compactar `older` em um summary textual.
 * Falha propaga diretamente (R0 - sem fallback de truncamento).
 */
async function compactViaProvider(
  older: LionChatMessage[],
  adapter: LionAdapter,
  model: string,
): Promise<{ text: string; inputTokens: number; outputTokens: number }> {
  const serialized = older
    .map((m) => `[${m.role.toUpperCase()}]: ${m.content}`)
    .join('\n\n');

  const messages: LionChatMessage[] = [
    { role: 'user', content: `${COMPACTION_PROMPT_V1}\n\n${serialized}` },
  ];

  let text = '';
  let inputTokens = 0;
  let outputTokens = 0;

  for await (const ev of adapter.streamCompletion({ model, messages })) {
    if (ev.type === 'text') {
      text += ev.delta;
    } else if (ev.type === 'usage') {
      inputTokens = ev.usage.inputTokens;
      outputTokens = ev.usage.outputTokens;
    } else if (ev.type === 'error') {
      throw new Error(`compactViaProvider: adapter error: ${ev.error}`);
    }
  }

  if (!text.trim()) {
    throw new Error('compactViaProvider: resposta vazia do adapter.');
  }

  return { text, inputTokens, outputTokens };
}

/**
 * Decide se precisa compactar o historico da sessao antes de enviar ao modelo.
 * Retorna o array de mensagens (history + newUser) pronto para montar initialMessages.
 *
 * SPEC-002 §5.5 pseudo-codigo:
 *   if history.length <= KEEP_RECENT_TURNS OR totalTokens < threshold:
 *     return [system, ...history, newUserMsg]
 *   recent = history.slice(-KEEP_RECENT_TURNS)
 *   older  = history.slice(0, -KEEP_RECENT_TURNS)
 *   cached = getCachedSummary(sessionId, older[last].id)
 *   if cached: summary = cached.summary_text
 *   else: emit compacting; summary = await compactViaProvider(...)
 *         saveCachedSummary(...)
 *   summaryBlock = { role: 'system', content: '[Resumo...]: ' + summary }
 *   return [system, summaryBlock, ...recent, newUserMsg]
 *
 * Nota: esta funcao retorna APENAS history + newUser (sem o system prompt).
 * O caller monta initialMessages = [system, ...result.messages].
 */
export async function compactIfNeeded(
  opts: CompactIfNeededOptions,
): Promise<CompactResult> {
  const dbMessages = getSessionMessages(opts.sessionId);

  // Filtra apenas user/assistant (exclui system persistido, se houver).
  const history = dbMessages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    // Exclui a ultima mensagem user que acabou de ser inserida (priorTurnsAsMessages(excludeLastUser=true)).
    .slice(0, -1)
    // Alguns providers OpenAI-compatible recusam assistant vazio no historico.
    .filter(hasUsableHistoryContent);

  const systemTokens = estimateTokens(opts.systemPrompt);
  const historyTokens = history.reduce((s, m) => s + estimateTokens(m.content), 0);
  const newMsgTokens = estimateTokens(opts.newUserMsg);
  const totalTokens = systemTokens + historyTokens + newMsgTokens;

  const configuredMaxContext = Number.isFinite(opts.maxContextTokens)
    ? Math.floor(opts.maxContextTokens ?? 0)
    : 0;
  const maxContext =
    configuredMaxContext > 0
      ? configuredMaxContext
      : getMaxContext(opts.primaryProvider, opts.primaryModel);
  const configuredThresholdRatio = Number.isFinite(opts.thresholdRatio)
    ? opts.thresholdRatio ?? THRESHOLD_RATIO
    : THRESHOLD_RATIO;
  const thresholdRatio = Math.min(0.95, Math.max(0.50, configuredThresholdRatio));
  const threshold = thresholdRatio * maxContext;

  const newUserMessage: LionChatMessage = { role: 'user', content: opts.newUserMsg };

  // Abaixo do threshold ou historico curto: nao compacta.
  if (history.length <= KEEP_RECENT_TURNS || totalTokens < threshold) {
    return {
      messages: [
        ...history.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
        newUserMessage,
      ],
      compacted: false,
    };
  }

  // Partir o historico em older + recent.
  const recentDbMessages = history.slice(-KEEP_RECENT_TURNS);
  const olderDbMessages = history.slice(0, -KEEP_RECENT_TURNS);

  const recent: LionChatMessage[] = recentDbMessages.map((m) => ({
    role: m.role as 'user' | 'assistant',
    content: m.content,
  }));
  const older: LionChatMessage[] = olderDbMessages.map((m) => ({
    role: m.role as 'user' | 'assistant',
    content: m.content,
  }));

  const lastOlderId = olderDbMessages[olderDbMessages.length - 1].id;

  // Verificar cache.
  const cached = getCachedSummary(opts.sessionId, lastOlderId);

  let summaryText: string;
  if (cached) {
    summaryText = cached.summary_text;
  } else {
    // Emite 'compacting: true' ANTES do await (SPEC-002 §5.5 linha 158).
    opts.emitChunk({ type: 'compacting', isCompacting: true });

    const effectiveAdapter = opts.compactionAdapter ?? opts.primaryAdapter;
    const effectiveModel = opts.compactionModel ?? opts.primaryModel;
    const effectiveProvider = opts.compactionAdapter
      ? (opts.compactionAdapter.name as string)
      : opts.primaryProvider;

    let result: { text: string; inputTokens: number; outputTokens: number };
    try {
      result = await compactViaProvider(older, effectiveAdapter, effectiveModel);
    } catch (e) {
      // Emite 'compacting: false' antes de relancar para desbloquear a UI.
      opts.emitChunk({ type: 'compacting', isCompacting: false });
      throw e;
    }
    summaryText = result.text;

    saveCachedSummary(
      opts.sessionId,
      lastOlderId,
      summaryText,
      effectiveModel,
      effectiveProvider,
      { inputTokens: result.inputTokens, outputTokens: result.outputTokens },
    );

    // Emite 'compacting: false' apos sucesso para desbloquear a UI.
    opts.emitChunk({ type: 'compacting', isCompacting: false });
  }

  const summaryBlock: LionChatMessage = {
    role: 'system',
    content: '[Resumo das mensagens anteriores]: ' + summaryText,
  };

  return {
    messages: [summaryBlock, ...recent, newUserMessage],
    compacted: true,
  };
}
