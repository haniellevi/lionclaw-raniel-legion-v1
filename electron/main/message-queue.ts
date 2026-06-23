import { createLogger } from './logger';

const logger = createLogger('message-queue');

export interface QueuedMessage {
  message: string;
  options: {
    sessionId?: string;
    agentId?: string;
    displayMessage?: string;
    /** K1/R3 (pipe-control): origem do turno enfileirado. `'system-event'` = drive do
     *  orquestrador; o prompt NAO vira bolha de user (honrado nos 4 executores). */
    origin?: 'user' | 'system-event';
    /** Atalho equivalente a `origin:'system-event'` no ponto de persistencia. */
    skipUserMessagePersistence?: boolean;
    /** (F7 - SPEC estrada-fixes) Identidade estruturada do turno de DRIVE.
     *  Este tipo inline e um subset DUPLICADO do QueryOptions do orchestrator:
     *  mudar um sem o outro nao compila o acesso no guard do dequeue. */
    driveProjectId?: string;
    /** (F7) Fase do pipeline no momento do enqueue (mesmo valor do header). */
    drivePhase?: number;
    /** (W2.3) Identidade unica do turno de drive em voo (contador incremental do
     *  projeto). Usada pelo sinal universal de fim de turno para limpar o gate
     *  one-in-flight somente quando bate com o turno corrente. */
    driveTurnId?: string;
    attachments?: Array<{
      id: string;
      type: string;
      filename: string;
      mimeType: string;
      data: string;
      size: number;
    }>;
  };
  enqueuedAt: number;
}

class MessageQueue {
  private queue: QueuedMessage[] = [];
  private _processing = false;
  private _processingStartedAt: number | null = null;

  get isProcessing(): boolean {
    return this._processing;
  }

  set isProcessing(value: boolean) {
    if (value === this._processing) return;
    this._processing = value;
    this._processingStartedAt = value ? Date.now() : null;
  }

  get processingStartedAt(): number | null {
    return this._processingStartedAt;
  }

  get processingDurationMs(): number {
    return this._processingStartedAt ? Date.now() - this._processingStartedAt : 0;
  }

  enqueue(item: QueuedMessage): void {
    this.queue.push(item);
    logger.info(
      { queueLength: this.queue.length, message: item.message.substring(0, 80) },
      'Message enqueued',
    );
  }

  dequeue(): QueuedMessage | undefined {
    return this.queue.shift();
  }

  peek(): QueuedMessage | undefined {
    return this.queue[0];
  }

  get length(): number {
    return this.queue.length;
  }

  clear(): void {
    const cleared = this.queue.length;
    this.queue = [];
    if (cleared > 0) {
      logger.info({ cleared }, 'Queue cleared');
    }
  }
}

export const messageQueue = new MessageQueue();
