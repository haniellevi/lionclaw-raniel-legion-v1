import type Database from 'better-sqlite3';
import { dynamicWorkflowMaestro } from '../seed-agents/dynamic-workflow-builder';

/**
 * Migration V92 (SPEC-010 F4a, sec 4.1/D-11; par R10 do edit em
 * seed-agents/dynamic-workflow-builder.ts, que cobre fresh installs via
 * ensureAllSeedAgents no boot).
 *
 * Semeia o seed `dynamic-workflow-maestro` (autor+controlador do run, presente no
 * loop) em DBs existentes e GARANTE que ele nasce LEAN: kb_enabled=0, skills=[],
 * mcp_servers=[] e allowed_tools so do dominio. O Maestro NAO passa pelo injetor
 * global (quem o roda e o executor DEDICADO do dominio,
 * `dynamic-workflows/workflow-maestro-executor.ts`), mas como o resolver legado
 * ainda checa `kb_enabled` por id, deixamos a coluna em 0 por seguranca de
 * defesa-em-profundidade: nunca auto-injetar Knowledge-Base mesmo se algum
 * caminho futuro resolver o Maestro pela via comum.
 *
 * Duas etapas:
 *  1. INSERT OR IGNORE por id (idempotente, preserva customizacao do usuario;
 *     mesma disciplina INSERT-only do reconcileSeedAgent e da V86 do narrador).
 *  2. UPDATE DIRECIONADO (estilo prepared statement da V50/V85): zera
 *     kb_enabled/skills/mcp_servers/allowed_tools SOMENTE quando o registro ainda
 *     bate com o seed (ou com o DEFAULT que o INSERT/coluna deixou). Se o usuario
 *     ja customizou qualquer um desses campos, o WHERE nao casa e a coluna fica
 *     verbatim. Necessario porque a coluna kb_enabled tem DEFAULT 1 na tabela: um
 *     INSERT que omite a coluna nasceria kb_enabled=1.
 *
 * Idempotente: re-rodar e no-op (o INSERT ignora; o UPDATE ja convergiu).
 */
export function applyMigrationV92(db: Database.Database): void {
  const seed = dynamicWorkflowMaestro;

  // sort_order ao final (maior + 1), igual ao insertAgent quando nao ha sortOrder.
  const maxOrder = db
    .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM agents')
    .get() as { m: number };

  // (1) INSERT OR IGNORE: cria o Maestro se ainda nao existe; no-op se ja existe
  // (boot ja semeou, ou o usuario o criou/customizou). Colunas espelham insertAgent.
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

  // (2) UPDATE DIRECIONADO: garante o estado LEAN em registros que ja existiam
  // (ex: o boot semeou o Maestro ANTES desta migration rodar, herdando
  // kb_enabled=1 pelo DEFAULT da coluna). So toca o que ainda esta no padrao do
  // seed - customizacao do usuario fica verbatim. Cada campo tem seu proprio guard.
  const leanTools = JSON.stringify(seed.allowedTools); // ['Read','Glob','Grep']

  // kb_enabled: zera SO se ainda estiver no DEFAULT 1 (nunca rebaixa um 0 do user
  // nem reescreve um valor ja correto). Guard pelo id + valor atual.
  db.prepare(
    `UPDATE agents SET kb_enabled = 0 WHERE id = ? AND kb_enabled = 1`,
  ).run(seed.id);

  // skills: zera SO se o usuario nao adicionou skills (ainda '[]' ou nulo).
  db.prepare(
    `UPDATE agents SET skills = '[]'
       WHERE id = ? AND (skills IS NULL OR skills = '[]' OR skills = '')`,
  ).run(seed.id);

  // mcp_servers: zera SO se ainda vazio/nulo (o MCP do dominio e injetado em
  // runtime pelo executor dedicado, NAO persistido no seed).
  db.prepare(
    `UPDATE agents SET mcp_servers = '[]'
       WHERE id = ? AND (mcp_servers IS NULL OR mcp_servers = '[]' OR mcp_servers = '')`,
  ).run(seed.id);

  // allowed_tools: fixa as tools so do dominio SOMENTE se ainda estiver vazio/nulo
  // (registro nasceu sem tools por algum caminho antigo). Se ja tem a lista lean
  // ou foi customizado, o WHERE nao casa e preserva o que esta la.
  db.prepare(
    `UPDATE agents SET allowed_tools = ?
       WHERE id = ? AND (allowed_tools IS NULL OR allowed_tools = '[]' OR allowed_tools = '')`,
  ).run(leanTools, seed.id);
}
