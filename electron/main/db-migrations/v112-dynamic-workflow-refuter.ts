import type Database from 'better-sqlite3';
import { dynamicWorkflowRefuter } from '../seed-agents/dynamic-workflow-refuter';

/**
 * Migration V112: semeia o seed agent `dynamic-workflow-refuter` (refuter por
 * evidencia do dev-loop, Fase 2 sec 4.2; sprint F2-S6) em DBs existentes. Par R10
 * do seed NOVO: o edit do .ts em seed-agents/ + o registro em seed-agents/index.ts
 * cobrem fresh installs via ensureAllSeedAgents no boot; esta migration cobre DBs
 * que ja existem (reconcileSeedAgent e INSERT-ONLY, mas o INSERT explicito e
 * auditavel e independente da ordem boot-vs-feature).
 *
 * Por que a migration ALEM do ensure: `ensureAllSeedAgents()` no boot ja reconcilia
 * todo seed novo (INSERT-only via reconcileSeedAgent), entao tecnicamente o refuter
 * apareceria no proximo boot mesmo sem esta migration. Manter o par R10 explicito
 * deixa o INSERT auditavel, exatamente como a V86 fez para o narrador e a V92 para o
 * Maestro.
 *
 * Idempotente e preserva customizacao: `INSERT OR IGNORE` por id. Se o agente ja
 * existe (boot ja semeou, ou o usuario o criou/customizou), e no-op total - nao
 * sobrescreve nenhum campo (mesma disciplina INSERT-only do reconcileSeedAgent).
 *
 * Fonte de verdade: o objeto `dynamicWorkflowRefuter` do .ts. As colunas espelham
 * EXATAMENTE `insertAgent` (db.ts) e a V86 para nao divergir do shape do registro.
 */
export function applyMigrationV112(db: Database.Database): void {
  const seed = dynamicWorkflowRefuter;
  // sort_order ao final (maior + 1), igual ao insertAgent quando nao ha sortOrder.
  const maxOrder = db
    .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM agents')
    .get() as { m: number };

  db.prepare(
    `INSERT OR IGNORE INTO agents (
        id, name, description, system_prompt, model, allowed_tools, mcp_servers,
        is_active, sort_order, effort, thinking, thinking_budget, max_turns,
        skills, runtime, local_config, external_config, codex_config, local_mode,
        max_tool_rounds, squad
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    seed.id,
    seed.name,
    seed.description,
    seed.systemPrompt,
    seed.model,
    JSON.stringify(seed.allowedTools),
    JSON.stringify(seed.mcpServers),
    seed.isActive ? 1 : 0,
    maxOrder.m + 1,
    seed.effort || 'medium',
    seed.thinking || 'adaptive',
    seed.thinkingBudget ?? null,
    seed.maxTurns ?? null,
    JSON.stringify(seed.skills || []),
    seed.runtime || 'cloud',
    null,
    null,
    null,
    'simple',
    seed.maxToolRounds ?? 5,
    seed.squad ?? null,
  );
}
