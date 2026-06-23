/**
 * dynamic-workflows/templates/adversarial-feature-delivery.ts
 *
 * Fonte BUNDLED do primeiro template oficial PLAN-DRIVEN (SPEC-010 redesign,
 * sec 2/4/5/5.1/6):
 *
 *   Planejamento: planner -> validateSprintPlan -> 3 plan-validators paralelos ->
 *                 re-plan bounded (maxPlanRounds) -> materializeSprintPlan
 *   Desenvolvimento: por sprint, na ordem -> coder especialista -> validadores
 *                 adversariais paralelos -> fix loop bounded (maxDevRounds)
 *   Entrega: gate de entrega (humano OU orquestrador, por autonomia) -> artifact
 *
 * Este modulo e um HELPER DE BOOTSTRAP (R2-F1 do SPRINTS.md), NAO o artefato
 * canonico. Ele carrega, na forma de constantes literais, o conteudo do pacote:
 *
 *   - `WORKFLOW_JS_SOURCE`     -> texto literal de workflow.js (subset ESM, 7.1),
 *                                 agora PLAN-DRIVEN e DETERMINISTICO (sec 2);
 *   - `WORKFLOW_MANIFEST`      -> manifest template (o CONTRATO, 6.3). Pre-expande
 *                                 SO os nodes de PLANEJAMENTO por rodada ate
 *                                 maxPlanRounds (planner-rN + 3 plan-validators-rN
 *                                 + grupo paralelo); os nodes de DEV NAO entram no
 *                                 manifest do build - sao MATERIALIZADOS em runtime
 *                                 por materializeSprintPlan (sec 5.1);
 *   - `WORKFLOW_SCHEMAS`       -> schemas seed (sprint-plan/plan-findings/impl/
 *                                 validator/gate, 3.2);
 *   - `TEMPLATE_JSON`          -> { name, version } SEMVER (22.4).
 *
 * O artefato CANONICO (o que a spec 22.4 exige versionado em
 * `.lionclaw/workflow-templates/`) e SEMEADO em disco por
 * `templates/index.ts:ensureWorkflowTemplatesSeeded` a partir destas constantes.
 * O builder (S13) consome o artefato SEMEADO, nunca este bundle direto - assim a
 * edicao do usuario sobrevive (espirito INSERT-only do reconcileSeedAgent).
 *
 * Decisao de fidelidade: o manifest e construido programaticamente (loop de 0 a
 * MAX_PLAN_ROUNDS-1) para garantir que os ids pre-expandidos batam EXATAMENTE com
 * os ids que o workflow.js gera em runtime na fase de PLANEJAMENTO
 * (`planner-r${round}`, `plan-validator-coverage-r${round}`, etc, grupo
 * `plan-validators-r${round}`). Os nodes de DEV nao sao pre-expandidos: o plano
 * (numero de sprints) so existe em runtime; a fabrica `buildSprintNodes` (C2) os
 * cria seguindo o CONTRATO DE IDS documentado abaixo, e materializeSprintPlan os
 * valida como pacote runtime antes de inserir no manifest (sec 5.1).
 *
 * ABI-safe: zero import de db.ts / better-sqlite3 / electron. Tipos puros.
 */

import { DYNAMIC_WORKFLOW_SPRINT_PLANNER_ID } from '../../seed-agents/dynamic-workflow-sprint-planner';
import { DYNAMIC_WORKFLOW_PLAN_VALIDATOR_COVERAGE_ID } from '../../seed-agents/dynamic-workflow-plan-validator-coverage';
import { DYNAMIC_WORKFLOW_PLAN_VALIDATOR_TOPOLOGY_ID } from '../../seed-agents/dynamic-workflow-plan-validator-topology';
import { DYNAMIC_WORKFLOW_PLAN_VALIDATOR_CRITERIA_ID } from '../../seed-agents/dynamic-workflow-plan-validator-criteria';
import { DYNAMIC_WORKFLOW_CODER_ID } from '../../seed-agents/dynamic-workflow-coder';
import { DYNAMIC_WORKFLOW_FIXER_ID } from '../../seed-agents/dynamic-workflow-fixer';
import { DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID } from '../../seed-agents/dynamic-workflow-validator-spec';
import { DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID } from '../../seed-agents/dynamic-workflow-validator-regression';
import { DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID } from '../../seed-agents/dynamic-workflow-validator-tests';
import { DYNAMIC_WORKFLOW_REFUTER_ID } from '../../seed-agents/dynamic-workflow-refuter';
import { PLAN_FINDINGS_SCHEMA, PLAN_FINDINGS_SCHEMA_REF } from '../plan-schema';

/** Nome canonico do template (bate com meta.name do workflow.js e template.json). */
export const ADVERSARIAL_FEATURE_DELIVERY_NAME = 'adversarial-feature-delivery';

/** Versao SEMVER do artefato seed (22.4). Subir aqui = nova versao do template.
 *  2.6.0: fix 2x P1 da revisao externa - greenCheck recebe sprintIndex (roda na worktree
 *  DEDICADA da sprint paralela, nao no repoRoot) e a correlacao do refuter passa a ser por
 *  ID ESTAVEL do finding (nao por where, que colidia e descartava o finding errado).
 *  2.5.0: dev-loop roda o no refuter (read-only, batch) por rodada que julga SO os
 *  findings dos VALIDADORES read-only; a convergencia e o AND de DUAS condicoes
 *  INDEPENDENTES (SPEC §4.3) - green-check do host VERDE (green.ok, gate deterministico
 *  nao-refutavel) E zero P1/P2 confirmado-real do refuter (P3 advisory); refuter null/
 *  ausente e FAIL-CLOSED (nunca auto-converge) - F2-S7. 2.4.0: dev-loop chama
 *  greenCheck() por rodada e mescla os findings do host no set de convergencia ANTES
 *  do devBlockersOf (green-check objetivo, F1-S4). 2.3.0: dev-loop converge por
 *  P1-only + coder de rodada >0 recebe os findings anteriores. 2.2.0: user-message do
 *  planner ecoa a regra de writeSetHint (integracao/entry + tie-breaker assimetrico),
 *  espelhando o system prompt (par do fix B / V108). */
export const ADVERSARIAL_FEATURE_DELIVERY_VERSION = '2.6.0';

/**
 * Numero maximo de rodadas de RE-PLAN (sec 4/6, constante do manifest). DEVE bater
 * com o `MAX_PLAN_ROUNDS` literal dentro de WORKFLOW_JS_SOURCE: e o que define
 * quantos node ids de planejamento (planner + 3 plan-validators) sao pre-expandidos
 * no manifest do build. Liveness: re-plan nao-convergente escala pro humano.
 */
export const ADVERSARIAL_FEATURE_DELIVERY_MAX_PLAN_ROUNDS = 3;

/**
 * Numero maximo de rodadas do fix loop POR SPRINT (sec 6, constante do manifest).
 * Default do `PlannedSprint.maxRounds` quando o Planner omite (sec 3.1). Os nodes
 * de dev sao materializados em runtime, entao este valor so dimensiona os ids
 * `*-s{S}-r{R}` que a fabrica `buildSprintNodes` (C2) cria; o `.js` clampa o loop
 * por `maxDevRounds` (do manifest/config). Liveness: estouro escala pro humano.
 */
export const ADVERSARIAL_FEATURE_DELIVERY_MAX_DEV_ROUNDS = 3;

/**
 * Cap de sprints paralelas por batch no `.js` (SPEC F5b / D-2: "cap 3 sprints
 * paralelas"). Espelha `WORKFLOW_PARALLEL_SPRINT_CAP` do host (a particao ja
 * respeita o mesmo cap; o `maxConcurrency` do `parallel()` aqui e cinto-e-
 * suspensorio). Interpolado LITERAL no `WORKFLOW_JS_SOURCE` (o sandbox nao
 * importa o host). Manter alinhado com o host.
 */
const WORKFLOW_PARALLEL_SPRINT_CAP_LITERAL = 3;

// ---------------------------------------------------------------------------
// CONTRATO DE IDS dos nodes de DESENVOLVIMENTO (sec 5.1; fabrica buildSprintNodes
// C2 segue EXATAMENTE este contrato).
//
// Os nodes de DEV NAO entram no manifest do build (o plano so existe em runtime):
// materializeSprintPlan -> buildSprintNodes os cria a partir do plano JA validado.
// Para que (a) os ids batam entre o `.js`, a fabrica e o manifest expandido e
// (b) a UI agrupe por sprint depois rodada SEM regex (sec 9.5), os ids seguem um
// formato FIXO, com metadata explicita `sprintId='s{S}'` e `roundIndex=R`:
//
//   coder      -> `coder-s{S}-r{R}`        (writer; r0 = implementacao inicial)
//   validator  -> `validator-{i}-s{S}-r{R}` (read-only; um por agente, paralelo)
//   fix        -> `fix-s{S}-r{R}`           (writer; aplica os findings da rodada)
//
// onde {S} = indice 0-based da sprint (PlannedSprint.index, ex: s0, s1, ...),
//       {R} = indice 0-based da rodada do fix loop (0..maxDevRounds-1),
//      {i}  = indice 0-based do validador em `PlannedSprint.validatorAgentIds`.
//
// O contrato dos validadores de DEV e por INDICE (nao por eixo fixo): a SPEC sec
// 3.1 + D-3 permitem validadores TROCAVEIS por sprint, entao o Planner escolhe
// quantos e quais agentes em `validatorAgentIds` (default = os 3 de codigo, sec
// 4.1). O id `validator-{i}-...` e estavel/agnostico ao agente; a fabrica
// `buildSprintNodes` (C2) cria UM node por agente daquele array.
//
// O `sprintId` da metadata e literalmente `s{index}` (DEV_SPRINT_ID(index)); o
// `roundIndex` da metadata e R. Estes helpers sao a FONTE UNICA do formato:
// o `.js`, a fabrica (C2) e qualquer asserção de teste os reusam, nunca
// re-derivam por concatenacao ad-hoc.
// ---------------------------------------------------------------------------

/**
 * Validadores de CODIGO DEFAULT por sprint (os 3 validadores de codigo existentes,
 * sec 4.1). E o default de `PlannedSprint.validatorAgentIds` quando o Planner nao
 * especifica (preenchido por validateSprintPlan, sec 3.1). A fabrica `buildSprintNodes`
 * (C2) NAO usa esta lista para montar os nodes - ela materializa UM validador por
 * agente em `sprint.validatorAgentIds` (que ja pode ter sido customizado, D-3). Esta
 * constante e SO a fonte do default, exposta para o normalize de plano reusar sem
 * re-derivar o nome do seed.
 */
export const DEV_DEFAULT_VALIDATOR_AGENT_IDS: readonly string[] = [
  DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID,
  DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID,
  DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID,
] as const;

/**
 * Coder/fixer GENERICOS de fallback (sec 3.1/4.1): o Planner atribui o especialista
 * por stack em `PlannedSprint.coderAgentId`; quando nenhum especialista cobre a
 * stack, usa este coder generico. A fabrica `buildSprintNodes` (C2) materializa os
 * nodes de coder/fix com o `coderAgentId` do plano (o fixer reusa o coder da sprint
 * no fix loop). Estes ids ficam expostos para o fallback determinar o default sem
 * re-derivar o nome do seed.
 */
export const DEV_DEFAULT_CODER_AGENT_ID = DYNAMIC_WORKFLOW_CODER_ID;
export const DEV_DEFAULT_FIXER_AGENT_ID = DYNAMIC_WORKFLOW_FIXER_ID;

