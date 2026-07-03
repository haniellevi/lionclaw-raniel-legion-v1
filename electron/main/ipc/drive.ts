import { ipcMain } from 'electron';
import { createLogger } from '../logger';
import { getDriveState, getActiveChatSession } from '../db';
import { getPipelineDriveCoordinator } from '../pipeline-drive-coordinator';
import type { IpcContext } from './context';
import type { DriveState } from '../../../src/types';

const logger = createLogger('ipc');

/**
 * registerDriveHandlers - IPC do driver do orquestrador (SPEC
 * orchestrator-pipeline-control, S8).
 *
 * Superficie minima para a UI do Pipeline observar e operar o drive:
 *   - drive:get-state(projectId)    -> DriveState | null   (hidratacao do store)
 *   - drive:start(projectId, mode)  -> inicia o drive na sessao de chat ativa
 *   - drive:assumir(projectId)      -> handoff PERMANENTE pro humano (badge some)
 *   - drive:stop(projectId)         -> para o drive (botao STOP)
 *   - drive:resume(projectId)       -> retoma o awaiting-human (recovery do boot)
 *   - drive:set-mode(projectId, m)  -> troca autonomia (semi/full)
 *
 * Todos os handlers de mutacao delegam ao COORDENADOR (S6), que e a unica fonte
 * de verdade do drive (lock global, espelho RAM, persistencia config.drive). Em
 * erro retornam `{ error }` (convencao IPC §9), nunca throw. O coordenador
 * tambem emite `drive:state-changed` (broadcast pro renderer) sempre que o
 * DriveState muda, mantendo o store leve em sincronia sem polling.
 *
 * INVARIANTE: ADITIVO. Nao toca pipeline-engine/** nem agent-runtime/**; o drive
 * vive 100% nos metodos publicos do coordenador.
 */
export function registerDriveHandlers(_ctx: IpcContext): void {
  // drive:get-state — leitura pura. Prefere o espelho RAM do coordenador (que
  // reflete o lock/estado vivo); cai no persistido (config.drive) se o
  // coordenador ainda nao subiu. Em erro retorna null (degradacao silenciosa).
  ipcMain.handle(
    'drive:get-state',
    (_event, projectId: string): DriveState | null => {
      try {
        const coordinator = getPipelineDriveCoordinator();
        if (coordinator) {
          const live = coordinator.getDrive(projectId);
          if (live) return live;
        }
        return getDriveState(projectId);
      } catch (err) {
        logger.error({ err, projectId }, 'drive:get-state failed');
        return null;
      }
    },
  );

  // drive:start(projectId, mode) — inicia o drive. O coordenador adquire o lock
  // global (1 drive por vez) e dispara o 1o turno. Precisa de uma sessao de chat
  // (sessionId) para o feedback K1: reusa o sessionId persistido em
  // config.drive se houver; senao (FX1) cai na sessao de chat ATIVA
  // (getActiveChatSession) - mesma resolucao que o pipeline_drive das tools usa.
  // So erra se NAO houver sessao ativa nenhuma.
  ipcMain.handle(
    'drive:start',
    (
      _event,
      projectId: string,
      mode: 'semi' | 'full',
    ): { ok: true; drive: DriveState } | { error: string } => {
      try {
        const coordinator = getPipelineDriveCoordinator();
        if (!coordinator) {
          return { error: 'coordenador de drive nao inicializado' };
        }
        const persisted = getDriveState(projectId);
        const sessionId = persisted?.sessionId ?? getActiveChatSession()?.id;
        if (!sessionId) {
          return {
            error:
              'nenhuma sessao de chat ativa para dirigir o pipeline. Abra/foque um chat e tente de novo.',
          };
        }
        const result = coordinator.startDrive(projectId, sessionId, mode);
        if (!result.ok) return { error: result.error };
        return { ok: true, drive: result.drive };
      } catch (err) {
        logger.error({ err, projectId, mode }, 'drive:start failed');
        return { error: (err as Error).message };
      }
    },
  );

  // drive:assumir(projectId) — handoff PERMANENTE pro humano (AC-6). driver vira
  // 'human', o drive encerra, o badge some.
  ipcMain.handle(
    'drive:assumir',
    (
      _event,
      projectId: string,
    ): { ok: true; drive: DriveState } | { error: string } => {
      try {
        const coordinator = getPipelineDriveCoordinator();
        if (!coordinator) {
          return { error: 'coordenador de drive nao inicializado' };
        }
        const result = coordinator.assumirDrive(projectId);
        if (!result.ok) return { error: result.error };
        return { ok: true, drive: result.drive };
      } catch (err) {
        logger.error({ err, projectId }, 'drive:assumir failed');
        return { error: (err as Error).message };
      }
    },
  );

  // drive:stop(projectId) — para o drive (botao STOP / anti-runaway manual). O
  // driver continua sendo o orquestrador, mas em status 'stopped'; libera o lock.
  ipcMain.handle(
    'drive:stop',
    (_event, projectId: string): { ok: true } | { error: string } => {
      try {
        const coordinator = getPipelineDriveCoordinator();
        if (!coordinator) {
          return { error: 'coordenador de drive nao inicializado' };
        }
        coordinator.stopDrive(projectId, 'ui-stop');
        return { ok: true };
      } catch (err) {
        logger.error({ err, projectId }, 'drive:stop failed');
        return { error: (err as Error).message };
      }
    },
  );

  // drive:resume(projectId) — retoma o drive parado em awaiting-human (recovery
  // do boot, AC-20; ou apos o humano concluir uma fase requiresHuman). Re-arma o
  // lock e re-avalia o estado atual do pipe.
  ipcMain.handle(
    'drive:resume',
    (
      _event,
      projectId: string,
    ): { ok: true; drive: DriveState } | { error: string } => {
      try {
        const coordinator = getPipelineDriveCoordinator();
        if (!coordinator) {
          return { error: 'coordenador de drive nao inicializado' };
        }
        // Retomar via botao = acao humana presente: reseta os tetos anti-runaway.
        const result = coordinator.resumeDrive(projectId, { fromHuman: true });
        if (!result.ok) return { error: result.error };
        return { ok: true, drive: result.drive };
      } catch (err) {
        logger.error({ err, projectId }, 'drive:resume failed');
        return { error: (err as Error).message };
      }
    },
  );

  // drive:set-mode(projectId, mode) — troca a autonomia (semi/full) de um drive
  // existente. O humano pode ver/ajustar o modo mesmo que o orquestrador tenha
  // iniciado o drive via tools (AC-5).
  ipcMain.handle(
    'drive:set-mode',
    (
      _event,
      projectId: string,
      mode: 'semi' | 'full',
    ): { ok: true; drive: DriveState } | { error: string } => {
      try {
        const coordinator = getPipelineDriveCoordinator();
        if (!coordinator) {
          return { error: 'coordenador de drive nao inicializado' };
        }
        const result = coordinator.setMode(projectId, mode);
        if (!result.ok) return { error: result.error };
        return { ok: true, drive: result.drive };
      } catch (err) {
        logger.error({ err, projectId, mode }, 'drive:set-mode failed');
        return { error: (err as Error).message };
      }
    },
  );
}
