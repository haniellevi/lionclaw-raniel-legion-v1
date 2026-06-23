import type Database from 'better-sqlite3';

/**
 * Migration V84: afina o seed agent `dynamic-workflow-builder` em DBs existentes
 * (R10 - par do edit em seed-agents/dynamic-workflow-builder.ts, que cobre fresh
 * installs). Reduz effort 'max'->'high' e thinkingBudget 16000->6000 para o
 * builder gerar o pacote do workflow mais rapido e divagar menos antes do JSON
 * (a geracao estava levando ~3m40s e as vezes saindo com preambulo antes do JSON,
 * caindo no fallback do template semeado).
 *
 * Preserva customizacao do usuario: so atualiza linhas que AINDA estao nos
 * valores semeados antigos (mesma licao da V50 - UPDATE direcionado por valor).
 * DB sem o agente (fresh install) e no-op: o ensure*Agents do boot cria o agente
 * ja com os valores novos do .ts.
 */
export function applyMigrationV84(db: Database.Database): void {
  db.prepare(
    `UPDATE agents
        SET effort = 'high', thinking_budget = 6000
      WHERE id = 'dynamic-workflow-builder'
        AND effort = 'max'
        AND thinking_budget = 16000`,
  ).run();
}
