/**
 * pipeline-engine/codex-sessions.ts
 *
 * Sub-fase 8C.3 (SPEC v3 §4.9, "higiene"): centraliza os tres helpers de ciclo
 * de vida das sessoes Codex num modulo dedicado. Movimento MECANICO, zero
 * comportamento novo: os corpos vieram VERBATIM dos metodos privados homonimos
 * de `PipelineEngine` (index.ts), reparametrizados de `this.X` para funcoes
 * livres state-as-param.
 *
 * CONTRATO DE METODO (INV-16, CRITICO): os TRES — `closeCodexSessions`,
 * `hasCodexSessionForPhase`, `maybeKillIdleCodexOnGate` — sao ESPIONADOS por
 * `codex-kill-on-approve.test.ts` (via cast `EngineInternals` + `vi.spyOn`) e
 * por `dev-v2-phase12-gate.test.ts`. Por isso o NOME permanece metodo da classe
 * (delegador fino late-bound); apenas o CORPO mora aqui. Dentro do engine, a
 * chamada `maybeKillIdleCodexOnGate -> hasCodexSessionForPhase` passa pelo
 * callback `hasCodexSessionForPhase` do ctx, que o delegador liga a
 * `this.hasCodexSessionForPhase` — preservando o spy (mesmo padrao de
 * `closeCodexSessions` em lifecycle.ts e dos ctx de metrics/handlers).
 *
 * INVARIANTES PRESERVADAS
 *  - INV-15 (codex isolado por projeto): `resetCodexPool(projectId)` e
 *    `hasAliveCodexSlotForProject(projectId)` continuam ESCOPADOS por projectId.
 *    `spawnAgent` NAO fecha sessoes de outros agentes (a auditoria de seguranca
 *    roda ate 3 codex em paralelo) — este modulo nao toca `spawnAgent`.
 *  - REGRA MAXIMA (kill cirurgico): a Regra de 3 Condicoes de
 *    `maybeKillIdleCodexOnGate` fica IDENTICA — fase nao-loop, fase realmente
 *    usou Codex (runtime 'codex' OU sessao rastreada na fase), e ha slot vivo.
 *  - INV-20: nao toca `executeAgent`/`agent-runtime`/`harness-engine`/SDK.
 */

import { createLogger } from '../logger';
import { resetCodexPool, hasAliveCodexSlotForProject, type CodexSession } from '../codex-bridge';
import { getAgent } from '../db';
import { getLoopPhases, getPhaseAgentId } from './registry';

// Module-local logger (same module name as index.ts/lifecycle.ts — these helpers
// were extracted from PipelineEngine and keep the 'pipeline-engine' module tag so
// log lines are byte-identical to the inline versions).
const logger = createLogger('pipeline-engine');

/**
 * Subconjunto do `PhaseState` privado (index.ts) que os helpers de codex tocam.
 * Copia estrutural deliberada (mesmo padrao de `metrics.ts`/`stream.ts`/
 * `handlers/context.ts`), para que este modulo nao importe tipos de index.ts
 * (evita ciclo) e cada call-site existente compile sem mudanca de shape.
 * `PhaseState` (index.ts) e um width-superset; index.ts repassa o `state` real.
 */
export interface CodexSessionsPhaseState {
  projectId: string;
  currentPhase: number;
  codexSessions: Map<string, CodexSession>;
}

/**
 * Fecha e limpa todas as sessoes Codex vivas do estado do projeto. Chamado na
 * transicao de fase, abort, pause e reset para que sessoes nunca vazem atraves
 * de fronteiras de fase (D2). Mesmo sem sessoes rastreadas, forca um reset do
 * pool escopado por projeto (R7/D8) para matar processos codex residuais de
 * runs anteriores.
 */
export function closeCodexSessions(
  state: CodexSessionsPhaseState,
): void {
  if (state.codexSessions.size === 0) {
    // Even when no sessions are tracked in this state, force a pool reset
    // on phase transitions so any leftover codex processes from previous
    // runs get killed. SPEC D2: fresh state per phase.
    // S4.3 (Onda 4): reset escopado pelo projeto pra nao matar slots de outros
    // projetos rodando em paralelo (R7/D8).
    resetCodexPool(state.projectId);
    return;
  }
  logger.debug(
    { projectId: state.projectId, count: state.codexSessions.size },
    'Closing Codex sessions for phase transition',
  );
  for (const session of state.codexSessions.values()) {
    try {
      session.close();
    } catch (err) {
      logger.warn({ err, projectId: state.projectId }, 'Error closing CodexSession (non-fatal)');
    }
  }
  state.codexSessions.clear();
  // Belt-and-suspenders: ensure codex pool processes deste projeto sao mortos
  // pra que a proxima fase sempre comece com filhos recem-spawned. session.close()
  // ja mata o processo do slot quando ocioso, mas um reset forcado cobre edge
  // cases (race conditions, estado acumulado).
  // S4.3: escopado por projectId — nao afeta pipelines de outros projetos.
  resetCodexPool(state.projectId);
}

