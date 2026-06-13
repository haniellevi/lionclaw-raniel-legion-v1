import type Database from 'better-sqlite3';
import { listSeedAgentIds } from '../seed-agents';

/**
 * Migration V75: padroniza max_turns = 80 em todos os seed agents.
 *
 * Decisao-3.A (SPEC-AGENTS-FILTERS-SYNC.md): forca 80 pra TODOS os seed agents,
 * sobrescrevendo customizacoes do usuario. Sem clausula `WHERE max_turns = OLD_VALUE`.
 *
 * Decisao-3.B: NAO mexer em max_tool_rounds (semantica diferente, nao exposto no AgentFormModal).
 *
 * Decisao-3.D: literalmente 80 pra todos (planner sobe de 15, coder desce de 100).
 *
 * Usa `listSeedAgentIds()` do registry pra evitar drift entre a lista hardcoded
 * e os arquivos `.ts` em electron/main/seed-agents/.
 */
export function applyMigrationV75(db: Database.Database): void {
  const seedIds = listSeedAgentIds();
  const placeholders = seedIds.map(() => '?').join(',');
  db.prepare(
    `UPDATE agents SET max_turns = 80, updated_at = CURRENT_TIMESTAMP WHERE id IN (${placeholders})`
  ).run(...seedIds);
}
