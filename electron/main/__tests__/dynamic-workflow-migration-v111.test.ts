/**
 * dynamic-workflow-migration-v111.test.ts
 *
 * Gate do par R10 da V111 (F1-S4): o Builder passa a EMITIR a chamada de greenCheck()
 * no dev-loop do .js gerado e a MESCLAR os findings do host no set de convergencia
 * ANTES do devBlockersOf. A primitiva HOST greenCheck() (F1-S3) ja existe no ctx;
 * faltava ensinar o Builder a gera-la (senao o .js nunca chama e o vermelho do host
 * nunca entra na convergencia).
 *
 * Prova as DUAS metades da R10 sem instanciar DB (ABI trap):
 *  - metade 1 (.ts, fresh installs): os NEW_BLOCKs aparecem VERBATIM no systemPrompt
 *    do seed dynamic-workflow-builder;
 *  - metade 2 (migration, DBs existentes): os OLD_BLOCKs ancoram em texto que JA
 *    existe no estado POS-V110 do seed, e o NEW_MARKER e exclusivo do NEW (guard
 *    idempotente).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { dynamicWorkflowBuilder } from '../seed-agents/dynamic-workflow-builder';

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

function grabMarker(source: string, name: string): string {
  const match = source.match(new RegExp('const ' + name + " = '([^']*)';"));
  if (!match) throw new Error('marcador ' + name + ' nao encontrado');
  return match[1];
}

const V111_SOURCE = readMigration('v111-dynamic-workflow-builder-green-check.ts');

describe('migration v111 dynamic-workflow builder green-check no dev-loop (R10, sem DB)', () => {
  it('R10 metade 1: a V113 (FIX F2-S7) SUPERSEDE a secao green-check da V111 no seed .ts', () => {
    // A V111 inseriu a secao "Green-check ... MESCLAR os findings no MESMO set de
    // convergencia": esse era o ensino que a FIX F2-S7 (V113) corrigiu, pois deixava o
    // green-check do host ser refutado por um LLM. A V113 REESCREVE a secao do green-check
    // (green.ok vira gate DETERMINISTICO separado) e injeta o refute. Logo o ensino antigo
    // de MESCLAR NAO sobrevive mais no seed .ts (fresh installs pegam a versao V113).
    // No CHAIN de DBs existentes: V110 -> V111 (insere green-check antigo) -> V113
    // (substitui pela versao corrigida); a V111 segue valida como passo intermediario.
    const neu = grabBlock(V111_SOURCE, 'NEW_SECTION');
    expect(neu).toContain('MESCLAR os findings dela no MESMO set de convergencia');
    // O ensino antigo (regressao) foi removido do seed pela V113.
    expect(dynamicWorkflowBuilder.systemPrompt).not.toContain(
      'MESCLAR os findings dela no MESMO set de convergencia',
    );
    // O seed atual tem a secao green-check CORRIGIDA (green.ok como gate deterministico).
    expect(dynamicWorkflowBuilder.systemPrompt).toContain(
      'green-check do host VERDE (green.ok, gate deterministico)',
    );
  });

  it('R10 metade 1: o NEW_PRIMITIVES aparece VERBATIM no seed .ts (greenCheck no ctx)', () => {
    const neu = grabBlock(V111_SOURCE, 'NEW_PRIMITIVES');
    expect(dynamicWorkflowBuilder.systemPrompt).toContain(neu);
  });

  it('os OLD_BLOCKs (ancora) existem no seed e sao substring dos NEW (REPLACE compoe)', () => {
    const oldSection = grabBlock(V111_SOURCE, 'OLD_SECTION');
    const newSection = grabBlock(V111_SOURCE, 'NEW_SECTION');
    const oldPrim = grabBlock(V111_SOURCE, 'OLD_PRIMITIVES');
    const newPrim = grabBlock(V111_SOURCE, 'NEW_PRIMITIVES');
    // A ancora da SECTION (estado POS-V110) e substring do NEW (o NEW so insere
    // a secao nova ENTRE a frase final e o cabecalho das Regras do workflow.js).
    expect(newSection).toContain(oldSection.replace('\n\n## Regras do workflow.js (subset ESM restrito)', ''));
    expect(newSection).toContain('## Regras do workflow.js (subset ESM restrito)');
    // A ancora dos PRIMITIVES e prefixo do NEW (o NEW so acrescenta greenCheck).
    expect(newPrim).toContain(oldPrim.replace('.', ''));
  });

  it('o NEW_MARKER e exclusivo do NEW (ausente nos OLD): guard idempotente', () => {
    const marker = grabMarker(V111_SOURCE, 'NEW_MARKER');
    const oldSection = grabBlock(V111_SOURCE, 'OLD_SECTION');
    const newSection = grabBlock(V111_SOURCE, 'NEW_SECTION');
    expect(marker).toBe('Green-check objetivo por rodada (host; obrigatorio no dev-loop)');
    expect(newSection).toContain(marker);
    expect(oldSection).not.toContain(marker);
  });

  it('o comportamento muda: a secao manda o .js chamar greenCheck e mesclar antes do devBlockersOf', () => {
    const neu = grabBlock(V111_SOURCE, 'NEW_SECTION');
    expect(neu).toContain('greenCheck()');
    expect(neu).toContain('NAO-BLOQUEANTE');
    // A forma exata do merge (grupo { findings }) tem que ser instruida: findings
    // crus seriam engolidos pelo dedupeFindings (P2 do validador de plano).
    expect(neu).toContain('dedupeFindings([...validators, { findings: greenCheckFindings }])');
    expect(neu).toContain('ANTES de calcular const blockers = devBlockersOf(findings)');
    // Q1 da SPEC: build caro so na rodada candidata a convergencia.
    expect(neu).toContain('arg.final===true');
  });

  it('idempotencia + alvo: DOIS UPDATEs em dynamic-workflow-builder com guard NOT LIKE', () => {
    expect(V111_SOURCE).toContain("WHERE id = 'dynamic-workflow-builder'");
    expect(V111_SOURCE).toContain('REPLACE(system_prompt');
    expect(V111_SOURCE).toContain('system_prompt LIKE ?');
    expect(V111_SOURCE).toContain('system_prompt NOT LIKE ?');
    // Dois REPLACEs: a secao nova + a mencao de greenCheck na lista de primitivas.
    const updateCount = (V111_SOURCE.match(/UPDATE agents SET system_prompt = REPLACE/g) || []).length;
    expect(updateCount).toBe(2);
  });

  it('zero em-dash (U+2014) no source da migration v111', () => {
    const EM_DASH = String.fromCharCode(0x2014);
    expect(V111_SOURCE).not.toContain(EM_DASH);
  });
});