/**
 * agentId do REFUTER (Fase 2, F2-S6/F2-S7): o no de agente read-only (batch) que
 * julga os findings dos validadores de codigo + a saida do green-check por evidencia
 * (verdict real|ruido + severityConfirmada). FONTE UNICA do id; a fabrica
 * `buildDevSprintNodes` materializa o no refuter com ESTE agentId e o `.js` o chama
 * por sprint/rodada. Casa com o id exportado pelo seed dynamic-workflow-refuter (F2-S6).
 */
export const DEV_REFUTER_AGENT_ID = DYNAMIC_WORKFLOW_REFUTER_ID;

/** sprintId canonico de uma sprint pelo seu index 0-based (`s0`, `s1`...). */
export function devSprintId(sprintIndex: number): string {
  return `s${sprintIndex}`;
}

/** Id do node coder de uma sprint+rodada (`coder-s{S}-r{R}`). */
export function devCoderNodeId(sprintIndex: number, round: number): string {
  return `coder-${devSprintId(sprintIndex)}-r${round}`;
}

// ---------------------------------------------------------------------------
// SM-49 (entrega: reject volta pro dev / redev): ids dos nodes de RE-DEV de uma
// sprint. Um redev e uma rodada ADICIONAL do fix loop da sprint, rodada SO quando
// o humano/orquestrador responde o gate de ENTREGA com `{ action: 'redev' }` (ou
// reject, convertido em redev pelo runner - espelho do SM-20 no plan-review). O
// node-id ganha um SUFIXO de redev (`-redev{N}`, N 1-based) para NUNCA colidir com
// os ids do fix loop automatico (`coder-s{S}-r{R}`); cada redev tem seu proprio
// mini fix loop interno (`-r{R}`). Pre-expandidos no manifest (ate MAX_DEV_ROUNDS
// redevs por sprint, cada um ate MAX_DEV_ROUNDS rodadas internas) para o host
// nunca ver `node-not-in-manifest` ao executar o redev do `.js`.
//
// CONTRATO (espelha o do fix loop, com a TAG de redev injetada):
//   coder      -> `coder-s{S}-redev{N}-r{R}`
//   validator  -> `validator-{i}-s{S}-redev{N}-r{R}`
//   fix        -> `fix-s{S}-redev{N}-r{R}`
//   grupo      -> `dev-validators-s{S}-redev{N}-r{R}`
// onde {N} = indice 1-based do redev (redev1, redev2, ...), distinto das rodadas
// do fix loop automatico.
// ---------------------------------------------------------------------------

/** Tag de rodada de redev de uma sprint (`-redev{N}`); vazia = fix loop automatico. */
export function devRedevTag(redevRound: number): string {
  return redevRound > 0 ? `-redev${redevRound}` : '';
}

/** Id do node coder de um redev de uma sprint+rodada interna (`coder-s{S}-redev{N}-r{R}`). */
export function devRedevCoderNodeId(
  sprintIndex: number,
  redevRound: number,
  round: number,
): string {
  return `coder-${devSprintId(sprintIndex)}${devRedevTag(redevRound)}-r${round}`;
}

/** Id do node validador de um redev pelo INDICE do validador (`validator-{i}-s{S}-redev{N}-r{R}`). */
export function devRedevValidatorNodeId(
  validatorIndex: number,
  sprintIndex: number,
  redevRound: number,
  round: number,
): string {
  return `validator-${validatorIndex}-${devSprintId(sprintIndex)}${devRedevTag(redevRound)}-r${round}`;
}

/** Os ids de validador de um redev de uma sprint+rodada interna, UM por agente. */
export function devRedevRoundValidatorNodeIds(
  sprintIndex: number,
  redevRound: number,
  round: number,
  validatorCount: number,
): string[] {
  const ids: string[] = [];
  for (let i = 0; i < validatorCount; i++) {
    ids.push(devRedevValidatorNodeId(i, sprintIndex, redevRound, round));
  }
  return ids;
}

/** Id do node fix de um redev de uma sprint+rodada interna (`fix-s{S}-redev{N}-r{R}`). */
export function devRedevFixNodeId(
  sprintIndex: number,
  redevRound: number,
  round: number,
): string {
  return `fix-${devSprintId(sprintIndex)}${devRedevTag(redevRound)}-r${round}`;
}

/** Id do grupo paralelo de validadores de um redev de uma sprint+rodada interna. */
export function devRedevValidatorGroupId(
  sprintIndex: number,
  redevRound: number,
  round: number,
): string {
  return `dev-validators-${devSprintId(sprintIndex)}${devRedevTag(redevRound)}-r${round}`;
}

/** Id do node refuter de um redev de uma sprint+rodada interna (`refuter-s{S}-redev{N}-r{R}`). */
export function devRedevRefuterNodeId(
  sprintIndex: number,
  redevRound: number,
  round: number,
): string {
  return `refuter-${devSprintId(sprintIndex)}${devRedevTag(redevRound)}-r${round}`;
}

/**
 * Id do node validador de codigo de uma sprint+rodada pelo INDICE do validador em
 * `PlannedSprint.validatorAgentIds` (`validator-{i}-s{S}-r{R}`). Por indice (nao por
 * eixo): os validadores sao arbitrarios/trocaveis por sprint (D-3), entao o id e
 * agnostico ao agente.
 */
export function devValidatorNodeId(
  validatorIndex: number,
  sprintIndex: number,
  round: number,
): string {
  return `validator-${validatorIndex}-${devSprintId(sprintIndex)}-r${round}`;
}

/**
 * Os ids de validador de codigo de uma sprint+rodada, UM por agente em
 * `validatorAgentIds` (na ordem do array). `validatorCount` = quantos validadores a
 * sprint declara (>=1; o default sao os 3 de codigo, sec 3.1/4.1).
 */
export function devRoundValidatorNodeIds(
  sprintIndex: number,
  round: number,
  validatorCount: number,
): string[] {
  const ids: string[] = [];
  for (let i = 0; i < validatorCount; i++) {
    ids.push(devValidatorNodeId(i, sprintIndex, round));
  }
  return ids;
}

/** Id do node fix de uma sprint+rodada (`fix-s{S}-r{R}`). */
export function devFixNodeId(sprintIndex: number, round: number): string {
  return `fix-${devSprintId(sprintIndex)}-r${round}`;
}

/** Id do grupo paralelo de validadores de uma sprint+rodada de dev. */
export function devValidatorGroupId(sprintIndex: number, round: number): string {
  return `dev-validators-${devSprintId(sprintIndex)}-r${round}`;
}

/**
 * Id do node refuter de uma sprint+rodada (`refuter-s{S}-r{R}`). Fase 2 (F2-S7): 1
 * no refuter (read-only, batch) por sprint/rodada, rodado APOS os validadores +
 * greenCheck para julgar os findings por evidencia (verdict real|ruido +
 * severityConfirmada). FONTE UNICA do formato: o `.js` chama com este id, a fabrica
 * `buildDevSprintNodes` materializa com este id e os testes assertam contra ele -
 * nunca re-derivam por concatenacao (senao node-not-in-manifest).
 */
export function devRefuterNodeId(sprintIndex: number, round: number): string {
  return `refuter-${devSprintId(sprintIndex)}-r${round}`;
}

// ---------------------------------------------------------------------------
// Ids dos nodes de PLANEJAMENTO (pre-expandidos por rodada no manifest do build).
// FONTE UNICA do formato; o `.js`, o manifest e os testes reusam estes helpers.
// ---------------------------------------------------------------------------

/** Eixos dos validadores de PLANO (bate com o agentId do plan-validator). */
export const PLAN_VALIDATOR_AXES = ['coverage', 'topology', 'criteria'] as const;
export type PlanValidatorAxis = (typeof PLAN_VALIDATOR_AXES)[number];

/** agentId do plan-validator por eixo (os 3 validadores de PLANO novos, sec 4.1). */
export const PLAN_VALIDATOR_AGENT_BY_AXIS: Record<PlanValidatorAxis, string> = {
  coverage: DYNAMIC_WORKFLOW_PLAN_VALIDATOR_COVERAGE_ID,
  topology: DYNAMIC_WORKFLOW_PLAN_VALIDATOR_TOPOLOGY_ID,
  criteria: DYNAMIC_WORKFLOW_PLAN_VALIDATOR_CRITERIA_ID,
};

/** Id do node Sprint Planner de uma rodada de planejamento (`planner-r{R}`). */
export function plannerNodeId(round: number): string {
  return `planner-r${round}`;
}

/** Id do node plan-validator de um eixo numa rodada (`plan-validator-{axis}-r{R}`). */
export function planValidatorNodeId(
  axis: PlanValidatorAxis,
  round: number,
): string {
  return `plan-validator-${axis}-r${round}`;
}

/** Os 3 ids de plan-validator de uma rodada (na ordem dos eixos). */
export function planRoundValidatorNodeIds(
  round: number,
): [string, string, string] {
  return [
    planValidatorNodeId('coverage', round),
    planValidatorNodeId('topology', round),
    planValidatorNodeId('criteria', round),
  ];
}

/** Id do grupo paralelo de plan-validators de uma rodada. */
export function planValidatorGroupId(round: number): string {
  return `plan-validators-r${round}`;
}

// ---------------------------------------------------------------------------
// SM-2 (gate humano leve): ids dos nodes de RE-PLAN EXTRA dirigido pelo humano.
// Sao rodadas ADICIONAIS de planner+validators rodadas SO quando o humano responde
// `{ action: 'replan' }` no plan-review (apos o loop automatico esgotar). Pre-
// expandidas no manifest (ate MAX_PLAN_ROUNDS extras, espelhando o teto automatico)
// para o host nunca ver `node-not-in-manifest`. `r` aqui e a rodada EXTRA 1-based
// (replan-1, replan-2, ...), distinta das rodadas automaticas (planner-r0..rN).
// ---------------------------------------------------------------------------

/** Id do node Sprint Planner de uma rodada EXTRA de re-plan humano (`planner-replan-{N}`). */
export function plannerReplanNodeId(extraRound: number): string {
  return `planner-replan-${extraRound}`;
}

/** Id do node plan-validator de um eixo numa rodada EXTRA (`plan-validator-{axis}-replan-{N}`). */
export function planValidatorReplanNodeId(
  axis: PlanValidatorAxis,
  extraRound: number,
): string {
  return `plan-validator-${axis}-replan-${extraRound}`;
}

/** Os 3 ids de plan-validator de uma rodada EXTRA (na ordem dos eixos). */
export function planReplanValidatorNodeIds(
  extraRound: number,
): [string, string, string] {
  return [
    planValidatorReplanNodeId('coverage', extraRound),
    planValidatorReplanNodeId('topology', extraRound),
    planValidatorReplanNodeId('criteria', extraRound),
  ];
}

/** Id do grupo paralelo de plan-validators de uma rodada EXTRA de re-plan. */
export function planValidatorReplanGroupId(extraRound: number): string {
  return `plan-validators-replan-${extraRound}`;
}

// ---------------------------------------------------------------------------
// Ids dos GATES (sec 4/6). Predeclarados no manifest; o modo e fonte de verdade
// do MANIFEST (finding rodada 4), por isso ha DOIS gates de entrega.
// ---------------------------------------------------------------------------

