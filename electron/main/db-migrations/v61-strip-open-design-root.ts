import type Database from 'better-sqlite3';

/**
 * Migration V61: remove o campo `openDesignRoot` de
 * `harness_projects.config.openDesign` em rows pre-existentes.
 *
 * Motivacao (Sprint 1 / SPEC L44-53, L548):
 *  - O LionClaw passou a vendorizar o Open Design em `vendor/open-design/`
 *    e resolve o caminho via `resolveOpenDesignRoot()` (sem env var, sem
 *    campo persistido). O campo `openDesignRoot` foi REMOVIDO do tipo
 *    `OpenDesignConfig`.
 *  - Bancos antigos podem ter o campo no JSON da coluna `config`. Esta
 *    migration limpa esses registros para evitar drift entre tipo e DB.
 *
 * Idempotencia:
 *  - O JSON_REMOVE so altera linhas onde o campo existe. Apos a primeira
 *    execucao, o campo nao volta e a reexecucao eh no-op.
 */
export function applyMigrationV61(db: Database.Database): void {
  // Atualiza apenas as linhas em que o campo existe (JSON_TYPE != NULL).
  db.exec(`
    UPDATE harness_projects
    SET config = JSON_REMOVE(config, '$.openDesign.openDesignRoot')
    WHERE JSON_TYPE(config, '$.openDesign.openDesignRoot') IS NOT NULL;
  `);
}