/**
 * Sinal (2) da REGRA MAXIMA. Leitura PURA: responde se ha ao menos uma sessao
 * Codex rastreada para a fase dada no estado do projeto. As chaves do mapa sao
 * `${agentId}:${phase}`, entao casar por sufixo precisa ser robusto a colisao de
 * numero (ex.: a fase 1 nao pode casar com a chave `x:11`). Casa pelo segmento
 * numerico apos o ULTIMO `:` da chave, nao por `endsWith` ingenuo (SPEC secao 12
 * ponto 6, caveat 6). Cobre loops auto internos que usam multiplos agentIds na
 * mesma fase (ex.: spec-builder:9 e spec-validator:9 ambos contam para a fase 9).
 */
export function hasCodexSessionForPhase(
  state: CodexSessionsPhaseState,
  phase: number,
): boolean {
  for (const key of state.codexSessions.keys()) {
    const lastColon = key.lastIndexOf(':');
    if (lastColon === -1) continue;
    const suffix = key.slice(lastColon + 1);
    // Number(...) trata sufixo nao-numerico como NaN, que nunca casa com phase.
    if (Number(suffix) === phase) return true;
  }
  return false;
}

/**
 * Engine surface que `maybeKillIdleCodexOnGate` precisa. So o callback
 * `hasCodexSessionForPhase` (bound a `this.hasCodexSessionForPhase` no delegador
 * do index, para o spy ser honrado — INV-16) e `getAgent`/`getLoopPhases`/
 * `getPhaseAgentId` (importados direto, puros) sao usados pela regra.
 */
export interface CodexGateContext {
  hasCodexSessionForPhase(state: CodexSessionsPhaseState, phase: number): boolean;
}

/**
 * Kill cirurgico de processos Codex orfaos nos gates de acao humana (approve /
 * confirm-development). Encapsula a Regra de 3 Condicoes da SPEC num UNICO ponto,
 * para os dois gates nao duplicarem logica. So chama `resetCodexPool(projectId)`
 * quando as 3 condicoes passam. Decisao adotada (a): REGRA MAXIMA estrita,
 * escopada a fase deixada (SEM sweep project-wide).
 */
export function maybeKillIdleCodexOnGate(
  ctx: CodexGateContext,
  projectId: string,
  state: CodexSessionsPhaseState,
  project: { pipelineType?: string },
): void {
  const phase = state.currentPhase;

  // Condicao 1: a fase deixada NAO pode ser loop (Coder/Evaluator).
  // Cobre o approve de "max-loops-paused", cujo currentPhase e uma fase LOOP.
  if (getLoopPhases(project).has(phase)) return;

  // Condicao 2 (REGRA MAXIMA): so mata se a fase deixada REALMENTE usou Codex.
  // Uniao de dois sinais: (1) o agente da fase tem runtime 'codex'; (2) existe
  // uma sessao Codex rastreada para a fase no estado (cobre loops auto internos
  // que orfanaram sessoes na mesma fase). phaseAgentId === undefined trata o
  // sinal (1) como false; o sinal (2) ainda pode cobrir.
  const phaseAgentId = getPhaseAgentId(phase, project);
  const usouCodex =
    (phaseAgentId !== undefined && getAgent(phaseAgentId)?.runtime === 'codex') ||
    ctx.hasCodexSessionForPhase(state, phase);
  if (!usouCodex) return;

  // Condicao 3 (guarda anti-no-op): so chama resetCodexPool se ha de fato um
  // slot Codex vivo deste projeto para matar, evitando log ruidoso.
  if (!hasAliveCodexSlotForProject(projectId)) return;

  // Acao: kill cirurgico, escopado por projectId e ownerKind === 'pipeline'.
  resetCodexPool(projectId);
  logger.info(
    { projectId, phase, phaseAgentId },
    'maybeKillIdleCodexOnGate: pool Codex resetado no gate (fase deixada usou Codex)',
  );
}