/** Pausa humano-estrita opcional apos o plano (sec 4; so quando pauseAfterPlan). */
export const GATE_PLAN_REVIEW_ID = 'gate-plan-review';
/** Gate de entrega aprovado pelo HUMANO (semi/manual; sec 6). */
export const GATE_DELIVERY_HUMAN_ID = 'gate-delivery-human';
/** Gate de entrega aprovado pelo ORQUESTRADOR (full autorizada; sec 6). */
export const GATE_DELIVERY_ORCHESTRATOR_ID = 'gate-delivery-orchestrator';

/** Fases FIXAS do template plan-driven (sec 5.1: granularidade por sprint vem da metadata). */
export const ADVERSARIAL_FEATURE_DELIVERY_PHASES = [
  'Planejamento',
  'Desenvolvimento',
  'Entrega',
] as const;

// ---------------------------------------------------------------------------
// 1. workflow.js (texto literal; subset ESM da SPEC 7.1, PLAN-DRIVEN + DETERMINISTICO)
// ---------------------------------------------------------------------------

/**
 * Conteudo literal de workflow.js. PLAN-DRIVEN (sec 2): em vez de 1 coder fixo,
 * o run comeca no Sprint Planner, valida o plano (check deterministico + 3
 * validadores adversariais), materializa os nodes de DEV a partir do plano JA
 * validado e itera as sprints na ordem.
 *
 * DETERMINISTICO (containment): nada de relogio/Date/Math.random (o sandbox ja
 * bloqueia; usa-los quebra o resume, que re-roda o `.js` do topo e reusa cache).
 * Os loops sao BOUNDED por constantes do manifest (MAX_PLAN_ROUNDS/MAX_DEV_ROUNDS);
 * o estouro de loop ESCALA pro humano (liveness), nao trava por custo (D-6=b).
 *
 * Selecao do gate de ENTREGA (sec 6): o modo do gate e fonte de verdade do
 * MANIFEST, por isso ha DOIS gates predeclarados; o `.js` LE a autonomia atual
 * (`ctx.autonomy`, exposta pelo runner - wire real na 4b) e chama o gate
 * correspondente. AQUI a chamada ja esta condicional, com FALLBACK seguro
 * `gate-delivery-human` quando a autonomia ainda nao foi exposta (undefined) ou
 * nao e 'full'.
 *
 * Os checks dos gates de entrega usam o discriminador `kind` (nao `type`): e o
 * MESMO key de `GateCheckSpec`/runGateChecks (workflow-gates.ts) e do
 * `gateConfig.checks` do manifest. NAO trocar de volta para `type` (com `type` o
 * discriminador ficaria undefined e os checks cairiam em advisory ok:true). Os
 * valores ainda sao SIMBOLICOS (nodeIds/baselineRef/protectedPaths); a resolucao
 * simbolico->concreto e plumbing do host-api/gate runner (S11/S06), fora deste
 * artefato.
 *
 * PLACEHOLDER do builder: o `.js` decompoe via Planner em runtime; o builder
 * ajusta so as constantes (MAX_PLAN_ROUNDS/MAX_DEV_ROUNDS) pela complexidade da
 * SPEC e os agentIds dos validadores quando especializa.
 */
