import type Database from 'better-sqlite3';
import { dynamicWorkflowNarrator } from '../seed-agents/dynamic-workflow-narrator';

/**
 * Migration V86: semeia o seed agent `dynamic-workflow-narrator` (narrador IA do
 * cockpit, Inc2) em DBs existentes (R10 - par do registro do seed em
 * seed-agents/index.ts, que cobre fresh installs via ensureAllSeedAgents no boot).
 *
 * Por que a migration ALEM do ensure: `ensureAllSeedAgents()` no boot ja reconcilia
 * todo seed novo (INSERT-only via reconcileSeedAgent), entao tecnicamente o narrador
 * apareceria no proximo boot mesmo sem esta migration. Manter o par R10 explicito
 * deixa o INSERT auditavel e independente da ordem boot-vs-feature, exatamente como
 * V83/V84/V85 fizeram para os demais seeds dynamic-workflow.
 *
 * Idempotente e preserva customizacao: `INSERT OR IGNORE` por id. Se o agente ja
 * existe (boot ja semeou, ou o usuario o criou/customizou), e no-op total - nao
 * sobrescreve nenhum campo (mesma disciplina INSERT-only do reconcileSeedAgent).
 *
 * Fonte de verdade: o objeto `dynamicWorkflowNarrator` do .ts. As colunas espelham
 * EXATAMENTE `insertAgent` (db.ts) para nao divergir do shape do registro.
 */
export function applyMigrationV86(db: Database.Database): void {
  const seed = dynamicWorkflowNarrator;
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
