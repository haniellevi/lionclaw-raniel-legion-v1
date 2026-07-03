import type Database from 'better-sqlite3';
import { DYNAMIC_WORKFLOW_SPRINT_STATUSES } from '../../../src/types/dynamic-workflow';

/**
 * Migration V87: tabela `dynamic_workflow_sprints` + colunas de sprint em
 * `dynamic_workflow_nodes` (SPEC-010 redesign por sprints, secao 10).
 *
 * Contexto: o plano de sprints e gerado EM RUNTIME pelo node
 * `dynamic-workflow-sprint-planner` (sec 3) e materializado pos-validacao
 * (`materializeSprintPlan`, sec 5.1). Esta tabela persiste o plano para a UI
 * re-hidratar apos restart (sec 10) e para a idempotencia da materializacao
 * (plan_hash/plan_version denormalizados por linha).
 *
 *  - dynamic_workflow_sprints   -> uma linha por PlannedSprint do plano corrente
 *                                  (PK composta run_id+sprint_id). plan_hash/
 *                                  plan_version sao denormalizados por linha
 *                                  (mesma versao no run) para a idempotencia da
 *                                  materializacao (sec 5.1). ON DELETE CASCADE
 *                                  pela run, igual as demais tabelas do dominio
 *                                  (V83).
 *
 *  - ALTER dynamic_workflow_nodes ADD sprint_id / round_index -> metadata
 *    EXPLICITA por node (sec 5.1/9.5): nodes de planejamento ficam NULL; nodes
 *    de desenvolvimento materializados carregam o PlannedSprint.id e a rodada do
 *    fix loop. A UI agrupa por sprint depois rodada sem o regex `-rN` fragil.
 *
 * Endurecimento (regra 12.1, mesma da V83): o CHECK de `status` e GERADO do
 * array `as const` DYNAMIC_WORKFLOW_SPRINT_STATUSES de
 * src/types/dynamic-workflow.ts - o MESMO union que o codigo usa. Valor novo no
 * union exige migration nova que recrie o CHECK.
 *
 * NAO reutiliza `harness_sprints`/`harness_rounds` (bloco separado, protegido,
 * sec 10/11): prefixo proprio `dynamic_workflow_sprints`. Status/rounds por
 * sprint derivam de `node_runs`.
 *
 * Idempotencia:
 *  - CREATE TABLE IF NOT EXISTS + CREATE INDEX IF NOT EXISTS sao no-op no replay.
 *  - O ALTER TABLE ADD COLUMN nao tem `IF NOT EXISTS` no SQLite; por isso e
 *    aplicado dentro de try/catch por coluna (no-op se a coluna ja existe, igual
 *    ao padrao da V81 activity_log.project_id). O guard de schema_version no
 *    db.ts ja impede replay em DB normal; o try/catch e cinto-e-suspensorio.
 *
 * Indices SEMPRE depois do CREATE TABLE correspondente (licao da rev0.5.2).
 */

/** `CHECK (col IN (...))` gerado do union de tipo (regra 12.1, igual a V83). */
function checkIn(column: string, values: readonly string[]): string {
  return `CHECK (${column} IN (${values.map((v) => `'${v}'`).join(', ')}))`;
}

export const V87_SPRINTS_SQL = `
    CREATE TABLE IF NOT EXISTS dynamic_workflow_sprints (
      run_id TEXT NOT NULL,
      sprint_id TEXT NOT NULL,            -- <- PlannedSprint.id
      plan_version INTEGER NOT NULL,      -- <- DynamicWorkflowSprintPlan.planVersion
      plan_hash TEXT NOT NULL,            -- <- planHash da versao que materializou (integridade/idempotencia)
      sprint_index INTEGER NOT NULL,      -- <- PlannedSprint.index
      name TEXT NOT NULL,
      coder_agent_id TEXT,                -- <- coderAgentId
      validator_agent_ids_json TEXT,      -- <- validatorAgentIds[]
      features_json TEXT,                 -- <- features[]
      write_set_hint_json TEXT,           -- <- writeSetHint[]
      dependencies_json TEXT,             -- <- dependencies[]
      max_rounds INTEGER,                 -- <- maxRounds
      status TEXT NOT NULL DEFAULT 'pending'
        ${checkIn('status', DYNAMIC_WORKFLOW_SPRINT_STATUSES)},
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (run_id, sprint_id),
      FOREIGN KEY (run_id) REFERENCES dynamic_workflow_runs(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_dyn_wf_sprints_run ON dynamic_workflow_sprints(run_id);
`;

export function applyMigrationV87(db: Database.Database): void {
  db.exec(V87_SPRINTS_SQL);

  // ALTER TABLE ADD COLUMN nao aceita IF NOT EXISTS no SQLite; cada coluna num
  // try isolado (no-op se ja existe), igual ao padrao da V81.
  try {
    db.exec('ALTER TABLE dynamic_workflow_nodes ADD COLUMN sprint_id TEXT');
  } catch {
    // coluna ja existe (replay): no-op
  }
  try {
    db.exec(
      'ALTER TABLE dynamic_workflow_nodes ADD COLUMN round_index INTEGER',
    );
  } catch {
    // coluna ja existe (replay): no-op
  }
}

// Re-export para testes (asserts de STRING sobre o SQL, sem instanciar DB).
export const __V87_INTERNAL = {
  TABLES: ['dynamic_workflow_sprints'],
  INDEXES: ['idx_dyn_wf_sprints_run'],
  ADDED_COLUMNS: ['sprint_id', 'round_index'],
  checkIn,
};
