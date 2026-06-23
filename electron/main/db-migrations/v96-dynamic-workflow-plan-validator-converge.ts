import type Database from 'better-sqlite3';
import { dynamicWorkflowPlanValidatorCoverage } from '../seed-agents/dynamic-workflow-plan-validator-coverage';
import { dynamicWorkflowPlanValidatorTopology } from '../seed-agents/dynamic-workflow-plan-validator-topology';
import { dynamicWorkflowPlanValidatorCriteria } from '../seed-agents/dynamic-workflow-plan-validator-criteria';

/**
 * Migration V96 (SPEC-010 smoke SM5-CONV): segundo (e mais duro) pass de
 * severidade nos 3 plan-validators do workflow dinamico (cobertura/topologia/
 * criterios). O V94 ja afrouxara a calibragem, mas o smoke seguinte mostrou que
 * os validadores AINDA classificavam NITPICK como BLOCKER (P1) - ex: "criterio
 * poderia ser mais objetivo", "inspecao visual sem seletor" - entao o plano nunca
 * convergia (3 rodadas + 18 findings sempre abertos, sempre escalava). O runtime
 * ja trata SO P1 como nao-convergencia (planActionableOf em
 * templates/adversarial-feature-delivery.ts); o problema era o modelo INFLAR P1.
 *
 * Este pass troca o bloco "## Severidade no estagio de PLANO" de cada seed por uma
 * regra DURA: lista FECHADA do que e P1 (so o que QUEBRA o plano - sprint/criterio
 * ausente, dependencia circular/futura/ausente, fundacao invertida, criterio sem
 * NENHUMA forma de verificacao, agente inexistente/inativo), lista explicita do que
 * NUNCA e P1 (incluindo os nits citados acima -> P2/P3) e default = P3. Objetivo: o
 * plano converge em 1-2 rodadas no caso comum. NAO mexe em maxRounds.
 *
 * Par R10 dos edits em seed-agents/dynamic-workflow-plan-validator-{coverage,
 * topology,criteria}.ts (que cobrem fresh installs via ensure no boot). Esta
 * migration cobre DBs existentes que ja rodaram o V94.
 *
 * Padrao V50/V85/V90/V94 (prepared statement, preserva customizacao): atualiza
 * SOMENTE quando o system_prompt armazenado AINDA tem a marca do prompt V94 (a
 * linha de calibragem "Na duvida entre P1 e P2, use P2.") E NAO tem a marca do novo
 * (o header "regra DURA - leia com atencao"). Se o usuario customizou (removeu a
 * marca antiga) ou ja esta no novo, o WHERE nao casa e a coluna fica verbatim.
 * Idempotente: re-rodar e no-op.
 *
 * Marca ANTIGA (presente no prompt V94, removida no SM5-CONV): a linha
 * "Na duvida entre P1 e P2, use P2.". Marca NOVA (so no prompt SM5-CONV): o trecho
 * "regra DURA - leia com atencao" no header de severidade. NEW vem do seed (.ts =
 * fonte de verdade; uma migration futura que mude o prompt converge direto pro
 * mais novo).
 */

const OLD_MARKER = 'Na duvida entre P1 e P2, use P2.';
const NEW_MARKER = 'regra DURA - leia com atencao';

export function applyMigrationV96(db: Database.Database): void {
  const update = db.prepare(
    `UPDATE agents SET system_prompt = ?
     WHERE id = ?
       AND system_prompt LIKE '%' || ? || '%'
       AND system_prompt NOT LIKE '%' || ? || '%'`,
  );
  for (const seed of [
    dynamicWorkflowPlanValidatorCoverage,
    dynamicWorkflowPlanValidatorTopology,
    dynamicWorkflowPlanValidatorCriteria,
  ]) {
    update.run(seed.systemPrompt, seed.id, OLD_MARKER, NEW_MARKER);
  }
}
