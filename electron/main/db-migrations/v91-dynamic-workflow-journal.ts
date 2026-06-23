import type Database from 'better-sqlite3';

/**
 * Migration V91: tabela `dynamic_workflow_journal` (SPEC-010 F2, sec 3.2 / D-8).
 *
 * Contexto: o resume do Dynamic Workflow Pipe deixa de ser um cache per-node que
 * devolvia um MARCADOR `{cached:true}` e passa a ser um JOURNAL ORDENADO por
 * chamada de primitiva. Cada chamada de primitiva que cruza o canal do sandbox
 * como `call` (agent/gate/artifact/checkpoint/materializeSprintPlan) grava UMA
 * linha aqui, em ordem (`call_index` monotonico por run). O replay reusa
 * enquanto o PREFIXO da chave bate (callIndex/callPath, primitive, nodeId,
 * argHash, schemaRef, policyHash, agentId, model, runtime, planHash,
 * workflowRevision); no 1o desvio o SUFIXO e invalidado (entradas com call_index
 * maior nao sao reusadas e o run re-executa do ponto de divergencia).
 *
 * APPEND-ONLY (D-8): as linhas concluidas NUNCA sao mutadas in place. A
 * invalidacao do sufixo no resume e feita por DELETE das linhas com call_index
 * >= o ponto de divergencia (descarta o sufixo obsoleto), nunca UPDATE da linha
 * concluida. O output REAL do node vive no arquivo de checkpoint
 * (`checkpoints/<nodeId>.json`, V83/3.2); aqui guardamos so a REFERENCIA
 * (output_ref = nodeId/attempt) e os hashes da chave de replay, alem do efeito
 * lateral idempotente das primitivas (materialize/gate/artifact) por
 * `side_effect_key` (no-op no replay se ja aplicado no prefixo intacto).
 *
 *  - dynamic_workflow_journal -> uma linha por chamada de primitiva que chega ao
 *    host (ordem = call_index). PK composta (run_id, call_index). ON DELETE
 *    CASCADE pela run, igual as demais tabelas do dominio (V83). UNIQUE
 *    (run_id, call_path, primitive) NAO se aplica (uma mesma primitiva/node pode
 *    aparecer em mais de um call_index ao longo das rodadas de fix); a unicidade
 *    e so de (run_id, call_index).
 *
 * NAO reutiliza nenhuma tabela harness_* (bloco separado, protegido): prefixo
 * proprio `dynamic_workflow_journal`. Toda a SQL fica em db.ts/db-migrations
 * (convencao do projeto).
 *
 * Idempotencia da migration: CREATE TABLE IF NOT EXISTS + CREATE INDEX IF NOT
 * EXISTS sao no-op no replay.
 *
 * Indices SEMPRE depois do CREATE TABLE correspondente (licao da rev0.5.2).
 */

export const V91_JOURNAL_SQL = `
    CREATE TABLE IF NOT EXISTS dynamic_workflow_journal (
      run_id TEXT NOT NULL,
      call_index INTEGER NOT NULL,        -- <- ordem monotonica da chamada (1-based)
      call_path TEXT NOT NULL,            -- <- identidade estrutural da chamada (nodeId/gateId + primitive)
      primitive TEXT NOT NULL,            -- <- 'agent' | 'gate' | 'artifact' | 'checkpoint' | 'materializeSprintPlan'
      node_id TEXT,                       -- <- nodeId quando aplicavel (agent/checkpoint); gateId/artifactId senao
      arg_hash TEXT NOT NULL,             -- <- hash canonico do arg/input da chamada
      schema_ref TEXT,                    -- <- schemaRef canonico (do manifest), null pros writers
      policy_hash TEXT,                   -- <- computeNodeGrantsHash dos grants clampados (pre-exec)
      agent_id TEXT,                      -- <- agentId que executou (identidade)
      model TEXT,                         -- <- modelo resolvido (gravado pos-exec; drift invalida)
      runtime TEXT,                       -- <- runtime resolvido (gravado pos-exec; drift invalida)
      plan_hash TEXT,                     -- <- planHash corrente do run (materializacao)
      workflow_revision TEXT,             -- <- revisao do workflow (manifest_hash da definition; edicao ao vivo)
      output_ref TEXT,                    -- <- referencia do output REAL (nodeId+attempt -> checkpoint file)
      side_effect_key TEXT,               -- <- chave de idempotencia do efeito lateral (materialize/gate/artifact)
      created_at TEXT NOT NULL,
      PRIMARY KEY (run_id, call_index),
      FOREIGN KEY (run_id) REFERENCES dynamic_workflow_runs(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_dwf_journal_run ON dynamic_workflow_journal(run_id, call_index);
    CREATE INDEX IF NOT EXISTS idx_dwf_journal_run_path ON dynamic_workflow_journal(run_id, call_path);
`;

export function applyMigrationV91(db: Database.Database): void {
  db.exec(V91_JOURNAL_SQL);
}

// Re-export para testes (asserts de STRING sobre o SQL, sem instanciar DB).
export const __V91_INTERNAL = {
  TABLES: ['dynamic_workflow_journal'],
  INDEXES: ['idx_dwf_journal_run', 'idx_dwf_journal_run_path'],
};
