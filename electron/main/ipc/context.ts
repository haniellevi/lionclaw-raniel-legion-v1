import type { BrowserWindow } from 'electron';
import type { HarnessEngine } from '../harness-engine';
import type { PipelineEngine } from '../pipeline-engine';

/**
 * IpcContext - superficie minima de dependencias injetadas em runtime que os
 * arquivos de dominio (ipc/<dominio>.ts) fecham sobre. Espelha
 * PipelineEngineContext (pipeline-engine/handlers/context.ts): interface unica,
 * subset por modulo, delegates ligados (nao globais).
 *
 * INVARIANTE: os 3 getters sao EXATAMENTE os parametros de registerIPCHandlers
 * (ipc-handlers.ts:708-711). Nenhum modulo recebe mais nada injetado.
 */
export interface IpcContext {
  getMainWindow: () => BrowserWindow | null;
  getHarnessEngine: () => HarnessEngine | null;
  getPipelineEngine: () => PipelineEngine | null;
}
