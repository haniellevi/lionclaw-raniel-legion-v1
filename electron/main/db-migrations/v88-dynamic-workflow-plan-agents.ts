import type Database from 'better-sqlite3';
import { dynamicWorkflowSprintPlanner } from '../seed-agents/dynamic-workflow-sprint-planner';
import { dynamicWorkflowPlanValidatorCoverage } from '../seed-agents/dynamic-workflow-plan-validator-coverage';
import { dynamicWorkflowPlanValidatorTopology } from '../seed-agents/dynamic-workflow-plan-validator-topology';
import { dynamicWorkflowPlanValidatorCriteria } from '../seed-agents/dynamic-workflow-plan-validator-criteria';

/**
 * Migration V88: semeia os 4 seeds novos do redesign por sprints (SPEC-010 sec
 * 4.1) em DBs existentes (R10 - par do registro dos seeds em seed-agents/index.ts,
 * que cobre fresh installs via ensureAllSeedAgents no boot):
 *   - dynamic-workflow-sprint-planner          (planner do run plan-driven, sec 3)
 *   - dynamic-workflow-plan-validator-coverage  (validador de PLANO, eixo cobertura)
 *   - dynamic-workflow-plan-validator-topology  (validador de PLANO, eixo topologia)
 *   - dynamic-workflow-plan-validator-criteria  (validador de PLANO, eixo criterios)
 *
 * Por que a migration ALEM do ensure: `ensureAllSeedAgents()` no boot ja reconcilia
 * todo seed novo (INSERT-only via reconcileSeedAgent), entao tecnicamente os 4
 * apareceriam no proximo boot mesmo sem esta migration. Manter o par R10 explicito
 * deixa o INSERT auditavel e independente da ordem boot-vs-feature, exatamente como
 * V83/V84/V85/V86 fizeram para os demais seeds dynamic-workflow.
 *
 * Idempotente e preserva customizacao: `INSERT OR IGNORE` por id. Se o agente ja
 * existe (boot ja semeou, ou o usuario o criou/customizou), e no-op total - nao
 * sobrescreve nenhum campo (mesma disciplina INSERT-only do reconcileSeedAgent).
 *
 * Fonte de verdade: os objetos seed do .ts. As colunas espelham EXATAMENTE
 * `insertAgent` (db.ts) para nao divergir do shape do registro (mesmo INSERT da V86).
 */
export function applyMigrationV88(db: Database.Database): void {
  const seeds = [
    dynamicWorkflowSprintPlanner,
    dynamicWorkflowPlanValidatorCoverage,
    dynamicWorkflowPlanValidatorTopology,
    dynamicWorkflowPlanValidatorCriteria,
  ];

  const insert = db.prepare(
    `INSERT OR IGNORE INTO agents (
        id, name, description, system_prompt, model, allowed_tools, mcp_servers,
        is_active, sort_order, effort, thinking, thinking_budget, max_turns,
        skills, runtime, local_config, external_config, codex_config, local_mode,
        max_tool_rounds, squad
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  for (const seed of seeds) {
    // sort_order ao final (maior + 1), igual ao insertAgent quando nao ha
    // sortOrder. Recalculado por seed para refletir o INSERT do anterior.
    const maxOrder = db
      .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM agents')
      .get() as { m: number };

    insert.run(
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
}
