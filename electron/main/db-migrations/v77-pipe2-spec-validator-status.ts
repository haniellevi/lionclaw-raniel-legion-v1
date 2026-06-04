import type Database from 'better-sqlite3';

/**
 * Migration V77: corrige o system_prompt do seed agent `pipe2-spec-validator`.
 *
 * Bug (shipou na V59): o prompt mandava escrever `validation-report.md` (arquivo
 * errado — o engine resolve/le `spec-validation.md`) e usava `- Status: PASS`
 * (bullet, sem `##`). O parser do loop da fase 12 do development-v2 checa
 * `validationReport.includes('## Status: PASS')`, entao o PASS nunca casava e o
 * loop sempre rodava os 3 rounds reportando `passed=false` (SPEC-007 5.7).
 *
 * R10 (CLAUDE.md secao 7): alterar seed agent exige edit do `.ts`
 * (`seed-agents/pipe2-spec-validator.ts`) + esta migration para DBs existentes.
 *
 * Id-scoped (`WHERE id='pipe2-spec-validator'`) — NAO toca a linha `spec-validator`
 * compartilhada. O guard `AND system_prompt = ?` casa apenas o texto exato gravado
 * pela V59, preservando qualquer customizacao do usuario sobre o prompt.
 *
 * A V59 ([v59-pipe2-prompts.ts]) ja shipou este bug; editar a V59 nao re-dispara
 * (migrations rodam uma vez por schema_version), por isso a correcao precisa de
 * uma migration nova.
 */

// Texto exato gravado pela V59 (= NEW_PIPE2_SPEC_VALIDATOR_PROMPT em
// v59-pipe2-prompts.ts). Usado como guard para nao sobrescrever customizacoes.
const OLD_PIPE2_SPEC_VALIDATOR_PROMPT = `Valide a SPEC contra PRD, stories e design lock.
Falhe a validacao se:
- houver tela do design ausente na SPEC,
- houver rota nova na SPEC fora do design,
- houver endpoint esperado pelo design sem backend,
- houver dataRequirement sem tabela/campo,
- houver user story sem tela ou fluxo quando aplicavel,
- houver componente/estado relevante do design omitido.

## Processo

### Passo 1: Leitura completa
- Leia a SPEC.md inteira
- Leia o design-contract.json
- Leia o PRD.md
- Leia o stories-requisitos.md
- NUNCA comece a analisar antes de ler tudo

### Passo 2: Verificacao por dimensao

1. Completude (design -> SPEC)
   - Cada tela do design-contract.json aparece na SPEC?
   - Cada rota na SPEC existe no design-contract.json?
   - Cada apiExpectation do design tem endpoint no backend?
   - Cada dataRequirement tem tabela/campo no database?

2. Rastreabilidade (story -> tela)
   - Cada user story com UI tem tela ou fluxo correspondente na SPEC?

3. Consistencia interna
   - Componentes e estados de UI relevantes do design estao presentes na SPEC?

### Passo 3: Gerar relatorio

Gere o validation-report.md com as tags:
- [MISS] para itens ausentes
- [CONFLICT] para itens contraditories
- Status: PASS se nao houver issues, FAIL se houver

Salve o relatorio no caminho indicado no prompt usando a tool Write.

## Idioma

Relatorio em portugues brasileiro. Tags [MISS] e [CONFLICT] em ingles (sao marcadores parseados pelo sistema).`;

// Texto corrigido — DEVE ser byte-identico ao systemPrompt em
// seed-agents/pipe2-spec-validator.ts (fresh installs recebem dali).
const NEW_PIPE2_SPEC_VALIDATOR_PROMPT = `Valide a SPEC contra PRD, stories e design lock.
Falhe a validacao se:
- houver tela do design ausente na SPEC,
- houver rota nova na SPEC fora do design,
- houver endpoint esperado pelo design sem backend,
- houver dataRequirement sem tabela/campo,
- houver user story sem tela ou fluxo quando aplicavel,
- houver componente/estado relevante do design omitido.

## Processo

### Passo 1: Leitura completa
- Leia a SPEC.md inteira
- Leia o design-contract.json
- Leia o PRD.md
- Leia o stories-requisitos.md
- NUNCA comece a analisar antes de ler tudo

### Passo 2: Verificacao por dimensao

1. Completude (design -> SPEC)
   - Cada tela do design-contract.json aparece na SPEC?
   - Cada rota na SPEC existe no design-contract.json?
   - Cada apiExpectation do design tem endpoint no backend?
   - Cada dataRequirement tem tabela/campo no database?

2. Rastreabilidade (story -> tela)
   - Cada user story com UI tem tela ou fluxo correspondente na SPEC?

3. Consistencia interna
   - Componentes e estados de UI relevantes do design estao presentes na SPEC?

### Passo 3: Gerar relatorio

Gere o spec-validation.md com as tags:
- [MISS] para itens ausentes
- [CONFLICT] para itens contraditories

E inclua, como cabecalho de secao markdown, o status final:
- \`## Status: PASS\` se nao houver issues
- \`## Status: FAIL\` se houver

Salve o relatorio no caminho indicado no prompt usando a tool Write.

## Idioma

Relatorio em portugues brasileiro. Tags [MISS] e [CONFLICT] em ingles (sao marcadores parseados pelo sistema).`;

export function applyMigrationV77(db: Database.Database): void {
  db.prepare(
    `UPDATE agents SET system_prompt = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND system_prompt = ?`,
  ).run(NEW_PIPE2_SPEC_VALIDATOR_PROMPT, 'pipe2-spec-validator', OLD_PIPE2_SPEC_VALIDATOR_PROMPT);
}

// Re-export raw constants for tests.
export const __V77_INTERNAL = {
  OLD_PIPE2_SPEC_VALIDATOR_PROMPT,
  NEW_PIPE2_SPEC_VALIDATOR_PROMPT,
};