export const WORKFLOW_JS_SOURCE = `// meta deve ser LITERAL PURO: sem variaveis, sem calls, sem interpolacao, sem
// comentarios DENTRO do objeto. O runner extrai meta estaticamente para o
// preview do manifest, sem executar o script (SPEC 7.1). Fases FIXAS: a
// granularidade por sprint vem da metadata sprintId/roundIndex dos nodes de dev.
export const meta = {
  name: 'adversarial-feature-delivery',
  phases: ['Planejamento', 'Desenvolvimento', 'Entrega']
};

const READ_TOOLS = ['Read', 'Glob', 'Grep'];
const WRITE_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'];
// SM-39: o coder/fix valida com rede/deps controlados. npm install/ci liberam o
// download de deps; typecheck/test rodam em cima (validacao executavel). O host
// clampa estes contra o TETO do manifest (sprint-node-factory DEV_COMMANDS), que
// declara a MESMA lista; ambos precisam conter npm install para o clamp passar.
const DEV_COMMANDS = ['npm run typecheck', 'npm run test', 'npm install', 'npm ci'];

// Piso conservador dos tetos quando o ctx nao informa (FIX-F2a). Os tetos REAIS
// vem de ctx.maxPlanRounds/ctx.maxDevRounds (FONTE UNICA = manifest.sprintPlan),
// lidos DENTRO de run(ctx). NAO ha mais constante BAKED dos tetos: o numero de
// planner-rN pre-expandidos no manifest e a pre-expansao da fabrica de dev sao
// alimentados pelo MESMO sprintPlan, entao uma constante aqui divergiria do
// manifest (node-not-in-manifest fatal). 3 = mesmo piso do host.
const DEFAULT_MAX_ROUNDS = 3;

// Eixos adversariais dos validadores de PLANO e de CODIGO (FONTE no template .ts).
const PLAN_VALIDATOR_AXES = ['coverage', 'topology', 'criteria'];
const PLAN_VALIDATOR_AGENTS = {
  coverage: '${DYNAMIC_WORKFLOW_PLAN_VALIDATOR_COVERAGE_ID}',
  topology: '${DYNAMIC_WORKFLOW_PLAN_VALIDATOR_TOPOLOGY_ID}',
  criteria: '${DYNAMIC_WORKFLOW_PLAN_VALIDATOR_CRITERIA_ID}'
};
// Validadores de codigo DEFAULT (sec 4.1): usados SO se o plano nao especificar
// sprint.validatorAgentIds (validateSprintPlan ja preenche; defensivo). Os
// validadores de dev sao POR AGENTE (trocaveis por sprint, D-3), nao por eixo fixo.
const DEV_DEFAULT_VALIDATOR_AGENTS = [
  '${DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID}',
  '${DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID}',
  '${DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID}'
];

// Catalogo de agentes (ctx.agentCatalog, FONTE = bundle persistido) formatado para
// o prompt do Sprint Planner ESCOLHER o coder especialista por stack. Exclui o
// squad de infra do dominio (prefixo
// 'dynamic-workflow-': planner/builder/plan-validators/dev-validators/scout/maestro/
// narrator/closer/fixer + o coder GENERICO), deixando SO os especialistas reais
// (typescript-pro, electron-pro, frontend-developer, backend-developer, etc). O
// generico (dynamic-workflow-coder) e mencionado SEPARADAMENTE no texto como fallback.
function formatAgentCatalog(catalog) {
  var list = (catalog || []).filter(function (a) {
    return a && a.id && a.id.indexOf('dynamic-workflow-') !== 0;
  });
  if (list.length === 0) return '(catalogo vazio; use o coder generico dynamic-workflow-coder)';
  return list
    .map(function (a) {
      return '- ' + a.name + ' (ID: ' + a.id + '): ' + (a.description || '');
    })
    .join('\\n');
}

// Disciplina CURTA injetada no prompt de TODO node de coder/fix: o planner agora
// escolhe especialistas GERAIS (typescript-pro, electron-pro, etc) que NAO carregam
// o systemPrompt do coder generico (continuation/writeSet/no-deps). Estas 5 regras
// suprem o gap sem duplicar o systemPrompt inteiro do dynamic-workflow-coder.
var CODER_CONTRACT =
  '\\n\\n## Disciplina do coder (obrigatoria)\\n' +
  '- CONTINUATION: se ja houver trabalho na worktree (git status/diff nao-vazio), RETOME de onde parou; nao recomece do zero.\\n' +
  '- ESCOPO: implemente SO o que a sprint pede; fique DENTRO do writeSet declarado. Nao toque arquivos fora dele.\\n' +
  '- NAO crie README/CHANGELOG/docs nem arquivos de exemplo a menos que a SPEC/sprint peca explicitamente.\\n' +
  '- NAO instale dependencias novas nem rode npm install/ci a menos que a sprint exija uma dep nova; prefira o que ja existe.\\n' +
  '- Valide com os comandos permitidos (typecheck/test) antes de declarar pronto.';

// Dedup de findings por (severity|where|problem): validadores em eixos diferentes
// podem reportar o MESMO defeito; concatena e desduplica (sec 4/6).
function dedupeFindings(groups) {
  const all = [];
  for (const g of groups) if (g && g.findings) for (const f of g.findings) all.push(f);
  const seen = {};
  const out = [];
  for (const f of all) {
    const key = (f.severity || '') + '|' + (f.where || '') + '|' + (f.problem || '');
    if (seen[key]) continue;
    seen[key] = true;
    out.push(f);
  }
  return out;
}

// Acionaveis do CODIGO (fase de DEV, sec 6): P1+P2 vao pro fix agent como CONTEXTO
// (o coder julga: aplica procedente, rejeita ruido). Mas SO o P1 (blocker) segura a
// convergencia da sprint - ver devBlockersOf abaixo (mesmo principio do SM-5 do plano).
function actionableOf(findings) {
  return findings.filter((f) => f.severity === 'P1' || f.severity === 'P2');
}

// F2-S7 (convergencia consome REFUTADOS): a partir do refute por evidencia, a sprint
// converge quando NAO ha finding REAL bloqueante. Bloqueante = severityConfirmada em
// {P1,P2} (P3 confirmado-real = advisory). O whack-a-mole que antes forcava P1-only
// (o validador read-only regenerava um "major" toda rodada) agora e morto pelo refuter,
// que descarta o ruido por evidencia ANTES da convergencia - por isso o P2 volta a
// travar (a SEQUENCIA OBRIGATORIA da SPEC: P2-bloqueante entra JUNTO com o refute).
// Os findings que chegam aqui ja sao os refutados-reais com severityConfirmada; um
// finding cru de validador (sem severityConfirmada, ainda nao refutado) NUNCA deve
// chegar a este filtro. P3 confirmado-real segue pro gate de entrega como contexto.
function devBlockersOf(findings) {
  return findings.filter((f) => f.severityConfirmada === 'P1' || f.severityConfirmada === 'P2');
}

// F2-S7: a partir do output do refuter (REFUTE_SCHEMA: objeto de topo com array
// refutations) monta os findings reais que a convergencia consome, no formato
// { severity, where, problem, severityConfirmada, fix, id }.
//
// FAIL-CLOSED + correlacao por ID ESTAVEL (correcao do validador): cada finding cru
// recebe um 'id' unico ANTES do refuter (ver o loop de dev); o refuter ECOA esse id no
// campo 'ref'. realFindingsOf ITERA os findings CRUS (a FONTE da verdade) e descarta um
// finding SO quando ha uma refutacao com o ID EXATO dele dizendo verdict==='ruido'.
// Correlacionar por 'where' era AMBIGUO: dois findings DISTINTOS no mesmo local
// colidiam e um 'ruido' podia descartar o finding ERRADO (inclusive um P1 real). Sem
// refutacao de id exato (o refuter nao julgou, ou errou o id) o finding e MANTIDO com a
// severidade CRUA (fail-closed: no pior caso deixa de descartar um ruido). A severidade
// e SEMPRE a reportada pelo validador (Q3: refute so CONFIRMA ou DESCARTA, nunca
// re-gradua); o numero do LLM (severityConfirmada) e ignorado. O 'ref' so escolhe O QUE
// descartar, nunca a nota nem QUAL outro finding.
function realFindingsOf(refute, rawFindings) {
  const raw = rawFindings || [];
  // Index das refutacoes por ID EXATO do finding (ref). Primeiro vence (ids unicos).
  const refById = {};
  for (const r of ((refute && refute.refutations) || [])) {
    if (!r || r.ref == null) continue;
    const key = String(r.ref);
    if (refById[key] === undefined) refById[key] = r;
  }
  const out = [];
  for (const f of raw) {
    if (!f) continue;
    const r = refById[String(f.id)];
    if (r && r.verdict === 'ruido') continue; // descarta SO por match EXATO de id 'ruido'
    out.push({
      severity: f.severity,            // SEMPRE a reportada pelo validador (nunca o LLM)
      severityConfirmada: f.severity,
      where: f.where || '',
      // Preserva a descricao e a correcao ORIGINAIS; anexa a evidencia do refuter.
      problem: (f.problem || '') + (r && r.evidencia ? ' [evidencia: ' + r.evidencia + ']' : ''),
      fix: f.fix || '',
      id: f.id
    });
  }
  return out;
}

// SM-5 (convergencia do PLANO afrouxada): no estagio de PLANO (antes de existir
// codigo) so o BLOCKER (P1) conta como NAO-convergencia e dispara re-plan. P2
// (major) e P3 (nit) viram ADVISORY: o planner os RECEBE como contexto na proxima
// rodada se ela acontecer, mas NAO seguram o plano sozinhos. Sem isso os 3
// validadores adversariais nunca zeram findings (sempre acham um "major" de
// preferencia), estourando MAX_PLAN_ROUNDS toda vez (smoke: 3 rodadas, ~$6.66/53min
// so no plano). O plano nao precisa ser perfeito - precisa ser SEM-BLOQUEIO; o
// resto e refinado no fix loop do dev (que ve codigo de verdade). NAO mexe nos
// maxRounds (continua 3).
function planActionableOf(findings) {
  return findings.filter((f) => f.severity === 'P1');
}

// Findings NAO-bloqueantes do plano (P2/P3) que viram advisory pro re-plan: o
// planner os ve como "se sobrar rodada, melhore isto", sem que segurem a convergencia.
function planAdvisoryOf(findings) {
  return findings.filter((f) => f.severity === 'P2' || f.severity === 'P3');
}

export default async function run(ctx) {
  const { phase, agent, parallel, gate, artifact, checkpoint, log, greenCheck } = ctx;

  // Tetos dos loops da FONTE UNICA (FIX-F2a): ctx.maxPlanRounds/ctx.maxDevRounds
  // vem de manifest.sprintPlan (o runner os expoe). Sao os MESMOS que pre-expandem
  // os planner-rN no manifest e a fabrica de dev, entao o loop NUNCA chama um node
  // fora do manifest. Fallback 3 (piso do host) quando o ctx nao informa.
  const MAX_PLAN_ROUNDS = ctx.maxPlanRounds || DEFAULT_MAX_ROUNDS;
  const MAX_DEV_ROUNDS = ctx.maxDevRounds || DEFAULT_MAX_ROUNDS;

  // Catalogo de coders disponiveis (ctx.agentCatalog, FONTE = bundle persistido),
  // formatado UMA vez (read-only). Injetado no prompt do Sprint Planner para ele
  // ESCOLHER o coderAgentId especialista por stack em vez de inventar ids. Vazio =>
  // texto de fallback que aponta o coder generico.
  const AGENT_CATALOG_TEXT = formatAgentCatalog(ctx.agentCatalog);

  // === FASE 1: PLANEJAMENTO =================================================
  phase('Planejamento');

  let plan = null;
  let planFeedback = null; // findings da rodada anterior (re-plan cirurgico)
  let planRound = 0;
  let planConverged = false;

  while (planRound < MAX_PLAN_ROUNDS) {
    // Sprint Planner: decompoe a SPEC em sprints (forced structured output;
    // retorna SO { sprints } cru, o host normaliza). Re-plan carrega o plano
    // anterior + os findings para ajuste cirurgico (sec 4).
    const plannerPrompt = planFeedback
      ? 'Re-planeje corrigindo SO as sprints sinalizadas pelos findings, preservando o resto. Plano anterior: ' +
        JSON.stringify(plan ? plan.sprints : []) +
        ' Findings: ' + JSON.stringify(planFeedback) +
        ' Coders disponiveis: ' + AGENT_CATALOG_TEXT
      : 'Decomponha a SPEC em sprints executaveis: O QUE entregar por sprint (nunca COMO), criterios de aceite verificaveis, dependencias e o coder especialista por stack.\\n\\n## Coders disponiveis (escolha coderAgentId DESTA lista)\\n' +
        AGENT_CATALOG_TEXT +
        '\\n\\n## Regras de selecao\\n' +
        '- coderAgentId DEVE ser o ID EXATO de um agente da lista acima.\\n' +
        '- Escolha o especialista mais proximo da stack da sprint (TS/Node -> typescript-pro/backend-developer; React/UI -> frontend-developer/nextjs-developer; Electron/desktop -> electron-pro; Python -> python-pro; JS generico -> javascript-pro).\\n' +
        '- So use o coder generico dynamic-workflow-coder quando NENHUM especialista da lista cobrir a stack.\\n' +
        '- validatorAgentIds: DEIXE [] (os validadores sao fixos por eixo; o host os aplica).\\n\\n' +
        '## writeSetHint (escopo de escrita por sprint)\\n' +
        '- Inclua TODOS os arquivos que a sprint vai tocar, INCLUINDO os pontos de integracao/wiring, nao so os arquivos novos.\\n' +
        '- Se a sprint adiciona rota/middleware/handler/comando, o ENTRY do pacote (pkg/src/index.ts ou main.ts) onde isso e REGISTRADO SEMPRE entra no writeSet.\\n' +
        '- Se a sprint liga pacotes (ex: shell para server para uma tela no renderer), inclua os arquivos cross-pacote do wiring (ex: packages/renderer/src/.../App.tsx ou o router).\\n' +
        '- Regra pratica: para CADA arquivo novo, pergunte onde ele e importado/registrado e inclua esse arquivo tambem.\\n' +
        '- Na duvida, adicione o CAMINHO LITERAL exato do arquivo; nunca alargue para ** ou pacote inteiro nem deixe vazio (writeSet vazio ou ** forca as sprints a rodar SEQUENCIAL, sem paralelismo).';

    const planner = await agent({
      id: 'planner-r' + planRound,
      agentId: '${DYNAMIC_WORKFLOW_SPRINT_PLANNER_ID}',
      label: 'Sprint Planner r' + planRound,
      access: 'read-only',
      allowedTools: READ_TOOLS,
      allowedMcpServers: ['repo-graph'],
      schema: 'schemas/sprint-plan.schema.json',
      timeoutMs: 30 * 60000,
      costCeilingUsd: 3.0,
      prompt: plannerPrompt
    });

    // Check DETERMINISTICO + normalizacao (sec 5.1). NUNCA throw: ok=false ->
    // os errors voltam pro Planner re-rodar. O host atribui planVersion/planHash.
    const validation = await validateSprintPlan(planner);
    if (!validation.ok) {
      planFeedback = (validation.errors || []).map((e) => ({
        severity: 'P1',
        where: e.sprintId || 'plano',
        problem: e.message,
        fix: 'corrija o erro deterministico de validacao do plano'
      }));
      plan = validation.plan;
      log('Plano r' + planRound + ': check deterministico reprovou (' + planFeedback.length + ' erros)');
      planRound++;
      continue;
    }
    plan = validation.plan;

    // 3 validadores adversariais (nodes read-only), eixos ortogonais, em paralelo.
    const planValidators = await parallel(
      PLAN_VALIDATOR_AXES.map((axis) => () => agent({
        id: 'plan-validator-' + axis + '-r' + planRound,
        agentId: PLAN_VALIDATOR_AGENTS[axis],
        label: 'plano:' + axis + '-r' + planRound,
        access: 'read-only',
        allowedTools: READ_TOOLS,
        schema: 'schemas/${PLAN_FINDINGS_SCHEMA_REF}',
        prompt: 'Valide o PLANO de sprints no seu eixo. Plano: ' + JSON.stringify(plan.sprints)
      })),
      { id: 'plan-validators-r' + planRound, maxConcurrency: 3 }
    );

    const planFindings = dedupeFindings(planValidators);
    // SM-5: SO o BLOCKER (P1) conta como nao-convergencia do PLANO. Major/nit
    // (P2/P3) viram advisory - o plano converge mesmo com eles pendentes.
    const planBlockers = planActionableOf(planFindings);
    const planAdvisory = planAdvisoryOf(planFindings);
    log(
      'Plano r' + planRound + ': ' + planFindings.length + ' findings (' +
      planBlockers.length + ' bloqueantes, ' + planAdvisory.length + ' advisory)'
    );
    if (planBlockers.length === 0) { planConverged = true; break; } // plano sem bloqueio -> aprovado

    // Re-plan cirurgico: os BLOQUEANTES sao mandatorios; os advisory entram como
    // "melhore se der" (o planner ve, mas eles nao seguram a convergencia).
    planFeedback = planBlockers.concat(
      planAdvisory.map((f) => ({ severity: f.severity, where: f.where, problem: '(advisory) ' + f.problem, fix: f.fix }))
    );
    planRound++;
  }

  await checkpoint({ id: 'checkpoint-plan', state: { planConverged: planConverged, planRounds: planRound } });

  // Re-plan NAO-convergente (FIX-F3a + SM-2 gate humano leve, sec 4/6/D-6): o loop
  // de re-plan automatico (planner -> 3 validadores -> re-plan) JA rodou ate
  // MAX_PLAN_ROUNDS sem zerar os BLOQUEANTES (planConverged=false). So AGORA - com
  // os rounds esgotados - escalamos pro humano via gate-plan-review (predeclarado no
  // manifest, kind:'plan-review', NUNCA auto-aprovado mesmo em autonomia full). NAO
  // ha gate humano forcado por rodada: o humano so entra quando o automatico
  // esgotou (SM-2/SM-8).
  //
  // GATE HUMANO LEVE: o gate nao e mais "aprovar as-is ou morrer". O humano/Maestro
  // pode responder a decisao com payload { action: 'replan' } - entao rodamos UMA
  // rodada EXTRA de planner com os findings acumulados (re-plan dirigido pelo humano)
  // e re-validamos. Se ela convergir, materializamos; se nao, escalamos de novo
  // (humano-estrito ate o humano aprovar as-is ou abortar pelo cockpit). Aprovar sem
  // payload (ou com action diferente) = materializa o plano corrente as-is (legado).
  // SM-46: o gate de plano (gate-plan-review) e UM SO loop, reusado pelos DOIS
  // caminhos (plano NAO-convergido apos o teto automatico E plano CONVERGIDO com
  // pausa humana opcional). Em ambos o humano/Maestro pode responder o approve com
  // payload { action: 'replan' } -> rodamos UMA rodada EXTRA de planner+3 validators
  // (re-plan dirigido pelo humano), re-validamos e RE-ABRIMOS o gate. Aprovar sem
  // payload (ou com action != 'replan') = materializa o plano corrente as-is. Cap =
  // MAX_PLAN_ROUNDS re-plans humanos (espelha o teto automatico, evita loop humano
  // infinito). O contador extraReplans e o espaco de node-ids (planner-replan-N)
  // sao COMPARTILHADOS pelos dois caminhos (pre-expandidos no manifest, 1-based),
  // entao um re-plan do caminho convergido usa planner-replan-1 e NUNCA colide com
  // os planner-rN automaticos.
  //
  // NB: um reject de verdade NAO retorna ao .js (o host aborta o sandbox); o re-plan
  // viaja SEMPRE no approve+decisionPayload.action, nunca num branch de reject.
  async function runPlanReviewGate(escalated) {
    let extraReplans = 0;
    while (true) {
      if (escalated) {
        log('Plano nao convergiu em ' + planRound + ' rodadas; escalando para revisao humana.');
      }
      const review = await gate({ id: '${GATE_PLAN_REVIEW_ID}', mode: 'human', kind: 'plan-review' });
      const action = review && review.decisionPayload ? review.decisionPayload.action : null;
      // Cap defensivo: o humano pode pedir re-plan no maximo MAX_PLAN_ROUNDS vezes
      // EXTRAS (espelha o teto automatico); alem disso so aprovar/abortar. Evita
      // loop infinito humano-no-loop sem mexer no teto do loop automatico.
      if (action !== 'replan' || extraReplans >= MAX_PLAN_ROUNDS) {
        // Aprovou as-is (ou esgotou os re-plans extras): segue para materializar o
        // plano corrente. O gate ja registrou approve; sair do while materializa.
        return;
      }
      extraReplans++;
      planConverged = false; // re-plan reabre a convergencia (re-validacao manda).
      log('Humano pediu re-plan (rodada extra ' + extraReplans + '); voltando ao planner com os findings.');

      const extraPlanner = await agent({
        id: 'planner-replan-' + extraReplans,
        agentId: '${DYNAMIC_WORKFLOW_SPRINT_PLANNER_ID}',
        label: 'Sprint Planner re-plan ' + extraReplans,
        access: 'read-only',
        allowedTools: READ_TOOLS,
        allowedMcpServers: ['repo-graph'],
        schema: 'schemas/sprint-plan.schema.json',
        timeoutMs: 30 * 60000,
        costCeilingUsd: 3.0,
        prompt:
          'Re-planeje corrigindo SO as sprints sinalizadas pelos findings, preservando o resto. ' +
          (review && review.reason ? 'Direcao do humano: ' + review.reason + '. ' : '') +
          'Plano anterior: ' + JSON.stringify(plan ? plan.sprints : []) +
          ' Findings: ' + JSON.stringify(planFeedback || []) +
          ' Coders disponiveis: ' + AGENT_CATALOG_TEXT,
      });

      const extraValidation = await validateSprintPlan(extraPlanner);
      if (!extraValidation.ok) {
        plan = extraValidation.plan;
        planFeedback = (extraValidation.errors || []).map((e) => ({
          severity: 'P1',
          where: e.sprintId || 'plano',
          problem: e.message,
          fix: 'corrija o erro deterministico de validacao do plano',
        }));
        continue; // volta ao gate (ainda nao convergiu)
      }
      plan = extraValidation.plan;

      const extraValidators = await parallel(
        PLAN_VALIDATOR_AXES.map((axis) => () => agent({
          id: 'plan-validator-' + axis + '-replan-' + extraReplans,
          agentId: PLAN_VALIDATOR_AGENTS[axis],
          label: 'plano:' + axis + '-replan-' + extraReplans,
          access: 'read-only',
          allowedTools: READ_TOOLS,
          schema: 'schemas/${PLAN_FINDINGS_SCHEMA_REF}',
          prompt: 'Valide o PLANO de sprints no seu eixo. Plano: ' + JSON.stringify(plan.sprints)
        })),
        { id: 'plan-validators-replan-' + extraReplans, maxConcurrency: 3 }
      );

      const extraFindings = dedupeFindings(extraValidators);
      const extraBlockers = planActionableOf(extraFindings);
      const extraAdvisory = planAdvisoryOf(extraFindings);
      log('Re-plan ' + extraReplans + ': ' + extraBlockers.length + ' bloqueantes, ' + extraAdvisory.length + ' advisory');
      if (extraBlockers.length === 0) {
        // Convergiu apos o re-plan dirigido: materializa o plano corrente as-is.
        planConverged = true;
        return;
      }
      planFeedback = extraBlockers.concat(
        extraAdvisory.map((f) => ({ severity: f.severity, where: f.where, problem: '(advisory) ' + f.problem, fix: f.fix }))
      );
      // nao convergiu: volta ao gate (humano decide de novo).
    }
  }

  let escalatedPlanReview = false;
  if (!planConverged) {
    escalatedPlanReview = true;
    await runPlanReviewGate(true);
  }

  // Pausa OPCIONAL apos o plano (off por padrao): gate humano-estrito (sec 4).
  // Lido defensivamente do ctx (wire real na 4b); ausente/false = pula o gate.
  // So roda quando o plano CONVERGIU SEM escalacao (se ja escalamos pro humano
  // acima, ele JA revisou o plano - nao re-segura no mesmo gate, SM-2).
  //
  // SM-46: este gate convergido HONRA replan IGUAL o escalado. Antes era um
  // await gate() PELADO (rodado DEPOIS de materializeSprintPlan) que descartava
  // review.decisionPayload -> reject/replan no plano convergido era ignorado e caia
  // direto pro DEV. Agora reusa runPlanReviewGate (mesmo loop, mesmo cap
  // MAX_PLAN_ROUNDS, mesmo espaco de node-ids planner-replan-N) e roda ANTES da
  // materializacao, para que um re-plan dirigido pelo humano re-materialize o plano
  // novo (e nao deixe os nodes de DEV presos ao plano antigo).
  const pauseAfterPlan = !!(ctx.input && ctx.input.pauseAfterPlan);
  if (planConverged && !escalatedPlanReview && pauseAfterPlan) {
    await runPlanReviewGate(false);
  }

  // Materializa os nodes de DEV a partir do plano JA validado (transacional +
  // idempotente no resume, sec 5.1). Retorna { sprints, parallelGroups }.
  const materialized = await materializeSprintPlan(plan);
  const sprintNodeIds = (materialized && materialized.sprints) || [];

  // F5b (sec 3.4 / D-2): batches paralelos DETERMINISTICOS computados pelo HOST a
  // partir dos write-sets (disjunto comprovado paraleliza, cap 3; ambiguidade ->
  // sequencial). Autoritativo do host: o script NAO recalcula overlap (nao pode
  // burlar a checagem). Ausente (host antigo / sem grupos) = 1 sprint por batch na
  // ordem do plano (sequencial puro, comportamento legado intacto).
  const parallelGroups = (materialized && materialized.parallelGroups && materialized.parallelGroups.length > 0)
    ? materialized.parallelGroups
    : plan.sprints.map(function(s) { return { sprintIds: ['s' + s.index] }; });

  // === FASE 2: DESENVOLVIMENTO ==============================================
  phase('Desenvolvimento');

  const sprintReports = [];
  const sprintById = {};
  for (let si = 0; si < plan.sprints.length; si++) {
    sprintById['s' + plan.sprints[si].index] = plan.sprints[si];
  }

  // Roda UMA sprint do inicio ao fim (coder -> validadores paralelos -> fix loop).
  // F5b: writers (coder/fix) declaram sprintIndex -> o HOST amarra o cwd a worktree
  // DEDICADA da sprint (writers paralelos isolados). Validadores sao LEITORES (sem
  // branch) na mesma worktree da sprint (sec 3.4). Determinismo do resume
  // preservado: o journal ORDENADO serializa as chamadas que chegam ao host.
  //
  // SM-49 (entrega: reject volta pro dev): opts.redevRound (1-based) marca uma
  // rodada de RE-DEV dirigida pelo humano apos o gate de ENTREGA. Quando >0, os
  // node-ids ganham o sufixo -redev{N} (NUNCA colide com o fix loop automatico) e a
  // instrucao do humano (opts.instruction) entra no prompt do coder/fix como
  // "Direcao do humano: ...". opts ausente / redevRound 0 = fix loop automatico
  // (comportamento legado intacto).
  async function runSprint(sprint, opts) {
    const sprintIndex = sprint.index;
    const sid = 's' + sprintIndex;
    const redevRound = (opts && opts.redevRound) || 0;
    const redevTag = redevRound > 0 ? '-redev' + redevRound : '';
    const instruction = (opts && opts.instruction) || '';
    const directive = instruction ? ' Direcao do humano: ' + instruction + '.' : '';
    let devRound = 0;
    let lastFindings = [];
    let converged = false;

    // Teto POR SPRINT (FIX-F2b): min(sprint.maxRounds || maxDevRounds, maxDevRounds).
    const sprintMaxRounds = Math.min(sprint.maxRounds || MAX_DEV_ROUNDS, MAX_DEV_ROUNDS);

    while (devRound < sprintMaxRounds) {
      // Coder especialista da sprint (writer unico, cwd amarrado por sprint via
      // sprintIndex). F1 HOTFIX (sec 3.1): coder/fix NUNCA declaram schema.
      const coderPrompt = devRound === 0
        ? 'Implemente a sprint ' + sid + ' dentro do writeSet. Sprint: ' + JSON.stringify(sprint) + directive + CODER_CONTRACT
        : 'Continue a sprint ' + sid + ' a partir do estado atual. A ultima rodada de validacao apontou estes findings (o fix anterior tentou endereca-los; confirme que foram resolvidos e trate o que faltou; julgue os procedentes e rejeite ruido): ' + JSON.stringify(actionableOf(lastFindings)) + '. Sprint: ' + JSON.stringify(sprint) + directive + CODER_CONTRACT;
      const coder = await agent({
        id: 'coder-' + sid + redevTag + '-r' + devRound,
        agentId: sprint.coderAgentId,
        label: 'coder ' + sid + redevTag + ' r' + devRound,
        access: 'workspace-write',
        writeSet: sprint.writeSetHint,
        isolation: 'run-workspace',
        sprintIndex: sprintIndex,
        allowedTools: WRITE_TOOLS,
        allowBash: true,
        allowNetwork: true,
        allowedCommands: DEV_COMMANDS,
        prompt: coderPrompt
      });

      // Validadores adversariais READ-ONLY POR AGENTE, em paralelo (sec 6, D-3).
      // SEM branch: leitores na mesma worktree da sprint (sprintIndex amarra o cwd
      // de leitura tambem). Trocaveis por sprint (validatorAgentIds; default = 3).
      const sprintValidators = (sprint.validatorAgentIds && sprint.validatorAgentIds.length > 0)
        ? sprint.validatorAgentIds
        : DEV_DEFAULT_VALIDATOR_AGENTS;
      const validators = await parallel(
        sprintValidators.map((validatorAgentId, vi) => () => agent({
          id: 'validator-' + vi + '-' + sid + redevTag + '-r' + devRound,
          agentId: validatorAgentId,
          label: 'validador ' + vi + ' ' + sid + redevTag + ' r' + devRound,
          access: 'read-only',
          sprintIndex: sprintIndex,
          allowedTools: READ_TOOLS,
          schema: 'schemas/validator.schema.json',
          prompt: 'Valide a implementacao da sprint ' + sid + ' no seu eixo. Sprint: ' + JSON.stringify(sprint)
        })),
        { id: 'dev-validators-' + sid + redevTag + '-r' + devRound, maxConcurrency: 3 }
      );

      // F1-S4: green-check OBJETIVO por rodada (host, NAO-BLOQUEANTE). Apos o coder
      // (e o fix da rodada anterior), o HOST roda a verificacao do projeto
      // (typecheck/test, +build quando candidato a convergencia) e devolve { ok,
      // findings, checks } - sem abortar. final=true habilita o build SO quando os
      // validadores read-only ja nao acharam bloqueio (rodada candidata), p/ nao pagar
      // build de monorepo toda rodada (Q1 da SPEC). candidate usa a severidade CRUA dos
      // validadores (refute ainda nao rodou): so dirige se o build caro roda nesta rodada.
      const validatorFindings = dedupeFindings(validators);
      // Correcao do validador: cada finding cru recebe um ID ESTAVEL antes do refuter,
      // para a correlacao da refutacao ser por id EXATO (nao por where, que colide quando
      // ha varios findings no mesmo local). O refuter ecoa o id no campo 'ref'.
      for (let fi = 0; fi < validatorFindings.length; fi++) { validatorFindings[fi].id = 'f' + fi; }
      const candidate = validatorFindings.filter((f) => f.severity === 'P1' || f.severity === 'P2').length === 0;
      // F (cwd da sprint paralela): passa o sprintIndex para o green-check rodar na
      // worktree DEDICADA da sprint (onde o coder escreveu), nao no repoRoot - senao em
      // batch paralelo valida o codigo errado e a garantia central se perde.
      const green = await greenCheck({ final: candidate, sprintIndex: sprintIndex });
      // green.ok e o GATE DETERMINISTICO do host (veredito endurecido F1-S1): crash/
      // spawn-fail/sinal/timeout/typecheck-test-VERMELHO => green.ok===false. greenCheckFindings
      // sao a REALIDADE OBJETIVA do build e NAO passam pelo refuter: nenhum LLM pode
      // descarta-los como 'ruido'. Eles alimentam DIRETO o set de fix (deterministicos).
      const greenCheckFindings = (green && green.findings) || [];

      // F2-S7: REFUTE estruturado por EVIDENCIA. 1 no refuter (read-only, batch) por
      // sprint/rodada julga SO os findings dos validadores read-only (PALPITE), nunca a
      // saida do green-check do host (realidade objetiva, ja determinada acima). Recebe
      // os findings crus dos validadores + a saida do green-check como contexto-prova e
      // devolve, por finding, { ref, verdict (real|ruido), evidencia, severityConfirmada }
      // (REFUTE_SCHEMA). A convergencia consome SO os REFUTADOS-REAIS (verdict==='real').
      // Sem findings de validador, o refuter nao tem nada a julgar -> pula a chamada.
      //
      // FAIL-CLOSED (P1 #2): agent() devolve null em QUALQUER falha recuperavel do node
      // (schema-invalid/timeout/runtime/esgotamento). Um refuter null com validatorFindings
      // pendentes NAO pode auto-convergir a sprint: refuteFailed trava a convergencia e os
      // findings crus dos validadores entram no fix (fail-closed, nao fail-open).
      let realFindings = [];
      let refuteFailed = false;
      if (validatorFindings.length > 0) {
        const refute = await agent({
          id: 'refuter-' + sid + redevTag + '-r' + devRound,
          agentId: '${DYNAMIC_WORKFLOW_REFUTER_ID}',
          label: 'refuter ' + sid + redevTag + ' r' + devRound,
          access: 'read-only',
          sprintIndex: sprintIndex,
          allowedTools: READ_TOOLS,
          schema: 'schemas/refute.schema.json',
          prompt: 'Julgue por EVIDENCIA cada finding do lote da sprint ' + sid + '. Para cada um, decida verdict (real|ruido) com a evidencia (codigo lido ou linha da saida do green-check do host) e a severityConfirmada (sem rebaixar). IMPORTANTE: cada finding tem um campo "id"; ponha no campo "ref" da sua refutacao o MESMO valor do "id" do finding que voce esta julgando (correlacao EXATA por id, nunca por arquivo/linha) - uma refutacao por id de finding. Findings crus: ' + JSON.stringify(validatorFindings) + ' Saida do green-check do host: ' + JSON.stringify(green && green.checks ? green.checks : []) + ' Sprint: ' + JSON.stringify(sprint)
        });
        if (!refute) {
          // Refuter ausente/null: fail-closed. Nao convergir; os findings crus dos
          // validadores seguem para o fix (severidade crua) ate o refuter rodar de fato.
          refuteFailed = true;
          realFindings = [];
        } else {
          // Convergencia consome os REFUTADOS-REAIS (verdict==='real'); ruido descartado.
          // Passa os findings CRUS para correlacionar por 'ref' e preservar a severidade
          // REPORTADA (Q3: refute nao rebaixa) + o problem/fix originais do validador.
          realFindings = realFindingsOf(refute, validatorFindings);
        }
      }

      // Set do FIX: greenCheckFindings (realidade objetiva, deterministica) + os
      // refutados-reais dos validadores. Quando o refuter falhou (refuteFailed), usa os
      // findings CRUS dos validadores (fail-closed: nao perde o bloqueio por uma falha de node).
      const fixSourceFindings = refuteFailed ? validatorFindings : realFindings;
      const actionable = actionableOf(fixSourceFindings).concat(greenCheckFindings);
      const refutedBlockers = devBlockersOf(realFindings);
      // O coder da PROXIMA rodada (devRound>0) recebe actionableOf(lastFindings) como
      // lembrete: inclui os greenCheckFindings (build vermelho) para nao reincidir.
      lastFindings = actionable;

      // CONVERGENCIA (SPEC §4.3) = AND de DUAS condicoes INDEPENDENTES:
      //  (1) green.ok===true: o green-check do host (typecheck+test+build) VERDE - gate
      //      DETERMINISTICO, nunca refutavel por LLM (P1 #1).
      //  (2) zero P1/P2 confirmado-real do refuter (P3 = advisory).
      // E fail-closed: refuteFailed (refuter null com findings pendentes) NUNCA converge (P1 #2).
      const greenOk = !!(green && green.ok === true);
      let converged_ = greenOk && refutedBlockers.length === 0 && !refuteFailed;
      // FIX (varredura adversarial): o build so roda no green-check com final=true, e
      // final=candidate foi calculado com a severidade CRUA dos validadores. Mas a
      // convergencia usa os REFUTADOS: um P2 cru que o refuter descarta (ruido) zeraria
      // refutedBlockers e a sprint convergiria com o build NAO rodado (entrega que nao
      // builda). Se esta rodada NAO incluiu build (candidate false), exige um green-check
      // FINAL (com build) VERDE antes de convergir; senao seus findings alimentam o fix.
      if (converged_ && !candidate) {
        const greenFinal = await greenCheck({ final: true, sprintIndex: sprintIndex });
        if (!(greenFinal && greenFinal.ok === true)) {
          converged_ = false;
          const greenFinalFindings = (greenFinal && greenFinal.findings) || [];
          for (const gf of greenFinalFindings) actionable.push(gf);
          lastFindings = actionable;
        }
      }
      log('Sprint ' + sid + redevTag + ' r' + devRound + ': green-check ' + (greenOk ? 'verde' : 'VERMELHO(' + greenCheckFindings.length + ')') + '; ' + validatorFindings.length + ' validador-crus -> ' + (refuteFailed ? 'refuter FALHOU (fail-closed)' : realFindings.length + ' reais') + ' (' + refutedBlockers.length + ' P1/P2 bloqueantes)');
      if (converged_) { converged = true; break; } // sprint convergiu (green VERDE+build E zero P1/P2 real E refuter ok)

      // Fix da rodada (writer, cwd por sprint): julga os findings, aplica os procedentes.
      const fix = await agent({
        id: 'fix-' + sid + redevTag + '-r' + devRound,
        agentId: sprint.coderAgentId,
        label: 'fix ' + sid + redevTag + ' r' + devRound,
        access: 'workspace-write',
        writeSet: sprint.writeSetHint,
        isolation: 'run-workspace',
        sprintIndex: sprintIndex,
        allowedTools: WRITE_TOOLS,
        allowBash: true,
        allowNetwork: true,
        allowedCommands: DEV_COMMANDS,
        prompt: 'Julgue os findings contra a sprint. Aplique os procedentes, rejeite o resto.' + directive + ' Findings: ' + JSON.stringify(actionable) + CODER_CONTRACT
      });
      log('Fix ' + sid + redevTag + ' r' + devRound + ': done=' + (fix && fix.done));
      devRound++;
    }

    await checkpoint({ id: 'checkpoint-' + sid + redevTag, state: { sprintId: sid, redevRound: redevRound, converged: converged } });
    return { sprintId: sid, converged: converged, rounds: devRound, lastFindings: lastFindings };
  }

  // Itera os BATCHES paralelos do host (sec 3.4): cada batch roda suas sprints em
  // PARALELO (write-sets disjuntos comprovados, cap 3); batches sao sequenciais
  // entre si. Um batch de 1 sprint = sequencial. parallelWritersAllowed e false no
  // manifest do template (Apendice A), mas o host autoriza writers paralelos QUANDO
  // o overlap e provado disjunto - a particao do host ja garante isso.
  for (let gi = 0; gi < parallelGroups.length; gi++) {
    const batchIds = parallelGroups[gi].sprintIds || [];
    if (batchIds.length <= 1) {
      // Batch sequencial (1 sprint): roda direto, sem custo de parallel().
      for (let bi = 0; bi < batchIds.length; bi++) {
        const sprint = sprintById[batchIds[bi]];
        if (sprint) sprintReports.push(await runSprint(sprint));
      }
    } else {
      // Batch paralelo: ate 3 sprints com write-sets disjuntos rodam juntas.
      log('Batch paralelo ' + gi + ': ' + batchIds.join(', '));
      const batchReports = await parallel(
        batchIds.map((sidKey) => () => runSprint(sprintById[sidKey])).filter((t) => t),
        { id: 'sprint-batch-' + gi, maxConcurrency: ${WORKFLOW_PARALLEL_SPRINT_CAP_LITERAL} }
      );
      for (let bi = 0; bi < batchReports.length; bi++) {
        if (batchReports[bi]) sprintReports.push(batchReports[bi]);
      }
    }
  }

  // === FASE 3: ENTREGA ======================================================
  phase('Entrega');

  // O modo do gate de entrega e fonte de verdade do MANIFEST (sec 6): ha DOIS
  // gates predeclarados; o script escolhe pela autonomia ATUAL. Fallback seguro
  // gate-delivery-human quando a autonomia nao foi exposta ou nao e 'full'.
  const autonomy = ctx.autonomy;
  const deliveryGateId = autonomy === 'full'
    ? '${GATE_DELIVERY_ORCHESTRATOR_ID}'
    : '${GATE_DELIVERY_HUMAN_ID}';
  const deliveryMode = autonomy === 'full' ? 'orchestrator' : 'human';

  // SM-49 (entrega: reject volta pro dev / redev): o gate de ENTREGA vira UM loop
  // (espelho do SM-46 no plano). O humano/orquestrador pode responder o gate com
  // { action: 'redev' } (ou reject, convertido em redev pelo runner) + uma
  // instrucao (decision.reason): entao voltamos pro DEV - re-rodamos a(s) sprint(s)
  // com a direcao do humano - e RE-ABRIMOS o gate de entrega. Aprovar de verdade
  // (sem action de redev) materializa a entrega (o runner ja fez o merge ANTES de
  // devolver o approve ao .js, pois o gate de entrega e FINAL). Cap = MAX_DEV_ROUNDS
  // redevs (espelha o teto do fix loop; evita loop humano infinito).
  //
  // NB: um reject de gate de entrega NAO mata mais o run - o runner o converte em
  // approve+action:'redev' (SM-49, espelho do SM-20). E o runner PULA o merge quando
  // a decisao carrega action:'redev' (a worktree fica viva pro re-dev). Por isso o
  // redev viaja SEMPRE no approve+decisionPayload.action, nunca num branch de reject.
  let redevRound = 0;
  let decision = null;
  while (true) {
    decision = await gate({
      id: deliveryGateId,
      mode: deliveryMode,
      kind: 'delivery',
      checks: [
        { kind: 'command', command: 'npm run typecheck', maxErrors: 123 },
        { kind: 'command', command: 'npm run test', baselineRef: 'context-bundle.baselineResults' },
        { kind: 'containment', protectedPaths: 'context-bundle.protectedPaths' }
      ]
    });

    const action = decision && decision.decisionPayload ? decision.decisionPayload.action : null;
    const wantsRedev = action === 'redev' || action === 'replan';
    if (!wantsRedev || redevRound >= MAX_DEV_ROUNDS) {
      // Aprovou de verdade (ou esgotou os redevs): o runner ja fez o merge no
      // approve final; escreve o artifact e retorna. Sair do while materializa.
      break;
    }

    redevRound++;
    const direction = (decision && decision.reason) || '';
    log('Entrega rejeitada (redev ' + redevRound + '); voltando ao DEV com a direcao do humano.');

    // RE-DEV: re-roda CADA sprint do plano com a direcao do humano e ids NOVOS
    // (-redev{N}), pra nao colidir com o fix loop automatico. O resultado substitui
    // o report da sprint (o ultimo estado e o que importa pra entrega).
    const redevReports = [];
    for (let si = 0; si < plan.sprints.length; si++) {
      const sprint = plan.sprints[si];
      redevReports.push(await runSprint(sprint, { redevRound: redevRound, instruction: direction }));
    }
    // Atualiza os reports das sprints re-feitas (mantem a ordem do plano).
    for (let ri = 0; ri < redevReports.length; ri++) {
      const r = redevReports[ri];
      let replaced = false;
      for (let qi = 0; qi < sprintReports.length; qi++) {
        if (sprintReports[qi] && sprintReports[qi].sprintId === r.sprintId) {
          sprintReports[qi] = r;
          replaced = true;
          break;
        }
      }
      if (!replaced) sprintReports.push(r);
    }
    // volta ao topo do while: RE-ABRE o gate de entrega com o codigo re-feito.
  }

  await artifact({
    id: 'delivery-report',
    type: 'markdown',
    path: 'artifacts/delivery.md',
    data: { plan: plan, sprints: sprintReports, decision: decision, redevRounds: redevRound }
  });

  return { ok: decision.ok };
}
`;

