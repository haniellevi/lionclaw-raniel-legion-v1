import type Database from 'better-sqlite3';

/**
 * Migration V82: tabelas do repo mode com CodeGraph no chat
 * (SPEC spec-chat-repo-codegraph.md, secao 7).
 *
 * 4 tabelas novas:
 *  - local_repositories        -> repositorios locais registrados (canonical root,
 *                                 provider, status do graph, stats, supressao global)
 *  - repo_graph_runs           -> historico de builds/updates do graph. `session_id`
 *                                 e NULLABLE (rev5): build pode ser disparado pela UI
 *                                 FORA de turno; quando vem de turno, permite
 *                                 rehidratacao da badge pos-build. FK com
 *                                 ON DELETE SET NULL (o run sobrevive a sessao).
 *  - session_active_repository -> attach de repo por sessao de chat (1:1 por sessao,
 *                                 FK ON DELETE CASCADE: clear/delete da sessao remove
 *                                 o attach junto, secao 14)
 *  - repo_graph_turn_usage     -> metricas de uso do graph POR TURNO (Z3: registra
 *                                 APENAS usos dentro de turno; progresso de build
 *                                 NUNCA entra aqui — persiste em repo_graph_runs)
 *
 * Precedentes: FK para sessions(id) e turn_index seguem a activity_log (V79, F8).
 *
 * Idempotencia: CREATE TABLE IF NOT EXISTS + CREATE INDEX IF NOT EXISTS — re-rodar
 * e no-op (mesmo padrao da V79).
 */
export function applyMigrationV82(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_repositories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      root_path TEXT NOT NULL UNIQUE,
      canonical_root_path TEXT NOT NULL UNIQUE,
      git_root TEXT,
      provider TEXT NOT NULL DEFAULT 'codegraph',
      graph_path TEXT,
      status TEXT NOT NULL DEFAULT 'absent'
        CHECK (status IN ('absent','building','ready','stale','error')),
      indexed_commit TEXT,
      indexed_worktree_hash TEXT,
      last_indexed_at TEXT,
      stats_json TEXT,
      graph_prompt_suppressed_global INTEGER NOT NULL DEFAULT 0,
      settings_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS repo_graph_runs (
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL REFERENCES local_repositories(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      provider TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('build','update')),
      status TEXT NOT NULL CHECK (status IN ('running','done','error','cancelled')),
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT,
      duration_ms INTEGER DEFAULT 0,
      output TEXT,
      error TEXT,
      stats_json TEXT
    );

    CREATE TABLE IF NOT EXISTS session_active_repository (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      repository_id TEXT NOT NULL REFERENCES local_repositories(id) ON DELETE CASCADE,
      graph_prompt_suppressed INTEGER NOT NULL DEFAULT 0,
      attached_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS repo_graph_turn_usage (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_index INTEGER NOT NULL,
      repository_id TEXT NOT NULL REFERENCES local_repositories(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      runtime TEXT,
      tool_name TEXT,
      used INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      result_count INTEGER DEFAULT 0,
      bytes_returned INTEGER DEFAULT 0,
      duration_ms INTEGER DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_rgtu_session_turn ON repo_graph_turn_usage(session_id, turn_index);
  `);
}

// Re-export para testes.
export const __V82_INTERNAL = {
  TABLES: [
    'local_repositories',
    'repo_graph_runs',
    'session_active_repository',
    'repo_graph_turn_usage',
  ],
  INDEXES: ['idx_rgtu_session_turn'],
};
