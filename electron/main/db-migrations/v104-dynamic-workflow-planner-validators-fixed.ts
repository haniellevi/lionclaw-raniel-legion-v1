import type Database from 'better-sqlite3';

/**
 * Migration V104 (SPEC-010 SM-50; par R10 do edit em
 * seed-agents/dynamic-workflow-sprint-planner.ts, que cobre fresh installs via
 * ensureAllSeedAgents no boot).
 *
 * SMOKE mostrou o Sprint Planner inventando um validatorAgentId que NAO existe no
 * catalogo (ex 'typescript-validator', '<stack>-validator'): a stack escolhe SO o
 * coder, mas o planner extrapolava e criava um validador por stack. Esse id fantasma
 * virava UM node de validador na fabrica e validateWorkflowPackage reprovava com
 * agent-missing -> o run CRASHAVA na materializacao.
 *
 * O fix primario e de codigo (saneamento em workflow-host-api: filtra validatorAgentIds
 * fora do catalogo -> vazio cai nos 3 validadores default por eixo, sem crash). Esta
 * migration e o par R10 do prompt: reforca a secao "4. ESCOLHA DO ESPECIALISTA POR
 * STACK" deixando claro que a stack escolhe SO o coder e que validatorAgentIds deve
 * ficar VAZIO (validadores fixos por eixo).
 *
 * Padrao V102 (REPLACE CIRURGICO do bloco; preserva customizacao). IDEMPOTENTE
 * via guard `NOT LIKE %<marcador do NEW>%`: como NEW = OLD + a linha nova ANEXADA,
 * o OLD continua sendo substring do NEW, entao o `LIKE %OLD%` sozinho voltaria a
 * casar num re-run e DUPLICARIA a linha. O guard pelo marcador exclusivo do NEW
 * ("A stack escolhe SO o CODER") garante no-op apos a primeira aplicacao.
 */

const OLD_BLOCK = `   - Use SOMENTE agentes ATIVOS no catalogo fornecido na execucao
   - Sem especialista adequado, use o coder generico fornecido`;

const NEW_BLOCK = `   - Use SOMENTE agentes ATIVOS no catalogo fornecido na execucao
   - Sem especialista adequado, use o coder generico fornecido
   - A stack escolhe SO o CODER. Os validadores sao FIXOS por EIXO (regressao, spec, testes) e o host os aplica automaticamente: DEIXE \`validatorAgentIds\` VAZIO ([]). NUNCA invente um validador por stack (ex: \`typescript-validator\`, \`<stack>-validator\`) - ele nao existe no catalogo e reprova a materializacao`;

/** Marcador exclusivo do NEW_BLOCK: presente => migration ja aplicada (no-op). */
const NEW_MARKER = 'A stack escolhe SO o CODER';

export function applyMigrationV104(db: Database.Database): void {
  db.prepare(
    `UPDATE agents SET system_prompt = REPLACE(system_prompt, ?, ?)
       WHERE id = 'dynamic-workflow-sprint-planner'
         AND system_prompt LIKE ?
         AND system_prompt NOT LIKE ?`,
  ).run(OLD_BLOCK, NEW_BLOCK, `%${OLD_BLOCK}%`, `%${NEW_MARKER}%`);
}