// ---------------------------------------------------------------------------
// 2. Manifest template (contrato; SO os nodes de PLANEJAMENTO pre-expandidos por
//    rodada - sec 5/5.1. Os nodes de DEV NAO entram no manifest do build.)
// ---------------------------------------------------------------------------

/**
 * Node do manifest com os campos EXTRA que o create mapper le via cast
 * (`gateConfig`/`retryPolicy`/`riskLevel`) alem do shape tipado de
 * `DynamicWorkflowManifestNode`. Mantido frouxo de proposito: o artefato e JSON
 * cru no disco e o create (workflow-create.ts:manifestNodeToCreateInput) le
 * estas chaves por cast. NAO importa o tipo do renderer para nao acoplar o
 * bundle a evolucoes do shape; o teste e validateWorkflowPackage cravam o
 * contrato. `sprintId`/`roundIndex` sao OPCIONAIS (nodes de planejamento NAO tem
 * sprint; nodes de dev materializados os carregam - sec 5.1/9.5).
 */
export interface TemplateManifestNode {
  id: string;
  type: 'agent' | 'parallel' | 'gate' | 'artifact' | 'checkpoint';
  phaseId: string;
  agentId?: string;
  label?: string;
  access?: 'read-only' | 'workspace-write';
  readSet?: string[];
  writeSet?: string[];
  isolation?: 'shared-readonly' | 'run-workspace';
  allowedTools?: string[];
  allowedMcpServers?: string[];
  allowedMcpTools?: string[];
  allowedCommands?: string[];
  allowBash?: boolean;
  allowNetwork?: boolean;
  schemaRef?: string;
  timeoutMs?: number;
  costCeilingUsd?: number;
  interruptible?: 'before-start' | 'gate-only' | 'never';
  replanPolicy?: 'input-only' | 'definition-version';
  canResume: boolean;
  produces: string[];
  consumes: string[];
  /** Metadata de sprint (sec 5.1/9.5); ausente em nodes de planejamento. */
  sprintId?: string;
  /** Rodada do fix loop (sec 5.1/9.5); ausente em nodes de planejamento. */
  roundIndex?: number;
  /** Config do gate (checks deterministicos) - so no node `type: 'gate'`. */
  gateConfig?: { checks: Array<Record<string, unknown>> };
}

