import type Database from 'better-sqlite3';

/**
 * Migration V70: seed defaults for the four Lion-SDK Vertex Gemini settings.
 *
 * Motivation (SPEC-003 §7.1, Sprint 1 / S1.3):
 *  - Adds the four `orchestrator_vertex_*` rows that the Vertex Gemini provider
 *    (lion-sdk / vertex-ai) reads at runtime: api-key vault ref and auth mode.
 *    The new provider is additive (R2): existing
 *    settings rows are untouched.
 *  - `INSERT OR IGNORE` preserves any pre-existing customizations from earlier
 *    spike builds. The migration NEVER overwrites values that are already there.
 *
 * Defaults (SPEC §7.1 lines 324-331):
 *  - orchestrator_vertex_api_key_ref  = ''            (set by `provider:connect`)
 *  - orchestrator_vertex_location     = ''            (legacy; unused in API-key mode)
 *  - orchestrator_vertex_project_id   = ''            (legacy; unused in API-key mode)
 *  - orchestrator_vertex_auth_mode    = 'api-key'     (only mode supported now)
 *
 * Idempotency:
 *  - `INSERT OR IGNORE INTO settings (key, value)` is a no-op when the key
 *    already exists (PRIMARY KEY on `key`). Reapplication is safe.
 *  - `value` is NOT NULL in `settings`. Empty strings are valid (NOT NULL only
 *    blocks NULL, not the empty string).
 *
 * Scope:
 *  - Settings-table only. No schema changes to pipeline / harness / enrich /
 *    agents tables (SPEC-003 R1).
 */

const VERTEX_ORCHESTRATOR_DEFAULTS: ReadonlyArray<readonly [string, string]> = [
  ['orchestrator_vertex_api_key_ref', ''],
  ['orchestrator_vertex_location', ''],
  ['orchestrator_vertex_project_id', ''],
  ['orchestrator_vertex_auth_mode', 'api-key'],
];

export function applyMigrationV70(db: Database.Database): void {
  const stmt = db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`);
  const insertAll = db.transaction((rows: ReadonlyArray<readonly [string, string]>) => {
    for (const [key, value] of rows) {
      stmt.run(key, value);
    }
  });
  insertAll(VERTEX_ORCHESTRATOR_DEFAULTS);
}

// Re-export for tests (mirrors the V63 / V69 convention).
export const __V70_INTERNAL = {
  VERTEX_ORCHESTRATOR_DEFAULTS,
};
