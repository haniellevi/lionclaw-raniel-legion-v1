import type Database from 'better-sqlite3';

/**
 * Migration V67: seed defaults das 3 chaves de compactacao do Lion-SDK.
 *
 * SPEC-002 §5.9 line 213.
 *
 * As chaves sao opcionais: vazio = usar o mesmo modelo do chat.
 * `INSERT OR IGNORE` preserva customizacoes existentes.
 */
const COMPACTION_DEFAULTS: ReadonlyArray<readonly [string, string]> = [
  ['orchestrator_compaction_runtime', ''],
  ['orchestrator_compaction_provider', ''],
  ['orchestrator_compaction_model', ''],
];

export function applyMigrationV67(db: Database.Database): void {
  const stmt = db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`);
  const insertAll = db.transaction((rows: ReadonlyArray<readonly [string, string]>) => {
    for (const [key, value] of rows) {
      stmt.run(key, value);
    }
  });
  insertAll(COMPACTION_DEFAULTS);
}

export const __V67_INTERNAL = {
  COMPACTION_DEFAULTS,
};
