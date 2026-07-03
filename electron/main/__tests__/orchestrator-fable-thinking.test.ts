/**
 * orchestrator-fable-thinking.test.ts
 *
 * Sprint S2 (I7-AC5 / W3, spec-drive-ux-pack rev5) — assertion do caminho do
 * ORQUESTRADOR: orchestrator.ts envia `effort` e NUNCA envia `thinking` nas
 * options do query() do Agent SDK. Como a familia claude-fable-* rejeita o
 * param `thinking` (adaptive thinking sempre ligado), qualquer regressao
 * futura que adicione `thinking` ao orquestrador quebraria o chat com Fable 5.
 *
 * W3: NENHUMA mudanca de codigo em orchestrator.ts — este teste e a protecao.
 *
 * Estrategia: assertion de fonte (mesmo padrao de caller-permission-snapshot):
 * orchestrator.ts importa db.ts/better-sqlite3 (ABI Electron) e nao pode ser
 * importado sob Node; o invariante e estrutural e verificavel no texto.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

const orchestratorPath = path.resolve(__dirname, '../orchestrator.ts');
const source = readFileSync(orchestratorPath, 'utf-8');

describe('I7/W3 — orquestrador nao envia thinking (envia effort)', () => {
  it('orchestrator.ts envia effort nas options do query() (orchestratorEffort)', () => {
    // O caminho claude-sdk do chat resolve o effort de settings e injeta nas options.
    expect(source).toMatch(/effort:\s*orchestratorEffort/);
  });

  it('orchestrator.ts NAO contem nenhuma propriedade `thinking:` (protecao Fable 5)', () => {
    // Se este teste falhar: alguem adicionou `thinking` ao caminho do
    // orquestrador. A familia claude-fable-* REJEITA o param thinking
    // (enabled E disabled) — e obrigatorio omitir a chave para esses modelos
    // (ver guard em agent-runtime/cloud-executor.ts, buildClaudeQueryOptions).
    expect(source).not.toMatch(/['"]?\bthinking\b['"]?\s*:/);
  });

  it('orchestrator.ts nao monta thinking indireto via budgetTokens/thinkingBudget', () => {
    expect(source).not.toMatch(/budgetTokens/);
    expect(source).not.toMatch(/thinkingBudget/);
  });
});