export interface TemplateManifestGate {
  id: string;
  mode: 'auto' | 'orchestrator' | 'human';
  blocks: string[];
  /** Natureza do gate (sec 4): plan-review (humano-estrito) ou delivery. */
  kind?: 'plan-review' | 'delivery';
}

export interface TemplateManifest {
  version: 1;
  name: string;
  description?: string;
  phases: Array<{ id: string; name: string; order: number }>;
  nodes: TemplateManifestNode[];
  parallelism: { maxConcurrentAgents: number; parallelWritersAllowed: false };
  gates: TemplateManifestGate[];
  estimate: { minUsd: number; maxUsd: number; unknownCostNodes: string[] };
  /**
   * FONTE UNICA dos tetos dos loops (FIX-F2a). Alimenta: (1) ctx.maxPlanRounds/
   * ctx.maxDevRounds lidos pelo `.js`; (2) a pre-expansao de planner-r0..rN aqui no
   * manifest; (3) a fabrica `buildDevSprintNodes` (via effectiveMaxDevRounds do
   * host). O builder ajusta ESTE campo pela complexidade, NUNCA literais no `.js`.
   */
  sprintPlan: { maxPlanRounds: number; maxDevRounds: number };
}

const READ_TOOLS = ['Read', 'Glob', 'Grep'];

