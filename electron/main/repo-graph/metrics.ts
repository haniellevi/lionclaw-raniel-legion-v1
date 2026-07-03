/**
 * repo-graph/metrics.ts
 *
 * Metricas D-5 do repo mode (SPEC spec-chat-repo-codegraph.md, secao 19,
 * formula FIXADA): economia = media de (tool calls nao-repo-graph + tokens)
 * por turno em sessoes COM repo e used=1 vs sessoes SEM repo, janela de 50+
 * turnos cada.
 *
 * Este modulo e PURO (zero import de db.ts/electron — ABI trap dos testes):
 * a parte SQL vive em db.ts (getRepoGraphSavingsMetrics roda as agregacoes
 * por turno e delega o calculo final pra ca). O teste mock-DB exercita esta
 * funcao com amostras sinteticas + guardrails estaticos sobre o SQL.
 *
 * Notas da formula:
 *  - "tool calls nao-repo-graph": linhas kind='tool' do activity_log cujo
 *    label NAO referencia repo_graph/repo-graph (a exclusao fica no SQL).
 *  - "tokens": input_tokens + output_tokens somados por turno.
 *  - Grupo COM repo: turnos com pelo menos 1 registro used=1 em
 *    repo_graph_turn_usage (sessao tinha repo ativo E o graph foi usado).
 *  - Grupo SEM repo: turnos de sessoes sem attach corrente E sem nenhum uso
 *    historico do graph (aproximacao documentada — detach apaga o attach).
 *  - Janela: cada grupo precisa de >= 50 turnos (REPO_GRAPH_METRICS_MIN_TURNS)
 *    para a economia ser exibida; abaixo disso as medias parciais retornam com
 *    windowMet=false e os percentuais ficam null.
 *  - Limitacao ACEITA: activity_log e purgado na compaction da sessao
 *    (purgeActivityLog), entao a janela cobre o historico disponivel, nao a
 *    vida inteira do app.
 */

import type {
  RepoGraphTurnSample,
  RepoGraphSavingsGroup,
  RepoGraphSavingsMetrics,
} from './types';

/** Janela minima da formula D-5: 50+ turnos por grupo. */
export const REPO_GRAPH_METRICS_MIN_TURNS = 50;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function summarizeGroup(samples: RepoGraphTurnSample[]): RepoGraphSavingsGroup {
  if (samples.length === 0) {
    return { turns: 0, avgToolCalls: null, avgTokens: null };
  }
  let toolCalls = 0;
  let tokens = 0;
  for (const sample of samples) {
    toolCalls += sample.toolCalls;
    tokens += sample.tokens;
  }
  return {
    turns: samples.length,
    avgToolCalls: round1(toolCalls / samples.length),
    avgTokens: round1(tokens / samples.length),
  };
}

/**
 * % de economia do grupo COM repo sobre o SEM repo (positivo = COM repo gasta
 * menos). null quando a base e nula/zero (divisao indefinida) ou janela nao
 * atingida (decidido pelo caller via windowMet).
 */
function savingsPct(withAvg: number | null, withoutAvg: number | null): number | null {
  if (withAvg === null || withoutAvg === null) return null;
  if (withoutAvg <= 0) return null;
  return round1(((withoutAvg - withAvg) / withoutAvg) * 100);
}

/**
 * Calculo final da D-5 a partir das amostras por turno (uma entrada por turno,
 * ja agregada pelo SQL de db.ts). Funcao pura e deterministica.
 */
export function computeRepoGraphSavings(
  withRepoTurns: RepoGraphTurnSample[],
  withoutRepoTurns: RepoGraphTurnSample[],
): RepoGraphSavingsMetrics {
  const withRepo = summarizeGroup(withRepoTurns);
  const withoutRepo = summarizeGroup(withoutRepoTurns);
  const windowMet =
    withRepo.turns >= REPO_GRAPH_METRICS_MIN_TURNS &&
    withoutRepo.turns >= REPO_GRAPH_METRICS_MIN_TURNS;

  return {
    withRepo,
    withoutRepo,
    toolCallsSavingsPct: windowMet
      ? savingsPct(withRepo.avgToolCalls, withoutRepo.avgToolCalls)
      : null,
    tokensSavingsPct: windowMet ? savingsPct(withRepo.avgTokens, withoutRepo.avgTokens) : null,
    minTurnsWindow: REPO_GRAPH_METRICS_MIN_TURNS,
    windowMet,
  };
}
