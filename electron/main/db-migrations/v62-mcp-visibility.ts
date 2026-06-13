import type Database from 'better-sqlite3';

/**
 * Migration V62: adiciona a coluna `visible_to` na tabela `mcp_servers`.
 *
 * Motivacao (SPEC-001 Sprint 2, SP-2.1 / SPEC §9, §15):
 *  - O quad-SDK orchestrator precisa distinguir MCPs visiveis a TODOS os
 *    runtimes (`visible_to = 'all'`) dos MCPs que so devem aparecer no
 *    Codex SDK e Lion-SDK (`visible_to = 'codex-lion-only'`). Os tres
 *    MCPs helpers (`lionclaw-agents`, `lionclaw-skills`,
 *    `lionclaw-user-question`) sao registrados pelo boot com
 *    `visible_to = 'codex-lion-only'` para que Claude SDK e Claude-compat
 *    SDK os ignorem (preservando o R1: bit-identical behavior do Claude SDK).
 *  - A clausula `NOT NULL DEFAULT 'all'` cobre todos os registros
 *    pre-existentes automaticamente no momento do ALTER TABLE, sem
 *    necessidade de UPDATE adicional.
 *
 * Idempotencia:
 *  - Antes de rodar o ALTER TABLE, lemos `PRAGMA table_info('mcp_servers')`
 *    e checamos se ja existe uma coluna chamada `visible_to`. Se sim,
 *    no-op. Se nao, adicionamos a coluna com o DEFAULT.
 *  - Reexecucao da migration nao afeta a tabela.
 */

interface TableInfoRow {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

export function applyMigrationV62(db: Database.Database): void {
  const columns = db.prepare(`PRAGMA table_info('mcp_servers')`).all() as TableInfoRow[];
  const hasVisibleTo = columns.some((col) => col.name === 'visible_to');
  if (hasVisibleTo) return;

  db.exec(`ALTER TABLE mcp_servers ADD COLUMN visible_to TEXT NOT NULL DEFAULT 'all';`);
}
