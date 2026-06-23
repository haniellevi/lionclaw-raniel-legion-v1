/**
 * dynamic-workflow-migration-v108.test.ts
 *
 * Gate do par R10 da V108 (reforco do bullet `writeSetHint` na secao "5. ESCOPO
 * FECHADO" do seed dynamic-workflow-sprint-planner): o planner DEVE escopar o
 * writeSetHint incluindo os PONTOS DE INTEGRACAO/WIRING (entry do pacote onde
 * rotas/middleware sao registrados; arquivos cross-pacote do wiring), nao so os
 * arquivos novos - senao o coder "falha por fora do writeSet" rodada apos rodada.
 *
 * Prova as DUAS metades da R10 sem instanciar DB (ABI trap: better-sqlite3 e
 * buildado para Electron, vitest roda sob Node):
 *  - metade 1 (.ts, fresh installs): o NEW_BLOCK da V108 aparece VERBATIM no
 *    systemPrompt do seed;
 *  - metade 2 (migration, DBs existentes): a cadeia compoe - o OLD_BLOCK da V108
 *    e EXATAMENTE a linha writeSetHint que a V101 INTRODUZIU (e que nenhuma
 *    migration entre V101 e V108 tocou), entao o REPLACE casa num DB migrado; o
 *    NEW_MARKER e exclusivo do NEW (guard idempotente).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { dynamicWorkflowSprintPlanner } from '../seed-agents/dynamic-workflow-sprint-planner';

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

/** Extrai o conteudo de uma string simples `const <name> = '...';` de um source. */
function grabMarker(source: string, name: string): string {
  const match = source.match(new RegExp("const " + name + " = '([^']*)';"));
  if (!match) throw new Error('marcador ' + name + ' nao encontrado');
  return match[1];
}

const V101_SOURCE = readMigration(
  'v101-dynamic-workflow-planner-respects-spec.ts',
);
const V108_SOURCE = readMigration(
  'v108-dynamic-workflow-planner-writeset-integration.ts',
);

describe('migration v108 dynamic-workflow planner writeSetHint integracao (R10, sem DB)', () => {
  it('a cadeia compoe: o V108.OLD_BLOCK e a linha writeSetHint que a V101 introduziu', () => {
    // A V101 introduziu o bullet writeSetHint (ultima linha do seu NEW_BLOCK da
    // secao 5). A V108 substitui SO essa linha -> o OLD deve ser substring do
    // NEW da V101 (num DB migrado ate V107, a linha existe verbatim).
    const v101New = grabBlock(V101_SOURCE, 'NEW_BLOCK');
    const v108Old = grabBlock(V108_SOURCE, 'OLD_BLOCK');
    expect(v101New).toContain(v108Old);
  });

  it('o NEW_MARKER da V108 e exclusivo do NEW (ausente no OLD): guard idempotente', () => {
    const marker = grabMarker(V108_SOURCE, 'NEW_MARKER');
    const old = grabBlock(V108_SOURCE, 'OLD_BLOCK');
    const neu = grabBlock(V108_SOURCE, 'NEW_BLOCK');
    expect(marker).toBe('pontos de integracao/wiring');
    expect(neu).toContain(marker);
    expect(old).not.toContain(marker);
  });

  it('o NEW_BLOCK da V108 ataca os 2 modos de falha vistos (entry do pacote + cross-pacote)', () => {
    const neu = grabBlock(V108_SOURCE, 'NEW_BLOCK');
    // (a) ENTRY do pacote onde rotas/middleware sao registrados.
    expect(neu).toContain('ENTRY do pacote');
    expect(neu).toContain('index.ts');
    expect(neu).toContain('SEMPRE entra no writeSet');
    // (b) wiring cross-pacote (ex: a tela no renderer da s2 que falhou).
    expect(neu).toContain('cross-pacote');
    expect(neu).toContain('renderer');
  });

  it('o NEW_BLOCK preserva a guarda anti-over-scope com tie-breaker ASSIMETRICO', () => {
    const neu = grabBlock(V108_SOURCE, 'NEW_BLOCK');
    // Nao pode virar carta-branca: mantem o "minimo" e o nao-escopar-pacote-inteiro.
    expect(neu).toContain('MINIMO porem COMPLETO');
    expect(neu).toContain('isolacao/paralelismo');
    // Fix do review adversarial: o tie-breaker antigo ("prefira o LARGO / ou nenhum
    // hint") empurrava o planner para writeSet vazio/'**', que o host trata como
    // NAO-disjunto -> forca SEQUENCIAL (mata o paralelismo F5b). O novo e assimetrico:
    // na duvida, adicione o ARQUIVO LITERAL, nunca alargue para '**'/vazio.
    expect(neu).toContain('caminho LITERAL');
    expect(neu).toContain('NUNCA alargue');
    expect(neu).toContain('SEQUENCIAL');
    expect(neu).not.toContain('prefira o LARGO');
  });

  it('R10 metade 1: o NEW_BLOCK da V108 aparece VERBATIM no seed .ts (fresh installs)', () => {
    const neu = grabBlock(V108_SOURCE, 'NEW_BLOCK');
    // O backtick dos exemplos de glob aparece ESCAPADO (\`) no source da migration
    // (template-literal aninhado); no systemPrompt avaliado resolve para o literal.
    const neuLiteral = neu.replace(/\\`/g, '`');
    expect(dynamicWorkflowSprintPlanner.systemPrompt).toContain(neuLiteral);
  });

  it('idempotencia do UPDATE: o guard NOT LIKE %NEW_MARKER% impede re-aplicacao', () => {
    expect(V108_SOURCE).toContain('system_prompt LIKE ?');
    expect(V108_SOURCE).toContain('system_prompt NOT LIKE ?');
    expect(V108_SOURCE).toContain("WHERE id = 'dynamic-workflow-sprint-planner'");
    expect(V108_SOURCE).toContain('REPLACE(system_prompt');
  });

  it('zero em-dash (U+2014) no source da migration v108', () => {
    const EM_DASH = String.fromCharCode(0x2014);
    expect(V108_SOURCE).not.toContain(EM_DASH);
  });
});
