/**
 * plan-schema.ts (SPEC-010 redesign, sec 4 / 4.1)
 *
 * Schema de saida dos 3 validadores adversariais de PLANO
 * (`dynamic-workflow-plan-validator-coverage/topology/criteria`). PROPRIO do
 * dominio (nao o FINDINGS_SCHEMA dos validadores de CODIGO): aquele
 * (`VALIDATOR_SCHEMA` em `templates/adversarial-feature-delivery.ts`) reporta
 * sobre a IMPLEMENTACAO; este reporta sobre o PLANO de sprints (a decomposicao,
 * antes de existir codigo).
 *
 * Mesma forma dos schemas seed do template (JSON Schema draft-07, objeto no topo
 * com `verdict` + `findings[]` de `severity/where/problem/fix`), para casar com a
 * camada de structured output do node runner (`workflow-schema.ts`,
 * `resolveStructuredOutput`): a strategy `forced-tool` (cloud/claude-compat) ou
 * `parse-repair` (codex/local) valida o retorno contra este schema e repromptar
 * no mismatch. O `verdict` aceita 'pass' | 'fail' | 'needs-work' (mesmo enum do
 * VALIDATOR_SCHEMA de codigo); P1/P2 sao os findings ACIONAVEIS que disparam o
 * re-plan do Sprint Planner (sec 4).
 *
 * Modulo PURO/folha: nao importa db.ts, executors nem o SDK. So o objeto schema.
 */

/**
 * PLAN_FINDINGS_SCHEMA (sec 4/4.1): retorno dos validadores de PLANO. `verdict` +
 * `findings[]` com `severity/where/problem/fix`. P1/P2 sao os acionaveis que
 * alimentam o re-plan do Sprint Planner. `where` aponta a SPEC, a sprint, a
 * feature, a aresta de dependencia ou o agente afetado (nao um arquivo:linha de
 * codigo, que ainda nao existe).
 */
export const PLAN_FINDINGS_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  required: ['verdict', 'findings'],
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail', 'needs-work'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'where', 'problem'],
        additionalProperties: false,
        properties: {
          severity: { type: 'string', enum: ['P1', 'P2', 'P3'] },
          where: { type: 'string' },
          problem: { type: 'string' },
          fix: { type: 'string' },
        },
      },
    },
  },
} as const;

/** Nome de arquivo do schema (referenciado por `schemaRef` no manifest). */
export const PLAN_FINDINGS_SCHEMA_REF = 'plan-findings.schema.json';
