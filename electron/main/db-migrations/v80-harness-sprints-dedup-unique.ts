import type Database from 'better-sqlite3';

/**
 * Migration V80: dedup de harness_sprints + UNIQUE(project_id, sprint_index).
 *
 * Contexto: o persist do planner (saveSprintsJson) fazia append em loop sem
 * limpar o plano anterior. Quando o planner rodava mais de uma vez para o
 * mesmo projeto (ex: auto-retry do Codex apos idle-kill), dois planos
 * diferentes coexistiam intercalados por sprint_index.
 *
 * O que esta migration faz, nesta ordem:
 *  (1) Dedup por (project_id, sprint_index) mantendo o registro MAIS RECENTE
 *      por indice (created_at DESC, rowid DESC). Rounds dos perdedores sao
 *      deletados primeiro, porque harness_rounds.sprint_id referencia
 *      harness_sprints(id) SEM ON DELETE CASCADE.
 *  (2) Corte de cauda: remove sprint_index >= harness_projects.total_sprints
 *      (guardado por total_sprints > 0) - elimina indices orfaos de um plano
 *      antigo maior que o corrente (anti-frankenstein). Rounds primeiro.
 *  (3) CREATE UNIQUE INDEX (project_id, sprint_index) como defesa de schema.
 *
 * O runner de migrations (db.ts) NAO envolve cada migration em transacao,
 * entao esta migration cria a PROPRIA db.transaction (atomicidade local).
 *
 * Idempotente: re-rodar (ex: crash antes do INSERT em schema_version) nao
 * encontra duplicatas (no-op) e o CREATE INDEX ... IF NOT EXISTS e no-op.
 *
 * O dedup usa o idiom deterministico de window function (ROW_NUMBER) em vez
 * de DELETE com EXISTS auto-referente na mesma tabela (semantica fragil).
 */
export function applyMigrationV80(db: Database.Database): void {
  const run = db.transaction(() => {
    // (1a) rounds dos sprints perdedores (rn > 1) - filhos primeiro (FK sem cascade)
    db.exec(`
      DELETE FROM harness_rounds WHERE sprint_id IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY project_id, sprint_index
            ORDER BY created_at DESC, rowid DESC
          ) AS rn
          FROM harness_sprints
        ) WHERE rn > 1
      );
    `);

    // (1b) sprints perdedores: mantem apenas o mais recente por (project_id, sprint_index)
    db.exec(`
      DELETE FROM harness_sprints WHERE rowid NOT IN (
        SELECT rowid FROM (
          SELECT rowid, ROW_NUMBER() OVER (
            PARTITION BY project_id, sprint_index
            ORDER BY created_at DESC, rowid DESC
          ) AS rn
          FROM harness_sprints
        ) WHERE rn = 1
      );
    `);

    // (2a) corte de cauda: rounds dos indices >= total_sprints (anti-frankenstein)
    db.exec(`
      DELETE FROM harness_rounds WHERE sprint_id IN (
        SELECT s.id FROM harness_sprints s
        JOIN harness_projects p ON p.id = s.project_id
        WHERE p.total_sprints > 0 AND s.sprint_index >= p.total_sprints
      );
    `);

    // (2b) corte de cauda: sprints
    db.exec(`
      DELETE FROM harness_sprints WHERE id IN (
        SELECT s.id FROM harness_sprints s
        JOIN harness_projects p ON p.id = s.project_id
        WHERE p.total_sprints > 0 AND s.sprint_index >= p.total_sprints
      );
    `);

    // (3) defesa de schema: no maximo 1 linha por (project_id, sprint_index)
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_harness_sprints_project_sprint
        ON harness_sprints(project_id, sprint_index);
    `);
  });
  run();
}

export const __V80_INTERNAL = {
  INDEX_NAME: 'idx_harness_sprints_project_sprint',
};
