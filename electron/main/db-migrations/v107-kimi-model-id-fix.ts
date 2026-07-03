import type Database from 'better-sqlite3';

/**
 * Migration V107 (SPEC-011 §4, §5 / sprint S8): fix the Kimi subscription model
 * id sent to the CLI from the SHORT 'kimi-for-coding' to the NAMESPACED
 * 'kimi-code/kimi-for-coding'.
 *
 * WHY (correctness, not cosmetic): the Kimi Code CLI 0.15.0 REJECTS the short
 * id with "Model not configured in config.toml"; the valid id is the namespaced
 * one (config.toml `[models."kimi-code/kimi-for-coding"]`, default_model). A
 * stale persisted short id would make a fresh ACP `session/new` REJECT the
 * model and FAIL the run, so existing DBs must be migrated, not only fresh
 * installs (R10: the `.ts` catalog edits cover fresh installs).
 *
 * Scope (targeted UPDATEs, preserve every other customization):
 *  - `agents` rows whose `model` is exactly the short id. No seed agent ships
 *    that id (grep-confirmed), so this is a DEFENSIVE UPDATE for any user-set
 *    or legacy row.
 *  - `settings` rows that persist the orchestrator-selected / default model id
 *    sent to the CLI. AC-S8.2b resolution: TWO keys can hold it:
 *      * 'orchestrator_model'  (written by ipc/settings.ts, read by
 *        orchestrator-selection.readOrchestratorSettings as the primary model);
 *      * 'default_model'       (the legacy-default fallback model read by the
 *        same resolver; already migrated by V60 for the opus/sonnet aliases).
 *    The cost-estimate basis id 'kimi-k2.7-code' and pricing keys are NOT touched.
 *
 * Idempotencia: every UPDATE filters by `... = 'kimi-for-coding'`. After the
 * first run no row holds the short id, so re-running is a no-op.
 *
 * Plain UPDATEs (no table rebuild) -> no FK pragma juggling (mirror V60, not
 * the V106 table-rebuild pattern).
 */

const SHORT_ID = 'kimi-for-coding';
const NAMESPACED_ID = 'kimi-code/kimi-for-coding';

// Settings keys that can persist the orchestrator/default model id sent to the
// CLI (AC-S8.2b). Kept as a const so the test can assert the exact set.
const SETTINGS_MODEL_KEYS: ReadonlyArray<string> = ['orchestrator_model', 'default_model'];

export function applyMigrationV107(db: Database.Database): void {
  const updateAgent = db.prepare(
    `UPDATE agents SET model = ?, updated_at = datetime('now') WHERE model = ?`,
  );

  const updateSetting = db.prepare(
    `UPDATE settings SET value = ? WHERE key = ? AND value = ?`,
  );

  const run = db.transaction(() => {
    updateAgent.run(NAMESPACED_ID, SHORT_ID);
    for (const key of SETTINGS_MODEL_KEYS) {
      updateSetting.run(NAMESPACED_ID, key, SHORT_ID);
    }
  });

  run();
}

// Re-export raw constants for tests.
export const __V107_INTERNAL = {
  SHORT_ID,
  NAMESPACED_ID,
  SETTINGS_MODEL_KEYS,
};
