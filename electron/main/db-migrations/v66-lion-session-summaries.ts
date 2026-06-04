import type Database from 'better-sqlite3';

/**
 * Migration V66: cria tabela `lion_session_summaries` para cache de compactacao
 * de contexto do Lion-SDK.
 *
 * SPEC-002 §5.4 line 117-128.
 *
 * Design:
 *  - PK composta (session_id, covers_until_message_id) garante um unico
 *    summary por ponto de corte da sessao.
 *  - FK ON DELETE CASCADE remove summaries orfaos automaticamente quando a
 *    sessao pai eh deletada.
 *  - `messages` table fica intocada: summary eh tabela acessoria, nao substitui
 *    nem modifica o historico real.
 *  - Idempotente via CREATE TABLE IF NOT EXISTS.
 */
export function applyMigrationV66(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lion_session_summaries (
      session_id              TEXT    NOT NULL,
      summary_text            TEXT    NOT NULL,
      covers_until_message_id INTEGER NOT NULL,
      model_used              TEXT    NOT NULL,
      provider_used           TEXT    NOT NULL,
      input_tokens            INTEGER,
      output_tokens           INTEGER,
      created_at              INTEGER NOT NULL,
      PRIMARY KEY (session_id, covers_until_message_id),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
  `);
}
