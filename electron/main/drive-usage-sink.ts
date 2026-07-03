/**
 * drive-usage-sink.ts
 *
 * Sink in-process MINIMO para o budget anti-runaway agregado do drive
 * (SPEC orchestrator-pipeline-control AC-12 / FX2-b).
 *
 * Problema: o budget de tokens do coordenador (`tokensSpent`) so somava os
 * tokens das fases LOOP (via `pipeline:sprint-complete`). Os turnos
 * CONVERSACIONAIS do drive (`runOrchestratorTurn` -> turno do orquestrador no
 * desktop lane) nao entravam na conta, entao um drive podia gastar muito em
 * conversa sem nunca estourar o budget.
 *
 * Solucao (best-effort, ADITIVA, sem tocar agent-runtime/pipeline-engine):
 * o orquestrador, ao finalizar um turno semeado pelo drive
 * (`origin==='system-event'`), publica aqui o delta de tokens daquele turno
 * (input+output). O coordenador assina por sessionId e soma em `tokensSpent`.
 *
 * Escopo (best-effort declarado): o report e emitido no caminho canonico do
 * CLAUDE SDK (runtime primario do chat). Drives em codex/lion/compat ainda sao
 * limitados pelo TETO GLOBAL DE TURNOS por drive (MAX_TURNS_PER_DRIVE), que nao
 * depende de tokens. Cobrir os outros runtimes aqui e trivial (mesma chamada no
 * ponto de usage-finalize de cada executor) e fica para quando necessario.
 *
 * Isolamento de erro: cada listener roda em try/catch; um listener com defeito
 * nao derruba o report nem o turno do orquestrador.
 */

import { createLogger } from './logger';

const logger = createLogger('drive-usage-sink');

/** Delta de tokens de UM turno de drive (input+output) de uma sessao. */
export interface DriveTurnUsage {
  sessionId: string;
  /** input+output tokens do turno (best-effort). */
  tokens: number;
}

type Listener = (usage: DriveTurnUsage) => void;

const listeners = new Set<Listener>();

/**
 * (W2.3) Sinal de FIM DE TURNO de drive, runtime-agnostico. Diferente de
 * `reportDriveTurnUsage` (que carrega tokens e so e emitido pelo executor Claude
 * SDK), este carrega apenas CONCLUSAO: o orquestrador o emite no chokepoint do
 * processQueue (try/finally em volta do executeQuery) para TODO turno
 * `origin:'system-event'`, independente de runtime, sucesso, erro ou descarte
 * pelo guard F7. O coordenador usa o `driveTurnId` para so liberar o gate
 * one-in-flight quando bate com o turno em voo CORRENTE (evita que o complete de
 * um turno defasado libere o gate de um turno mais novo).
 */
export interface DriveTurnComplete {
  projectId: string;
  /** Identidade do turno em voo (gerada pelo coordinator no enqueue). */
  driveTurnId?: string;
}

type CompleteListener = (complete: DriveTurnComplete) => void;

const completeListeners = new Set<CompleteListener>();

/**
 * Assina o report de tokens de turno de drive. Retorna cleanup. O coordenador
 * filtra por sessionId do drive ativo.
 */
export function onDriveTurnUsage(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Publica o delta de tokens de um turno de drive. Chamado pelo orquestrador SO
 * para turnos `origin==='system-event'` (turnos semeados pelo coordenador), no
 * ponto de usage-finalize. No-op se ninguem assinou.
 */
export function reportDriveTurnUsage(sessionId: string, tokens: number): void {
  if (!sessionId || tokens <= 0 || listeners.size === 0) return;
  const usage: DriveTurnUsage = { sessionId, tokens };
  for (const listener of Array.from(listeners)) {
    try {
      listener(usage);
    } catch (err) {
      logger.warn(
        { sessionId, error: (err as Error).message },
        'drive-usage listener falhou (turno nao afetado)',
      );
    }
  }
}

/**
 * (W2.3) Assina o sinal de fim de turno de drive. Retorna cleanup. O coordenador
 * registra UM handler aqui no setup (junto da assinatura de `onDriveTurnUsage`).
 */
export function onDriveTurnComplete(listener: CompleteListener): () => void {
  completeListeners.add(listener);
  return () => {
    completeListeners.delete(listener);
  };
}

/**
 * (W2.3) Publica a CONCLUSAO de um turno de drive. Chamado pelo orquestrador no
 * finally do processQueue (e no branch de descarte do guard F7) para TODO turno
 * `origin:'system-event'`, runtime-agnostico. Carrega o `driveTurnId` para que o
 * coordenador valide contra o turno em voo corrente. No-op se ninguem assinou.
 */
export function reportDriveTurnComplete(projectId: string, driveTurnId?: string): void {
  if (!projectId || completeListeners.size === 0) return;
  const complete: DriveTurnComplete = { projectId, driveTurnId };
  for (const listener of Array.from(completeListeners)) {
    try {
      listener(complete);
    } catch (err) {
      logger.warn(
        { projectId, driveTurnId, error: (err as Error).message },
        'drive-turn-complete listener falhou (turno nao afetado)',
      );
    }
  }
}

/** FOR TESTING ONLY. Limpa as assinaturas. */
export function _resetDriveUsageSinkForTesting(): void {
  if (process.env['NODE_ENV'] !== 'test' && !process.env['VITEST']) {
    throw new Error('_resetDriveUsageSinkForTesting can only be called in test environment');
  }
  listeners.clear();
  completeListeners.clear();
}
