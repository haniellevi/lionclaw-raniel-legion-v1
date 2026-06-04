import type Database from 'better-sqlite3';

/**
 * Migration V71: seed default for the MiniMax Token Plan API key vault reference.
 *
 * Motivation (SPEC-004 §5.11, §5.12):
 *  - Adds the `orchestrator_minimax_api_key_ref` row that the second
 *    claude-compat-sdk preset (MiniMax Token Plan) reads at runtime.
 *  - Additive change (R2): existing settings rows are untouched and the Z.ai
 *    preset continues to work unchanged.
 *  - `INSERT OR IGNORE` preserves any pre-existing customizations.
 *
 * Defaults:
 *  - orchestrator_minimax_api_key_ref = ''  (set by `provider:connect`)
 *
 * Idempotency:
 *  - `INSERT OR IGNORE INTO settings (key, value)` is a no-op when the key
 *    already exists (PRIMARY KEY on `key`). Reapplication is safe.
 *  - `value` is NOT NULL in `settings`. Empty strings are valid.
 *
 * Scope:
 *  - Settings-table only. No schema changes.
 */

const MINIMAX_TOKEN_PLAN_DEFAULTS: ReadonlyArray<readonly [string, string]> = [
  ['orchestrator_minimax_api_key_ref', ''],
];

export function applyMigrationV71(db: Database.Database): void {
  const stmt = db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`);
  const insertAll = db.transaction((rows: ReadonlyArray<readonly [string, string]>) => {
    for (const [key, value] of rows) {
      stmt.run(key, value);
    }
  });
  insertAll(MINIMAX_TOKEN_PLAN_DEFAULTS);
}

// Re-export for tests (mirrors the V69 / V70 convention).
export const __V71_INTERNAL = {
  MINIMAX_TOKEN_PLAN_DEFAULTS,
};
