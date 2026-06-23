/**
 * dynamic-workflow-migration-v105.test.ts
 *
 * Gate do par R10 da V105 (reforco da secao "4. ESCOLHA DO ESPECIALISTA POR STACK"
 * do seed dynamic-workflow-sprint-planner): o planner DEVE escolher o melhor coder
 * especialista da lista FORNECIDA por stack, com o generico (dynamic-workflow-coder)
 * so como ULTIMO recurso.
 *
 * Prova as DUAS metades da regra R10 sem instanciar DB (ABI trap: better-sqlite3 e
 * buildado para Electron, vitest roda sob Node):
 *  - metade 1 (.ts, fresh installs): o NEW_BLOCK da V105 aparece VERBATIM no
 *    systemPrompt do seed (boot via reconcileSeedAgent INSERT-ONLY);
 *  - metade 2 (migration, DBs existentes): a cadeia compoe - o NEW_BLOCK da V104 e
 *    EXATAMENTE o OLD_BLOCK da V105 (a V105 roda DEPOIS da V104 e consome o estado
 *    que ela deixou), o NEW_MARKER da V105 e exclusivo do NEW (guard idempotente).
 *
 * Importa SO os modulos das migrations e o seed config (puros; `import type
 * Database` apaga o better-sqlite3 na compilacao). NUNCA importa db.ts.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { dynamicWorkflowSprintPlanner } from '../seed-agents/dynamic-workflow-sprint-planner';

// As migrations exportam SO a funcao (REPLACE cirurgico); os blocos OLD/NEW/MARKER
// sao const de modulo. Em vez de re-exporta-los (mudaria a API da migration), o
// teste le o SOURCE das migrations e extrai os template-literals por regex - mesmo
// espirito do migration-v83 que assere sobre o texto do SQL.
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

const V104_SOURCE = readMigration(
  'v104-dynamic-workflow-planner-validators-fixed.ts',
);
const V105_SOURCE = readMigration(
  'v105-dynamic-workflow-planner-coder-catalog.ts',
);

describe('migration v105 dynamic-workflow planner coder catalog (R10, sem DB)', () => {
  it('a cadeia compoe: V104.NEW_BLOCK e EXATAMENTE o V105.OLD_BLOCK (V105 roda depois)', () => {
    const v104New = grabBlock(V104_SOURCE, 'NEW_BLOCK');
    const v105Old = grabBlock(V105_SOURCE, 'OLD_BLOCK');
    expect(v105Old).toBe(v104New);
  });

  it('o NEW_MARKER da V105 e exclusivo do NEW (ausente no OLD): guard idempotente', () => {
    const marker = grabMarker(V105_SOURCE, 'NEW_MARKER');
    const old = grabBlock(V105_SOURCE, 'OLD_BLOCK');
    const neu = grabBlock(V105_SOURCE, 'NEW_BLOCK');
    expect(marker).toBe('FALLBACK DE ULTIMO RECURSO');
    expect(neu).toContain(marker);
    expect(old).not.toContain(marker);
  });

  it('a V105 PRESERVA o bullet de validatorAgentIds da V104 (replace coeso, nao apaga)', () => {
    const old = grabBlock(V105_SOURCE, 'OLD_BLOCK');
    const neu = grabBlock(V105_SOURCE, 'NEW_BLOCK');
    // O bullet "DEIXE validatorAgentIds VAZIO" (da V104) tem de sobreviver no NEW.
    expect(old).toContain('validatorAgentIds');
    expect(neu).toContain('validatorAgentIds');
    expect(neu).toContain('VAZIO');
  });

  it('o NEW_BLOCK da V105 elege o especialista por stack e marca o generico como fallback', () => {
    const neu = grabBlock(V105_SOURCE, 'NEW_BLOCK');
    expect(neu).toContain('Coders disponiveis');
    expect(neu).toContain('typescript-pro');
    expect(neu).toContain('electron-pro');
    expect(neu).toContain('frontend-developer');
    expect(neu).toContain('python-pro');
    // O generico vira ULTIMO recurso explicito.
    expect(neu).toContain('dynamic-workflow-coder');
    expect(neu).toContain('FALLBACK DE ULTIMO RECURSO');
  });

  it('R10 metade 1: o NEW_BLOCK da V105 aparece VERBATIM no seed .ts (fresh installs)', () => {
    const neu = grabBlock(V105_SOURCE, 'NEW_BLOCK');
    // O bloco e extraido do SOURCE da migration (texto cru), onde o backtick do id
    // `validatorAgentIds` aparece ESCAPADO (\`) por estar dentro de um template-
    // literal aninhado. Ja systemPrompt do seed e o valor AVALIADO: o mesmo backtick
    // resolve para o caractere literal. Normalizamos o escape do source antes de
    // comparar para provar a equivalencia byte-a-byte do TEXTO (nao do encoding).
    const neuLiteral = neu.replace(/\\`/g, '`');
    expect(dynamicWorkflowSprintPlanner.systemPrompt).toContain(neuLiteral);
  });

  it('idempotencia do UPDATE: o guard NOT LIKE %NEW_MARKER% impede re-aplicacao', () => {
    // O UPDATE so casa quando o OLD esta presente E o marcador AINDA NAO. Apos a
    // primeira aplicacao o marcador existe -> NOT LIKE falha -> no-op (sem dup).
    expect(V105_SOURCE).toContain('system_prompt LIKE ?');
    expect(V105_SOURCE).toContain('system_prompt NOT LIKE ?');
    expect(V105_SOURCE).toContain("WHERE id = 'dynamic-workflow-sprint-planner'");
    expect(V105_SOURCE).toContain('REPLACE(system_prompt');
  });

  it('zero em-dash (U+2014) no source da migration v105', () => {
    // Construido por charCode para nao colocar o caractere proibido neste arquivo
    // (mesma convencao do dynamic-workflow-seeds.test.ts).
    const EM_DASH = String.fromCharCode(0x2014);
    expect(V105_SOURCE).not.toContain(EM_DASH);
  });
});
