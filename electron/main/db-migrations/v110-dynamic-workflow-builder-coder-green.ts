import type Database from 'better-sqlite3';

/**
 * Migration V110 (par R10 do edit em seed-agents/dynamic-workflow-builder.ts, que
 * cobre fresh installs via ensureAllSeedAgents no boot).
 *
 * SMOKE mostrou o Builder gerando um CODER_CONTRACT FRACO ("valide com os comandos
 * permitidos antes de declarar pronto"). Resultado: o coder rodava (ou nem rodava) a
 * verificacao e declarava pronto com o codigo VERMELHO - o validador adversarial e
 * estatico (so LE) e o gate de entrega so confere no fim, entao ninguem garantia
 * teste verde durante o dev. O run entregou codigo que nem buildava/typecheck-ava.
 *
 * O NEW adiciona a secao "Disciplina do coder: rodar ate VERDE (obrigatoria)" que
 * MANDA o Builder gerar um CODER_CONTRACT que exige rodar typecheck/test/build e
 * iterar ate passar antes de declarar pronto.
 *
 * Padrao V108 (REPLACE CIRURGICO; preserva customizacao). IDEMPOTENTE via guard
 * `NOT LIKE %<marcador do NEW>%` ("rodar ate VERDE (obrigatoria)", que so existe no
 * NEW) - re-run vira no-op apos a primeira aplicacao.
 */

const OLD_BLOCK = `NUNCA emita um coder unico fixo para a feature inteira nem um scout/discovery generalista: a decomposicao e feita pelo Sprint Planner em runtime.`;

const NEW_BLOCK = `NUNCA emita um coder unico fixo para a feature inteira nem um scout/discovery generalista: a decomposicao e feita pelo Sprint Planner em runtime.

## Disciplina do coder: rodar ate VERDE (obrigatoria)

O coder NAO declara pronto com codigo quebrado. O CODER_CONTRACT que voce injeta no prompt de cada coder/fix DEVE exigir, em texto explicito:
- Depois de implementar, RODE os comandos de verificacao do projeto (typecheck, test e build, via allowedCommands de dev) ANTES de declarar pronto.
- Se algum FALHAR, leia os erros, conserte, e RODE DE NOVO - iterando ate TODOS passarem (verde). Voce tem shell (allowBash + allowedCommands); use-o ate o codigo realmente passar.
- So reporte a sprint pronta quando typecheck + test + build passam de verde. Teste/typecheck/build vermelho NAO e pronto.
Por que: o validador adversarial e ESTATICO (so LE o codigo, nao roda testes) e o gate de entrega so confere no FIM. Quem garante verde durante o desenvolvimento e o PROPRIO coder, rodando os comandos. Um coder que reporta pronto com verificacao vermelha e o defeito numero 1 a evitar. Gere o CODER_CONTRACT com essa disciplina LITERAL ("rode ate verde; so declare pronto com tudo passando") - NUNCA o generico "valide antes de declarar pronto", que deixa passar teste vermelho.`;

/** Marcador exclusivo do NEW_BLOCK: presente => migration ja aplicada (no-op). */
const NEW_MARKER = 'rodar ate VERDE (obrigatoria)';

export function applyMigrationV110(db: Database.Database): void {
  db.prepare(
    `UPDATE agents SET system_prompt = REPLACE(system_prompt, ?, ?)
       WHERE id = 'dynamic-workflow-builder'
         AND system_prompt LIKE ?
         AND system_prompt NOT LIKE ?`,
  ).run(OLD_BLOCK, NEW_BLOCK, `%${OLD_BLOCK}%`, `%${NEW_MARKER}%`);
}
