import type Database from 'better-sqlite3';

/**
 * Migration V65: remove dead 'theme' key from settings table.
 *
 * The app is dark-only (hardcoded zinc-900). The theme setting was
 * defined and persisted but never applied. Idempotent: DELETE WHERE
 * is a no-op if the row does not exist.
 */
export function applyMigrationV65(db: Database.Database): void {
  db.prepare("DELETE FROM settings WHERE key = 'theme'").run();
}