const SPRINT_PLAN_SCHEMA_FILE = 'sprint-plan.schema.json';

function buildManifest(): TemplateManifest {
  const nodes: TemplateManifestNode[] = [];

  // FONTE UNICA dos tetos (FIX-F2a): a pre-expansao de planner-rN abaixo, o
  // ctx.maxPlanRounds/ctx.maxDevRounds lidos pelo `.js` e a fabrica de dev sao
  // todos alimentados por ESTE campo. O builder ajusta o sprintPlan pela
  // complexidade da SPEC; mantemos o bundle coerente com as constantes do template.
  const sprintPlan = {
    maxPlanRounds: ADVERSARIAL_FEATURE_DELIVERY_MAX_PLAN_ROUNDS,
    maxDevRounds: ADVERSARIAL_FEATURE_DELIVERY_MAX_DEV_ROUNDS,
  };

  // --- PLANEJAMENTO: planner + 3 plan-validators PRE-EXPANDIDOS por rodada ---
  for (let r = 0; r < sprintPlan.maxPlanRounds; r++) {
    // Sprint Planner da rodada (read-only; forced structured output -> sprint-plan).
    nodes.push({
      id: plannerNodeId(r),
      type: 'agent',
      phaseId: 'Planejamento',
      agentId: DYNAMIC_WORKFLOW_SPRINT_PLANNER_ID,
      label: `Sprint Planner r${r}`,
      access: 'read-only',
      readSet: ['**'],
      allowedTools: READ_TOOLS,
      allowedMcpServers: ['repo-graph'],
      schemaRef: `schemas/${SPRINT_PLAN_SCHEMA_FILE}`,
      timeoutMs: 30 * 60_000,
      costCeilingUsd: 3.0,
      interruptible: 'before-start',
      canResume: true,
      produces: [`sprint-plan-r${r}`],
      consumes: ['spec', 'context-bundle'],
    });

    // Grupo paralelo dos plan-validators da rodada (node auditavel - options.id).
    nodes.push({
      id: planValidatorGroupId(r),
      type: 'parallel',
      phaseId: 'Planejamento',
      label: `Validadores de plano r${r}`,
      canResume: false,
      produces: [`plan-validators-r${r}`],
      consumes: [`sprint-plan-r${r}`],
    });

    for (const axis of PLAN_VALIDATOR_AXES) {
      const id = planValidatorNodeId(axis, r);
      nodes.push({
        id,
        type: 'agent',
        phaseId: 'Planejamento',
        agentId: PLAN_VALIDATOR_AGENT_BY_AXIS[axis],
        label: `plano:${axis}-r${r}`,
        access: 'read-only',
        readSet: ['**'],
        allowedTools: READ_TOOLS,
        schemaRef: `schemas/${PLAN_FINDINGS_SCHEMA_REF}`,
        interruptible: 'before-start',
        canResume: true,
        produces: [`plan-findings-${id}`],
        consumes: [`sprint-plan-r${r}`, 'spec'],
      });
    }
  }

  // --- SM-2 (gate humano leve): RE-PLAN EXTRA dirigido pelo humano, PRE-EXPANDIDO.
  // Sao rodadas ADICIONAIS de planner+3 validators rodadas SO quando o humano
  // responde `{ action: 'replan' }` no plan-review (apos o loop automatico esgotar).
  // Pre-expandidas (1-based, replan-1..replan-N, ate maxPlanRounds extras) para o
  // host NUNCA ver `node-not-in-manifest` ao executar o re-plan do `.js`. Mesmas
  // permissoes/agentes das rodadas automaticas; so o id e a label mudam. ---
  for (let e = 1; e <= sprintPlan.maxPlanRounds; e++) {
    nodes.push({
      id: plannerReplanNodeId(e),
      type: 'agent',
      phaseId: 'Planejamento',
      agentId: DYNAMIC_WORKFLOW_SPRINT_PLANNER_ID,
      label: `Sprint Planner re-plan ${e}`,
      access: 'read-only',
      readSet: ['**'],
      allowedTools: READ_TOOLS,
      allowedMcpServers: ['repo-graph'],
      schemaRef: `schemas/${SPRINT_PLAN_SCHEMA_FILE}`,
      timeoutMs: 30 * 60_000,
      costCeilingUsd: 3.0,
      interruptible: 'before-start',
      canResume: true,
      produces: [`sprint-plan-replan-${e}`],
      consumes: ['spec', 'context-bundle', 'plan-review-decision'],
    });

    nodes.push({
      id: planValidatorReplanGroupId(e),
      type: 'parallel',
      phaseId: 'Planejamento',
      label: `Validadores de plano re-plan ${e}`,
      canResume: false,
      produces: [`plan-validators-replan-${e}`],
      consumes: [`sprint-plan-replan-${e}`],
    });

    for (const axis of PLAN_VALIDATOR_AXES) {
      const id = planValidatorReplanNodeId(axis, e);
      nodes.push({
        id,
        type: 'agent',
        phaseId: 'Planejamento',
        agentId: PLAN_VALIDATOR_AGENT_BY_AXIS[axis],
        label: `plano:${axis}-replan-${e}`,
        access: 'read-only',
        readSet: ['**'],
        allowedTools: READ_TOOLS,
        schemaRef: `schemas/${PLAN_FINDINGS_SCHEMA_REF}`,
        interruptible: 'before-start',
        canResume: true,
        produces: [`plan-findings-${id}`],
        consumes: [`sprint-plan-replan-${e}`, 'spec'],
      });
    }
  }

  // --- Checkpoint do plano (apos a fase de planejamento convergir/materializar) ---
  nodes.push({
    id: 'checkpoint-plan',
    type: 'checkpoint',
    phaseId: 'Planejamento',
    label: 'Checkpoint do plano',
    canResume: true,
    produces: ['checkpoint-plan'],
    consumes: [`plan-validators-r${sprintPlan.maxPlanRounds - 1}`],
  });

  // --- Gate nodes (predeclarados como NODES alem da entrada em `gates`, padrao
  //     do template antigo: o cross-check do validator e o clamp de runtime
  //     procuram o gate em manifest.nodes; a entrada em `gates` carrega mode/kind).
  // gate-plan-review: pausa humano-estrita OPCIONAL apos o plano (sec 4).
  nodes.push({
    id: GATE_PLAN_REVIEW_ID,
    type: 'gate',
    phaseId: 'Planejamento',
    label: 'Revisao do plano (humano-estrito)',
    canResume: false,
    produces: ['plan-review-decision'],
    consumes: ['checkpoint-plan'],
  });

  // gate-delivery-human / gate-delivery-orchestrator: DOIS gates de entrega
  // predeclarados (sec 6); o `.js` escolhe um pela autonomia atual. Mesmos checks
  // deterministicos (declarados no gate() do workflow.js em runtime).
  const deliveryChecks = [
    { kind: 'command', command: 'npm run typecheck', maxErrors: 123 },
    { kind: 'command', command: 'npm run test', baselineRef: 'context-bundle.baselineResults' },
    { kind: 'containment', protectedPaths: 'context-bundle.protectedPaths' },
  ];
  for (const gateId of [GATE_DELIVERY_HUMAN_ID, GATE_DELIVERY_ORCHESTRATOR_ID]) {
    nodes.push({
      id: gateId,
      type: 'gate',
      phaseId: 'Entrega',
      label: gateId === GATE_DELIVERY_HUMAN_ID ? 'Gate de entrega (humano)' : 'Gate de entrega (orquestrador)',
      canResume: false,
      produces: ['gate-decision'],
      consumes: ['checkpoint-plan'],
      gateConfig: { checks: deliveryChecks },
    });
  }

  // --- Delivery report (artifact da fase de Entrega) ---
  nodes.push({
    id: 'delivery-report',
    type: 'artifact',
    phaseId: 'Entrega',
    label: 'Relatorio de entrega',
    canResume: false,
    produces: ['delivery.md'],
    consumes: ['gate-decision'],
  });

  // Os nodes de DEV (coder/validators/fix por sprint+rodada) NAO entram aqui: o
  // plano so existe em runtime; materializeSprintPlan -> buildSprintNodes os cria
  // e valida como pacote runtime antes de inserir no manifest (sec 5.1).

  return {
    version: 1,
    name: ADVERSARIAL_FEATURE_DELIVERY_NAME,
    description:
      'plan-driven: Sprint Planner -> 3 validadores adversariais de plano -> materializacao -> desenvolvimento por sprint (coder -> validadores paralelos -> fix loop) -> gate de entrega (humano ou orquestrador por autonomia)',
    phases: [
      { id: 'Planejamento', name: 'Planejamento', order: 0 },
      { id: 'Desenvolvimento', name: 'Desenvolvimento', order: 1 },
      { id: 'Entrega', name: 'Entrega', order: 2 },
    ],
    nodes,
    parallelism: { maxConcurrentAgents: 3, parallelWritersAllowed: false },
    gates: [
      // Pausa humano-estrita opcional apos o plano (sec 4): NUNCA elegivel a
      // auto-aprovacao do orquestrador, mesmo em autonomia full.
      {
        id: GATE_PLAN_REVIEW_ID,
        mode: 'human',
        kind: 'plan-review',
        blocks: ['delivery-report'],
      },
      // DOIS gates de entrega predeclarados (sec 6): o modo e fonte do MANIFEST;
      // o `.js` escolhe um pela autonomia atual (fallback humano).
      {
        id: GATE_DELIVERY_HUMAN_ID,
        mode: 'human',
        kind: 'delivery',
        blocks: ['delivery-report'],
      },
      {
        id: GATE_DELIVERY_ORCHESTRATOR_ID,
        mode: 'orchestrator',
        kind: 'delivery',
        blocks: ['delivery-report'],
      },
    ],
    estimate: { minUsd: 2, maxUsd: 60, unknownCostNodes: [] },
    // FONTE UNICA dos tetos (FIX-F2a): alimenta ctx + pre-expansao + fabrica.
    sprintPlan,
  };
}

