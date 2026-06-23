/**
 * chat-push.ts
 *
 * K1 chat-push (SPEC orchestrator-pipeline-control, secao 4.1).
 *
 * Permite que o drive do orquestrador empurre uma mensagem de assistant COMPLETA
 * para o chat ativo, fora de um stream em curso. Diferente do `ask-question.ts`
 * (blocking) e do `executeBackgroundQuery` (sessao separada, silent): aqui a
 * mensagem JA esta pronta (resumo / notificacao tipo "o pipe pausou na fase 3") e
 * so precisa ser persistida + anexada na UI.
 *
 * CRITICO (R2): o renderer tem UM unico `streamingContent`. Reusar `type:'text'`
 * misturaria este push com um stream de chat normal em andamento. Por isso emitimos
 * um chunk DEDICADO `assistant_pushed` carregando a mensagem inteira; o `chat-store`
 * a anexa como mensagem pronta sem tocar `streamingContent` (ver chat-store
 * handleStreamChunk case 'assistant_pushed').
 *
 * Fire-and-forget: nunca lanca; erros sao logados. Nao bloqueia o caller.
 */
import { BrowserWindow } from 'electron';
import type { ChatMessage, MessageMetadata, StreamChunk } from '../../src/types';
import { insertMessage } from './db';
import { createLogger } from './logger';

const logger = createLogger('chat-push');

export interface PushAssistantMessageOptions {
  /**
   * Acessor da janela para emitir o chunk no canal `chat:stream`. Opcional: quando
   * ausente, faz fallback para a unica BrowserWindow do app (single-window). Permite
   * que callers que ja tem `getMainWindow` (ex: coordenador via IpcContext) o passem.
   */
  getWindow?: () => BrowserWindow | null;
  /**
   * Metadata da mensagem. `source:'pipeline-drive'` marca a origem (drive do
   * orquestrador) tanto na persistencia quanto no payload streamado.
   */
  metadata?: MessageMetadata;
}

function resolveWindow(getWindow?: () => BrowserWindow | null): BrowserWindow | null {
  if (getWindow) {
    try {
      return getWindow();
    } catch {
      // cai no fallback
    }
  }
  // Fallback single-window: evita import circular de ./index (getMainWindow).
  const wins = BrowserWindow.getAllWindows();
  return wins.length > 0 ? wins[0] : null;
}

/**
 * Persiste uma mensagem de assistant e a empurra para o chat ativo via chunk
 * dedicado `assistant_pushed`. Fire-and-forget: nunca lanca.
 *
 * @returns o id da mensagem persistida, ou null em caso de falha.
 */
export function pushAssistantMessage(
  sessionId: string,
  content: string,
  opts?: PushAssistantMessageOptions,
): number | null {
  try {
    // metadata padrao: marca a origem como drive do orquestrador.
    const metadata: MessageMetadata = { source: 'pipeline-drive', ...opts?.metadata };

    const messageId = insertMessage(
      sessionId,
      'assistant',
      content,
      undefined,
      JSON.stringify(metadata),
    );

    // createdAt: o insertMessage nao retorna a linha; geramos um ISO consistente
    // com o que a UI exibe (o valor exato do DB e re-hidratado no reload da sessao).
    const message: ChatMessage = {
      id: messageId,
      sessionId,
      role: 'assistant',
      content,
      metadata,
      createdAt: new Date().toISOString(),
    };

    const chunk: StreamChunk = {
      type: 'assistant_pushed',
      sessionId,
      message,
    };

    const win = resolveWindow(opts?.getWindow);
    if (win && !win.isDestroyed()) {
      win.webContents.send('chat:stream', chunk);
    }

    return messageId;
  } catch (err) {
    logger.error({ err, sessionId }, 'pushAssistantMessage failed');
    return null;
  }
}

/**
 * (C-08) Sinal TERMINAL de pausa do drive para o chat lane. Quando o drive cede ao
 * humano (escalate -> awaiting-human), o chat-store precisa LIMPAR `isStreaming`/
 * `streamTurnStartedAt` - senao o spinner/relogio do chat congela em 0:00 parecendo
 * travamento (o turno do drive nao emite 'done' no caminho de escalada, e a
 * interceptacao do C-07 nem chama submitMessage). Emite um chunk DEDICADO
 * `drive_paused` no canal `chat:stream` (transiente; NAO persiste - e estado de UI).
 * O chat-store trata `drive_paused` zerando o relogio. Fire-and-forget: nunca lanca.
 */
export function pushDrivePaused(
  sessionId: string,
  opts?: { getWindow?: () => BrowserWindow | null },
): void {
  try {
    const chunk: StreamChunk = { type: 'drive_paused', sessionId };
    const win = resolveWindow(opts?.getWindow);
    if (win && !win.isDestroyed()) {
      win.webContents.send('chat:stream', chunk);
    }
  } catch (err) {
    logger.error({ err, sessionId }, 'pushDrivePaused failed');
  }
}
