import { ipcMain } from 'electron';
import { createLogger } from '../logger';
import { getActivityBlocks } from '../db';
import type { IpcContext } from './context';
import type { ActivityTurnBlock } from '../../../src/types';

const logger = createLogger('ipc');

/**
 * registerActivityHandlers - Activity Log v2 (SPEC K2, secao 5.7).
 *
 * `activity:get-blocks(sessionId)` -> ActivityTurnBlock[]: hidratacao do painel
 * no load/switch de sessao. Le do `activity_log` agrupando por turn_index e monta
 * a arvore por parent_id. Todo o SQL fica em db.ts (`getActivityBlocks`); o handler
 * so chama (convencao CLAUDE.md §13). Em erro retorna `[]` (degradacao silenciosa:
 * o painel apenas nao hidrata, nunca quebra a UI).
 */
export function registerActivityHandlers(_ctx: IpcContext): void {
  ipcMain.handle(
    'activity:get-blocks',
    (_event, sessionId: string): ActivityTurnBlock[] => {
      try {
        return getActivityBlocks(sessionId);
      } catch (err) {
        logger.error({ err, sessionId }, 'activity:get-blocks failed');
        return [];
      }
    },
  );
}
