/**
 * dynamic-workflow-migration-v109.test.ts
 *
 * Gate do par R10 da V109: o validator-tests NAO checa mais containment de writeSet
 * (o enforcement do writeSet foi desligado por decisao de produto). Antes, o seed
 * mandava "arquivo tocado fora do writeSet = finding P1" (a 3a tentaculo do writeSet),
 * entao toda sprint era reprovada por containment e nunca convergia. A V109 remove
 * containment do eixo do validador em 3 blocos (eixo, processo passo 3, output).
 *
 * Prova as DUAS metades da R10 sem instanciar DB (ABI trap: better-sqlite3 e buildado
 * para Electron, vitest roda sob Node):
 *  - metade 1 (.ts, fresh installs): cada NEW_BLOCK aparece VERBATIM no systemPrompt
 *    do seed e nenhum OLD_BLOCK sobra;
 *  - metade 2 (migration, DBs existentes): cada OLD_BLOCK e o texto original do seed
 *    (nenhuma migration entre o baseline e a V109 tocou o validator-tests), entao o
 *    REPLACE casa; cada UPDATE so dispara enquanto o OLD ainda existe (idempotente).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { dynamicWorkflowValidatorTests } from '../seed-agents/dynamic-workflow-validator-tests';

const MIGRATIONS_DIR = join(__dirname, '..', 'db-migrations');

function readMigration(file: string): string {
  return readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
}

/** Extrai o conteudo do template-literal `const <name> = \`...\`;` de um source. */
function grabBlock(source: string, name: string): string {
  const match = source.match(new RegExp('const ' + name + ' = `([\\s\\S]*?)`;'));
  if (!match) throw new Error('bloco ' + name + ' nao encontrado');
  return match[1];
}

const V109_SOURCE = readMigration(
  'v109-dynamic-workflow-validator-tests-no-containment.ts',
);

const BLOCKS: Array<{ old: string; neu: string }> = [
  { old: 'AXIS_OLD', neu: 'AXIS_NEW' },
  { old: 'STEP3_OLD', neu: 'STEP3_NEW' },
  { old: 'OUTPUT_OLD', neu: 'OUTPUT_NEW' },
];

describe('migration v109 dynamic-workflow validator-tests sem containment (R10, sem DB)', () => {
  it('R10 metade 1: cada NEW_BLOCK aparece VERBATIM no seed .ts (fresh installs)', () => {
    for (const { neu } of BLOCKS) {
      const block = grabBlock(V109_SOURCE, neu);
      expect(dynamicWorkflowValidatorTests.systemPrompt).toContain(block);
    }
  });

  it('cada OLD_BLOCK sumiu do seed .ts (foi substituido)', () => {
    for (const { old } of BLOCKS) {
      const block = grabBlock(V109_SOURCE, old);
      expect(dynamicWorkflowValidatorTests.systemPrompt).not.toContain(block);
    }
  });

  it('o comportamento muda: containment de writeSet deixa de ser finding P1', () => {
    const step3New = grabBlock(V109_SOURCE, 'STEP3_NEW');
    expect(step3New).toContain('enforcement do writeSet foi desligado');
    expect(step3New).toContain('NAO e finding');
    // O OLD fazia "fora do escopo declarado ... e finding P1"; o NEW nao.
    const step3Old = grabBlock(V109_SOURCE, 'STEP3_OLD');
    expect(step3Old).toContain('e finding P1');
    expect(step3New).not.toContain('e finding P1');
  });

  it('idempotencia + alvo: UPDATE em validator-tests com guard LIKE %OLD%', () => {
    expect(V109_SOURCE).toContain("WHERE id = 'dynamic-workflow-validator-tests'");
    expect(V109_SOURCE).toContain('REPLACE(system_prompt');
    expect(V109_SOURCE).toContain('system_prompt LIKE ?');
  });

  it('zero em-dash (U+2014) no source da migration v109', () => {
    const EM_DASH = String.fromCharCode(0x2014);
    expect(V109_SOURCE).not.toContain(EM_DASH);
  });
});
