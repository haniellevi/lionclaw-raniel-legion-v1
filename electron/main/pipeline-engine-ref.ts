/**
 * pipeline-engine-ref.ts
 *
 * Acessor singleton da instancia ativa do PipelineEngine (SPEC
 * orchestrator-pipeline-control, S4).
 *
 * Por que existe: o `pipeline-control-mcp.ts` (in-process SDK MCP do
 * orquestrador) e construido LAZY (singleton de modulo, via dynamic import do
 * SDK ESM-only) e NAO recebe o `IpcContext`. Os handlers em `ipc/pipeline.ts`
 * alcancam o engine via `ctx.getPipelineEngine()`; este modulo expoe o MESMO
 * singleton para quem nao tem ctx, reusando o mecanismo de getter.
 *
 * `index.ts` (dono do singleton) chama `registerPipelineEngineRef(() =>
 * pipelineEngine)` logo apos instanciar o engine, no mesmo ponto em que passa o
 * getter para `registerIPCHandlers`. As tools leem via `getPipelineEngineRef()`.
 *
 * ADITIVO: nao toca pipeline-engine/** nem agent-runtime/**. So um ponteiro
 * para a instancia que ja existe.
 */

import type { PipelineEngine } from './pipeline-engine';

let _getEngine: (() => PipelineEngine | null) | null = null;

/**
 * Registra o getter da instancia ativa do PipelineEngine. Chamado uma vez no
 * boot (index.ts), com o MESMO getter passado a registerIPCHandlers.
 */
export function registerPipelineEngineRef(
  getter: () => PipelineEngine | null,
): void {
  _getEngine = getter;
}

/**
 * Retorna a instancia ativa do PipelineEngine, ou null se ainda nao registrada
 * (boot incompleto) ou nao inicializada.
 */
export function getPipelineEngineRef(): PipelineEngine | null {
  return _getEngine ? _getEngine() : null;
}

/**
 * FOR TESTING ONLY. Limpa o getter registrado.
 */
export function _resetPipelineEngineRefForTesting(): void {
  if (process.env['NODE_ENV'] !== 'test' && !process.env['VITEST']) {
    throw new Error(
      '_resetPipelineEngineRefForTesting can only be called in test environment',
    );
  }
  _getEngine = null;
}
