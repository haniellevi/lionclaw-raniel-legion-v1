import type Database from 'better-sqlite3';

/**
 * Migration V60: substitui aliases de modelo (opus/sonnet/haiku) pelos IDs
 * explicitos nas tabelas `agents` e `settings`.
 *
 * Motivacao:
 *  - O `reconcileSeedAgent` e insert-only (so insere agents que ainda nao existem).
 *    Bancos antigos (Pedro e outras maquinas) recebem o git pull mas mantem
 *    valores legados como 'opus' / 'sonnet' / 'haiku' nas linhas existentes.
 *  - O orchestrator e o prompt-builder esperam IDs explicitos
 *    (claude-opus-4-7, claude-sonnet-4-6, claude-haiku-4-5-20251001).
 *  - Esta migration normaliza os bancos existentes via UPDATE direto.
 *
 * Idempotencia:
 *  - Cada UPDATE filtra por `model = <alias>`. Apos a primeira execucao, nao
 *    sobra nenhuma linha com alias, entao reexecutar a migration e no-op.
 *
 * Escopo:
 *  - tabela `agents`, coluna `model`
 *  - tabela `settings`, linha `key = 'default_model'`, coluna `value`
 */

const ALIAS_TO_MODEL_ID: ReadonlyArray<readonly [string, string]> = [
  ['opus',   'claude-opus-4-7'],
  ['sonnet', 'claude-sonnet-4-6'],
  ['haiku',  'claude-haiku-4-5-20251001'],
];

export function applyMigrationV60(db: Database.Database): void {
  const updateAgent = db.prepare(
    `UPDATE agents SET model = ? WHERE model = ?`,
  );

  const updateDefaultModel = db.prepare(
    `UPDATE settings SET value = ? WHERE key = 'default_model' AND value = ?`,
  );

  const run = db.transaction(() => {
    for (const [alias, modelId] of ALIAS_TO_MODEL_ID) {
      updateAgent.run(modelId, alias);
      updateDefaultModel.run(modelId, alias);
    }
  });

  run();
}

// Re-export raw constants for tests.
export const __V60_INTERNAL = {
  ALIAS_TO_MODEL_ID,
};
