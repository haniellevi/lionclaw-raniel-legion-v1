import type Database from 'better-sqlite3';

/**
 * Migration V81: coluna `project_id` em `activity_log` (drive-ux I2).
 *
 * O bloco `kind:'pipeline'` do painel de Atividade (PipelinePhaseRow) precisa
 * do projectId do pipeline dirigido para o clique navegar (setActiveProject +
 * setPage('pipeline')). O coordinator (pipeline-drive-coordinator.ts) ja emite
 * o campo no LiveActivityEvent; esta coluna persiste o valor para que blocos
 * REHIDRATADOS (activity:get-blocks -> getActivityBlocks -> mapActivityRow)
 * tambem sejam clicaveis.
 *
 * Aditivo: TEXT nullable, sem default. Activities antigas (pre-V81) ficam com
 * project_id NULL e o renderer degrada para bloco sem clique (best-effort).
 *
 * Idempotencia:
 *  - ALTER TABLE ADD COLUMN falha com "duplicate column name" se a coluna ja
 *    existe; o catch engole SO esse erro (re-rodar e no-op). Mesmo padrao da V72.
 */
export function applyMigrationV81(db: Database.Database): void {
  try {
    db.exec('ALTER TABLE activity_log ADD COLUMN project_id TEXT');
  } catch (err) {
    // SQLite levanta "duplicate column name" quando a coluna ja existe.
    // Engolir so esse erro torna a migration segura de re-aplicar.
    const msg = (err as Error).message ?? '';
    if (!msg.includes('duplicate column name')) {
      throw err;
    }
  }
}

// Re-export para testes.
export const __V81_INTERNAL = {
  TABLE_NAME: 'activity_log',
  COLUMN_NAME: 'project_id',
};