/** Manifest template congelado (o CONTRATO; SO planejamento pre-expandido - sec 5.1). */
export const WORKFLOW_MANIFEST: TemplateManifest = buildManifest();

// ---------------------------------------------------------------------------
// 3. Schemas seed (3.2: sprint-plan / plan-findings / impl / validator / gate)
// ---------------------------------------------------------------------------

/**
 * SPRINT_PLAN_SCHEMA (sec 3.1): retorno do Sprint Planner via forced structured
 * output. O Planner retorna SO `{ sprints }` cru (planVersion/planHash sao do
 * host); por isso o schema exige SO `sprints`. Cada sprint declara o `PlannedSprint`
 * (campos opcionais writeSetHint/dependencies/maxRounds tem default aplicado pelo
 * host em validateSprintPlan). features[] exige acceptanceCriteria nao-vazio.
 */
const SPRINT_PLAN_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  required: ['sprints'],
  additionalProperties: false,
  properties: {
    sprints: {
      type: 'array',
      items: {
        type: 'object',
        required: [
          'id',
          'index',
          'name',
          'description',
          'stack',
          'coderAgentId',
          'validatorAgentIds',
          'features',
        ],
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          index: { type: 'number' },
          name: { type: 'string' },
          description: { type: 'string' },
          stack: { type: 'array', items: { type: 'string' } },
          coderAgentId: { type: 'string' },
          validatorAgentIds: { type: 'array', items: { type: 'string' } },
          features: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'name', 'acceptanceCriteria'],
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                acceptanceCriteria: {
                  type: 'array',
                  items: { type: 'string' },
                  minItems: 1,
                },
              },
            },
          },
          writeSetHint: { type: 'array', items: { type: 'string' } },
          dependencies: { type: 'array', items: { type: 'string' } },
          maxRounds: { type: 'number' },
        },
      },
    },
  },
};

/**
 * FINDINGS_SCHEMA (sec 6): retorno dos validadores de CODIGO por sprint. `verdict`
 * + `findings[]` com `severity/where/problem/fix`. P1/P2 sao os acionaveis que
 * alimentam o fix loop da sprint.
 */
const VALIDATOR_SCHEMA = {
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
};

/**
 * REFUTE_SCHEMA (Fase 2, sec 4.2): retorno do no refuter (read-only, batch) que
 * avalia TODOS os findings dos validadores de CODIGO + o green-check do host por
 * EVIDENCIA. Objeto de TOPO com um array `refutations` (espelha VALIDATOR_SCHEMA,
 * que tem array `findings` no topo) para casar com a forma esperada pelo node
 * runner (minimalShapeValidator checa type:'object' + required de topo) E com a
 * convergencia de F2-S7, que itera grupos com `.findings` no padrao de
 * dedupeFindings. Por refutacao:
 *   - `ref`: o `id` EXATO do finding original (campo `id` que vem em cada finding cru).
 *     A correlacao e por id, nunca por where (dois findings podem ter o mesmo where e um
 *     'ruido' descartaria o finding errado); sem id exato o finding e mantido (fail-closed).
 *   - `verdict`: 'real' (sobrevive a refutacao por evidencia) ou 'ruido' (descartado).
 *   - `evidencia`: trecho de codigo ou linha da saida de teste/typecheck que PROVA.
 *     Sem evidencia reprodutivel => 'ruido'.
 *   - `severityConfirmada`: a severidade REPORTADA confirmada (Q3: refute NAO rebaixa;
 *     se `verdict==='real'`, `severityConfirmada` = a severidade reportada pelo validador).
 * A convergencia (F2-S7) consome SO as refutacoes com `verdict==='real'`; `devBlockersOf`
 * passa a travar `severityConfirmada` em {P1,P2} (P3 = advisory).
 */
const REFUTE_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  required: ['refutations'],
  additionalProperties: false,
  properties: {
    refutations: {
      type: 'array',
      items: {
        type: 'object',
        required: ['ref', 'verdict', 'evidencia', 'severityConfirmada'],
        additionalProperties: false,
        properties: {
          ref: { type: 'string', description: 'o id EXATO do finding cru sendo refutado (campo id do finding; nao o where)' },
          verdict: { type: 'string', enum: ['real', 'ruido'] },
          evidencia: { type: 'string' },
          severityConfirmada: { type: 'string', enum: ['P1', 'P2', 'P3'] },
        },
      },
    },
  },
};

/** Schema do coder/fixer (impl): done + contagem de erros + arquivos tocados. */
const IMPL_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  required: ['done'],
  additionalProperties: false,
  properties: {
    done: { type: 'boolean' },
    summary: { type: 'string' },
    filesChanged: { type: 'array', items: { type: 'string' } },
    typecheckErrors: { type: 'number' },
    testFailedTests: { type: 'number' },
    notes: { type: 'string' },
  },
};

/** Schema do gate: ok + checks executados. */
const GATE_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  required: ['ok'],
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    checks: {
      type: 'array',
      items: {
        type: 'object',
        required: ['kind', 'ok'],
        additionalProperties: true,
        properties: {
          kind: { type: 'string' },
          ok: { type: 'boolean' },
        },
      },
    },
  },
};

/**
 * Nome de arquivo do REFUTE_SCHEMA (Fase 2). Registrado em WORKFLOW_SCHEMAS abaixo
 * para que o no refuter de F2-S7 (que declara schemaRef='schemas/refute.schema.json',
 * espelhando DEV_VALIDATOR_SCHEMA_REF='schemas/validator.schema.json') passe a
 * validacao de manifest (workflow-validator: 'schema-missing' so aceita basename que
 * esteja em schemaSet, que vem das keys de WORKFLOW_SCHEMAS). Sem essa entrada, o no
 * refuter falharia o preflight com schema-missing antes mesmo de node-not-in-manifest.
 */
export const REFUTE_SCHEMA_FILE = 'refute.schema.json';

/**
 * Schemas seed por nome de arquivo (3.2). Inclui o `plan-findings.schema.json`
 * do dominio (PLAN_FINDINGS_SCHEMA, sec 4.1) referenciado pelos plan-validators e o
 * `refute.schema.json` (Fase 2) referenciado pelo no refuter.
 */
export const WORKFLOW_SCHEMAS: Record<string, unknown> = {
  [SPRINT_PLAN_SCHEMA_FILE]: SPRINT_PLAN_SCHEMA,
  [PLAN_FINDINGS_SCHEMA_REF]: PLAN_FINDINGS_SCHEMA,
  'impl.schema.json': IMPL_SCHEMA,
  'validator.schema.json': VALIDATOR_SCHEMA,
  'gate.schema.json': GATE_SCHEMA,
  [REFUTE_SCHEMA_FILE]: REFUTE_SCHEMA,
};

// ---------------------------------------------------------------------------
// 4. template.json (semver - 22.4)
// ---------------------------------------------------------------------------

export interface TemplateMetaJson {
  name: string;
  version: string;
  description: string;
}

export const TEMPLATE_JSON: TemplateMetaJson = {
  name: ADVERSARIAL_FEATURE_DELIVERY_NAME,
  version: ADVERSARIAL_FEATURE_DELIVERY_VERSION,
  description:
    'Template plan-driven: Sprint Planner + validacao adversarial do plano, desenvolvimento por sprint com fix loop bounded e gate de entrega por autonomia (SPEC-010 redesign sec 2/4/5/6).',
};
