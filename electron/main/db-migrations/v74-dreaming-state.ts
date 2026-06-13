import type Database from 'better-sqlite3';

/**
 * Migration V74: create dreaming_state table + seed 3 turn-based dreaming settings.
 *
 * dreaming_state is a single-row table (id CHECK = 1) that tracks:
 *   - last_gate_run_at  : last time the compaction gate ran (ms epoch)
 *   - last_turn_run_at  : last time the turn-based dreaming ran (ms epoch)
 *   - turn_count        : current count of completed user-assistant turns
 *   - total_turn_runs   : cumulative successful (or fail-safe) turn dreaming runs
 *   - total_turn_failsafes : cumulative fail-safe activations
 *
 * Settings added:
 *   dreaming_turn_based_enabled  : 'false'  (opt-in, default OFF)
 *   dreaming_turn_based_interval : '20'     (every 20 turns)
 *   dreaming_turn_based_model    : ''       (empty = inherit compaction selection)
 */
export function applyMigrationV74(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dreaming_state (
      id                    INTEGER PRIMARY KEY CHECK (id = 1),
      last_gate_run_at      INTEGER,
      last_turn_run_at      INTEGER,
      turn_count            INTEGER NOT NULL DEFAULT 0,
      total_turn_runs       INTEGER NOT NULL DEFAULT 0,
      total_turn_failsafes  INTEGER NOT NULL DEFAULT 0
    );

    INSERT OR IGNORE INTO dreaming_state (id, turn_count, total_turn_runs, total_turn_failsafes)
      VALUES (1, 0, 0, 0);
  `);

  const stmt = db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`);
  const insertAll = db.transaction(() => {
    stmt.run('dreaming_turn_based_enabled', 'false');
    stmt.run('dreaming_turn_based_interval', '20');
    stmt.run('dreaming_turn_based_model', '');
  });
  insertAll();
}

export const __V74_INTERNAL = {
  TABLE_NAME: 'dreaming_state',
  SETTINGS: ['dreaming_turn_based_enabled', 'dreaming_turn_based_interval', 'dreaming_turn_based_model'],
};
