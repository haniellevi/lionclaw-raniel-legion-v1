/**
 * dynamic-workflow-migration-v113.test.ts
 *
 * Gate do par R10 da V113 (F2-S7, CORRIGIDA na rodada 1 do fix): o Builder passa a
 * EMITIR, no .js gerado, 1 no REFUTER por sprint/rodada que JULGA SO os findings dos
 * VALIDADORES por evidencia; a convergencia vira o AND de DUAS condicoes INDEPENDENTES
 * (SPEC §4.3) - green-check do host VERDE (green.ok, gate DETERMINISTICO nao-refutavel)
 * E zero P1/P2 confirmado-real do refuter; refuter null e FAIL-CLOSED. A V113 SUBSTITUI
 * a secao do green-check da V111 (que ensinava a MESCLAR os findings do host no refuter -
 * a REGRESSAO corrigida) pela versao com green.ok como gate separado, e injeta a secao
 * do refute. Sem ensinar o Builder, o .js gerado nunca roda o refuter e a convergencia
 * volta a contar palpite cru (ou pior, deixa o LLM descartar build vermelho).
 *
 * Prova as DUAS metades da R10 sem instanciar DB (ABI trap):
 *  - metade 1 (.ts, fresh installs): o NEW_SECTION aparece VERBATIM no systemPrompt do
 *    seed dynamic-workflow-builder;
 *  - metade 2 (migration, DBs existentes): o OLD_SECTION ancora na secao do green-check
 *    EXATAMENTE como a V111 a inseriu, e o NEW_MARKER e exclusivo do NEW (guard idempotente).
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

const V113_SOURCE = readMigration('v113-dynamic-workflow-builder-refute.ts');
const V111_SOURCE = readMigration('v111-dynamic-workflow-builder-green-check.ts');

describe('migration v113 dynamic-workflow builder refute no dev-loop (R10, sem DB)', () => {
  it('R10 metade 1: a V114 SUPERSEDE partes da secao da V113 no seed; o nucleo da V113 sobrevive', () => {
    // A V114 (fix 2x P1 da revisao externa) reescreveu, DENTRO da secao que a V113 inseriu,
    // o bullet do green-check (ganhou sprintIndex) e a regra de correlacao do refute (de
    // "por where" para "por id estavel"). Logo o NEW_SECTION da V113 NAO aparece mais
    // VERBATIM no seed (fresh installs pegam a versao V114). No CHAIN de DBs existentes:
    // V110 -> V111 -> V113 (insere refute) -> V114 (corrige cwd + id); a V113 segue valida
    // como passo intermediario. Aqui provamos: (a) o ensino antigo trocado pela V114 NAO
    // sobrevive no seed; (b) o NUCLEO ESTAVEL da V113 (green.ok gate, AND de 2, fail-closed)
    // segue verbatim; (c) as supersessions da V114 estao presentes.
    const neu = grabBlock(V113_SOURCE, 'NEW_SECTION');
    expect(neu).toContain('por where/ref, 1:1'); // ensino antigo vivia no NEW da V113
    expect(dynamicWorkflowBuilder.systemPrompt).not.toContain('por where/ref, 1:1'); // trocado pela V114
    expect(dynamicWorkflowBuilder.systemPrompt).toContain('green-check do host VERDE (green.ok, gate deterministico)');
    expect(dynamicWorkflowBuilder.systemPrompt).toContain('AND de DUAS condicoes INDEPENDENTES');
    expect(dynamicWorkflowBuilder.systemPrompt).toContain('FAIL-CLOSED');
    expect(dynamicWorkflowBuilder.systemPrompt).toContain('correlaciona por ID ESTAVEL'); // supersession V114
    expect(dynamicWorkflowBuilder.systemPrompt).toContain('SEMPRE passe o sprintIndex'); // supersession V114
  });

  it('o OLD_SECTION ancora na secao do green-check da V111 (REPLACE substitui a secao inteira)', () => {
    const oldSection = grabBlock(V113_SOURCE, 'OLD_SECTION');
    const newSection = grabBlock(V113_SOURCE, 'NEW_SECTION');
    // A V113 SUBSTITUI a secao do green-check da V111 INTEIRA (que ensinava a MESCLAR os
    // findings do host no refuter - a REGRESSAO corrigida). A ancora OLD inclui o ensino
    // antigo de MESCLAR ("MESCLAR os findings dela no MESMO set de convergencia") + o
    // cabecalho das Regras; o NEW troca o green-check e injeta o refute, mantendo o cabecalho.
    expect(oldSection).toContain('MESCLAR os findings dela no MESMO set de convergencia');
    expect(oldSection).toContain('## Regras do workflow.js (subset ESM restrito)');
    // O ensino antigo de MESCLAR (a regressao) NAO sobrevive no NEW corrigido nem no seed.
    expect(newSection).not.toContain('MESCLAR os findings dela no MESMO set de convergencia');
    expect(dynamicWorkflowBuilder.systemPrompt).not.toContain('MESCLAR os findings dela no MESMO set de convergencia');
    // O cabecalho das Regras (suffix da ancora) sobrevive no NEW e no seed POS-V113.
    expect(newSection).toContain('## Regras do workflow.js (subset ESM restrito)');
    expect(dynamicWorkflowBuilder.systemPrompt).toContain('## Regras do workflow.js (subset ESM restrito)');
  });

  it('o OLD_SECTION da V113 e EXATAMENTE o NEW_SECTION da V111 (sem drift na cadeia v111->v113)', () => {
    // Se a secao green-check que a V111 INSERE divergir um byte do OLD_SECTION que a
    // V113 procura, o REPLACE da V113 vira no-op silencioso em DBs que passaram pela
    // V111 (o ensino antigo de MESCLAR sobreviveria). Esta assercao prova que a ancora
    // da V113 acompanha exatamente o que a V111 grava (a cadeia v110->v111->v113 e solida).
    const v111New = grabBlock(V111_SOURCE, 'NEW_SECTION');
    const v113Old = grabBlock(V113_SOURCE, 'OLD_SECTION');
    expect(v111New).toContain(v113Old);
  });

  it('o NEW_MARKER (frase corrigida do green.ok gate) e exclusivo do NEW: guard idempotente', () => {
    const marker = grabMarker(V113_SOURCE, 'NEW_MARKER');
    const oldSection = grabBlock(V113_SOURCE, 'OLD_SECTION');
    const newSection = grabBlock(V113_SOURCE, 'NEW_SECTION');
    expect(marker).toBe('green-check do host VERDE (green.ok, gate deterministico)');
    expect(newSection).toContain(marker);
    expect(oldSection).not.toContain(marker);
  });

  it('o comportamento muda: refuter julga SO validadores; green.ok e gate separado; fail-closed', () => {
    const neu = grabBlock(V113_SOURCE, 'NEW_SECTION');
    expect(neu).toContain('no REFUTER');
    expect(neu).toContain('schemas/refute.schema.json');
    expect(neu).toContain("verdict==='real'");
    expect(neu).toContain('severityConfirmada em {P1,P2}');
    // SEQUENCIA OBRIGATORIA: P2-bloqueante so volta JUNTO com o refuter.
    expect(neu).toContain('SEQUENCIA OBRIGATORIA');
    // Q3 cravado: refute NAO rebaixa severidade (so confirma/descarta).
    expect(neu).toContain('NAO rebaixa severidade');
    // FIX P1 #1: green.ok e gate DETERMINISTICO SEPARADO - greenCheckFindings NAO entram no refuter.
    expect(neu).toContain('gate DETERMINISTICO SEPARADO');
    expect(neu).toContain('NAO entram no refuter');
    expect(neu).toContain('AND de DUAS condicoes INDEPENDENTES');
    // FIX P1 #2: refuter null e FAIL-CLOSED (nunca auto-converge).
    expect(neu).toContain('FAIL-CLOSED');
    expect(neu).toContain('NAO pode auto-convergir a sprint');
  });

  it('idempotencia + alvo: UPDATE em dynamic-workflow-builder com guard NOT LIKE', () => {
    expect(V113_SOURCE).toContain("WHERE id = 'dynamic-workflow-builder'");
    expect(V113_SOURCE).toContain('REPLACE(system_prompt');
    expect(V113_SOURCE).toContain('system_prompt LIKE ?');
    expect(V113_SOURCE).toContain('system_prompt NOT LIKE ?');
    const updateCount = (V113_SOURCE.match(/UPDATE agents SET system_prompt = REPLACE/g) || []).length;
    expect(updateCount).toBe(1);
  });

  it('zero em-dash (U+2014) no source da migration v113', () => {
    const EM_DASH = String.fromCharCode(0x2014);
    expect(V113_SOURCE).not.toContain(EM_DASH);
  });
});
