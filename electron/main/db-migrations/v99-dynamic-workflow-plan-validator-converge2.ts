import type Database from 'better-sqlite3';
import { dynamicWorkflowPlanValidatorCoverage } from '../seed-agents/dynamic-workflow-plan-validator-coverage';
import { dynamicWorkflowPlanValidatorTopology } from '../seed-agents/dynamic-workflow-plan-validator-topology';
import { dynamicWorkflowPlanValidatorCriteria } from '../seed-agents/dynamic-workflow-plan-validator-criteria';

/**
 * Migration V99 (SPEC-010 smoke SM5-R3): TERCEIRO (e mais duro) pass de severidade
 * nos 3 plan-validators do workflow dinamico (cobertura/topologia/criterios). O V94
 * afrouxou e o V96 cravou a lista FECHADA de P1, mas o smoke seguinte (pass#3, live)
 * mostrou que topologia/criterios AINDA emitiam BLOCKER (P1) na rodada 2 - ex:
 * "criterio poderia ser mais objetivo", "falta inspecao em CI", "poderia cobrir mais"
 * - entao o plano nao convergia (3 rodadas + escala pro gate quase sempre). O runtime
 * ja trata SO P1 como nao-convergencia (planActionableOf em
 * templates/adversarial-feature-delivery.ts); o problema continuava sendo o modelo
 * INFLAR P1 por sentir que a validacao "precisa" achar bloqueio.
 *
 * Este pass troca o bloco "## Severidade no estagio de PLANO" de cada seed (versao
 * V96) por uma versao SM5-R3 que adiciona: (1) "O default e ZERO P1" como secao
 * propria, framando zero-P1 como o resultado ESPERADO e correto (nao falta de rigor);
 * (2) um TESTE OBRIGATORIO de auto-pergunta antes de marcar qualquer P1 (eixo a eixo);
 * (3) exemplos concretos de "pareceu ruim mas e P2/P3" por eixo; (4) reforco explicito
 * de que inspecao manual/visual conta como verificacao e que "falta CI/teste/objetividade
 * extra" e P3, nunca P1. Objetivo: o plano converge em 1-2 rodadas no caso comum. NAO
 * mexe em maxRounds.
 *
 * Par R10 dos edits em seed-agents/dynamic-workflow-plan-validator-{coverage,topology,
 * criteria}.ts (que cobrem fresh installs via ensure no boot). Esta migration cobre DBs
 * existentes que ja rodaram o V96.
 *
 * Padrao V50/V85/V90/V94/V96 (prepared statement, preserva customizacao): atualiza
 * SOMENTE quando o system_prompt armazenado AINDA tem a marca do prompt V96 (o header
 * "regra DURA - leia com atencao") E NAO tem a marca do novo (o header
 * "regra DURISSIMA - calibragem SM5-R3"). Se o usuario customizou (removeu/alterou a
 * marca antiga) ou ja esta no novo, o WHERE nao casa e a coluna fica verbatim.
 * Idempotente: re-rodar e no-op.
 *
 * Marca ANTIGA (presente no prompt V96, removida no SM5-R3): "regra DURA - leia com
 * atencao". Marca NOVA (so no prompt SM5-R3): "regra DURISSIMA - calibragem SM5-R3".
 * NEW vem do seed (.ts = fonte de verdade; uma migration futura que mude o prompt
 * converge direto pro mais novo).
 */

const OLD_MARKER = 'regra DURA - leia com atencao';
const NEW_MARKER = 'regra DURISSIMA - calibragem SM5-R3';

export function applyMigrationV99(db: Database.Database): void {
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
