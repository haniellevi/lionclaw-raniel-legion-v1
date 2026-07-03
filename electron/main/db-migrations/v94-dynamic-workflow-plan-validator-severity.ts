import type Database from 'better-sqlite3';
import { dynamicWorkflowPlanValidatorCoverage } from '../seed-agents/dynamic-workflow-plan-validator-coverage';
import { dynamicWorkflowPlanValidatorTopology } from '../seed-agents/dynamic-workflow-plan-validator-topology';
import { dynamicWorkflowPlanValidatorCriteria } from '../seed-agents/dynamic-workflow-plan-validator-criteria';

/**
 * Migration V94 (SPEC-010 smoke SM-5/SM-8): afrouxa o criterio de severidade dos
 * 3 plan-validators do workflow dinamico (cobertura/topologia/criterios). O smoke
 * mostrou que os validadores de PLANO eram adversariais demais e nunca zeravam
 * findings (estouravam MAX_PLAN_ROUNDS toda vez, ~$6.66/53min so no plano). O fix:
 * o `.js` agora so trata P1 (blocker) como nao-convergencia do plano; P2/P3 viram
 * advisory. Estes prompts passam a CALIBRAR a severidade para esse estagio: P1
 * reservado para o que torna o plano impossivel/incompleto; P2/P3 = refino que o
 * fix loop do dev (que ve codigo real) cobre. Par R10 dos edits em
 * seed-agents/dynamic-workflow-plan-validator-{coverage,topology,criteria}.ts (que
 * cobrem fresh installs via ensure no boot).
 *
 * Padrao V50/V85/V90 (prepared statement, preserva customizacao): atualiza SOMENTE
 * quando o system_prompt armazenado AINDA tem a marca do prompt ANTIGO (a linha de
 * output P1/P2) E NAO tem a marca do novo (o header de calibragem de severidade).
 * Se o usuario customizou (removeu/alterou a marca antiga) ou ja esta no novo, o
 * WHERE nao casa e a coluna fica verbatim. Idempotente: re-rodar e no-op.
 *
 * Marca ANTIGA (presente no prompt pre-SM-8): a linha de verdict que dizia
 * "'pass' quando nenhum finding P1/P2". Marca NOVA (so no prompt pos-SM-8): o
 * header "## Severidade no estagio de PLANO". NEW vem do seed (.ts = fonte de
 * verdade; uma migration futura que mude o prompt converge direto pro mais novo).
 */

const OLD_MARKER = "verdict: 'pass' quando nenhum finding P1/P2";
const NEW_MARKER = '## Severidade no estagio de PLANO';

export function applyMigrationV94(db: Database.Database): void {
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
