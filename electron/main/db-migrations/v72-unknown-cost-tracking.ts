import type Database from 'better-sqlite3';

/**
 * Migration V72: add unknown_cost_count tracking columns.
 *
 * Motivation (SPEC-005 §6):
 *  - New external providers (Kimi, DeepSeek, Qwen, MiniMax pay-as-you-go, Gemini)
 *    may not have confirmed public pricing, resulting in costStatus: 'unknown'.
 *  - These columns track how many rounds/phases had unknown cost, allowing the
 *    UI to surface "X rounds with unknown cost" alongside the total $X.XX.
 *
 * Columns added (all INTEGER NOT NULL DEFAULT 0, purely additive):
 *  - harness_rounds.unknown_cost_count
 *    Incremented by the executor callsite when a round returns costStatus: 'unknown'.
 *  - harness_projects.planner_unknown_cost_count
 *    Incremented at the callsite that persists plannerCostUsd when the planner
 *    returns costStatus: 'unknown' (planner cost persists directly on the project row).
 *  - pipeline_phase_metrics.unknown_cost_count
 *    Incremented per phase when the executor returns costStatus: 'unknown'.
 *
 * Idempotency:
 *  - ALTER TABLE ADD COLUMN is a no-op if the column already exists in SQLite >= 3.37.
 *    For older SQLite, we catch the "duplicate column name" error and skip silently.
 *
 * Existing rows:
 *  - Receive DEFAULT 0 automatically. No data migration needed.
 */
export function applyMigrationV72(db: Database.Database): void {
  const alters: string[] = [
    'ALTER TABLE harness_rounds ADD COLUMN unknown_cost_count INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE harness_projects ADD COLUMN planner_unknown_cost_count INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE pipeline_phase_metrics ADD COLUMN unknown_cost_count INTEGER NOT NULL DEFAULT 0',
  ];

  for (const sql of alters) {
    try {
      db.exec(sql);
    } catch (err) {
      // SQLite raises "duplicate column name" when the column already exists.
      // This makes the migration safe to apply more than once (idempotent).
      const msg = (err as Error).message ?? '';
      if (!msg.includes('duplicate column name')) {
        throw err;
      }
    }
  }
}

// Re-export for tests.
export const __V72_INTERNAL = {
  alters: [
    'harness_rounds.unknown_cost_count',
    'harness_projects.planner_unknown_cost_count',
    'pipeline_phase_metrics.unknown_cost_count',
  ],
};
