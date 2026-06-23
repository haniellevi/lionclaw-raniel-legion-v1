import type Database from 'better-sqlite3';
import { dynamicWorkflowMaestro } from '../seed-agents/dynamic-workflow-builder';

/**
 * Migration V97 (SPEC-010 SM-11; par R10 do edit em
 * seed-agents/dynamic-workflow-builder.ts + registry seed-agents/index.ts, que
 * cobrem fresh installs via ensureAllSeedAgents no boot).
 *
 * REGISTRA o Maestro DE VERDADE em DBs existentes onde a linha nao ficou na tabela
 * `agents`. A V92 ja tinha um INSERT OR IGNORE do mesmo seed, mas:
 *  - migrations rodam UMA vez por versao: num DB que ja passou de 92 sem o Maestro
 *    inserido (qualquer caminho antigo em que o seed ou a V92 entraram tarde), a
 *    V92 nunca mais re-roda e o Maestro fica ausente (count=0), logo nao aparece
 *    em SubAgents nem e editavel;
 *  - a V95 so faz UPDATE do prompt (nao insere), entao tambem nao recupera.
 *
 * Esta migration re-afirma o INSERT OR IGNORE por id: cria o Maestro se (e somente
 * se) ele ainda nao existe. NUNCA toca um registro existente, entao qualquer
 * customizacao do usuario (model/effort/turns/thinking/prompt) fica VERBATIM.
 *
 * O registro nasce LEAN (mesma disciplina da V92): kb_enabled=0, skills=[],
 * mcp_servers=[] e allowed_tools so do dominio. Quem roda o Maestro e o executor
 * DEDICADO do dominio (`dynamic-workflows/workflow-maestro-executor.ts`), que monta
 * o config minimo sem o injetor global - mas deixamos a linha lean por
 * defesa-em-profundidade.
 *
 * Idempotente: re-rodar e no-op (INSERT OR IGNORE).
 */
export function applyMigrationV97(db: Database.Database): void {
  const seed = dynamicWorkflowMaestro;

  // sort_order ao final (maior + 1), igual ao insertAgent quando nao ha sortOrder.
  const maxOrder = db
    .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM agents')
    .get() as { m: number };

  // INSERT OR IGNORE por id: cria o Maestro LEAN se ainda nao existe; no-op se ja
  // existe (boot semeou, ou o usuario o customizou). Colunas espelham insertAgent.
  db.prepare(
    `INSERT OR IGNORE INTO agents (
        id, name, description, system_prompt, model, allowed_tools, mcp_servers,
        is_active, sort_order, effort, thinking, thinking_budget, max_turns,
        skills, kb_enabled, runtime, local_config, external_config, codex_config,
        local_mode, max_tool_rounds, squad
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    0, // kb_enabled = 0 (lean; nunca auto-injetar KB no Maestro)
    seed.runtime || 'cloud',
    null,
    null,
    null,
    'simple',
    seed.maxToolRounds ?? 5,
    seed.squad ?? null,
  );
}
