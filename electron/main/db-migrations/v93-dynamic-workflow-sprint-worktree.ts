import type Database from 'better-sqlite3';
import { DYNAMIC_WORKFLOW_SPRINT_MERGE_STATUSES } from '../../../src/types/dynamic-workflow';

/**
 * Migration V93: estado de WORKTREE por sprint em `dynamic_workflow_sprints`
 * (SPEC-010 F5 sec 3.4 / D-3 - paralelismo por sprint).
 *
 * Contexto: writers paralelos = persistencia POR SPRINT. Cada sprint roda numa
 * worktree/branch propria (raiz curta `<project>/.lionclaw/wf/<shortRunId>/s<idx>`,
 * branch sanitizada `dynworkflow/<runId>/s<idx>`); o cwd de cada writer deriva de
 * `worktree_path`. O closer faz squash-merge ORDENADO por sprint e atualiza o
 * `merge_status` (8.6.2 MergeOutcome), resolvendo conflito quando a base diverge.
 *
 * A V87 criou a tabela `dynamic_workflow_sprints`. A spec fala em "estender V87"
 * CONCEITUALMENTE, mas DBs existentes ja aplicaram a V87 - reescrever a V87 nao
 * tocaria neles. Por isso as 5 colunas novas vem nesta migration propria, via
 * ALTER TABLE ADD COLUMN (igual ao padrao da V81/V87 para colunas pos-fato).
 *
 *  - worktree_path -> raiz curta da worktree desta sprint; cwd dos writers da
 *                     sprint deriva daqui. NULL = sem worktree (sequencial/leitor).
 *  - branch        -> branch sanitizada da sprint (`dynworkflow/<runId>/s<idx>`).
 *  - base_sha      -> SHA da base no `worktree add` (captura antes de Implementar,
 *                     usado pelo squash-merge para detectar divergencia, 8.6).
 *  - head_sha      -> tip da branch da sprint apos os writers (entrada do merge).
 *  - merge_status  -> estado de merge da sprint (CHECK gerado do union, 12.1):
 *                     pending|merging|merged|conflict|skipped. Default 'pending'.
 *
 * Endurecimento (regra 12.1, mesma da V83/V87): o CHECK de `merge_status` e
 * GERADO do array `as const` DYNAMIC_WORKFLOW_SPRINT_MERGE_STATUSES de
 * src/types/dynamic-workflow.ts - o MESMO union que o codigo usa. Valor novo no
 * union exige migration nova que recrie o CHECK. O DEFAULT 'pending' satisfaz o
 * CHECK, entao linhas pre-existentes recebem um valor valido no ADD COLUMN.
 *
 * NAO toca o bloco `harness_*` (separado, protegido). Toda a SQL fica em
 * db.ts/db-migrations (convencao do projeto).
 *
 * Idempotencia: ALTER TABLE ADD COLUMN nao aceita IF NOT EXISTS no SQLite; cada
 * coluna num try/catch isolado (no-op se a coluna ja existe, igual ao padrao da
 * V81/V87). O guard de schema_version no db.ts ja impede replay em DB normal; o
 * try/catch e cinto-e-suspensorio (replay manual / DB parcialmente migrado).
 */

/** `CHECK (col IN (...))` gerado do union de tipo (regra 12.1, igual a V87). */
function checkIn(column: string, values: readonly string[]): string {
  return `CHECK (${column} IN (${values.map((v) => `'${v}'`).join(', ')}))`;
}

/** Colunas novas, cada uma como statement ALTER isolado (try/catch por coluna). */
export const V93_SPRINT_WORKTREE_ALTERS: readonly string[] = [
  'ALTER TABLE dynamic_workflow_sprints ADD COLUMN worktree_path TEXT',
  'ALTER TABLE dynamic_workflow_sprints ADD COLUMN branch TEXT',
  'ALTER TABLE dynamic_workflow_sprints ADD COLUMN base_sha TEXT',
  'ALTER TABLE dynamic_workflow_sprints ADD COLUMN head_sha TEXT',
  `ALTER TABLE dynamic_workflow_sprints ADD COLUMN merge_status TEXT NOT NULL DEFAULT 'pending' ${checkIn(
    'merge_status',
    DYNAMIC_WORKFLOW_SPRINT_MERGE_STATUSES,
  )}`,
];

export function applyMigrationV93(db: Database.Database): void {
  // ALTER TABLE ADD COLUMN nao aceita IF NOT EXISTS no SQLite; cada coluna num
  // try isolado (no-op se ja existe), igual ao padrao da V81/V87.
  for (const alter of V93_SPRINT_WORKTREE_ALTERS) {
    try {
      db.exec(alter);
    } catch {
      // coluna ja existe (replay): no-op
    }
  }
}

// Re-export para testes (asserts de STRING sobre o SQL, sem instanciar DB).
export const __V93_INTERNAL = {
  TABLE: 'dynamic_workflow_sprints',
  ADDED_COLUMNS: ['worktree_path', 'branch', 'base_sha', 'head_sha', 'merge_status'],
  ALTERS: V93_SPRINT_WORKTREE_ALTERS,
  checkIn,
};
