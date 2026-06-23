import type Database from 'better-sqlite3';

/**
 * Migration V105 (par R10 do edit em seed-agents/dynamic-workflow-sprint-planner.ts,
 * que cobre fresh installs via ensureAllSeedAgents no boot).
 *
 * O Sprint Planner do dynamic-workflow nunca recebia a lista de agentes no prompt:
 * o template adversarial-feature-delivery so mandava "decomponha a SPEC ... e o coder
 * especialista por stack", SEM catalogo. Resultado: o planner inventava ids (ex
 * 'typescript-validator', que crashava) ou caia no coder GENERICO dynamic-workflow-coder.
 *
 * O fix primario e de codigo: o agentCatalogSnapshot do bundle PERSISTIDO agora chega
 * a ctx.agentCatalog no sandbox e o .js o injeta no prompt do node de planejamento
 * (lista de especialistas reais: typescript-pro, electron-pro, frontend-developer, etc).
 * Esta migration e o par R10 do prompt: reforca a secao "4. ESCOLHA DO ESPECIALISTA POR
 * STACK" deixando explicito que o planner DEVE escolher o melhor especialista da lista
 * FORNECIDA por stack, com o generico (dynamic-workflow-coder) so como ULTIMO recurso.
 *
 * Padrao V104 (REPLACE CIRURGICO do bloco; preserva customizacao). A V104 ja anexou o
 * bullet de validatorAgentIds DEPOIS dos dois primeiros bullets da secao 4, entao o
 * OLD_BLOCK desta V105 abrange os 3 bullets contiguos (estado POS-V104) para um replace
 * coeso e sem ambiguidade - e PRESERVA o bullet de validatorAgentIds no NEW_BLOCK.
 *
 * IDEMPOTENTE via guard `NOT LIKE %<marcador exclusivo do NEW>%`. O marcador
 * ('FALLBACK DE ULTIMO RECURSO') NAO existe no OLD; presente => migration ja aplicada (no-op).
 */

const OLD_BLOCK = `   - Use SOMENTE agentes ATIVOS no catalogo fornecido na execucao
   - Sem especialista adequado, use o coder generico fornecido
   - A stack escolhe SO o CODER. Os validadores sao FIXOS por EIXO (regressao, spec, testes) e o host os aplica automaticamente: DEIXE \`validatorAgentIds\` VAZIO ([]). NUNCA invente um validador por stack (ex: \`typescript-validator\`, \`<stack>-validator\`) - ele nao existe no catalogo e reprova a materializacao`;

const NEW_BLOCK = `   - Use SOMENTE agentes ATIVOS da lista "Coders disponiveis" fornecida na execucao (id EXATO). NUNCA invente um id que nao esteja na lista
   - Escolha o MELHOR especialista por stack: TypeScript/Node -> typescript-pro ou backend-developer; React/Next/UI -> frontend-developer ou nextjs-developer; Electron/desktop -> electron-pro; Python -> python-pro; JS generico -> javascript-pro. Combine a stack REAL da sprint com a descricao do agente na lista
   - O coder generico dynamic-workflow-coder e FALLBACK DE ULTIMO RECURSO: use-o SO quando nenhum especialista da lista cobrir a stack da sprint
   - A stack escolhe SO o CODER. Os validadores sao FIXOS por EIXO (regressao, spec, testes) e o host os aplica automaticamente: DEIXE \`validatorAgentIds\` VAZIO ([]). NUNCA invente um validador por stack (ex: \`typescript-validator\`, \`<stack>-validator\`) - ele nao existe no catalogo e reprova a materializacao`;

/** Marcador exclusivo do NEW_BLOCK: presente => migration ja aplicada (no-op). */
const NEW_MARKER = 'FALLBACK DE ULTIMO RECURSO';

export function applyMigrationV105(db: Database.Database): void {
  db.prepare(
    `UPDATE agents SET system_prompt = REPLACE(system_prompt, ?, ?)
       WHERE id = 'dynamic-workflow-sprint-planner'
         AND system_prompt LIKE ?
         AND system_prompt NOT LIKE ?`,
  ).run(OLD_BLOCK, NEW_BLOCK, `%${OLD_BLOCK}%`, `%${NEW_MARKER}%`);
}
