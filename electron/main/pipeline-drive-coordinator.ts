/**
 * pipeline-drive-coordinator.ts
 *
 * Coordenador de drive do orquestrador (SPEC orchestrator-pipeline-control,
 * S6 / secoes 4.4, 4.5, 4.6, 5). O CORACAO do drive.
 *
 * Papel: quando o orquestrador "dirige" um pipeline (driver==='orchestrator'),
 * este modulo ESCUTA os eventos do `pipeline-event-bus` (4.0) e, nos pontos de
 * decisao (fim do turno de uma fase, pergunta pendente, gate de aprovacao),
 * dispara um TURNO do orquestrador no DESKTOP lane (`runOrchestratorTurn`)
 * semeado com o contexto do pipe + a intencao do humano + a instrucao de decidir.
 * O AGENTE decide usando as tools `pipeline_*` (reply/approve/escalar); o
 * coordenador so monta o prompt que CODIFICA as regras (autonomia, gates de alto
 * risco, requiresHuman) e aplica os limites anti-runaway.
 *
 * INVARIANTE (sagrado): ADITIVO. NAO toca pipeline-engine/** nem agent-runtime/**.
 * Chama METODOS PUBLICOS do PipelineEngine (via pipeline-control-core / engine-ref)
 * e ESCUTA o bus. Nunca altera o engine.
 *
 * Persistencia do estado: `harness_projects.config.drive` (getDriveState /
 * setDriveState) sobrevive restart; espelho em RAM aqui (`Map<projectId,
 * DriveState>`). O lock GLOBAL de 1-drive-por-vez vive em drive-lock.ts.
 */

import path from 'path';
import { BrowserWindow } from 'electron';
import type { DriveState, LiveActivityEvent, StreamChunk } from '../../src/types';
import {
  getDriveState,
  setDriveState,
  getHarnessProject,
  listHarnessProjects,
  getLatestUserTurnIndex,
} from './db';
import {
  pipelineEventBus,
  type PipelinePhaseChangedEvent,
  type PipelineStreamEvent,
  type PipelineSprintCompleteEvent,
  type PipelineErrorEvent,
} from './pipeline-event-bus';
import {
  acquireDriveLock,
  releaseDriveLock,
  activeDriveProjectId,
} from './drive-lock';
import { pushAssistantMessage, pushDrivePaused } from './chat-push';
import { onDriveTurnUsage, onDriveTurnComplete } from './drive-usage-sink';
import { recordActivity } from './activity-log';
import { emitIPC } from './pipeline-shared/ipc-emitter';
import { submitMessage } from './orchestrator';
import { resolvePendingQuestion, getCachedPhaseChanged } from './pipeline-control-core';
import {
  getPhasesForProject,
  conversationPhasesOf,
  type PhaseDefinition,
} from '../../src/types/pipeline';
import { createLogger } from './logger';

const logger = createLogger('pipeline-drive-coordinator');

// ---------------------------------------------------------------------------
// Anti-runaway (SPEC AC-12). TRES tetos, qualquer um que estourar PARA o drive
// (stopDrive) e escala pro humano:
//   1. MAX_ORCHESTRATOR_TURNS_PER_PHASE: turnos do orquestrador na MESMA fase
//      (reset a cada transicao de fase). Pega loop dentro de uma unica fase.
//   2. MAX_TURNS_PER_DRIVE: teto GLOBAL de turnos do orquestrador no drive
//      inteiro (FX2-b). NAO reseta entre fases; pega o caso de muitas fases cada
//      uma consumindo poucos turnos, que sozinho o teto por-fase nao apanha.
//   3. DRIVE_TOKEN_BUDGET: budget de tokens (input+output) acumulado no drive.
//      COBERTURA: soma (a) tokens das fases LOOP via `pipeline:sprint-complete` e
//      (b) tokens dos turnos CONVERSACIONAIS de drive via `drive-usage-sink`
//      (best-effort; report emitido no caminho claude-sdk, runtime primario).
//      Para drives codex/lion/compat o budget de tokens pode subestimar; nesses
//      casos os tetos de TURNOS (1 e 2), que nao dependem de tokens, garantem o
//      anti-runaway.
// ---------------------------------------------------------------------------

/**
 * Maximo de turnos de orquestrador disparados na MESMA fase antes de escalar.
 * 15 (era 8): o Discovery do dev-v2 tem 10+ perguntas conversacionais - com 8 o
 * anti-runaway cortava o fluxo NORMAL no meio da fase (smoke do dono, LionChat).
 */
export const MAX_ORCHESTRATOR_TURNS_PER_PHASE = 15;

/**
 * Teto GLOBAL de turnos de orquestrador por drive (todas as fases somadas), alem
 * do teto por-fase. Estourar -> stopDrive + escala (FX2-b / AC-12).
 */
export const MAX_TURNS_PER_DRIVE = 60;

/** Budget de tokens (input+output) por drive antes de parar e escalar. */
export const DRIVE_TOKEN_BUDGET = 15_000_000;

/**
 * Fallback do gate one-in-flight: se um turno de drive disparado nunca sinalizar
 * conclusao (usage/phase-changed), liberamos o gate apos este teto para o drive
 * nao morrer preso.
 */
export const TURN_INFLIGHT_TIMEOUT_MS = 10 * 60_000;

/**
 * (Parte B / B3) Timeout do greeting-gate: tempo maximo que o coordinator espera
 * o `pipeline:stream {type:'done'}` do greeting de uma fase conversacional FRESCA
 * antes de ESCALAR ao humano. 3 minutos: o greeting da fase Codex e o primeiro
 * `send()` da CodexSession (handshake + thread), tipicamente segundos; 3 min e
 * folga generosa para latencia de modelo/rede sem deixar o drive preso indefinido.
 *
 * PROIBIDO reusar `TURN_INFLIGHT_TIMEOUT_MS` (:101) como este timer: aquele e
 * JANELA PASSIVA do coalescing one-in-flight (checagem de frescor; estourado, o
 * turno novo SEGUE) - nao e um timer que dispara callback. Reusa-lo aqui daria
 * semantica errada (10 min de espera + comportamento de "deixa passar" em vez de
 * "escala"). Tambem PROIBIDO reusar `awaitNextPause`: nao existe funcao com esse
 * nome no coordinator (so um comentario na tabela de eventos, ~:475).
 *
 * Diferente do gate one-in-flight, este timer ESCALA no estouro; NUNCA dispara um
 * turno do orquestrador as cegas (disparar com greeting in-flight = `reply()` le
 * `threadId` null = recria o BUG-1). A UNICA prova aceita de greeting fechado e o
 * stream done daquela (projectId, phase).
 */
export const GREETING_DONE_TIMEOUT_MS = 3 * 60_000;

/**
 * (Parte D / D1) Intervalo do TICK de reconciliacao: a cada 5 minutos um turno de
 * VERIFICACAO barato roda por projeto em drive (a REDE FINAL). FIXO, sem config
 * (decisao FECHADA do dono, spec linha 121). Cobre o caso patologico de um webhook
 * que nunca chega: o tick acorda o motorista para checar se alguma fase espera
 * acao dele (gate, OD, erro/stall). O disparo passa por evaluate()/fireOrchestrator-
 * Turn (herda greeting-gate de B, anti-runaway, one-in-flight, OD carve-out); NUNCA
 * um caminho paralelo direto.
 */
export const DRIVE_TICK_INTERVAL_MS = 5 * 60_000;

/**
 * (Parte D / D3) Quantos ticks OCIOSOS consecutivos desligam o tick de um projeto.
 * 3 (decisao FECHADA do dono, spec linha 121): apos 3 rondas em que o snapshot de
 * ociosidade (fase / gate-pergunta pendente / ultima atividade, lido DB-first) e
 * IDENTICO ao da ronda anterior, a rede final dorme (o drive continua; so o timer
 * para). Qualquer EVENTO REAL (transicao, gate, human-message, sprint-complete,
 * erro) RESETA o contador - exceto os sinais do PROPRIO tick (D-T4).
 */
export const DRIVE_TICK_MAX_IDLE = 3;

// ---------------------------------------------------------------------------
// Control gates (C-02) e human gates (C-02 / SPEC 4.5), por pipelineType.
// Resolvidos por AGENTID (fonte unica: as tabelas de fases), para sobreviver a
// renumeracoes de fase.
// ---------------------------------------------------------------------------

/**
 * (C-02) CONTROL GATES por pipelineType. Sao os pontos onde a politica de
 * autonomia muda de comportamento:
 *  - SEMI: o motorista ESCALA (cede ao humano via pipeline_escalate).
 *  - FULL: o motorista NAO aprova cego - LE o artefato, AVALIA vs a intencao
 *    (Discovery + chat) e DECIDE (aprova com justificativa se alinhado, ou escala
 *    via pipeline_escalate se divergir).
 *
 * NAO e mais um set GLOBAL (o antigo `HIGH_RISK_GATE_AGENT_IDS` aplicava a TODOS
 * os tipos e, somado ao boolean `highRiskGate`, fazia o FULL escalar tudo). Agora
 * e POR tipo, cravado pela estrutura de cada pipeline (decisao do dono - vale para
 * todos; so a LISTA muda). "Criar o app" acontece ANTES do pipeline_create, no
 * chat, e nao e uma fase - portanto nao entra aqui.
 */
const CONTROL_GATE_AGENT_IDS: Record<string, string[]> = {
  // dev / feature / dev-v2: PRD + Spec Enricher + Sprint Validator.
  development: ['prd-validator', 'spec-enricher', 'sprint-validator'],
  feature: ['feat-prd-validator', 'spec-enricher', 'sprint-validator'],
  'development-v2': ['prd-validator', 'pipe2-spec-enricher', 'sprint-validator'],
  // security: 2 skeptics + Spec Enricher + Sprint Validator. No FULL o
  // orquestrador decide TODOS (sem human gate).
  security: [
    'security-skeptic-security',
    'security-skeptic-quality',
    'spec-enricher',
    'sprint-validator',
  ],
  // architecture-review: Entrevista de Decisao + Spec Validator + Spec Enricher +
  // Sprint Validator (a Triagem e HUMAN gate, abaixo).
  'architecture-review': [
    'architecture-decision-interviewer',
    'arch-spec-validator',
    'architecture-spec-enricher',
    'sprint-validator',
  ],
};

/**
 * (C-02) HUMAN GATES por pipelineType: gates onde o FULL TAMBEM cede ao humano
 * (nunca pipeline_approve, em nenhum modo). A decisao e estrutural e SEMPRE do
 * humano - analogo ao sidecar de design do dev-v2.
 *  - development-v2: `open-design-studio` (a validacao visual + o lock sao do dono).
 *  - architecture-review: `architecture-target-triage` (qual modulo/target atacar).
 * security / development / feature: sem human gate (vazio).
 */
const HUMAN_GATE_AGENT_IDS: Record<string, string[]> = {
  'development-v2': ['open-design-studio'],
  'architecture-review': ['architecture-target-triage'],
};

/**
 * Fases requiresHuman por pipelineType (SPEC 4.5).
 *
 * (C-03) O `open-design-studio` (dev-v2 fase 5) NAO entra aqui: a fase do design
 * e a FAIXA SILENCIOSA, 100% do DONO na UI (ele escolhe provider/modelo, inicia a
 * geracao e trava o layout). O motorista NAO da GO, NAO configura a sessao e NAO
 * interage; sob drive o coordinator nem SEMEIA turno na fase OD (early-return em
 * onPhaseChanged/reconcileWithDb/onTick). NAO e handoffTemporary: ceder o volante
 * traria o drive de volta cedo (auto-resume em phase > cededPhase, fases 6/7). A
 * retomada pos-lock acontece no PRIMEIRO PONTO ACIONAVEL (phase-changed da fase
 * conversacional seguinte - fase 8 Database, drive ainda 'driving'), mecanismo
 * EXISTENTE. O lock visual continua sendo do DONO: o gate perimetral W4.1
 * (pipelineApproveCore) recusa o lock-and-continue do motorista.
 *
 * `design-lock` (fase 6) permanece mapeado por simetria/intencao, mas e fase
 * AUTO: onPhaseChanged retorna antes do evaluate para fases auto sem
 * awaitingUser, entao ela nunca alcanca o gate requiresHuman de qualquer forma.
 */
const REQUIRES_HUMAN_AGENT_IDS: Record<string, string[]> = {
  'development-v2': ['design-lock'],
};

/** Resolve as fases requiresHuman (numeros) de um projeto pelo seu pipelineType. */
function resolveRequiresHumanPhases(pipelineType: string | undefined): number[] {
  const agentIds = REQUIRES_HUMAN_AGENT_IDS[pipelineType ?? 'development'] ?? [];
  if (agentIds.length === 0) return [];
  const phases = getPhasesForProject({ pipelineType });
  return phases.filter((p) => agentIds.includes(p.agentId)).map((p) => p.number);
}

/**
 * (C-02) True se a fase `phase` e um CONTROL GATE no pipelineType (SEMI escala /
 * FULL avalia+decide). Resolvido por agentId na lista do tipo corrente.
 */
function isControlGate(pipelineType: string | undefined, phase: number): boolean {
  const agentIds = CONTROL_GATE_AGENT_IDS[pipelineType ?? 'development'] ?? [];
  if (agentIds.length === 0) return false;
  const def = getPhasesForProject({ pipelineType }).find((p) => p.number === phase);
  return def ? agentIds.includes(def.agentId) : false;
}

/**
 * (C-02) True se a fase `phase` e um HUMAN GATE no pipelineType (o FULL TAMBEM
 * cede ao humano; nunca pipeline_approve). Resolvido por agentId.
 */
function isHumanGate(pipelineType: string | undefined, phase: number): boolean {
  const agentIds = HUMAN_GATE_AGENT_IDS[pipelineType ?? 'development'] ?? [];
  if (agentIds.length === 0) return false;
  const def = getPhasesForProject({ pipelineType }).find((p) => p.number === phase);
  return def ? agentIds.includes(def.agentId) : false;
}

// ---------------------------------------------------------------------------
// (B7) Contratos de gate por pipelineType - tabela auxiliar do prompt SEMEADO.
// Emite SO o bloco do tipo corrente (3-6 linhas; nunca a tabela inteira).
// Numeros de fase resolvidos por AGENTID (renumeracao-safe, mesmo padrao do
// requiresHuman / isHighRiskGatePhase).
// ---------------------------------------------------------------------------

/** Numero da fase cujo agentId e `agentId` no pipelineType, ou null. */
function phaseNumberByAgentId(pipelineType: string | undefined, agentId: string): number | null {
  const def = getPhasesForProject({ pipelineType }).find((p) => p.agentId === agentId);
  return def ? def.number : null;
}

/**
 * Linhas do contrato de gate do TIPO corrente (B7). O orquestrador nao deve
 * descobrir metadata especial de gate na base do erro: ensinamos aqui.
 */
function gateContractLines(pipelineType: string | undefined): string[] {
  const type = pipelineType ?? 'development';
  if (type === 'architecture-review') {
    const triagePhase = phaseNumberByAgentId(type, 'architecture-target-triage');
    const decisionPhase = phaseNumberByAgentId(type, 'architecture-decision-interviewer');
    return [
      'CONTRATO DE GATES deste pipeline (architecture-review):',
      `- Gate da fase ${triagePhase ?? '?'} (Triagem de Alvos): pipeline_approve(id, { selectedCandidateId }) ` +
        'com o candidato escolhido a partir do pipeline_inspect; sem esse metadata o approve nao passa.',
      `- Gate da fase ${decisionPhase ?? '?'} (Entrevista de Decisao): so aprove quando o decisions.md tiver ` +
        'pelo menos 1 secao "## DN"; se faltar, conduza a conversa (pipeline_reply) ate a decisao existir.',
      '- Demais gates: pipeline_approve(id) simples, sem metadata.',
    ];
  }
  if (type === 'development-v2') {
    const studioPhase = phaseNumberByAgentId(type, 'open-design-studio');
    return [
      'CONTRATO DE GATES deste pipeline (development-v2):',
      // (C-03) A fase do design e a FAIXA SILENCIOSA, 100% do DONO na UI em
      // qualquer modo (semi e full): ele escolhe o provider/modelo, inicia a
      // geracao e VALIDA/TRAVA o layout (Design Lock). O motorista NAO da GO, NAO
      // configura a sessao, NAO aprova o lock por tool (recusado com erro
      // instrutivo) e NAO interage. Voce DORME na fase do design e e acordado no
      // proximo ponto acionavel pos-lock (fase Database), pelo webhook do lock.
      `- Gate do Design Lock (fase ${studioPhase ?? '?'} - Open Design Studio): NAO e seu. ` +
        'A fase do design e do DONO, na UI - ele escolhe provider/modelo, inicia a geracao ' +
        'e trava o layout. Voce NAO aprova o lock por tool e NAO interage com a sessao: voce ' +
        'DORME nesta fase e e acordado no proximo ponto acionavel pos-lock (fase Database).',
      '- Demais gates: pipeline_approve(id) simples, sem metadata.',
    ];
  }
  // security / feature / development: linha unica, sem metadata especial.
  return [
    `CONTRATO DE GATES deste pipeline (${type}): nao ha metadata especial de gate; ` +
      'pipeline_approve(id) simples.',
  ];
}

// ---------------------------------------------------------------------------
// (B2) Anuncio condicional da tool preview_open no prompt SEMEADO.
//
// A tool `preview_open` JA EXISTE (I8 do drive-ux-pack; preview-open.ts faz
// realpath + raizes validadas + url localhost-only). O gap era de USO no drive:
// anunciar quando RELEVANTE, com guidance de path:
//  - POS Design Lock (dev-v2, openDesign.locked): artifact canonico em
//    <runDir>/open-design/snapshots/latest/artifact/index.html. CONFIRMADO no
//    integration layer (ipc/open-design.ts 'open-design:open-artifact'): retorna
//    { ok, htmlPath } com htmlPath = artifactHtmlPath ?? esse join canonico, e
//    SO resolve pos-lock ('not-locked' antes) - por isso o anuncio e pos-lock;
//    durante o studio nao ha artifact canonico e o anuncio fica AUSENTE.
//  - Fases de EXECUCAO (type 'loop': coder/evaluator) em qualquer tipo: o coder
//    pode ter produzido algo navegavel; o path e do proprio projeto. URLs
//    http(s) de localhost ja passam na validacao do preview_open.
// Politica I8 mantida NO TEXTO: propor antes, nunca abrir sem o humano
// pedir/concordar (a validacao do preview_open nao muda).
// ---------------------------------------------------------------------------

/** Linhas do anuncio do preview_open, ou [] quando nao relevante na fase. */
function previewOpenLines(
  project: NonNullable<ReturnType<typeof getHarnessProject>>,
  phaseDef: PhaseDefinition | undefined,
): string[] {
  const openDesign = project.config?.openDesign;
  const postLock = project.pipelineType === 'development-v2' && openDesign?.locked === true;
  const executionPhase = phaseDef?.type === 'loop';
  if (!postLock && !executionPhase) return [];

  const lines: string[] = [
    'PREVIEW VISUAL (tool preview_open):',
    '- Para mostrar o resultado ao humano, use preview_open com o path do artifact. ' +
      'PROPONHA antes; nao abra sem o humano pedir/concordar.',
  ];
  if (postLock) {
    const artifactPath =
      openDesign?.artifactHtmlPath ??
      (openDesign?.runDir
        ? path.join(openDesign.runDir, 'open-design', 'snapshots', 'latest', 'artifact', 'index.html')
        : '<runDir>/open-design/snapshots/latest/artifact/index.html');
    lines.push(`- Artifact canonico do design (pos Design Lock): ${artifactPath}`);
  }
  if (executionPhase) {
    lines.push(
      '- Fases de execucao: use o caminho ABSOLUTO do HTML navegavel que o coder produziu ' +
        `(dentro de ${project.projectPath}); urls http(s) de localhost tambem passam na validacao.`,
    );
  }
  return lines;
}

// ---------------------------------------------------------------------------
// (W1) Contrato de STAND-DOWN no prompt semeado: a secao "COMO VOCE OPERA".
//
// O run real mostrou o motorista entrando em loops de vigilancia (ls/ps/tail/
// sleep, pipeline_inspect repetido para ESPERAR, e ate Bash lendo o sqlite
// direto) porque desconfiava de que seria acordado. O contrato torna o modelo
// REATIVO: faz a acao do turno, reporta e ENCERRA - confiando que um turno novo
// chega por evento (a malha W2 torna essa promessa VERDADEIRA).
//
// A lista de gatilhos que acordam o motorista e ENUMERADA explicitamente (sem
// "N gatilhos" magico): hoje sao 4 grupos. O teste de conteudo W1-AC2 sincroniza
// com esta mesma lista, entao manter as duas em paralelo ao editar.
//
// A linha adicional e CONDICIONAL pelo TIPO da fase corrente (phaseDef.type):
//  - fase do Open Design Studio (agentId 'open-design-studio'): FAIXA SILENCIOSA
//    (C-03) - a fase e 100% do DONO na UI (escolhe provider/modelo, inicia a
//    geracao, trava o layout); o motorista dorme e e acordado pos-lock.
//  - conversation: encadeia replies no mesmo turno (o resultado da tool traz a
//    proxima pergunta) ate o fim da fase / gate.
//  - auto: nao ha nada a fazer; encerra imediatamente.
//  - loop (coder/evaluator): acordado por MARCO, nao por progresso; encerra.
// ---------------------------------------------------------------------------

/** Secao "COMO VOCE OPERA": contrato reativo geral + linha do tipo de fase. */
function operatingContractLines(phaseDef: PhaseDefinition | undefined): string[] {
  const lines: string[] = ['COMO VOCE OPERA:'];
  // Regra geral (todas as fases): turnos reativos + lista ENUMERADA de gatilhos.
  lines.push(
    '- Voce opera em turnos REATIVOS. Faca a acao deste turno, reporte no chat se relevante, ' +
      'e ENCERRE o turno.',
  );
  lines.push(
    '- NUNCA monitore, aguarde, faca polling (ls/ps/tail/sleep, pipeline_inspect repetido) ' +
      'nem leia o banco de dados direto (Bash sqlite / .lionclaw/data/lionclaw.db). ' +
      'Vigiar dentro do turno NAO acelera nada: o proximo turno so pode chegar quando este encerrar.',
  );
  lines.push('- Voce SERA acordado automaticamente por um turno novo quando:');
  lines.push('  - a fase mudar (inclusive quando o dono travar o Design Lock);');
  lines.push('  - uma pergunta abrir;');
  lines.push('  - um erro/stall ocorrer (eu pauso e te pergunto como seguir);');
  lines.push('  - o humano intervir.');
  // (C-04) Nao especular/prever as fases seguintes: o motorista alucinou a
  // sequencia ("retomo na SPEC -> sprints -> coder") e agiu cedo. Aja SO sobre a
  // fase atual; nao anuncie nem antecipe a proxima.
  lines.push(
    '- NAO especule nem anuncie a proxima fase ("depois vem a SPEC, os sprints..."). Aja apenas ' +
      'sobre a fase ATUAL deste turno; voce sera acordado quando for a hora da proxima.',
  );
  // Linha adicional CONDICIONAL pelo tipo da fase corrente.
  if (phaseDef?.agentId === 'open-design-studio') {
    // (C-03) Faixa silenciosa: a fase do design e 100% do DONO na UI. O motorista
    // NAO inicia, NAO configura e NAO interage - dorme e e acordado pos-lock.
    lines.push(
      '- Fase do Open Design: esta fase e 100% do DONO, na UI. Ele escolhe o provider/modelo, ' +
        'inicia a geracao e VALIDA/TRAVA o layout (Design Lock). Voce NAO inicia nada, NAO ' +
        'configura a sessao e NAO interage: voce DORME nesta fase. O lock do dono avanca a fase ' +
        'e te acorda no proximo ponto acionavel (fase Database).',
    );
  } else if (phaseDef?.type === 'conversation') {
    lines.push(
      '- Fase CONVERSACIONAL: responda com pipeline_reply. O RESULTADO da tool ja traz a proxima ' +
        'pergunta do agente (ou o fim da fase), entao encadeie as respostas no MESMO turno. Quando o ' +
        'resultado indicar fim de fase ou gate, encerre o turno.',
    );
  } else if (phaseDef?.type === 'auto') {
    lines.push(
      '- Fase AUTOMATICA rodando: NAO ha nada a fazer. Encerre o turno IMEDIATAMENTE; o aviso de ' +
        'conclusao e o seu proximo turno.',
    );
  } else if (phaseDef?.type === 'loop') {
    lines.push(
      '- Fase de EXECUCAO (loop): voce sera acordado por MARCO (sprint concluida / avaliacao ' +
        'fechada), nao por progresso. Encerre o turno.',
    );
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Tipos de evento: vem TIPADOS do bus (S7-b). Aliases locais mantidos para o
// resto do arquivo continuar legivel sem `as Foo` nos pontos de assinatura.
// ---------------------------------------------------------------------------

type PhaseChangedPayload = PipelinePhaseChangedEvent;
type StreamPayload = PipelineStreamEvent;
type SprintCompletePayload = PipelineSprintCompleteEvent;
type ErrorPayload = PipelineErrorEvent;

interface DriveRuntimeState {
  /** Espelho do DriveState persistido. */
  drive: DriveState;
  /** Fase em que o ultimo turno de orquestrador foi disparado (anti-runaway). */
  lastTurnPhase: number | null;
  /** Quantos turnos de orquestrador ja foram disparados na fase corrente. */
  turnsThisPhase: number;
  /**
   * (FX2-b) Quantos turnos de orquestrador ja foram disparados no drive INTEIRO
   * (todas as fases). NAO reseta entre fases; teto global MAX_TURNS_PER_DRIVE.
   */
  turnsThisDrive: number;
  /** Soma de tokens consumidos no drive (budget anti-runaway; loop + drive-turns). */
  tokensSpent: number;
  /**
   * (FX2-a) Quando o coordenador cede o volante numa fase requiresHuman
   * (handoffTemporary), guarda AQUI a fase que disparou a cessao. O auto-resume
   * (onPhaseChanged) detecta quando o pipeline AVANCA para alem dessa fase e
   * retoma o drive automaticamente. null quando nao ha cessao temporaria pendente.
   */
  handoffTemporaryPhase: number | null;
  /**
   * Trava reentrante: quando um turno de orquestrador esta em curso (ou um gate
   * acaba de ser disparado), ignoramos eventos correlacionados para nao disparar
   * dois turnos sobrepostos para o mesmo ponto de decisao.
   */
  reacting: boolean;
  /**
   * (S7-a) Bloco pipeline da barra de Atividade: instante de inicio (ISO) da fase
   * cujo bloco esta ABERTO, por numero de fase. Usado para carimbar `durationMs`
   * no `phase:'end'`. Limpo quando o bloco fecha (end) ou a fase muda.
   */
  activityPhaseStart: Map<number, string>;
  /**
   * Human-interject: ultima mensagem que o HUMANO mandou DIRETO na conversa da
   * fase (view do pipeline) e que o orquestrador ainda nao viu. Consumida (e
   * zerada) no proximo fireOrchestratorTurn — entra no prompt semeado como "o
   * humano respondeu direto na fase". null quando nao ha interject pendente.
   */
  pendingHumanInterject: string | null;
  /**
   * Gate one-in-flight (bug do smoke: prompts de drive OBSOLETOS empilhavam na
   * fila do desktop lane durante ciclos parar/retomar e executavam depois com
   * estado defasado). Timestamp de quando o ultimo turno de drive foi disparado
   * e AINDA nao concluiu; enquanto setado (e fresco), evaluate nao dispara outro.
   * Limpo em onDriveTurnUsage (turno concluiu), onPhaseChanged (turno agiu) e
   * apos TURN_INFLIGHT_TIMEOUT_MS (fallback).
   */
  turnInFlightSince: number | null;
  /**
   * (W2.3) Identidade do turno de drive CORRENTE em voo (o que setou
   * turnInFlightSince). Gerada no fireOrchestratorTurn pelo contador incremental
   * abaixo e propagada nas options do submitMessage. O sinal universal de fim de
   * turno (reportDriveTurnComplete) so limpa turnInFlightSince se o id do
   * complete bater com este - assim o complete de um turno DEFASADO (descartado
   * pelo guard F7, mas que chegou ao chokepoint do processQueue) nao libera o
   * gate de um turno mais NOVO ja em voo. null quando nao ha turno em voo.
   */
  currentDriveTurnId: string | null;
  /**
   * (W2.2) Coalescing do gate um-turno-em-voo. Quando um evento chega com um
   * turno de drive AINDA em voo (turnInFlightSince setado e fresco), o evento NAO
   * e descartado nem empilhado: registramos AQUI exatamente UM follow-up pendente
   * (com o MOTIVO da ultima coalescencia, sobrescrito quando outro evento chega
   * antes do turno encerrar - nunca empilha mais de um). Ao receber o sinal de fim
   * de turno VALIDO (onDriveTurnComplete do turno corrente), se houver follow-up
   * pendente, disparamos UMA avaliacao e limpamos. null quando nao ha follow-up
   * agendado. O estado da avaliacao e lido FRESCO do DB no enqueue (padrao F7),
   * entao guardar so o motivo basta - nada de payload defasado.
   */
  pendingFollowup: { reason: string } | null;
  /**
   * (Parte D / D1) Timer do tick de reconciliacao de 5 min deste projeto. Armado
   * em startDrive/resumeDrive; cancelado em stopDrive, no terminal/abort, no
   * desligamento por transicao loop (D2) e quando 3 ticks ociosos consecutivos
   * desligam a rede final (D3). null quando nao ha tick armado (drive parado ou
   * rede final ja desligada).
   */
  tickTimer: NodeJS.Timeout | null;
  /**
   * (Parte D / D3) Quantos ticks OCIOSOS consecutivos ja correram (anti-polling).
   * Incrementa quando o snapshot de ociosidade do tick e identico ao anterior;
   * zera a cada EVENTO REAL (exceto sinais do proprio tick). Ao chegar em
   * DRIVE_TICK_MAX_IDLE, o tick e desligado (a rede final dorme; o drive segue).
   */
  tickIdleCount: number;
  /**
   * (Parte D / D3) Snapshot de ociosidade do ULTIMO tick (string canonica DB-first:
   * fase + gate/pergunta pendente + ultima atividade). O tick e OCIOSO quando o
   * snapshot novo e igual a este. null antes do 1o tick.
   */
  tickLastSnapshot: string | null;
  /**
   * (Parte D / D-T1) Flag TRANSITORIA do disparo de tick: o onTick a seta logo
   * ANTES de chamar `evaluate` (caminho CENTRAL, nunca paralelo) e o
   * `fireOrchestratorTurn` a CONSOME no mesmo tick sincrono. Quando true, o turno
   * usa `buildTickPrompt` (em vez de `buildSeededPrompt`) e o `driveTurnId` entra
   * em `tickTurnIds` (D-T4). Limpa SEMPRE no fim do disparo (sucesso) e em todo
   * early-return de evaluate (STOP anti-runaway / requiresHuman / greeting-gate),
   * para nao vazar para um turno real subsequente. false fora do disparo de tick.
   */
  pendingTickTurn: boolean;
  /**
   * (C-12) Aviso da FAIXA DE DESIGN ja foi disparado neste drive? A faixa do Open
   * Design (dev-v2) e 100% do humano (escolhe provider/modelo, inicia, aprova o
   * layout). Ao ENTRAR nela (onPhaseChanged ve a fase open-design-studio sob drive)
   * avisamos UMA vez (chat + Telegram condicional) que agora e a parte dele - NAO
   * amarrado a turno do orquestrador (a aprovacao do PRD pode vir por UI/SEMI). Este
   * flag impede repetir o aviso a cada phase-changed da mesma faixa. false ate o
   * primeiro aviso.
   */
  designBandAnnounced: boolean;
}

// ---------------------------------------------------------------------------
// Coordenador.
// ---------------------------------------------------------------------------

export class PipelineDriveCoordinator {
  private readonly states = new Map<string, DriveRuntimeState>();
  private readonly cleanups: Array<() => void> = [];
  private started = false;
  /**
   * (W2.3) Contador GLOBAL monotonico do coordinator para compor o driveTurnId.
   * Vive no coordinator (nao no rt por projeto): sobrevive a stopDrive, que
   * APAGA o rt de `states`. Sem isto, re-engajar o drive (stop -> pipeline_drive
   * de novo) recriaria o rt com um contador por-projeto zerado e RECICLARIA o
   * namespace `projectId:seq`; um turno antigo `proj:N` ainda enfileirado colidiria com um
   * turno novo `proj:N` e liberaria o gate one-in-flight do turno novo
   * indevidamente. Um contador global garante id UNICO em todo o ciclo de vida
   * do processo, qualquer que seja a lifecycle do rt. So cresce.
   */
  private globalTurnSeq = 0;

  // -------------------------------------------------------------------------
  // (Parte B - greeting-gate / BUG-1) Serializa greeting -> reply numa fase
  // conversacional FRESCA: o turno do orquestrador SO dispara depois do
  // `pipeline:stream {type:'done'}` do greeting daquela (projectId, phase).
  // Restaura a serializacao que o LOOP tinha de graca.
  //
  // BUG-1 (race greeting-vs-reply): o engine emite `phase-changed {started,
  // awaitingUser}` SINCRONO (pipeline-engine/index.ts:885) e SO DEPOIS envia o
  // greeting (:901). Como `emitIPC` e sincrono, o onPhaseChanged do coordinator
  // roda INTEIRO (incluindo evaluate -> fireOrchestratorTurn) ANTES de o greeting
  // comecar. O `pipeline_reply` do Claude entao cai na CodexSession cacheada com
  // `threadId` ainda null e estoura `Cannot reply: no active threadId`.
  //
  // Decisoes da spec registradas aqui (B-T6):
  //  - D-1: o ESTADO do gate e este mapa global proprio (`pendingGreetings`); o
  //    VEICULO de liberacao quando o evaluate e bloqueado reusa `pendingFollowup`
  //    (W2.2). Menos codigo novo, zero estado no rt (que e apagado no stopDrive).
  //  - D-2: o done e correlacionavel por (projectId, phase); o onStream carrega
  //    phase DIRETO (payload.phase). Marcamos "este foi o do greeting" por
  //    (projectId, phase) na 1a entrada; nao dependemos de rt.lastTurnPhase (que
  //    exige rt e nem sempre existe no engate tardio, cenario P1-1).
  //  - D-3: o emit do greeting esta no startPipeline generico
  //    (pipeline-engine/index.ts:885) e tambem no advanceToNextPhase
  //    (lifecycle.ts:337), entao o gate (armado no onPhaseChanged, que ouve o
  //    mesmo canal) cobre TODAS as familias e as duas entradas de fase
  //    conversacional. A fase OD (open-design-studio) PULA o greeting no lifecycle
  //    (:371-378); por isso ela e excluida do arm (B5 / B-T5).
  //
  // VIVE na CLASSE (nao no DriveRuntimeState): o rt e APAGADO no stopDrive, mas o
  // arm/disarm do gate NAO depende de drive engajado (sobrevive ao engate tardio,
  // cenario P1-1 onde o `started` e ignorado por falta de rt e o `startDrive`
  // chama `evaluateNow` direto depois).
  //
  // Chave: `"${projectId}:${phase}"`. `timedOut` marca o estouro do timer (sem
  // drive engajado no instante do timeout nao da para escalar - escala no engate
  // tardio via guard central, B-T3).
  // -------------------------------------------------------------------------
  private readonly pendingGreetings = new Map<
    string,
    { armedAt: number; timer: NodeJS.Timeout | null; timedOut: boolean }
  >();
  /**
   * (B4) Chaves `"${projectId}:${phase}"` cujo done do greeting JA foi visto nesta
   * sessao do processo. Pos-done NUNCA rearma o gate (re-entrada na mesma fase
   * dispara normal). Garante a borda B-AC5.
   */
  private readonly greetingDoneSeen = new Set<string>();

  /**
   * (C-13) projectIds cujo turno de CONCLUSAO ja foi enfileirado nesta sessao do
   * processo. O engine pode emitir mais de um phase-changed terminal (ou o evento
   * pode reentrar); este set garante que o turno "resuma a entrega" seja
   * enfileirado UMA unica vez por projeto. VIVE na CLASSE (independe de drive
   * vivo): a conclusao chega depois do stopDrive (C-02), sem rt no states.
   */
  private readonly completionAnnounced = new Set<string>();

  // -------------------------------------------------------------------------
  // (Parte D / D-T4) IDs dos turnos disparados pelo PROPRIO tick.
  //
  // O anti-polling (D3) zera o contador de ociosos a cada EVENTO REAL, mas os
  // sinais do PROPRIO tick (drive-turn-complete / drive-turn-usage do turno de
  // ronda) NAO sao evento real - senao o tick resetaria o proprio contador e
  // NUNCA desligaria. Marcamos aqui o `driveTurnId` de cada turno-de-tick (a
  // identidade ja e gerada em fireOrchestratorTurn, rt.currentDriveTurnId) e
  // IGNORAMOS o reset quando o complete/usage pertence a este set.
  //
  // VIVE na CLASSE (nao no rt): o id e GLOBAL (`projectId:seq`, globalTurnSeq que
  // sobrevive ao stopDrive) e o drive-turn-complete de um tick pode chegar DEPOIS
  // do proximo tick armar - nao podemos amarrar o ciclo de vida do id ao rt. O id
  // e REMOVIDO do set quando o seu drive-turn-complete e processado (cleanup no
  // ponto certo: nem cedo demais - o complete ainda nao chegou -, nem vazando).
  // -------------------------------------------------------------------------
  private readonly tickTurnIds = new Set<string>();

  constructor(private readonly getWindow: () => BrowserWindow | null) {}

  /** (Parte B) Chave do greeting-gate para (projectId, phase). */
  private greetingKey(projectId: string, phase: number): string {
    return `${projectId}:${phase}`;
  }

  /**
   * (Parte B / B-T1 + B-T4) Arma o greeting-gate para (projectId, phase): cria a
   * entrada no mapa e inicia o timer dedicado (GREETING_DONE_TIMEOUT_MS). Chamado
   * no TOPO do onPhaseChanged SEMPRE que chega um `phase-changed {status:'started'}`
   * de fase conversacional (a unica origem deste metodo, coordinator :1102-1110).
   *
   * Semantica do `greetingDoneSeen`: "done visto NESTA ocupacao da fase", NAO "visto
   * no processo inteiro". Um `started` e, por construcao do engine, um evento de
   * (RE)ENTRADA de fase: o engine so emite `started` ao ENTRAR na fase
   * (startPipeline index.ts:889; advanceToNextPhase lifecycle.ts:341/:470). Durante
   * uma mesma ocupacao da fase, re-eventos vem com OUTRO status (running/completed),
   * NUNCA `started` de novo. Logo um `started` novo = a fase foi DEIXADA e esta
   * sendo reocupada FRESCA (avanco-e-volta, ou RESET do pipeline que limpa
   * `codexSessions` em reset.ts:141 e re-roda a fase com uma CodexSession nova de
   * `threadId` null = a precondicao exata do BUG-1). Por isso o `started` LIMPA o
   * done-visto da ocupacao anterior e REARMA: senao o gate ficaria cego na 2a
   * entrada e a race voltaria num reset. B-AC5 (re-entrada pos-done na MESMA
   * ocupacao) continua valido porque B-AC5 re-dispara com `stream done`, nao com um
   * novo `started` - so o `started` rearma.
   *
   * Idempotente DENTRO da ocupacao: se ja existe entrada armada (greeting ainda
   * in-flight, o caso de um 2o `started` antes do done) NAO rearma nem reinicia o
   * timer.
   */
  private armGreetingGate(projectId: string, phase: number): void {
    const key = this.greetingKey(projectId, phase);
    const existing = this.pendingGreetings.get(key);
    // Ja armado e AINDA in-flight nesta ocupacao (caso de um 2o `started` antes do
    // done): idempotente, nao rearma nem reinicia o timer.
    if (existing && !existing.timedOut) return;
    // Entrada `timedOut` residual de uma ocupacao ANTERIOR (o greeting estourou e a
    // entrada foi mantida, nunca removida por timeout): um `started` novo prova
    // reocupacao FRESCA da fase; cancela o timer velho e rearma limpo.
    if (existing?.timer) clearTimeout(existing.timer);
    // (RE)ENTRADA fresca via `started`: o done-visto pertence a uma ocupacao
    // ANTERIOR (avanco-e-volta / reset). Limpa para REARMAR esta ocupacao nova.
    this.greetingDoneSeen.delete(key);

    const entry: { armedAt: number; timer: NodeJS.Timeout | null; timedOut: boolean } = {
      armedAt: Date.now(),
      timer: null,
      timedOut: false,
    };
    // (B3) Timer PROPRIO que ESCALA no estouro; NUNCA dispara turno as cegas.
    entry.timer = setTimeout(() => {
      this.onGreetingTimeout(projectId, phase);
    }, GREETING_DONE_TIMEOUT_MS);
    this.pendingGreetings.set(key, entry);
    logger.info({ projectId, phase }, 'armGreetingGate: greeting-gate armado (aguardando stream done)');
  }

  /**
   * (Parte B / B-T2) Desarma o greeting-gate de (projectId, phase): cancela o
   * timer, remove a entrada do mapa e registra o done como visto (nao rearma). E
   * o caminho disparado pelo stream done do greeting. Idempotente.
   */
  private disarmGreetingGate(projectId: string, phase: number): void {
    const key = this.greetingKey(projectId, phase);
    const entry = this.pendingGreetings.get(key);
    if (entry?.timer) clearTimeout(entry.timer);
    this.pendingGreetings.delete(key);
    // (B4) done visto: pos-done a mesma fase NUNCA rearma (B-AC5).
    this.greetingDoneSeen.add(key);
  }

  /**
   * (Parte B / B-T4) Estouro do timer do greeting-gate: o greeting NUNCA fechou.
   * - COM drive engajado (liveStateOf != null): escala ao humano (pushAssistantMessage
   *   + drive awaiting-human) com mensagem acionavel e marca a entrada timedOut.
   * - SEM drive engajado (pipe iniciado manual, rev7 P2): escalate exige rt; entao
   *   apenas marca timedOut e MANTEM a entrada no mapa (NUNCA remove por timeout;
   *   remover deixaria o engate tardio disparar = race). Quando um evaluate futuro
   *   rodar com drive ativo e vir timedOut sem done, escala na hora (guard central,
   *   B-T3).
   * NUNCA dispara turno: a UNICA prova de greeting fechado e o stream done.
   */
  private onGreetingTimeout(projectId: string, phase: number): void {
    const key = this.greetingKey(projectId, phase);
    const entry = this.pendingGreetings.get(key);
    if (!entry) return; // ja desarmado pelo done (corrida benigna).
    entry.timedOut = true;
    entry.timer = null;
    const rt = this.liveStateOf(projectId);
    if (rt) {
      this.escalate(
        projectId,
        rt,
        `A fase ${phase} nao respondeu ao iniciar (o greeting nao fechou no tempo esperado). ` +
          `O drive pausou aguardando voce. Quer que eu tente de novo (responda "retomar") ou prefere assumir?`,
        { reason: 'greeting-timeout' },
      );
    } else {
      // Sem rt: nao da para escalar agora; marca e mantem. O engate tardio escala
      // via guard central quando o drive engajar (B-T3).
      logger.info(
        { projectId, phase },
        'onGreetingTimeout: greeting nao fechou e sem drive engajado; marcado timedOut (escala no engate tardio)',
      );
    }
  }

  /**
   * (Parte B / B-T1) Limpa o greeting-gate de um projeto inteiro (todas as fases):
   * cancela timers pendentes e remove entradas. Chamado em terminal/stop do drive
   * para nao vazar timers. NAO mexe em greetingDoneSeen (historico do processo).
   */
  private clearGreetingGatesForProject(projectId: string): void {
    const prefix = `${projectId}:`;
    for (const [key, entry] of this.pendingGreetings) {
      if (!key.startsWith(prefix)) continue;
      if (entry.timer) clearTimeout(entry.timer);
      this.pendingGreetings.delete(key);
    }
  }

  /**
   * (Parte D / D-T4) Remove os ids de tick-turn de um projeto do set global. Os
   * ids tem prefixo `"${projectId}:"` (globalTurnSeq). Chamado em stopDrive: o
   * drive encerrou e nenhum complete pendente desses ids vai mais resetar nada
   * (liveStateOf null), entao podem sair do set sem efeito colateral.
   */
  private clearTickTurnIdsForProject(projectId: string): void {
    const prefix = `${projectId}:`;
    for (const id of this.tickTurnIds) {
      if (id.startsWith(prefix)) this.tickTurnIds.delete(id);
    }
  }

  /**
   * Assina o bus (4.0). Idempotente. Chamado uma vez no boot (index.ts) DEPOIS
   * de registrar o engine-ref.
   */
  start(): void {
    if (this.started) return;
    this.started = true;

    // -----------------------------------------------------------------------
    // (W2.1) TABELA DE TRANSICOES transicao -> evento -> turno. Regra de ouro: se
    // existe estado que o motorista so descobriria por POLLING, ou falta um
    // evento, ou - caso Open Design - o estado e por contrato responsabilidade do
    // HUMANO. Toda mudanca relevante ao motorista gera (ou descarta por contrato)
    // um turno; nenhuma exige vigilia.
    //
    //  transicao do pipeline                | evento do bus            | turno de drive
    //  -------------------------------------|--------------------------|------------------------------------------
    //  inicio de fase conversacional        | phase-changed (started,  | SIM (onPhaseChanged -> evaluate): semeia
    //  (ex: dev-v2 fase 8 Database)         |   awaitingUser ou conv)  |   o turno com a fase FRESCA do DB
    //  agente da fase abriu pergunta        | phase-changed            | SIM: pendingQuestion entra no prompt;
    //  (pendingQuestion / awaiting-user)    |   (awaitingUser:true)    |   reply correlaciona via awaitNextPause
    //  fim do turno conversacional do agente| stream {type:'done'}     | SIM (onStream -> evaluate) so em fase
    //  (mesma fase, nova pergunta)          |                          |   conversacional; libera nada do gate
    //  inicio de fase auto/loop             | phase-changed (started/  | NAO: fire+notify passivo; o aviso de
    //  (ex: PRD Completo, Coder)            |   loop-ready, !awaiting)  |   conclusao vira no proximo evento
    //  sprint loop concluida                | sprint-complete          | NAO (so notifica no chat) + soma budget
    //  inicio/re-evento da fase OD          | phase-changed/stream fase | NAO (C-03): FAIXA SILENCIOSA. A fase do
    //   (open-design-studio, dev-v2 fase 5) |   OD (qualquer status)    |   design e 100% do DONO na UI; o motorista
    //                                       |                          |   nao da GO, nao configura, nao interage.
    //                                       |                          |   onPhaseChanged early-return; acorda so
    //                                       |                          |   pos-lock (fase 8). NAO e handoffTemporary.
    //  fase requiresHuman cedida ao humano  | (handoffTemporary)       | NAO: cede o volante; auto-resume no
    //   (mecanismo geral; OD NAO usa)       |                          |   phase-changed posterior (avancou)
    //  humano concluiu fase requiresHuman   | phase-changed (phase >   | SIM (maybeAutoResumeFromTemporaryHandoff
    //                                       |   cedida, nao-terminal)  |   -> resumeDrive -> evaluateNow)
    //  humano respondeu DIRETO na fase      | human-message            | SIM se awaiting-human (resume); senao
    //                                       |                          |   vira pendingHumanInterject p/ proximo turno
    //  awaiting-dev-confirmation (gate de   | phase-changed            | SIM: o prompt instrui approve/reply; o
    //   aprovacao de codigo do harness)     |   (awaitingUser:true)    |   F3/F4 cacheia o gate pro approve
    //  erro/stall de fase                   | error (failed/stalled)   | NAO dispara turno: escala ao humano +
    //                                       |                          |   pausa o drive (onError -> escalate)
    //  drive parado (stop) / retomado       | (sem evento de bus;      | retomada = evaluateNow no resumeDrive;
    //                                       |   tool stop/resume)      |   parado = liveStateOf retorna null
    //  LOCK HUMANO do Design Lock (OD)      | phase-changed da PROXIMA | SIM (na primeira fase ACIONAVEL pos-lock,
    //   trava a fase 5 -> engine encadeia   |   fase acionavel pos-lock|   resolvida dinamicamente; W4.3): o lock
    //   6/7 auto sem turno                  |                          |   humano E o webhook do proximo ponto
    //  ^ EFEITO COLATERAL do lock:          | phase-changed            | DESCARTADO POR CONTRATO (nao por timing):
    //   o lock TAMBEM emite phase-changed   |   {phase: ODS,           |   cai no evaluate, semeia turno DEFASADO
    //   {phase: fase do open-design-studio, |    status:'completed'}   |   da fase do ODS; o guard F7 (drivePhase <
    //    status:'completed'}                |                          |   fase real do DB) o DESCARTA no dequeue.
    //                                       |                          |   O descarte tambem emite turn-complete
    //                                       |                          |   (ignorado: id != turno corrente). O teste
    //                                       |                          |   garante o DESCARTE, nao depende de timing.
    //  qualquer turno de drive ENCERROU     | drive-turn-complete      | LIBERA o gate one-in-flight (W2.3): so se
    //   (sucesso/erro/abort/descarte F7,    |   (runtime-agnostico)    |   driveTurnId == turno corrente; ai dispara
    //    todo runtime)                      |                          |   o follow-up coalescido se houver (W2.2)
    // -----------------------------------------------------------------------
    //
    // =======================================================================
    // (SPRINT-C / Parte C / BUG-3) TABELA {evento -> estado -> semeia? por que}
    // por FAMILIA (dev, feature, security, architecture-review, development-v2) e
    // TIPO de fase (auto, conversation, loop).
    //
    // INDICE 1:1 dos testes C-AC1 (drive-coordinator-filtering.test.ts): CADA
    // linha abaixo tem um `it` correspondente nomeado
    // "C-AC1 <familia>/<tipo>: <evento> -> <semeia|nao semeia>". Tabela e teste
    // andam JUNTOS: mudou a linha, muda o teste.
    //
    // PRINCIPIO (BUG-3): TODO evento passa pelo funil unico emitIPC
    // (pipeline-shared/ipc-emitter.ts) -> pipelineEventBus. "Webhook nao emitido"
    // e ilusao; o que decide e a FILTRAGEM aqui. A regra: TODO estado que deixa a
    // fase ESPERANDO O MOTORISTA (pergunta; reabertura apos trabalho interno;
    // conclusao aguardando approve) gera turno; estados que NAO esperam o
    // motorista (auto/loop em progresso, sprint-complete, fase OD) NAO geram.
    // Toda semeadura passa por evaluate() (one-in-flight + greeting-gate +
    // anti-runaway protegem); NUNCA um caminho paralelo.
    //
    // ESTADOS USADOS sao os REAIS do contrato (pipeline-event-bus.ts +
    // emits do engine, SO LEITURA): phase-changed{status, awaitingUser} com
    // status em {started, loop-ready, running, paused, completed, failed,
    // aborted, pipeline-completed, awaiting-input, awaiting-dev-confirmation,
    // awaiting-spec-review} e stream{type in text|tool_call|done|thinking|error}.
    //
    //  familia/tipo                | evento (estado real)                 | semeia? por que
    //  ----------------------------|--------------------------------------|--------------------------------------------
    //  dev/conversation            | phase-changed started, awaitingUser  | SIM: entrada de fase conversacional. Passa
    //   (ex: Discovery fase 1)     |   true (greeting fresco)             |   pelo greeting-gate de B (so apos o done).
    //  dev/conversation            | phase-changed started, awaitingUser  | SIM: isConversationPhase basta (linha :1219
    //   (Discovery, sem awaiting)  |   ausente/false                      |   "|| isConversationPhase"); greeting-gate de B.
    //  feature/conversation        | phase-changed started, awaitingUser  | SIM: idem dev (feat-discovery fase 1). A
    //   (Feature Discovery fase 1) |   true                               |   familia nao muda a regra (emit generico).
    //  security/conversation       | phase-changed started, awaitingUser  | SIM: Skeptic Security fase 4 conversacional.
    //   (Skeptic Security fase 4)  |   true                               |
    //  architecture-review/conv    | phase-changed started, awaitingUser  | SIM: Triagem de Alvos fase 2 conversacional.
    //   (Triagem fase 2)           |   true                               |
    //  development-v2/conversation | phase-changed started, awaitingUser  | SIM: Database fase 8 conversacional (Codex).
    //   (Database fase 8)          |   true                               |   greeting-gate de B serializa o 1o turno.
    //  qualquer/conversation       | phase-changed awaitingUser:true em   | SIM: pergunta REABERTA pela fase (mesma fase
    //   (pergunta reaberta)        |   fase JA corrente (sem started)      |   corrente, novo gate). evaluate semeia.
    //  qualquer/conversation       | stream {type:'done'} de fase conv    | SIM (onStream :1285): nova pergunta no mesmo
    //   (done = nova pergunta)     |   (mesmo turno)                      |   turno. So fase conversacional (auto/loop nao).
    //  dev/auto                    | phase-changed started, !awaitingUser | NAO: fire+notify (:1213 early-return). PRD
    //   (PRD Generator fase 2)     |                                      |   Generator roda sozinho; aviso vem depois.
    //  security/auto               | phase-changed started, !awaitingUser | NAO: Repo Profiler fase 1 auto; fire+notify.
    //   (Repo Profiler fase 1)     |                                      |
    //  dev/loop                    | phase-changed loop-ready,            | NAO: o Coder e fire+notify; o aviso de fim
    //   (Coder fase 13)            |   !awaitingUser                      |   vem por sprint-complete, nao por turno.
    //  qualquer/loop               | transicao PARA fase loop             | NAO: "Iniciar desenvolvimento" do dono. E o
    //   ("Iniciar desenvolvimento")|   (PhaseDefinition.type==='loop')    |   gatilho do desligamento do tick (SPRINT-D);
    //                              |                                      |   o loop nao precisa do motorista turno a turno.
    //  qualquer/conversation       | phase-changed awaiting-dev-confirma- | SIM (:1219, awaitingUser:true): fase concluiu
    //   (gate de approve do harness)|  tion (Sprint Validator -> Coder)   |   apos trabalho interno; o motorista decide
    //                              |                                      |   approve/reply (gate aberto).
    //  development-v2/conversation | phase-changed awaiting-spec-review   | SIM (:1219, awaitingUser:true): Spec gerada no
    //   (Spec gate fase 12)        |   (awaitingUser:true)                |   loop auto; aguarda revisao do motorista.
    //  qualquer/conversation       | DB mostra fase avancou/gate aberto   | SIM via reconciliacao DB-first (C-T2): evento
    //   (conclusao apos trabalho   |   SEM o evento de gate (live diverge |   live nao semearia (auto/!awaiting/fase
    //    interno; DB diverge)      |   do DB fresco)                      |   defasada), mas o DB mostra estado acionavel.
    //  qualquer/*                  | sprint-complete                      | NAO (onSprintComplete): notifica no chat +
    //   (sprint do loop concluida) |                                      |   soma budget; nao e ponto de decisao.
    //  qualquer/*                  | error (failed/stall)                 | NAO dispara turno: escala ao humano + pausa
    //   (erro/stall de fase)       |                                      |   o drive (onError -> escalate).
    //  development-v2/conversation | phase-changed/stream fase OD          | NAO (C-03): FAIXA SILENCIOSA. A fase do
    //   (fase OD, fase 5)          |   (open-design-studio, qq status)    |   design e 100% do dono na UI; o motorista
    //                              |                                      |   nao da GO, nao configura, nao interage.
    //                              |                                      |   onPhaseChanged/reconcileWithDb/onTick
    //                              |                                      |   early-return; acorda so pos-lock (fase 8).
    // =======================================================================
    //
    // CONCLUSAO DA AUDITORIA (C-T1): a filtragem ATUAL ja semeia TODO estado
    // actionable alcancavel pelo caminho live (awaitingUser || isConversationPhase,
    // :1219) e descarta corretamente auto/loop/sprint-complete/fase OD. O UNICO
    // estado actionable que o caminho live podia PERDER e a DIVERGENCIA live-vs-DB
    // (evento defasado / sem awaitingUser enquanto o DB ja abriu o gate); coberto
    // pela reconciliacao DB-first (C-T2, reconcileWithDb), que semeia via evaluate
    // (herda greeting-gate, OD carve-out, one-in-flight e anti-runaway).
    // -----------------------------------------------------------------------

    // (S7-b) Payloads chegam TIPADOS do bus — sem `as Foo`.
    this.cleanups.push(
      pipelineEventBus.on('pipeline:phase-changed', (p) => this.onPhaseChanged(p)),
    );
    // (C-13) Listener SEPARADO/global de CONCLUSAO do pipeline. Independente de
    // drive ativo no projeto (o stopDrive de "iniciar desenvolvimento" do C-02 ja
    // encerrou o rt vivo quando o loop comeca; a conclusao chega DEPOIS, com o
    // live state apagado). Reage SO ao evento de conclusao empurrado pelo engine
    // (completePipeline -> phase-changed{phase:null, status:'pipeline-completed'|
    // 'completed'}); ZERO polling. Usa a sessionId PERSISTIDA (config.drive) para
    // enfileirar UM turno do orquestrador que RESUMA a entrega.
    this.cleanups.push(
      pipelineEventBus.on('pipeline:phase-changed', (p) =>
        this.onPipelineCompleted(p),
      ),
    );
    this.cleanups.push(
      pipelineEventBus.on('pipeline:stream', (p) => this.onStream(p)),
    );
    this.cleanups.push(
      pipelineEventBus.on('pipeline:sprint-complete', (p) => this.onSprintComplete(p)),
    );
    this.cleanups.push(
      pipelineEventBus.on('pipeline:error', (p) => this.onError(p)),
    );
    // Human-interject: humano falou DIRETO na conversa da fase dirigida.
    this.cleanups.push(
      pipelineEventBus.on('pipeline:human-message', (p) => this.onHumanMessage(p)),
    );

    // (FX2-b) Assina o sink de tokens dos turnos CONVERSACIONAIS de drive. O
    // orquestrador publica o delta por turno (origin:'system-event'); aqui
    // roteamos pelo sessionId do drive ativo e somamos em tokensSpent, fechando o
    // buraco do budget (que so contava fases loop). Best-effort, fora do hot path.
    this.cleanups.push(
      onDriveTurnUsage((usage) => this.onDriveTurnUsage(usage)),
    );

    // (W2.3) Assina o sinal universal de fim de turno de drive. Diferente do
    // usage (tokens, so Claude SDK), este chega para TODO turno origin:'system-event'
    // no chokepoint do processQueue (runtime-agnostico, inclusive descarte F7).
    this.cleanups.push(
      onDriveTurnComplete((complete) => this.onDriveTurnComplete(complete)),
    );

    logger.info('PipelineDriveCoordinator started (bus subscribed)');
  }

  /** Desfaz as assinaturas do bus. FOR TESTING / shutdown. */
  stop(): void {
    for (const off of this.cleanups) {
      try {
        off();
      } catch {
        // cleanup nao pode quebrar o shutdown
      }
    }
    this.cleanups.length = 0;
    // (Parte D) Cancela todos os ticks de reconciliacao no shutdown (timers nao
    // vazam) ANTES de limpar o mapa de states.
    for (const rt of this.states.values()) {
      if (rt.tickTimer) clearTimeout(rt.tickTimer);
    }
    this.states.clear();
    // (Parte B) Cancela todos os timers de greeting-gate no shutdown.
    for (const entry of this.pendingGreetings.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.pendingGreetings.clear();
    this.greetingDoneSeen.clear();
    this.tickTurnIds.clear();
    this.completionAnnounced.clear();
    this.started = false;
  }

  // -------------------------------------------------------------------------
  // (b) startDrive — inicia o drive de um projeto.
  // -------------------------------------------------------------------------

  /**
   * Inicia o drive de `projectId` na sessao de chat `sessionId`, no modo dado.
   * Adquire o lock GLOBAL (1 drive por vez); se outro projeto ja dirige, retorna
   * erro sem tocar nada.
   */
  startDrive(
    projectId: string,
    sessionId: string,
    mode: 'semi' | 'full',
  ): { ok: true; drive: DriveState } | { ok: false; error: string } {
    const project = getHarnessProject(projectId);
    if (!project) {
      return { ok: false, error: `pipeline "${projectId}" nao encontrado` };
    }

    // Idempotencia: se o orquestrador JA dirige este projeto, no-op - NAO recriar o
    // runtime (zeraria os contadores anti-runaway turnsThisDrive/tokensSpent e
    // enfraqueceria o teto global). Re-chamar pipeline_drive num pipe ativo nao reseta.
    const existingRt = this.states.get(projectId);
    if (
      existingRt &&
      existingRt.drive.driver === 'orchestrator' &&
      existingRt.drive.status === 'driving'
    ) {
      return { ok: true, drive: existingRt.drive };
    }

    const lock = acquireDriveLock(projectId);
    if (!lock.ok) {
      return {
        ok: false,
        error: `ja existe um drive ativo no projeto "${lock.activeProjectId}". Pare-o (ou Assumir) antes de iniciar outro.`,
      };
    }

    const requiresHumanPhases = resolveRequiresHumanPhases(project.pipelineType);
    const drive = setDriveState(projectId, {
      driver: 'orchestrator',
      status: 'driving',
      handoff: 'none',
      mode,
      sessionId,
      requiresHumanPhases,
      // B3.1: inicio do drive (relogio do BackgroundPipeIndicator). Setado
      // ATOMICAMENTE neste setDriveState; renderer e read-only sobre o campo.
      startedAt: new Date().toISOString(),
    });

    this.states.set(projectId, {
      drive,
      lastTurnPhase: null,
      turnsThisPhase: 0,
      turnsThisDrive: 0,
      tokensSpent: 0,
      reacting: false,
      activityPhaseStart: new Map(),
      handoffTemporaryPhase: null,
      pendingHumanInterject: null,
      turnInFlightSince: null,
      // (W2.3) A IDENTIDADE do turno (driveTurnId) vem do contador GLOBAL do
      // coordinator (globalTurnSeq), que sobrevive a stopDrive e nunca recicla o id.
      currentDriveTurnId: null,
      pendingFollowup: null,
      // (Parte D) Tick de reconciliacao: armado logo abaixo (arquivado no rt).
      tickTimer: null,
      tickIdleCount: 0,
      tickLastSnapshot: null,
      // (Parte D / D-T1) Nenhum disparo de tick em curso ao engajar.
      pendingTickTurn: false,
      // (C-12) Aviso da faixa de design ainda nao disparado neste drive.
      designBandAnnounced: false,
    });

    logger.info({ projectId, sessionId, mode }, 'startDrive: orchestrator now driving');
    this.notifyDriveChanged(projectId, drive);

    // (Parte D / D1) Arma o tick de reconciliacao de 5 min deste projeto. A rede
    // final que cobre webhook perdido; desliga no "Iniciar desenvolvimento" (D2),
    // em 3 ticks ociosos (D3) e no stop/terminal.
    this.armTick(projectId);

    // Dispara o 1o turno imediatamente: o pipeline ja esta numa fase (criado/
    // iniciado pelo pipeline_create) e tipicamente aguardando input.
    this.evaluateNow(projectId);

    return { ok: true, drive };
  }

  /** DriveState corrente (RAM espelho) de um projeto, ou null. */
  getDrive(projectId: string): DriveState | null {
    const rt = this.states.get(projectId);
    return rt ? rt.drive : getDriveState(projectId);
  }

  // -------------------------------------------------------------------------
  // (e) assumirDrive — handoff PERMANENTE pro humano.
  // -------------------------------------------------------------------------

  /**
   * O humano "Assume" o volante: driver vira 'human', status 'stopped'
   * (permanente), libera o lock global. O drive encerra; o badge some na UI.
   */
  assumirDrive(projectId: string): { ok: true; drive: DriveState } | { ok: false; error: string } {
    const existing = this.getDrive(projectId);
    if (!existing) {
      return { ok: false, error: `nenhum drive em "${projectId}"` };
    }
    const drive = setDriveState(projectId, {
      driver: 'human',
      status: 'stopped',
      handoff: 'permanent',
    });
    // (Parte D) Cancela o tick do projeto antes de apagar o rt (timer nao vaza).
    const rtAssume = this.states.get(projectId);
    if (rtAssume?.tickTimer) clearTimeout(rtAssume.tickTimer);
    this.states.delete(projectId);
    if (activeDriveProjectId() === projectId) {
      releaseDriveLock();
    }
    logger.info({ projectId }, 'assumirDrive: human took over (drive ended)');
    this.notifyDriveChanged(projectId, drive);
    return { ok: true, drive };
  }

  /**
   * (g) STOP — para o drive (anti-runaway / botao STOP). Mantem o driver como
   * orquestrador mas em status 'stopped'; libera o lock. Diferente do Assumir
   * (que cede o volante ao humano permanentemente).
   */
  stopDrive(projectId: string, reason?: string): void {
    const rt = this.states.get(projectId);
    if (!rt && !getDriveState(projectId)) return;
    // (Parte D) Cancela o tick de reconciliacao do projeto antes de apagar o rt
    // (timer nao vaza). O drive parou; nenhuma ronda mais.
    if (rt?.tickTimer) clearTimeout(rt.tickTimer);
    // (Parte D / D-T4) Limpa ids de tick-turn pendentes do projeto (nao vazam apos
    // o drive encerrar). Os completes correspondentes (se chegarem tarde) viram
    // no-op pelo liveStateOf null.
    this.clearTickTurnIdsForProject(projectId);
    const drive = setDriveState(projectId, { status: 'stopped' });
    this.states.delete(projectId);
    // (Parte B) Cancela greeting-gates pendentes do projeto (timers nao vazam).
    this.clearGreetingGatesForProject(projectId);
    if (activeDriveProjectId() === projectId) {
      releaseDriveLock();
    }
    logger.info({ projectId, reason }, 'stopDrive: drive stopped');
    this.notifyDriveChanged(projectId, drive);
  }

  /**
   * Retoma um drive que estava em awaiting-human (recovery do boot, ou apos o
   * humano responder no chat / aprovar na UI numa fase requiresHuman). Re-arma o
   * lock global e re-avalia o estado atual do pipe.
   */
  resumeDrive(
    projectId: string,
    opts?: { humanInterject?: string; fromHuman?: boolean },
  ): { ok: true; drive: DriveState } | { ok: false; error: string } {
    const persisted = getDriveState(projectId);
    if (!persisted) {
      return { ok: false, error: `nenhum drive em "${projectId}"` };
    }
    if (persisted.driver !== 'orchestrator') {
      return { ok: false, error: 'o humano assumiu este projeto; nao ha drive de orquestrador para retomar' };
    }
    const project = getHarnessProject(projectId);
    if (!project) {
      return { ok: false, error: `pipeline "${projectId}" nao encontrado` };
    }

    const lock = acquireDriveLock(projectId);
    if (!lock.ok) {
      return {
        ok: false,
        error: `ja existe um drive ativo no projeto "${lock.activeProjectId}".`,
      };
    }

    const drive = setDriveState(projectId, {
      status: 'driving',
      handoff: 'none',
      // B3.1: resume re-ancora o relogio do indicador (mesmo set atomico).
      startedAt: new Date().toISOString(),
    });
    const prev = this.states.get(projectId);
    // (Parte D) Cancela o tick antigo do prev ANTES de trocar o rt (o armTick logo
    // abaixo re-arma fresco no rt novo; o timer do prev ficaria orfao sem isto).
    if (prev?.tickTimer) clearTimeout(prev.tickTimer);
    this.states.set(projectId, {
      drive,
      lastTurnPhase: prev?.lastTurnPhase ?? null,
      // Retomar zera o contador de turnos da fase (o humano interveio).
      turnsThisPhase: 0,
      // RESUME HUMANO (Retomar/resposta direta) zera TAMBEM os tetos globais:
      // o anti-runaway protege contra loop NAO-assistido; um humano clicando
      // Retomar E atencao presente. Sem isso, apos varios ciclos parar/retomar o
      // evaluate pos-resume batia no teto e re-parava o drive em milissegundos
      // ("Retomar -> reply ainda bloqueado", smoke do dono). Auto-resume
      // (requiresHuman) NAO reseta (continua nao-assistido).
      turnsThisDrive: opts?.fromHuman ? 0 : (prev?.turnsThisDrive ?? 0),
      tokensSpent: opts?.fromHuman ? 0 : (prev?.tokensSpent ?? 0),
      reacting: false,
      activityPhaseStart: prev?.activityPhaseStart ?? new Map(),
      // Cessao temporaria resolvida: o humano concluiu a fase requiresHuman.
      handoffTemporaryPhase: null,
      // Human-interject que motivou este resume (resposta direta na fase) — o
      // evaluateNow abaixo dispara o turno que o consome.
      pendingHumanInterject: opts?.humanInterject ?? prev?.pendingHumanInterject ?? null,
      turnInFlightSince: null,
      // Turno em voo zerado no resume; a IDENTIDADE (driveTurnId) vem do
      // globalTurnSeq do coordinator, MONOTONICO em todo o ciclo de vida do
      // processo (nunca reinicia), garantindo driveTurnId unico mesmo apos varios
      // parar/retomar.
      currentDriveTurnId: null,
      // Resume comeca sem follow-up coalescido pendente (o evaluateNow abaixo ja
      // reavalia o estado atual; um follow-up herdado seria redundante).
      pendingFollowup: null,
      // (Parte D) Tick re-armado FRESCO logo abaixo: o resume e re-engajamento
      // (humano ou auto-resume); a contagem de ociosidade da ocupacao anterior
      // nao vale mais. armTick zera o snapshot e o contador.
      tickTimer: null,
      tickIdleCount: 0,
      tickLastSnapshot: null,
      // (Parte D / D-T1) Nenhum disparo de tick em curso ao re-engajar.
      pendingTickTurn: false,
      // (C-12) Preserva o aviso de faixa de design ja dado: retomar o drive nao
      // deve re-anunciar a parte do design se ela ja foi anunciada antes.
      designBandAnnounced: prev?.designBandAnnounced ?? false,
    });
    logger.info({ projectId }, 'resumeDrive: orchestrator drive resumed');
    this.notifyDriveChanged(projectId, drive);
    // (Parte D / D1) Re-arma o tick: um resume pode vir de um drive que tinha a
    // rede final desligada (3 ticks ociosos) - re-engajar re-arma a rede. armTick
    // cancela qualquer timer antigo do prev antes de re-armar (idempotente).
    this.armTick(projectId);
    this.evaluateNow(projectId);
    return { ok: true, drive };
  }

  /**
   * (C-02) ESCALADA EXPLICITA pelo orquestrador (tool pipeline_escalate). O
   * motorista cede ao humano por DECISAO propria: control gate em semi OU
   * divergencia num control gate em full. Diferente do escalate() interno (gatilho
   * por timeout/budget/erro/anti-runaway), este e disparado pelo modelo via core.
   *
   * Reusa o MESMO mecanismo determinista do escalate(): posta a mensagem no chat
   * (K1) e seta o drive para awaiting-human (pausa) - so assim o C-07 (retomada
   * multi-canal de awaiting-human) tem o que retomar. So vale com um rt VIVO
   * dirigindo (states); sem drive ativo (stopped/assumido/inexistente) retorna erro
   * claro - nao ha o que pausar.
   */
  escalateFromOrchestrator(
    projectId: string,
    message: string,
  ): { ok: true; drive: DriveState } | { ok: false; error: string } {
    const rt = this.states.get(projectId);
    if (!rt) {
      return {
        ok: false,
        error: `nenhum drive ativo dirigindo "${projectId}" para escalar (ja parado, assumido ou inexistente).`,
      };
    }
    if (rt.drive.driver !== 'orchestrator') {
      return { ok: false, error: 'o humano assumiu este projeto; nao ha drive de orquestrador para escalar.' };
    }
    this.escalate(projectId, rt, message, { reason: 'orchestrator-escalate' });
    return { ok: true, drive: rt.drive };
  }

  /**
   * (C-07) RETOMADA pelo CHAT PRINCIPAL. Chamado pelo handler chat:send ANTES do
   * submitMessage: se a sessao ativa tem um drive de orquestrador em awaiting-human,
   * a mensagem do humano e o sinal de retomada (multi-canal: chat OU clique). Varre
   * os drives PERSISTIDOS (config.drive, sobrevive restart) procurando
   * driver==='orchestrator' && status==='awaiting-human' && sessionId===sessao ativa.
   *
   * Achou: roteia pelo MESMO caminho do human-interject (resumeDrive com
   * humanInterject + fromHuman) - vira pendingHumanInterject + retoma o drive, em vez
   * de uma query de chat solta (evita resposta dupla; o caller suprime o submitMessage
   * e persiste a bolha do humano). Retorna true.
   *
   * NUNCA reengaja drive stopped/assumido/encerrado (so awaiting-human): drives
   * 'stopped'/'driving'/driver!=orchestrator nao casam o filtro -> retorna false e o
   * chat normal segue. Idempotente e barato (varredura em RAM via getDriveState; o
   * numero de pipelines e pequeno).
   */
  tryInterceptChatForDrive(sessionId: string, content: string): boolean {
    if (!sessionId) return false;
    for (const project of listHarnessProjects()) {
      const persisted = getDriveState(project.id);
      if (
        persisted &&
        persisted.driver === 'orchestrator' &&
        persisted.status === 'awaiting-human' &&
        persisted.sessionId === sessionId
      ) {
        const text = content.slice(0, 2000);
        const resumed = this.resumeDrive(project.id, { humanInterject: text, fromHuman: true });
        if (!resumed.ok) {
          logger.warn(
            { projectId: project.id, error: resumed.error },
            'tryInterceptChatForDrive: resumeDrive falhou',
          );
          // Resume falhou (ex: lock tomado): NAO suprime o chat normal - deixa a
          // mensagem seguir o fluxo padrao em vez de sumir.
          return false;
        }
        logger.info(
          { projectId: project.id, sessionId },
          'tryInterceptChatForDrive: drive retomado pela mensagem no chat principal',
        );
        return true;
      }
    }
    return false;
  }

  /**
   * (d) Troca a autonomia (semi/full) de um drive existente. O humano pode
   * ver/ajustar o modo mesmo que o orquestrador tenha iniciado o drive via tools
   * (SPEC 4.6 / AC-5). Mudanca PURA de modo: nao mexe em driver/status/handoff.
   */
  setMode(
    projectId: string,
    mode: 'semi' | 'full',
  ): { ok: true; drive: DriveState } | { ok: false; error: string } {
    const existing = this.getDrive(projectId);
    if (!existing) {
      return { ok: false, error: `nenhum drive em "${projectId}"` };
    }
    const drive = setDriveState(projectId, { mode });
    const rt = this.states.get(projectId);
    if (rt) rt.drive = drive;
    logger.info({ projectId, mode }, 'setMode: drive autonomy updated');
    this.notifyDriveChanged(projectId, drive);
    return { ok: true, drive };
  }

  // -------------------------------------------------------------------------
  // (f) Boot/recovery (SPEC 4.5 / AC-20). Espelha recoverInterruptedPipelines:
  // no boot, drives que estavam 'driving' viram 'awaiting-human' (NAO retomam
  // sozinhos) + posta no chat pedindo retomada.
  // -------------------------------------------------------------------------

  recoverInterruptedDrives(): void {
    let recovered = 0;
    for (const project of listHarnessProjects()) {
      const drive = project.config?.drive;
      if (!drive || drive.driver !== 'orchestrator' || drive.status !== 'driving') {
        continue;
      }
      try {
        const recoveredDrive = setDriveState(project.id, { status: 'awaiting-human' });
        recovered++;
        this.notifyDriveChanged(project.id, recoveredDrive);
        if (drive.sessionId) {
          pushAssistantMessage(
            drive.sessionId,
            `O drive do projeto "${project.name}" foi interrompido pelo restart do app. ` +
              `Quer que eu retome a conducao ou prefere parar? (responda "retomar" ou "parar")`,
            { getWindow: this.getWindow },
          );
        }
        logger.info(
          { projectId: project.id, sessionId: drive.sessionId },
          'recoverInterruptedDrives: drive marcado awaiting-human (nao retoma sozinho)',
        );
      } catch (err) {
        logger.error(
          { projectId: project.id, error: (err as Error).message },
          'recoverInterruptedDrives: falha ao recuperar drive',
        );
      }
    }
    if (recovered > 0) {
      logger.info({ recovered }, 'recoverInterruptedDrives: concluido');
    }
  }

  // -------------------------------------------------------------------------
  // (c) MAQUINA DE ESTADOS — reage aos eventos do bus.
  // -------------------------------------------------------------------------

  private liveStateOf(projectId: string): DriveRuntimeState | null {
    const rt = this.states.get(projectId);
    if (!rt) return null;
    // So reage se o orquestrador esta de fato DIRIGINDO agora.
    if (rt.drive.driver !== 'orchestrator' || rt.drive.status !== 'driving') {
      return null;
    }
    return rt;
  }

  /**
   * (FX2-a / AC-7) Detecta a CONCLUSAO de uma fase requiresHuman cedida ao humano
   * (handoffTemporary) e RETOMA o drive AUTOMATICAMENTE. A mensagem de cessao
   * promete "retomo automaticamente" - este e o codigo que cumpre a promessa,
   * sem depender do botao manual.
   *
   * Pre-condicao: existe um runtime state ESPELHADO com handoff:'temporary',
   * status:'awaiting-human', driver:'orchestrator' e `handoffTemporaryPhase` setado.
   * Gatilho: o pipeline AVANCOU para alem da fase requiresHuman, sinalizado por
   *   - phase numerica MAIOR que a fase cedida (qualquer status nao-terminal); ou
   *   - inicio (`started`/`loop-ready`) de uma fase posterior.
   * O `phase:null` (terminal) NAO retoma aqui: o handleTerminal do fluxo normal
   * trata o encerramento (a fase requiresHuman do v1 nao e a ultima do pipeline).
   *
   * Retorna true se disparou o resume (o caller deve parar de processar o evento).
   */
  private maybeAutoResumeFromTemporaryHandoff(payload: PhaseChangedPayload): boolean {
    const projectId = payload.projectId;
    const rt = this.states.get(projectId);
    if (!rt) return false;
    const drive = rt.drive;
    if (
      drive.driver !== 'orchestrator' ||
      drive.status !== 'awaiting-human' ||
      drive.handoff !== 'temporary' ||
      rt.handoffTemporaryPhase === null
    ) {
      return false;
    }

    const cededPhase = rt.handoffTemporaryPhase;
    const phase = typeof payload.phase === 'number' ? payload.phase : null;
    const status = payload.status ?? '';

    // Avancou? Fase numerica posterior a cedida = progresso. (Inicio de fase
    // posterior tambem chega como phase>cededPhase, cobrindo started/loop-ready.)
    // NAO retomar em status de FALHA/PAUSA (failPhase emite phase NUMERICA com
    // status='failed'): deixar cair em onError/handleTerminal pra escalar ao humano.
    const isProgress = !['failed', 'paused', 'aborted', 'interrupted'].includes(status);
    const advanced = phase !== null && phase > cededPhase && isProgress;
    if (!advanced) return false;

    logger.info(
      { projectId, cededPhase, newPhase: phase, status },
      'maybeAutoResumeFromTemporaryHandoff: fase requiresHuman concluida pelo humano; auto-retomando o drive',
    );

    if (drive.sessionId) {
      pushAssistantMessage(
        drive.sessionId,
        `Voce concluiu a fase ${cededPhase}. Retomei a conducao do pipeline automaticamente.`,
        { getWindow: this.getWindow },
      );
    }

    const result = this.resumeDrive(projectId);
    if (!result.ok) {
      logger.warn(
        { projectId, error: result.error },
        'maybeAutoResumeFromTemporaryHandoff: resumeDrive falhou',
      );
      return false;
    }
    return true;
  }

  private onPhaseChanged(payload: PhaseChangedPayload): void {
    const projectId = payload.projectId;
    if (!projectId) return;

    // (Parte B / B-T1) ARMA O GREETING-GATE — PRIMEIRA COISA do onPhaseChanged.
    //
    // Motivo de ser o TOPO (antes de liveStateOf :918 E de releaseTurnGate :926):
    // `releaseTurnGate` roda no inicio do onPhaseChanged e, com um `pendingFollowup`
    // represado (W2.2), chama `evaluateNow -> evaluate -> fireOrchestratorTurn`
    // ANTES da decisao de :990 (cenario P1-2). A trava `rt.reacting` NAO protege:
    // so vira true DENTRO do fireOrchestratorTurn (:1320). Se o arm viesse depois,
    // esse caminho furaria o gate. Por isso o arm e a primeira instrucao.
    //
    // O arm tambem precede o early-return de `liveStateOf` (:918) por causa do
    // engate tardio (P1-1): `started` emitido SEM drive engajado morre em :918,
    // mas o `startDrive` chamado logo depois faz `evaluateNow` direto; o gate
    // precisa ja estar armado para esse evaluate ver o greeting pendente. Por isso
    // o arm NAO depende de drive engajado (vive na classe, sobrevive ao stopDrive).
    //
    // Condicoes para armar (TODAS): status 'started', fase conversacional FRESCA
    // (sem entrada e sem done visto), projeto nao-terminal, NAO open-design-studio
    // (B5: a fase OD pula o greeting no lifecycle, armar esperaria um done que nunca
    // vem) e NAO a fase da Spec do dev-v2 em loop (C-05: essa fase e auto durante o
    // loop builder<->validator; armar aqui escalaria a toa no timeout, BUG-09).
    // Resolvido por isConversationPhase (mesmo helper de :989),
    // isOpenDesignStudioPhase e isDevV2SpecLoopActive (renumeracao-safe por agentId).
    {
      const armPhase = typeof payload.phase === 'number' ? payload.phase : null;
      const armStatus = payload.status ?? '';
      if (
        armStatus === 'started' &&
        armPhase !== null &&
        !this.isTerminalStatus(armStatus) &&
        this.isConversationPhase(projectId, armPhase) &&
        !this.isOpenDesignStudioPhase(projectId, armPhase) &&
        !this.isDevV2SpecLoopActive(projectId, armPhase, armStatus)
      ) {
        this.armGreetingGate(projectId, armPhase);
      }
    }

    // (FX2-a / AC-7) AUTO-RESUME de cessao temporaria (requiresHuman). Roda ANTES
    // do gate liveStateOf: durante a cessao o status e 'awaiting-human', entao
    // liveStateOf retornaria null e o drive nunca retomaria. Se o pipeline avancou
    // para alem da fase requiresHuman (o humano concluiu), retomamos sozinhos.
    if (this.maybeAutoResumeFromTemporaryHandoff(payload)) {
      return; // resumeDrive ja re-avaliou o estado atual.
    }

    const rt = this.liveStateOf(projectId);
    if (!rt) return;

    // Fase mudou = o ultimo turno de drive agiu; libera o gate one-in-flight e,
    // se houver follow-up coalescido pendente, dispara-o (via releaseTurnGate,
    // ponto unico idempotente). A avaliacao do PROPRIO evento phase-changed segue
    // abaixo; a trava reentrante + o re-set do gate no primeiro fire impedem
    // disparo duplo (W2-AC7).
    this.releaseTurnGate(projectId, rt, 'phase-changed');

    const status = payload.status ?? '';

    // (S7-a) BLOCO PIPELINE na barra: cada fase = um bloco. O `start` sai aqui no
    // inicio da fase (status 'started'/'loop-ready'); independe da logica de
    // decisao do drive (auto/loop tambem entram). O `end` sai em pipeline:stream
    // {type:'done'} (onStream) e nos terminais (handleTerminal).
    this.recordPipelineBlockStart(rt, payload, status);

    // Terminal: done/failed/aborted/pipeline-completed -> notifica + encerra.
    if (this.isTerminalStatus(status)) {
      this.handleTerminal(projectId, rt, status, payload);
      return;
    }

    // Transicao de fase: reseta o contador de turnos da nova fase.
    const phase = typeof payload.phase === 'number' ? payload.phase : null;
    const realTransition = phase !== null && phase !== rt.lastTurnPhase;
    if (realTransition) {
      rt.turnsThisPhase = 0;
      rt.lastTurnPhase = phase;

      // (Parte D / D-T4) Transicao REAL de fase = EVENTO REAL: reseta o contador de
      // ociosos do tick (a rede final acordou de verdade; nao foi sinal do proprio
      // tick). No-op se o tick ja esta desligado.
      this.resetTickIdle(projectId);

      // (C-02 D / D-T3) "Iniciar desenvolvimento": transicao REAL para uma fase de
      // TIPO loop (coder/evaluator) ENCERRA a direcao deste projeto. Resolvido por
      // PhaseDefinition.type === 'loop' (getPhasesForProject, renumeracao-safe, mesmo
      // padrao do isOpenDesignStudioPhase), NUNCA por numero de fase hardcoded.
      //
      // (C-02) Antes apenas clearTick. Agora stopDrive: o loop coder/evaluator roda
      // sozinho; o motorista NAO deve ficar "aprovando checkpoints do loop". O
      // stopDrive ja cancela o tick (clearTick virou redundante), apaga o rt, libera
      // o lock e notifica a UI. A conclusao do pipeline e empurrada por um listener
      // SEPARADO/global (C-13), que nao depende de drive ativo no projeto.
      if (this.isLoopPhase(projectId, phase)) {
        this.stopDrive(projectId, 'desenvolvimento-iniciado');
        return;
      }
    }

    // (C-03) FAIXA SILENCIOSA do design (dev-v2 fases 4-7): a fase do Open Design
    // Studio e 100% do humano. Ele cai na SessionConfigView, ESCOLHE o provider +
    // modelo (sempre, NUNCA pre-semeado), inicia a geracao e aprova o layout (lock)
    // na UI. O motorista NAO inicia nada (sem autostart/seed de sessionConfig), NAO
    // semeia turno e NAO trata a fase como handoffTemporary. Sob drive a fase OD e
    // STAND-DOWN total: o coordinator dorme aqui e e acordado so no primeiro ponto
    // acionavel pos-lock (fase 8 Database, phase-changed da fase conversacional
    // seguinte, drive ainda 'driving') - mecanismo EXISTENTE, sem auto-resume cedo.
    // Resolvido por isOpenDesignStudioPhase (renumeracao-safe por agentId). So vale
    // sob drive ativo (este metodo so roda com liveStateOf != null).
    if (phase !== null && this.isOpenDesignStudioPhase(projectId, phase)) {
      // (C-12 sidecar) Ao ENTRAR na faixa de design (open-design-studio sob drive
      // dev-v2), avisa UMA vez que agora e a parte do humano: escolher provider/
      // modelo, iniciar a geracao e aprovar o layout. Disparado pelo proprio
      // transition handler (NAO por turno do orquestrador - a aprovacao do PRD pode
      // ter vindo pela UI ou no SEMI, onde nao ha turno). NAO inicia o Open Design;
      // so anuncia. O flag designBandAnnounced impede repetir a cada phase-changed
      // da mesma faixa.
      this.announceDesignBand(projectId, rt);
      return;
    }

    // Fase auto/loop (NAO conversacional e NAO awaitingUser): fire+notify, nao
    // acompanha pelo caminho LIVE. Ignora a semeadura aqui; a notificacao de loop
    // vem por sprint-complete; a de auto-fase chega no proximo phase-changed
    // conversacional ou no done.
    //
    // (C-T2) ANTES de retornar, a reconciliacao DB-first roda: este phase-changed
    // pode ser de uma fase auto/defasada enquanto o DB ja avancou para uma fase
    // conversacional / abriu um gate de approve (agente concluiu apos trabalho
    // interno). A reconciliacao semeia via evaluate so na divergencia; respeita
    // greeting-gate + one-in-flight + OD carve-out por construcao.
    if (phase !== null && !payload.awaitingUser && !this.isConversationPhase(projectId, phase)) {
      this.reconcileWithDb(projectId, phase);
      return;
    }

    // Ponto de decisao: awaitingUser (pergunta pendente) ou inicio de fase
    // conversacional. Avalia.
    //
    // (C-05) EXCECAO: a fase da Spec do dev-v2 e auto durante o loop
    // builder<->validator (statuses started/running/spec-builder-running/
    // spec-validator-running). Como isConversationPhase a ve como conversacional, o
    // evaluate dispararia o turno do orquestrador CEDO (antes do loop terminar) -
    // trocaria o BUG-09 por outro. Silenciamos a fase por STATUS: so avaliamos quando
    // o handler emite o gate de revisao (awaiting-spec-review, development-v2.ts:674),
    // ponto em que isDevV2SpecLoopActive volta a ser false. A reconcileWithDb abaixo
    // segue rodando (NAO perde avancos de fase reais; tambem tem o carve-out C-05).
    if (
      (payload.awaitingUser || (phase !== null && this.isConversationPhase(projectId, phase))) &&
      !(phase !== null && this.isDevV2SpecLoopActive(projectId, phase, status))
    ) {
      this.evaluate(projectId, rt, { phase, status });
    }

    // (C-T2) Reconciliacao DB-first de complemento: se o caminho live acima nao
    // semeou (ou semeou numa fase defasada) e o DB fresco mostra estado acionavel
    // numa fase MAIS NOVA, semeia via evaluate (divergencia live vs DB). O
    // one-in-flight coalesce se o evaluate live ja disparou (nunca duplica turno).
    this.reconcileWithDb(projectId, phase);
  }

  private onStream(payload: StreamPayload): void {
    const projectId = payload.projectId;
    if (!projectId) return;

    // (Parte B / B-T2) DESARME do greeting-gate pelo done — ANTES de qualquer
    // early-return, em especial ANTES de `liveStateOf` (que retorna cedo sem
    // drive). Usa `payload.phase` DIRETO (D-2: o onStream carrega phase; nao
    // depende de `rt.lastTurnPhase`, que exigiria rt e nem sempre existe no engate
    // tardio). O done CANCELA o timer, registra o done-visto e libera o fluxo
    // normal abaixo (o evaluate `status:'turn-done'` e quem dispara o turno
    // serializado; o disarm rodar ANTES garante que esse evaluate PASSE pelo guard
    // central de B-T3 - inverter a ordem serializaria eternamente, B4). Idempotente.
    // Mesmo chegando DEPOIS do timedOut, o done desarma e libera (greeting que
    // fechou tarde e greeting fechado).
    if (payload.type === 'done' && typeof payload.phase === 'number') {
      this.disarmGreetingGate(projectId, payload.phase);
    } else if (payload.type === 'done') {
      // Defensivo (D-2): done sem phase numerico nao deveria acontecer (o tipo
      // PipelineStreamEvent exige phase). Nao desarmamos as cegas; o timeout cobre.
      logger.warn(
        { projectId, phase: payload.phase },
        'onStream: done sem phase numerico; greeting-gate NAO desarmado (timeout cobre)',
      );
    }

    const rt = this.liveStateOf(projectId);
    if (!rt) return;

    // O fim NORMAL do turno de uma fase e `pipeline:stream {type:'done'}`
    // (SPEC 3.3). E o gatilho universal de "o agente da fase terminou de falar".
    if (payload.type !== 'done') return;

    const phase = typeof payload.phase === 'number' ? payload.phase : rt.lastTurnPhase;

    // (S7-a) Fecha o bloco pipeline da fase (phase:'end', done + summary). Vale
    // para QUALQUER fase (auto/loop/conversacional) que tenha um bloco aberto.
    if (phase !== null) {
      this.recordPipelineBlockEnd(rt, projectId, phase, 'done');
      // (I1 - SPEC drive-ux-pack) Cinto-e-suspensorio do refresh de replies: no
      // fim do turno da fase o historico persistido esta completo; avisa o
      // renderer para re-buscar (re-fetch idempotente; o emit principal sai no
      // pipelineReplyCore logo apos o sendMessage).
      this.notifyMessagesUpdated(projectId, phase);
    }

    // So acompanhamos fases conversacionais pelo caminho LIVE (auto/loop =
    // fire+notify).
    //
    // (C-05) A fase da Spec do dev-v2 em loop conta como AUTO aqui: o done que o
    // handler emite ao fim do loop (development-v2.ts:667) precede o gate
    // awaiting-spec-review (:674), entao dispararia o turno do orquestrador CEDO
    // (antes da revisao). Quem acorda o drive na revisao e o phase-changed
    // awaiting-spec-review (caminho LIVE guardado :1464), nao este done. Detectamos
    // o loop pelo cache de phase-changed (ainda nao virou awaiting-spec-review neste
    // instante); a reconcileWithDb abaixo segue rodando (e tambem tem o carve-out).
    //
    // (C-T2) ANTES de retornar num done de fase auto/loop, a reconciliacao DB-first
    // roda: o done pode ser o fim do trabalho INTERNO de uma fase auto que, no DB,
    // ja avancou para uma fase conversacional / abriu um gate de approve (cenario
    // C-AC2 "agente concluiu apos trabalho interno e aguarda approve"). A
    // reconciliacao semeia via evaluate so na divergencia; respeita greeting-gate +
    // one-in-flight + OD carve-out por construcao.
    // (C-05) `specLoopStandDown`: a fase da Spec do dev-v2 ainda em loop (o cache
    // de phase-changed ainda nao virou awaiting-spec-review neste instante). So
    // lemos o cache quando a fase E a do spec-builder - isDevV2SpecLoopPhase
    // curto-circuita por pipelineType ANTES de tocar getCachedPhaseChanged, para
    // nao depender dele onde nao importa (outras familias/fases).
    const specLoopStandDown =
      phase !== null &&
      this.isDevV2SpecLoopPhase(projectId, phase) &&
      this.isDevV2SpecLoopActive(projectId, phase, getCachedPhaseChanged(projectId)?.status ?? '');
    if (phase === null || !this.isConversationPhase(projectId, phase) || specLoopStandDown) {
      this.reconcileWithDb(projectId, phase);
      return;
    }

    // (rev8 P2) Antes de disparar o turno serializado pelo done, drena qualquer
    // residual de greeting-gate no pendingFollowup. Cenario: um turno previo estava
    // em voo quando o guard represou (B-T3 armou `{reason:'greeting-gate'}`), o
    // turno previo concluiu e o releaseTurnGate REARMOU o residual, e SO ENTAO o
    // done chegou. O done dispara o turno DIRETO logo abaixo (caminho do done->
    // evaluate); deixar o residual de greeting-gate vivo faria o PROXIMO
    // releaseTurnGate (turn-complete/usage/phase-changed) consumi-lo, disparando um
    // turno DUPLICADO. So limpamos o residual ESPECIFICO do greeting-gate; um
    // follow-up legitimo de coalescing (reason `phase=...`) e preservado.
    if (rt.pendingFollowup?.reason === 'greeting-gate') {
      rt.pendingFollowup = null;
    }

    this.evaluate(projectId, rt, { phase, status: 'turn-done' });

    // (C-T2) Reconciliacao DB-first de complemento: se o DB fresco aponta uma fase
    // MAIS NOVA que a do done (evento defasado), semeia a fase do DB via evaluate.
    // O one-in-flight coalesce se o evaluate live ja disparou (nunca duplica).
    this.reconcileWithDb(projectId, phase);
  }

  private onSprintComplete(payload: SprintCompletePayload): void {
    const projectId = payload.projectId;
    if (!projectId) return;
    const rt = this.liveStateOf(projectId);
    if (!rt) return;

    // (Parte D / D-T4) sprint-complete e EVENTO REAL: reseta o contador de ociosos
    // do tick (no-op se o tick ja foi desligado pelo "Iniciar desenvolvimento" -
    // sprint-complete so vem em fase loop, onde o tick costuma estar desligado por D2).
    this.resetTickIdle(projectId);

    // (c) fase loop: NAO acompanha round a round; notifica no fim do sprint.
    rt.tokensSpent += this.tokensFromMetrics(payload.metrics);
    const drive = rt.drive;
    if (drive.sessionId) {
      const verdict = payload.verdict ?? 'concluido';
      pushAssistantMessage(
        drive.sessionId,
        `Sprint ${(payload.sprintIndex ?? 0) + 1}` +
          (payload.sprintName ? ` (${payload.sprintName})` : '') +
          ` finalizou: ${verdict}.`,
        { getWindow: this.getWindow },
      );
    }
    this.enforceBudget(projectId, rt);
  }

  /**
   * (FX2-b) Soma o delta de tokens de um turno CONVERSACIONAL de drive ao budget.
   * Vem do `drive-usage-sink` (orquestrador publica por turno origin:'system-event').
   * Roteia pelo sessionId. Conta para drives DIRIGINDO e tambem awaiting-human (o
   * turno pode finalizar logo apos uma escala). Apos somar, reavalia o budget: se
   * estourou e o drive ainda dirige, escala + para (enforceBudget).
   */
  private onDriveTurnUsage(usage: { sessionId: string; tokens: number }): void {
    if (usage.tokens <= 0) return;
    for (const [projectId, rt] of this.states) {
      if (rt.drive.sessionId !== usage.sessionId) continue;
      rt.tokensSpent += usage.tokens;
      // (Parte D / D-T4) Captura a identidade do turno em voo ANTES do releaseTurnGate
      // (que zera currentDriveTurnId): o usage NAO carrega driveTurnId (so sessionId),
      // entao correlacionamos com o turno corrente. Se for ronda do PROPRIO tick, NAO
      // reseta o contador de ociosos (senao o tick reseta a si mesmo e nunca desliga).
      //
      // INVARIANTE LOAD-BEARING (ordem usage->complete): a correlacao por
      // currentDriveTurnId so e correta porque, no caminho canonico, o usage SEMPRE
      // precede o complete do MESMO turno. O orquestrador emite reportDriveTurnUsage
      // DENTRO do executeQuery (orchestrator.ts:1374) e reportDriveTurnComplete no
      // finally do processQueue (orchestrator.ts:242), que so corre DEPOIS de
      // executeQuery retornar. Se a ordem invertesse (complete antes do usage), o
      // complete teria removido o id de tickTurnIds E zerado currentDriveTurnId, e
      // este usage veria inFlightTurnId=null => isTickUsage=false => resetaria o
      // PROPRIO contador de ociosos (o buraco que D-T4 fecha). Essa inversao NAO e
      // alcancavel: usage so existe no runtime Claude SDK e sempre roda durante a
      // query; codex/lion/compat sao complete-only (sem usage), entao nem chegam
      // aqui. NAO reordenar/atrasar a emissao do usage no orquestrador sem rever D-T4.
      const inFlightTurnId = rt.currentDriveTurnId;
      const isTickUsage = inFlightTurnId !== null && this.tickTurnIds.has(inFlightTurnId);
      if (!isTickUsage) {
        // Usage de turno REAL = atividade real: reseta o contador de ociosos.
        this.resetTickIdle(projectId);
      }
      // Usage do turno (Claude SDK) = turno de drive concluiu; libera o gate
      // one-in-flight + follow-up coalescido (ponto unico idempotente). A escala
      // por budget roda DEPOIS: se estourou, ela para o drive e o follow-up
      // disparado vira no-op (liveStateOf ja nao retorna o rt parado).
      this.releaseTurnGate(projectId, rt, 'usage');
      // So o drive ATIVO (driving) dispara a escala por budget; awaiting-human ja
      // esta pausado e sera reavaliado pelo evaluate quando retomar.
      if (rt.drive.driver === 'orchestrator' && rt.drive.status === 'driving') {
        this.enforceBudget(projectId, rt);
      }
      return; // 1 drive ativo por vez; sessionId e unico.
    }
  }

  /**
   * (W2.3) Sinal universal de FIM DE TURNO de drive, runtime-agnostico. Vem do
   * `drive-usage-sink` (orquestrador emite no try/finally do processQueue e no
   * branch de descarte do guard F7), para TODO turno origin:'system-event' -
   * cobrindo codex/lion/compat (sem usage), abort/erro e turno descartado.
   *
   * (W2.2/W2.3 - Parte C) Valida o `driveTurnId` contra o turno em voo CORRENTE:
   * SO libera o gate se bater. Um complete de turno DEFASADO (descartado pelo
   * guard F7 mas que chegou ao chokepoint do processQueue atras de mensagens do
   * usuario) e IGNORADO - nao limpa o gate de um turno mais NOVO ja em voo
   * (senao dois turnos de drive rodariam simultaneos). Apos liberar, se houver
   * follow-up coalescido pendente, dispara UMA avaliacao via releaseTurnGate
   * (idempotente: turn-complete + usage + phase-changed do mesmo turno geram no
   * maximo UM follow-up).
   */
  private onDriveTurnComplete(complete: { projectId: string; driveTurnId?: string }): void {
    // (Parte D / D-T4) O complete pertence a uma ronda do PROPRIO tick? Se sim, e
    // sinal do proprio tick: NAO reseta o contador de ociosos (senao o tick reseta
    // a si mesmo e NUNCA desliga) e REMOVE o id do set (cleanup no ponto certo: o
    // complete correspondente chegou). O complete de um tick pode chegar DEPOIS do
    // proximo tick armar, por isso o set vive na classe e so e limpo AQUI.
    //
    // ANTES do guard liveStateOf de proposito: se o drive ja virou awaiting-human/
    // stopped (escalate/handoffTemporary/assumirDrive) enquanto este tick-turn
    // estava em voo, liveStateOf retornaria null e a delecao nunca aconteceria,
    // vazando o id no set ate stopDrive/shutdown. Deletar primeiro fecha o vazamento
    // por todos esses caminhos. Seguro: usage SEMPRE precede complete do mesmo turno
    // (invariante :1582-1593), entao a delecao aqui nunca atrapalha o has() do usage.
    const isTickTurn =
      complete.driveTurnId !== undefined && this.tickTurnIds.has(complete.driveTurnId);
    if (isTickTurn) {
      this.tickTurnIds.delete(complete.driveTurnId!);
    }

    const rt = this.liveStateOf(complete.projectId);
    if (!rt) return;

    // Identidade obrigatoria: so o turno CORRENTE limpa o gate. Sem driveTurnId
    // (defensivo) ou id que nao bate = complete defasado -> IGNORA (W2-AC8).
    if (complete.driveTurnId === undefined || complete.driveTurnId !== rt.currentDriveTurnId) {
      logger.info(
        {
          projectId: complete.projectId,
          driveTurnId: complete.driveTurnId,
          currentDriveTurnId: rt.currentDriveTurnId,
        },
        'onDriveTurnComplete: complete de turno DEFASADO (id nao bate) - ignorado, gate intacto',
      );
      return;
    }

    // (Parte D / D-T4) Turno REAL concluiu (NAO do tick): reseta o contador de
    // ociosos. O turno do tick NAO reseta (isTickTurn acima nem chega aqui sem ser
    // o corrente, e mesmo sendo o corrente nao deve resetar) - por isso o guard.
    if (!isTickTurn) {
      this.resetTickIdle(complete.projectId);
    }

    this.releaseTurnGate(complete.projectId, rt, 'turn-complete');
  }

  /**
   * (W2.2 - Parte C) Ponto UNICO de liberacao do gate one-in-flight + disparo do
   * follow-up coalescido. Chamado pelos 3 caminhos de liberacao (turn-complete,
   * usage Claude SDK, phase-changed) - idempotente por construcao: limpa
   * `turnInFlightSince`/`currentDriveTurnId` e, se ha follow-up pendente, CONSOME
   * (limpa antes de disparar) e reavalia UMA vez. Como o follow-up so existe
   * enquanto o gate esta fechado e e zerado aqui, chamadas repetidas do MESMO
   * turno (turn-complete + usage + phase-changed) nao re-disparam: a primeira
   * consome o pendingFollowup, as demais veem null. O estado da avaliacao e lido
   * FRESCO do DB no evaluateNow (precedencia DB-first), entao nao ha defasagem.
   */
  private releaseTurnGate(
    projectId: string,
    rt: DriveRuntimeState,
    via: 'turn-complete' | 'usage' | 'phase-changed',
  ): void {
    rt.turnInFlightSince = null;
    rt.currentDriveTurnId = null;
    const followup = rt.pendingFollowup;
    if (!followup) return;
    rt.pendingFollowup = null;
    logger.info(
      { projectId, via, reason: followup.reason },
      'releaseTurnGate: disparando follow-up coalescido (estado fresco do DB)',
    );
    this.evaluateNow(projectId);
  }

  private onError(payload: ErrorPayload): void {
    const projectId = payload.projectId;
    if (!projectId) return;
    const rt = this.liveStateOf(projectId);
    if (!rt) return;
    // Erro de fase: escala pro humano e pausa o drive (aguardando decisao).
    this.escalate(
      projectId,
      rt,
      `O pipeline reportou um erro na fase ${payload.phase ?? '?'}: ${payload.error ?? 'erro desconhecido'}. ` +
        `O drive pausou. Como prefere seguir?`,
      { reason: 'phase-error' },
    );
  }

  // -------------------------------------------------------------------------
  // Human-interject: o humano respondeu DIRETO na conversa da fase dirigida.
  // -------------------------------------------------------------------------

  /**
   * Antes deste handler, a resposta humana digitada na view do pipeline era
   * invisivel ao drive (bug: "respondi na fase e ele seguiu aguardando meu ok").
   * Agora: com drive de orquestrador ativo, a mensagem vira pendingHumanInterject
   * (consumida no proximo turno semeado). Se o drive estava awaiting-human
   * (escalacao do semi), a resposta direta CONTA como o retorno do humano e o
   * drive retoma sozinho. Drive parado/assumido: ignora (humano no comando).
   */
  private onHumanMessage(payload: { projectId: string; content: string }): void {
    const { projectId, content } = payload;
    const persisted = getDriveState(projectId);
    if (!persisted || persisted.driver !== 'orchestrator') return;
    if (persisted.status === 'stopped') return;
    const text = content.slice(0, 2000);
    if (persisted.status === 'awaiting-human') {
      const resumed = this.resumeDrive(projectId, { humanInterject: text, fromHuman: true });
      if (!resumed.ok) {
        logger.warn(
          { projectId, error: resumed.error },
          'onHumanMessage: resume pos-interject falhou',
        );
      } else {
        logger.info({ projectId }, 'onHumanMessage: drive retomado pela resposta direta na fase');
      }
      return;
    }
    const rt = this.states.get(projectId);
    if (rt) {
      rt.pendingHumanInterject = text;
      // (Parte D / D-T4) Human-message e EVENTO REAL: reseta o contador de ociosos
      // do tick (o humano interveio; a rede final nao deve dormir).
      this.resetTickIdle(projectId);
      logger.info({ projectId }, 'onHumanMessage: interject registrado para o proximo turno');
    }
  }

  // -------------------------------------------------------------------------
  // Avaliacao de um ponto de decisao -> dispara turno do orquestrador.
  // -------------------------------------------------------------------------

  private evaluateNow(projectId: string): void {
    const rt = this.liveStateOf(projectId);
    if (!rt) return;
    const project = getHarnessProject(projectId);
    const phase =
      project?.pipelineCurrentPhase ?? project?.pipelineStartPhase ?? rt.lastTurnPhase ?? 1;
    if (phase !== rt.lastTurnPhase) {
      rt.turnsThisPhase = 0;
      rt.lastTurnPhase = phase;
    }
    this.evaluate(projectId, rt, { phase, status: 'initial' });
  }

  // -------------------------------------------------------------------------
  // (SPRINT-C / Parte C / C-T2) Reconciliacao DB-first - complemento, NAO polling.
  //
  // Roda SO no processamento de um evento real (onPhaseChanged/onStream); nunca
  // em timer (o timer e o SPRINT-D). Compara o estado LIVE do payload com o estado
  // FRESCO do DB usando a MESMA precedencia DB-first do inspect
  // (pipeline-control-core.ts pipelineInspectCore: pipelineCurrentPhase ??
  // pipelineStartPhase ?? ...). Se o DB mostrar que a fase AVANCOU ou um GATE
  // ABRIU sem o turno correspondente (divergencia live vs DB), semeia o turno via
  // evaluate() com a fase do DB.
  //
  // POR QUE existe (BUG-3): um evento pode chegar DEFASADO (ex: stream done /
  // phase-changed de uma fase velha, ou um phase-changed sem awaitingUser) cujo
  // payload SOZINHO nao semearia (cai nos early-returns auto/!awaiting de
  // onPhaseChanged, ou nao e fase conversacional no onStream), enquanto o DB JA
  // avancou para uma fase conversacional / abriu um gate de approve. Sem esta
  // reconciliacao a fase ficaria esperando o motorista sem turno ("agente concluiu
  // apos trabalho interno e aguarda approve").
  //
  // SEGURANCA (anti-duplicidade + carve-outs):
  //  - Toda semeadura passa por evaluate() -> one-in-flight + greeting-gate de B +
  //    anti-runaway. Se o caminho live ja disparou o turno desta fase, o
  //    one-in-flight COALESCE (nao duplica) e a reconciliacao vira no-op util.
  //  - Greeting-gate (B): se o greeting da fase do DB ainda esta in-flight, o guard
  //    central de evaluate() REPRESA; a reconciliacao NUNCA fura o gate.
  //  - Fase OD (C-03): se a fase do DB e a do open-design-studio, a reconciliacao
  //    NAO semeia (faixa silenciosa, 100% do dono na UI ate o lock).
  //  - Terminal: nada a reconciliar (o pipe acabou).
  //
  // O QUE conta como "estado acionavel no DB" (mesma nocao do inspect):
  //  (1) a fase fresca do DB e CONVERSACIONAL (entrada conversacional pendente); ou
  //  (2) o cache de phase-changed mostra um GATE aberto na fase fresca
  //      (awaitingUser:true OU status awaiting-* tipo awaiting-dev-confirmation /
  //      awaiting-spec-review). O cache (getCachedPhaseChanged) e a unica fonte do
  //      awaiting-dev-confirmation (nem o engine.getCurrentPhase nem o status do DB
  //      o carregam), exatamente como o pipelineReplyCore o le.
  //
  // `livePhase` = a fase que o EVENTO live carregava (para detectar divergencia).
  // -------------------------------------------------------------------------
  private reconcileWithDb(projectId: string, livePhase: number | null): void {
    const rt = this.liveStateOf(projectId);
    if (!rt) return;

    const project = getHarnessProject(projectId);
    if (!project) return;

    // (W5) Fase DB-FIRST - a MESMA precedencia do inspect e do evaluate.
    const dbPhase =
      project.pipelineCurrentPhase ?? project.pipelineStartPhase ?? rt.lastTurnPhase ?? null;
    if (dbPhase === null) return;

    // Terminal: nada a reconciliar.
    if (this.isTerminalStatus(project.status)) return;

    // (C-03) Faixa silenciosa do design: a fase do Open Design Studio NUNCA semeia
    // turno sob drive (100% do humano ate o lock). A reconciliacao DB-first respeita
    // o stand-down total - nada a semear aqui; o drive e acordado so no primeiro
    // ponto acionavel pos-lock (fase 8), pelo onPhaseChanged daquela fase.
    if (this.isOpenDesignStudioPhase(projectId, dbPhase)) {
      return;
    }

    // Estado acionavel no DB? (1) fase fresca conversacional OU (2) gate aberto no
    // cache de phase-changed (a unica fonte do awaiting-dev-confirmation, F4).
    const cached = getCachedPhaseChanged(projectId);

    // (C-05) Spec do dev-v2 em loop: stand-down ate o review. A fase e conversacional
    // para isConversationPhase, entao actionableInDb seria true durante o loop e um
    // evento defasado (livePhase != dbPhase) semearia turno cedo. So acordamos quando
    // o cache mostra o gate de revisao (awaiting-spec-review): com qualquer outro
    // status (started/running/spec-builder-running/spec-validator-running)
    // isDevV2SpecLoopActive e true e a reconciliacao NAO semeia. Analogo ao carve-out
    // da fase OD acima.
    if (this.isDevV2SpecLoopActive(projectId, dbPhase, cached?.status ?? '')) {
      return;
    }

    const gateOpenInDb =
      cached !== null &&
      cached.phase === dbPhase &&
      (cached.awaitingUser === true ||
        cached.status === 'awaiting-dev-confirmation' ||
        cached.status === 'awaiting-spec-review' ||
        cached.status === 'awaiting-input');
    const actionableInDb = this.isConversationPhase(projectId, dbPhase) || gateOpenInDb;
    if (!actionableInDb) return;

    // DIVERGENCIA live vs DB: o evento live NAO refletia este estado acionavel.
    // Casos: (a) o evento carregava OUTRA fase (defasado: livePhase != dbPhase); ou
    // (b) mesma fase, mas o caminho live nao semeou porque o payload nao trazia o
    // gate (gateOpenInDb veio do cache, nao do evento). Sem divergencia, o caminho
    // live ja tratou e a reconciliacao seria redundante (deixa o one-in-flight
    // lidar, mas evitamos o trabalho).
    const diverged = livePhase !== dbPhase || gateOpenInDb;
    if (!diverged) return;

    if (dbPhase !== rt.lastTurnPhase) {
      rt.turnsThisPhase = 0;
      rt.lastTurnPhase = dbPhase;
    }
    logger.info(
      { projectId, livePhase, dbPhase, gateOpenInDb },
      'reconcileWithDb: divergencia live vs DB; semeando turno via evaluate (DB-first)',
    );
    this.evaluate(projectId, rt, { phase: dbPhase, status: 'reconcile-db' });
  }

  private evaluate(
    projectId: string,
    rt: DriveRuntimeState,
    ctx: { phase: number | null; status: string },
  ): void {
    // Trava reentrante: um turno por ponto de decisao.
    if (rt.reacting) return;

    // (g) Anti-runaway: budget de tokens.
    if (rt.tokensSpent >= DRIVE_TOKEN_BUDGET) {
      this.escalate(
        projectId,
        rt,
        `O drive atingiu o budget de tokens (${DRIVE_TOKEN_BUDGET.toLocaleString('pt-BR')}). ` +
          `Parei por seguranca. Quer que eu continue (responda "retomar") ou prefere assumir?`,
        { stop: true, reason: 'budget' },
      );
      return;
    }

    // (g) Anti-runaway: teto GLOBAL de turnos por drive (FX2-b). Pega o caso de
    // varias fases cada uma consumindo poucos turnos, que o teto por-fase sozinho
    // nao apanha. NAO reseta entre fases.
    if (rt.turnsThisDrive >= MAX_TURNS_PER_DRIVE) {
      this.escalate(
        projectId,
        rt,
        `Ja rodei ${rt.turnsThisDrive} turnos neste drive (teto de ${MAX_TURNS_PER_DRIVE}). ` +
          `Parei por seguranca (anti-loop). Quer ajustar a direcao ou assumir?`,
        { stop: true, reason: 'max-turns-drive' },
      );
      return;
    }

    // (g) Anti-runaway: max turnos por fase.
    if (rt.turnsThisPhase >= MAX_ORCHESTRATOR_TURNS_PER_PHASE) {
      this.escalate(
        projectId,
        rt,
        `Ja rodei ${rt.turnsThisPhase} turnos na fase ${ctx.phase ?? '?'} sem fechar. ` +
          `Parei por seguranca (anti-loop). Quer ajustar a direcao ou assumir?`,
        { stop: true, reason: 'max-turns-phase' },
      );
      return;
    }

    const project = getHarnessProject(projectId);
    if (!project) return;
    // O evento e so um WAKE-UP; a fase verdadeira vem do DB. Um evento ATRASADO
    // (ex: stream done da fase 1 chegando quando o pipe ja esta na 3) NAO pode
    // ditar a fase do prompt — era a origem do "prompt de drive defasado
    // (mostra Fase 1)" no smoke do dono: pendingQuestion e regras eram
    // resolvidos para a fase velha do payload.
    const phase = project.pipelineCurrentPhase ?? ctx.phase ?? 1;

    // (C-03) FAIXA SILENCIOSA do design: a fase do Open Design Studio NUNCA semeia
    // turno sob drive (100% do dono na UI: ele escolhe provider/modelo, inicia a
    // geracao e trava o layout). Guard CENTRAL aqui - como o requiresHuman abaixo -
    // porque 5+ caminhos convergem em evaluate (startDrive/resumeDrive/onStream-done/
    // tick/reconcile/onPhaseChanged); cobrir so o onPhaseChanged deixaria os demais
    // furarem. NAO e handoffTemporary (ceder traria o drive de volta cedo, fases
    // 6/7): so dorme. O drive e acordado no primeiro ponto acionavel pos-lock
    // (fase 8 Database), pelo phase-changed daquela fase (mecanismo existente).
    if (this.isOpenDesignStudioPhase(projectId, phase)) {
      return;
    }

    // (c) fase requiresHuman: anuncia "essa e tua" + handoff temporario.
    if (rt.drive.requiresHumanPhases.includes(phase)) {
      this.handoffTemporary(projectId, rt, phase);
      return;
    }

    // (Parte B / B-T3) GUARD CENTRAL do greeting-gate — IMEDIATAMENTE antes do
    // fireOrchestratorTurn, depois da trava reentrante (:rt.reacting) e dos gates
    // anti-runaway. Vive AQUI (e nao so no onPhaseChanged) porque ha 5 caminhos
    // que convergem em evaluate -> fireOrchestratorTurn (startDrive/resumeDrive/
    // onStream-done/releaseTurnGate-coalescido/onPhaseChanged); guard so no
    // onPhaseChanged deixaria 1, 2 e 4 furarem. Consulta o mapa GLOBAL de B-T1
    // (NUNCA um campo do rt). `phase` aqui e a fase FRESCA do DB (a que o turno
    // vai mirar).
    const greetingEntry = this.pendingGreetings.get(this.greetingKey(projectId, phase));
    if (greetingEntry) {
      if (greetingEntry.timedOut) {
        // (rev7 P2) Engate tardio pos-timeout: o greeting NUNCA fechou e o timeout
        // ja passou (sem drive engajado na hora nao deu para escalar). Agora ha
        // drive: escala IMEDIATO e NUNCA dispara.
        this.escalate(
          projectId,
          rt,
          `A fase ${phase} nao respondeu ao iniciar (o greeting nao fechou no tempo esperado). ` +
            `O drive pausou aguardando voce. Quer que eu tente de novo (responda "retomar") ou prefere assumir?`,
          { reason: 'greeting-timeout' },
        );
        return;
      }
      // Greeting ainda in-flight (sem timedOut): NAO dispara turno (reply leria
      // threadId null = BUG-1). Retorna sem disparar.
      //
      // (rev8 P2) O follow-up so e ARMADO quando ha de fato um turno ANTERIOR em
      // voo a coalescer (turnInFlightSince !== null). Motivo: o VEICULO de
      // liberacao do gate e SEMPRE o done->evaluate (B-T2), que dispara o turno
      // serializado DIRETO; o `pendingFollowup` so e necessario para nao PERDER um
      // wake-up que chegou enquanto um turno previo ja rodava (sera consumido pelo
      // releaseTurnGate desse turno previo). SEM turno em voo, armar aqui criaria
      // um residual PURAMENTE ESPURIO: o done dispara o turno #1, e o
      // releaseTurnGate seguinte (turn-complete/usage/phase-changed) consumiria o
      // residual disparando um turno #2 DUPLICADO (o one-in-flight so coalesce
      // multiplos eventos em UM residual; nao impede o residual unico de disparar
      // quando o gate libera). Por isso so armamos com turno em voo.
      if (rt.turnInFlightSince !== null) {
        rt.pendingFollowup = { reason: 'greeting-gate' };
      }
      logger.info(
        { projectId, phase, hadTurnInFlight: rt.turnInFlightSince !== null },
        'evaluate: greeting-gate represou o turno (greeting in-flight); aguardando o stream done',
      );
      return;
    }

    // (C-02) Politica de gate POR MODO codificada no prompt, nao decidida aqui:
    //  - SEMI + control gate: o orquestrador ESCALA (pipeline_escalate).
    //  - FULL + control gate: o orquestrador LE+AVALIA+DECIDE (aprova com
    //    justificativa se alinhado, escala se divergir).
    //  - human gate (qualquer modo): cede sempre ao humano.
    //  - demais gates: conduz/aprova normalmente.
    // O coordenador NAO decide aprovar nem escalar sozinho; ele CODIFICA a regra
    // (control/human gate por pipelineType) no buildSeededPrompt e deixa o
    // orquestrador chamar pipeline_reply / pipeline_approve / pipeline_escalate.
    // Saber se o ponto e um gate e o que aprovar exige o contexto do agente da
    // fase; por isso montamos o prompt com a politica e disparamos o turno.
    this.fireOrchestratorTurn(projectId, rt, project, phase);
  }

  private fireOrchestratorTurn(
    projectId: string,
    rt: DriveRuntimeState,
    project: ReturnType<typeof getHarnessProject>,
    phase: number,
  ): void {
    if (!project) return;
    const sessionId = rt.drive.sessionId;
    if (!sessionId) {
      logger.warn({ projectId }, 'fireOrchestratorTurn: sem sessionId, nao posso disparar turno');
      return;
    }

    // Gate one-in-flight + COALESCING (W2.2): enquanto um turno de drive disparado
    // nao concluir (turn-complete/usage/phase-changed), NAO empilha outro na fila
    // (era a origem dos prompts obsoletos: estado defasado, "reminder mostrando Q2
    // quando o real era Q9"). Mas o evento que chegou em voo NAO pode se perder:
    // em vez de descartar, agendamos exatamente UM follow-up pendente no rt. Se ja
    // ha follow-up agendado, apenas atualizamos o motivo (nunca empilha mais de
    // um). O sinal de fim de turno (onDriveTurnComplete) dispara esse follow-up
    // com estado FRESCO do DB. Mantemos o TURN_INFLIGHT_TIMEOUT_MS como fallback:
    // se o turno ficou preso alem do teto, liberamos o gate e seguimos com este
    // turno (caminho normal abaixo).
    if (
      rt.turnInFlightSince !== null &&
      Date.now() - rt.turnInFlightSince < TURN_INFLIGHT_TIMEOUT_MS
    ) {
      // (D-T5) Disparo de TICK com turno em voo: o tick e oportunista e NUNCA vira
      // fila de rondas. NAO arma pendingFollowup; so consome a flag e sai (no-op).
      // O onTick ja pula esse caso antes de chamar fireTickTurn; este e o segundo
      // anel de defesa para o disparo de tick roteado pelo evaluate.
      if (rt.pendingTickTurn) {
        rt.pendingTickTurn = false;
        logger.info(
          { projectId, phase },
          'fireOrchestratorTurn: tick com turno em voo - PULA (sem pendingFollowup)',
        );
        return;
      }
      const reason = `phase=${phase}`;
      const wasPending = rt.pendingFollowup !== null;
      rt.pendingFollowup = { reason };
      logger.info(
        { projectId, phase, inFlightForMs: Date.now() - rt.turnInFlightSince, wasPending },
        'fireOrchestratorTurn: turno em voo - coalesci o evento em UM follow-up pendente',
      );
      return;
    }
    // (D-T1) Consome a flag de tick: este turno usa o prompt de TICK (em vez do
    // buildSeededPrompt) e entra em tickTurnIds para o D-T4 ignorar os sinais
    // proprios no reset do contador de ociosos. Consumir AQUI (depois dos gates do
    // evaluate e do one-in-flight) garante que so um disparo REAL marca o tick-turn.
    const isTickTurn = rt.pendingTickTurn;
    rt.pendingTickTurn = false;
    rt.turnInFlightSince = Date.now();
    // (W2.3) Identidade do turno em voo CORRENTE: contador incremental
    // deterministico (sem tempo/aleatoriedade). Usa o contador GLOBAL do
    // coordinator, que sobrevive a stopDrive/re-engage e NUNCA recicla o id
    // `projectId:seq` - assim um turno antigo enfileirado nao pode colidir com um
    // turno novo apos um ciclo stop -> pipeline_drive e liberar o gate
    // one-in-flight do turno novo indevidamente.
    this.globalTurnSeq += 1;
    const driveTurnId = `${projectId}:${this.globalTurnSeq}`;
    rt.currentDriveTurnId = driveTurnId;
    // (D-T4) Turno de tick: marca o driveTurnId como ronda de tick. Os sinais dele
    // (turn-complete/usage) NAO contam como evento real no reset do contador de
    // ociosos (senao o tick reseta o proprio contador e nunca desliga).
    if (isTickTurn) this.tickTurnIds.add(driveTurnId);

    rt.reacting = true;
    rt.turnsThisPhase += 1;
    rt.turnsThisDrive += 1;
    rt.lastTurnPhase = phase;

    // (D-T1) Prompt de TICK (ronda de verificacao barata) vs prompt semeado normal.
    // O turno de tick herda TODOS os gates do evaluate (anti-runaway/handoff/
    // greeting); so o TEXTO do prompt difere.
    let prompt: string;
    if (isTickTurn) {
      prompt = this.buildTickPrompt(project, phase, rt.drive.mode);
      // O tick NAO consome o human-interject (ronda automatica, nao resposta a
      // uma fala do humano): preserva-o para o proximo turno real.
    } else {
      const pendingQuestion = resolvePendingQuestion(projectId, project.pipelineType, phase);
      // (C-02) control gate (SEMI escala / FULL avalia+decide) e human gate (FULL
      // tambem cede ao humano), POR pipelineType. Substituem o antigo boolean
      // `highRiskGate` (que "sempre escala").
      const controlGate = isControlGate(project.pipelineType, phase);
      const humanGate = isHumanGate(project.pipelineType, phase);
      // Consome o human-interject (se houver): entra neste prompt e zera.
      const humanInterject = rt.pendingHumanInterject;
      rt.pendingHumanInterject = null;
      prompt = this.buildSeededPrompt({
        project,
        phase,
        pendingQuestion,
        mode: rt.drive.mode,
        controlGate,
        humanGate,
        humanInterject,
      });
    }

    logger.info(
      { projectId, phase, turnsThisPhase: rt.turnsThisPhase, mode: rt.drive.mode, isTickTurn },
      'fireOrchestratorTurn: disparando turno de drive',
    );

    // (d) runOrchestratorTurn: enfileira no DESKTOP lane (origin:'system-event' -
    // NAO vira bolha de user; FIFO atras de msg do usuario; so a resposta streama).
    // (F7) `phase` e o MESMO valor fresco do DB que entrou no header do prompt.
    // (W2.3) `driveTurnId` viaja na fila como identidade do turno em voo.
    this.runOrchestratorTurn(sessionId, prompt, projectId, phase, driveTurnId);

    // Libera a trava reentrante apos um pequeno respiro: o proximo ponto de
    // decisao real vira de um evento futuro (done/awaitingUser do pipe), nao
    // deste mesmo tick. Sem isto, um burst de eventos do mesmo turno re-dispararia.
    setTimeout(() => {
      rt.reacting = false;
    }, 0);
  }

  // -------------------------------------------------------------------------
  // (d) runOrchestratorTurn — turno do DESKTOP lane via submitMessage.
  // -------------------------------------------------------------------------

  /**
   * Enfileira um turno do orquestrador no DESKTOP lane (que roteia por runtime:
   * codex dirige codex, lion dirige lion, claude dirige claude). `origin:
   * 'system-event'` garante que o prompt semeado NAO vira bolha de user (so a
   * resposta do assistant streama) e entra FIFO ATRAS de qualquer mensagem do
   * usuario em curso/enfileirada (nao preempta).
   *
   * (F7 - SPEC estrada-fixes) O turno de drive viaja com identidade ESTRUTURADA
   * na fila ({ driveProjectId, drivePhase }) — NAO regex sobre o texto do
   * prompt. O guard de dequeue do orchestrator (processQueue) descarta o turno
   * se a fase real do DB ja avancou alem de `drivePhase` (prompt defasado:
   * header velho, eco de pergunta resolvida, risco de re-aprovar gate vencido).
   *
   * (W2.3) `driveTurnId` viaja junto como identidade UNICA do turno em voo
   * (contador incremental do projeto). O sinal universal de fim de turno so
   * libera o gate one-in-flight quando bate com o turno corrente do rt.
   */
  runOrchestratorTurn(
    sessionId: string,
    seededPrompt: string,
    driveProjectId: string,
    drivePhase: number,
    driveTurnId: string,
  ): void {
    submitMessage(
      seededPrompt,
      { sessionId, origin: 'system-event', driveProjectId, drivePhase, driveTurnId },
      this.getWindow,
    );
  }

  // -------------------------------------------------------------------------
  // Prompt semeado — CODIFICA as regras (autonomia / gates / requiresHuman).
  //
  // Visibilidade PUBLICA apenas para o unit de contrato
  // (seeded-prompt-contracts.test.ts, B2/B7). Fora dos testes, o unico caller
  // legitimo e o fireOrchestratorTurn deste arquivo.
  // -------------------------------------------------------------------------

  buildSeededPrompt(args: {
    project: NonNullable<ReturnType<typeof getHarnessProject>>;
    phase: number;
    pendingQuestion: string | null;
    mode: 'semi' | 'full';
    /** (C-02) A fase corrente e um control gate (SEMI escala / FULL avalia+decide). */
    controlGate: boolean;
    /** (C-02) A fase corrente e um human gate (FULL tambem cede ao humano). */
    humanGate: boolean;
    humanInterject?: string | null;
  }): string {
    const { project, phase, pendingQuestion, mode, controlGate, humanGate, humanInterject } = args;
    const phaseDef = getPhasesForProject({ pipelineType: project.pipelineType }).find(
      (p) => p.number === phase,
    );
    const phaseName = phaseDef?.name ?? `Fase ${phase}`;

    const lines: string[] = [];
    lines.push(
      `[DRIVE DE PIPELINE] Voce esta dirigindo o pipeline "${project.name}" (id: ${project.id}, ` +
        `tipo: ${project.pipelineType ?? 'development'}).`,
    );
    lines.push(`Fase atual: ${phase} - ${phaseName}.`);
    if (pendingQuestion) {
      lines.push('');
      lines.push('Pergunta/saida pendente do agente da fase:');
      lines.push('"""');
      // (F8 - SPEC estrada-fixes, hazard secundario) slice(0, 4000) pode partir
      // um surrogate pair na borda (vira U+FFFD no prompt); strip do high
      // surrogate orfao no fim.
      lines.push(pendingQuestion.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''));
      lines.push('"""');
    }
    if (humanInterject) {
      lines.push('');
      lines.push('ATENCAO - O HUMANO RESPONDEU DIRETO NA CONVERSA DA FASE (painel do pipeline):');
      lines.push('"""');
      lines.push(humanInterject);
      lines.push('"""');
      lines.push(
        'Trate o texto acima como a resposta/decisao DELE para a pergunta ou gate pendente. ' +
          'NAO repita a pergunta e NAO fique aguardando outro OK no chat: aja de acordo ' +
          '(pipeline_reply para encaminhar a conversa, ou pipeline_approve se ele aprovou um gate ' +
          '- a resposta direta dele CONTA como o OK do modo semi).',
      );
    }
    // (W1) Contrato de stand-down: secao "COMO VOCE OPERA" (reativo geral +
    // linha condicional pelo tipo da fase corrente).
    lines.push('');
    lines.push(...operatingContractLines(phaseDef));
    lines.push('');
    lines.push(
      'Use o contexto da nossa conversa (a intencao do humano) para conduzir. Decida UMA acao usando as tools pipeline_*:',
    );
    lines.push(
      '- pipeline_reply(id, message): responder/questionar/pedir mudanca na fase conversacional (motor da conversa).',
    );
    // (C-03) A fase do Open Design e a FAIXA SILENCIOSA: 100% do dono na UI (ele
    // escolhe provider/modelo, inicia a geracao e trava o layout). O motorista NAO
    // da GO algum, nao configura a sessao e nao interage. Sem linha design_session_-
    // config no prompt semeado; sob drive o coordinator nem semeia turno na fase OD.
    lines.push('- pipeline_approve(id, metadata?): aprovar o gate e avancar de fase.');
    lines.push(
      '- pipeline_escalate(id, message): ceder ao humano. O drive PAUSA em awaiting-human ' +
        'ate eu responder. Use para escalar um control gate (semi) ou quando voce divergir num ' +
        'control gate (full). NAO basta escrever no chat: so o pipeline_escalate pausa o drive.',
    );
    lines.push('- pipeline_inspect(id): reler estado/pergunta pendente se precisar.');
    // (B7) Contrato de gate do TIPO corrente (nunca a tabela inteira).
    lines.push('');
    lines.push(...gateContractLines(project.pipelineType));
    // (B2) Anuncio condicional do preview_open (pos-lock dev-v2 / fases loop).
    const preview = previewOpenLines(project, phaseDef);
    if (preview.length > 0) {
      lines.push('');
      lines.push(...preview);
    }
    lines.push('');
    lines.push('REGRAS DE AUTONOMIA E ESCALONAMENTO (obrigatorias):');
    // (C-02) HUMAN GATE: a decisao e SEMPRE do humano, em QUALQUER modo (semi e
    // full). Tem precedencia sobre a politica de control gate abaixo.
    if (humanGate) {
      lines.push(
        '- ATENCAO: a fase atual e uma DECISAO DO HUMANO. Voce NUNCA aprova sozinho (nem em full): ' +
          'esta escolha e sempre dele. Ceda com pipeline_escalate(id, mensagem) e aguarde - nao chame ' +
          'pipeline_approve aqui.',
      );
    }
    if (mode === 'semi') {
      lines.push(
        '- Modo SEMI: nos CONTROL GATES (aprovar PRD/SPEC, validar sprints e os checkpoints deste ' +
          'pipeline) NAO aprove sozinho - escale com pipeline_escalate(id, mensagem) (resumo + o que ' +
          'precisa do meu OK) e aguarde minha resposta. No RESTANTE (fases conversacionais, gates de ' +
          'baixo risco), conduza e aprove normalmente com pipeline_approve.',
      );
      if (controlGate && !humanGate) {
        lines.push(
          '- ATENCAO: a fase atual e um CONTROL GATE. Escale com pipeline_escalate(id, mensagem) antes ' +
            'de qualquer pipeline_approve - o drive pausa ate eu responder.',
        );
      }
    } else {
      lines.push(
        '- Modo FULL: em gates de BAIXO risco voce aprova sozinho (pipeline_approve). Nos CONTROL ' +
          'GATES deste pipeline, NAO carimbe: LEIA o artefato, AVALIE vs a intencao (Discovery + nossa ' +
          'conversa) e DECIDA - se estiver ALINHADO, aprove (pipeline_approve) com uma JUSTIFICATIVA ' +
          'curta amarrada a intencao; se DIVERGIR, escale com pipeline_escalate(id, mensagem).',
      );
      if (controlGate && !humanGate) {
        lines.push(
          '- ATENCAO: a fase atual e um CONTROL GATE. Antes de aprovar, LEIA o artefato e AVALIE vs a ' +
            'intencao: aprove com pipeline_approve + uma justificativa curta SO se estiver alinhado; se ' +
            'divergir, escale com pipeline_escalate(id, mensagem). Nada de aprovacao cega.',
        );
      }
    }
    lines.push(
      '- Se estiver INCERTO sobre a resposta ou a decisao, escale com pipeline_escalate(id, mensagem): ' +
        'resumo claro + a pergunta, em vez de chutar.',
    );
    lines.push(
      '- Para escalar/ceder ao humano, chame pipeline_escalate(id, mensagem) (NAO basta escrever no ' +
        'chat): o drive pausa em awaiting-human ate eu responder.',
    );
    lines.push(
      '- Se pipeline_reply/approve retornar que o drive foi PARADO ou ASSUMIDO pelo humano, este prompt esta DEFASADO: encerre o turno com UMA confirmacao curta, sem re-tentar tools e sem re-engajar.',
    );
    // (F9 - SPEC estrada-fixes) Padroes de sobrevivencia que o agente descobriu
    // sozinho no run real (drive-debug-notes T0-T22), promovidos a CONTRATO do
    // prompt semeado. Com F1-F8 aplicados viram rede de seguranca, nao workaround.
    lines.push('');
    lines.push('PADROES DE SOBREVIVENCIA (obrigatorios):');
    lines.push(
      '- Diante de QUALQUER divergencia (fase/estado diferente do esperado, retorno confuso ou ' +
        'inconsistente), SEMPRE rode pipeline_inspect ANTES de agir. Inspecione antes de AGIR; ' +
        'NUNCA inspecione para ESPERAR (vigiar/poll por mudanca de estado): voce sera acordado por evento.',
    );
    lines.push(
      '- Erro de TRANSPORTE (Connection closed / timeout) NAO significa falha: a operacao PODE ter ' +
        'completado no servidor. Inspecione com pipeline_inspect ANTES de repetir uma escrita ' +
        '(create/reply/approve).',
    );
    lines.push(
      '- Nos gates de validacao, se pipeline_approve retornar um erro INSTRUTIVO, SIGA a instrucao ' +
        'do erro em vez de alternar reply/approve cegamente.',
    );
    return lines.join('\n');
  }

  // -------------------------------------------------------------------------
  // Escalonamento / handoff / terminal.
  // -------------------------------------------------------------------------

  /**
   * Escala pro humano: posta a mensagem no chat (K1) e marca o drive como
   * awaiting-human (pausa). Se `opts.stop`, encerra o drive (anti-runaway STOP).
   * `opts.reason` (observabilidade, C-11): a ORIGEM da escalada
   * (greeting-timeout / budget / phase-error / max-turns-phase / max-turns-drive)
   * para o log distinguir por que o drive cedeu.
   */
  private escalate(
    projectId: string,
    rt: DriveRuntimeState,
    message: string,
    opts?: { stop?: boolean; reason?: string },
  ): void {
    const sessionId = rt.drive.sessionId;
    if (sessionId) {
      pushAssistantMessage(sessionId, message, { getWindow: this.getWindow });
      // (C-08) Sinal terminal de pausa para o chat lane: zera isStreaming/relogio
      // no chat-store (o turno do drive nao emite 'done' no caminho de escalada;
      // sem isto o spinner congela em 0:00). O relogio por-projeto do pipeline-store
      // e zerado pelo listener drive:state-changed (notifyDriveChanged abaixo).
      pushDrivePaused(sessionId, { getWindow: this.getWindow });
    }
    // (C-12) Aviso pro Telegram ao CEDER ao humano. Vale para todo escalate
    // (timeout/budget/erro/anti-runaway/pipeline_escalate): em todos o drive cede
    // o volante e o dono precisa agir. O caminho "FULL decide sozinho" NAO chega
    // aqui (aprova via tool sem escalate), entao nunca dispara nesse caso.
    this.notifyTelegramHandoff(message);
    const reason = opts?.reason ?? 'unspecified';
    if (opts?.stop) {
      logger.info({ projectId, reason }, 'escalate: drive stopped (anti-runaway)');
      this.stopDrive(projectId, 'anti-runaway');
      return;
    }
    // (Parte D) Escala = drive pausa (awaiting-human): cancela o tick para nao
    // rodar rondas enquanto aguarda o humano. O resumeDrive re-arma se ele retomar.
    if (rt.tickTimer) clearTimeout(rt.tickTimer);
    rt.tickTimer = null;
    const drive = setDriveState(projectId, { status: 'awaiting-human' });
    rt.drive = drive;
    rt.reacting = false;
    logger.info({ projectId, reason }, 'escalate: drive awaiting-human');
    this.notifyDriveChanged(projectId, drive);
  }

  /**
   * (C-12 sidecar) Aviso UNICO da faixa de design. Disparado pelo onPhaseChanged
   * ao entrar na fase do Open Design Studio sob drive dev-v2. O design e 100% do
   * humano: ele escolhe provider+modelo, inicia a geracao e aprova o layout (lock).
   * O orquestrador DORME na faixa (NAO inicia o Open Design). Avisa no chat
   * (pushAssistantMessage) e no Telegram (condicional via notifyTelegramHandoff -
   * so envia se a flag notifyOnDriveHandoff estiver ON e o bot rodando), UMA vez:
   * o flag rt.designBandAnnounced impede repetir a cada phase-changed da faixa.
   */
  private announceDesignBand(projectId: string, rt: DriveRuntimeState): void {
    if (rt.designBandAnnounced) return;
    rt.designBandAnnounced = true;
    const message =
      'Agora e a parte do design e ela e sua: escolha o provider/modelo, inicie a ' +
      'geracao e aprove o layout na pagina Pipeline. Eu nao conduzo essa parte; ' +
      'assim que voce aprovar o layout, retomo a conducao automaticamente.';
    const sessionId = rt.drive.sessionId;
    if (sessionId) {
      pushAssistantMessage(sessionId, message, { getWindow: this.getWindow });
    }
    this.notifyTelegramHandoff(message);
    logger.info({ projectId }, 'announceDesignBand: design band announced (once)');
  }

  /**
   * (c) fase requiresHuman: anuncia "essa fase e tua", cede o volante
   * temporariamente (handoff:'temporary', awaiting-human). Quando o humano
   * aprovar, o pipeline:phase-changed resultante e mais um evento que o
   * coordenador pega e retoma (via resumeDrive disparado pela UI/IPC, ou pelo
   * proximo evento se ainda estivermos no Map).
   */
  private handoffTemporary(projectId: string, rt: DriveRuntimeState, phase: number): void {
    const project = getHarnessProject(projectId);
    const phaseName =
      getPhasesForProject({ pipelineType: project?.pipelineType }).find((p) => p.number === phase)
        ?.name ?? `Fase ${phase}`;
    const sessionId = rt.drive.sessionId;
    if (sessionId) {
      pushAssistantMessage(
        sessionId,
        `A fase ${phase} - ${phaseName} e sua: e o design visual, que eu nao conduzo. ` +
          `Faca e aprove na pagina Pipeline; assim que voce concluir, eu retomo a conducao automaticamente.`,
        { getWindow: this.getWindow },
      );
      // (C-08) Limpa o relogio do chat lane ao ceder temporariamente (awaiting-human).
      pushDrivePaused(sessionId, { getWindow: this.getWindow });
    }
    // (Parte D) Cessao temporaria = drive pausa (awaiting-human): cancela o tick.
    // O auto-resume (maybeAutoResumeFromTemporaryHandoff -> resumeDrive) re-arma.
    if (rt.tickTimer) clearTimeout(rt.tickTimer);
    rt.tickTimer = null;
    const drive = setDriveState(projectId, {
      status: 'awaiting-human',
      handoff: 'temporary',
    });
    rt.drive = drive;
    rt.reacting = false;
    // (FX2-a) Guarda a fase que disparou a cessao para o AUTO-RESUME: quando o
    // pipeline avancar para alem dela (humano concluiu), retomamos sozinhos.
    rt.handoffTemporaryPhase = phase;
    logger.info({ projectId, phase }, 'handoffTemporary: requiresHuman phase ceded to human');
    this.notifyDriveChanged(projectId, drive);
  }

  private handleTerminal(
    projectId: string,
    rt: DriveRuntimeState,
    status: string,
    payload: PhaseChangedPayload,
  ): void {
    const sessionId = rt.drive.sessionId;
    if (sessionId) {
      const project = getHarnessProject(projectId);
      const name = project?.name ?? projectId;
      let msg: string;
      if (status === 'failed') {
        msg = `O pipeline "${name}" falhou${payload.phase != null ? ` na fase ${payload.phase}` : ''}. Quer que eu investigue ou prefere assumir?`;
      } else if (status === 'aborted') {
        msg = `O pipeline "${name}" foi abortado. O drive encerrou.`;
      } else {
        msg = `O pipeline "${name}" concluiu. O drive encerrou.`;
      }
      pushAssistantMessage(sessionId, msg, { getWindow: this.getWindow });
    }

    // (S7-a) Fecha QUALQUER bloco pipeline ainda aberto. No terminal o engine
    // emite phase:null, entao percorremos todos os blocos abertos do projeto.
    const closeStatus: NonNullable<LiveActivityEvent['status']> =
      status === 'failed' ? 'error' : status === 'aborted' ? 'stopped' : 'done';
    for (const openPhase of Array.from(rt.activityPhaseStart.keys())) {
      this.recordPipelineBlockEnd(rt, projectId, openPhase, closeStatus);
    }

    // (Parte B) No terminal cancelamos qualquer greeting-gate pendente do projeto
    // para nao vazar timers (o pipe acabou; nenhum greeting daquela fase vira mais).
    this.clearGreetingGatesForProject(projectId);

    // done/aborted/completed: encerra o drive. failed: pausa para decisao do humano.
    if (status === 'failed') {
      // (Parte D) Cancela o tick: a fase falhou, o drive vai para awaiting-human;
      // a rede final nao roda enquanto pausado (liveStateOf retorna null). O
      // resumeDrive re-arma se o humano retomar.
      if (rt.tickTimer) clearTimeout(rt.tickTimer);
      rt.tickTimer = null;
      // (C-08) Limpa o relogio do chat lane ao pausar por falha (awaiting-human).
      if (sessionId) pushDrivePaused(sessionId, { getWindow: this.getWindow });
      const drive = setDriveState(projectId, { status: 'awaiting-human' });
      rt.drive = drive;
      rt.reacting = false;
      this.notifyDriveChanged(projectId, drive);
    } else {
      this.stopDrive(projectId, `terminal:${status}`);
    }
  }

  /**
   * (C-13) CONCLUSAO do pipeline -> turno do orquestrador que RESUMA a entrega.
   *
   * Listener SEPARADO/global (nao depende de drive vivo no projeto): o stopDrive
   * de "iniciar desenvolvimento" (C-02) ja apagou o rt quando o loop coder/evaluator
   * comecou, e a conclusao chega depois. Por isso lemos a sessionId PERSISTIDA
   * (config.drive.sessionId via getDriveState) - sobrevive ao stopDrive (que so
   * troca o status para 'stopped'; nao zera o sessionId).
   *
   * Aceita os DOIS status terminais de conclusao bem-sucedida que o engine empurra
   * (completePipeline, lifecycle.ts): 'pipeline-completed' (runSprint/acceptSprint/
   * advanceToNextPhase) E 'completed' (advancePhase, rev11). EXIGE phase===null: e
   * o discriminador que separa a conclusao REAL (completePipeline sempre emite
   * phase:null) do efeito colateral do Design Lock, que tambem emite status
   * 'completed' MAS com phase = a fase do open-design-studio (tabela :829). Sem o
   * phase===null, o lock do OD dispararia um "pipeline concluiu" no meio do pipe.
   *
   * Enfileira UM turno via runOrchestratorTurn (origin system-event, igual aos
   * turnos de drive): o orquestrador escreve o resumo da entrega no chat. O aviso
   * pro Telegram NAO depende do orquestrador (ele nao tem tool de Telegram): e
   * disparado DETERMINISTICAMENTE aqui via notifyTelegramHandoff, reusando o
   * mecanismo do C-12 (notifyDriveHandoff, gated por notifyOnDriveHandoff) - mesmo
   * pattern de escalate/announceDesignBand. ZERO polling: so reage a este evento.
   * O set completionAnnounced garante UMA vez por projeto (chat + Telegram).
   */
  private onPipelineCompleted(payload: PhaseChangedPayload): void {
    const projectId = payload.projectId;
    if (!projectId) return;
    const status = payload.status ?? '';
    if (status !== 'pipeline-completed' && status !== 'completed') return;
    // Discriminador da conclusao REAL vs efeito colateral do Design Lock (que emite
    // 'completed' com phase = fase do OD). completePipeline sempre emite phase:null.
    if (payload.phase !== null && payload.phase !== undefined) return;
    if (this.completionAnnounced.has(projectId)) return;

    // sessionId PERSISTIDA: funciona mesmo apos stopDrive (o rt vivo ja foi apagado
    // quando o loop comecou). So enfileira se houve um drive de orquestrador neste
    // projeto (driver === 'orchestrator' com sessionId); sem isso nao ha a quem/onde
    // mandar o resumo (pipeline rodado sem drive nao aciona o orquestrador).
    const persisted = getDriveState(projectId);
    if (!persisted || persisted.driver !== 'orchestrator' || !persisted.sessionId) {
      return;
    }
    const sessionId = persisted.sessionId;

    this.completionAnnounced.add(projectId);

    const project = getHarnessProject(projectId);
    const name = project?.name ?? projectId;
    const prompt =
      `[evento do sistema] O pipeline "${name}" (${projectId}) acabou de CONCLUIR: ` +
      `todas as fases/sprints terminaram e a entrega esta pronta. Resuma a entrega ` +
      `para o dono em poucas linhas (o que foi feito, onde olhar) e avise-o. NAO chame ` +
      `tools de pipeline (pipeline_reply/approve/escalate): o pipeline ja encerrou e ` +
      `nao ha drive ativo. (O aviso pro Telegram, se configurado, ja sai automatico.)`;

    // (C-13) Aviso DETERMINISTICO pro Telegram da conclusao da entrega. Reusa o
    // mecanismo do C-12 (notifyDriveHandoff, gated por notifyOnDriveHandoff) - mesmo
    // pattern de escalate/announceDesignBand. NAO depende do orquestrador ter tool de
    // Telegram (ele nao tem): o turno do chat resume a entrega, este disparo garante
    // o canal Telegram. Dentro do guard completionAnnounced -> UMA vez por projeto.
    this.notifyTelegramHandoff(
      `O pipeline "${name}" concluiu. A entrega esta pronta.`,
    );

    // (W2.3) Identidade unica do turno via contador global (sobrevive a stop/
    // re-engage; nunca recicla). drivePhase 0: a conclusao tem phase null no DB,
    // entao o guard F7 (drivePhase < realPhase) fica fail-open (realPhase null) e o
    // turno passa.
    this.globalTurnSeq += 1;
    const driveTurnId = `${projectId}:${this.globalTurnSeq}`;
    logger.info({ projectId, status }, 'onPipelineCompleted: enfileirando turno de resumo da entrega');
    this.runOrchestratorTurn(sessionId, prompt, projectId, 0, driveTurnId);
  }

  // -------------------------------------------------------------------------
  // Helpers.
  // -------------------------------------------------------------------------

  private isTerminalStatus(status: string): boolean {
    return (
      status === 'done' ||
      status === 'aborted' ||
      status === 'pipeline-completed' ||
      status === 'failed'
    );
  }

  private isConversationPhase(projectId: string, phase: number): boolean {
    const project = getHarnessProject(projectId);
    const type = project?.pipelineType;
    return conversationPhasesOf(type).has(phase);
  }

  // -------------------------------------------------------------------------
  // (S7-a) BLOCO PIPELINE na barra de Atividade.
  //
  // Mapeia os eventos pipeline:* do projeto dirigido para `recordActivity` com
  // `kind:'pipeline'` (o painel ja aceita esse kind — parte 1 mergeada). Um bloco
  // por fase: `phase:'start'` (running) no inicio da fase, `phase:'end'` (done +
  // summary) no fim do turno/terminal. `id` estavel por (projeto, fase) -> o
  // renderer faz upsert do MESMO bloco. `turnIndex`: o turno do drive (ultimo
  // turno de user da sessao de drive), agrupando os blocos sob o turno do drive.
  // -------------------------------------------------------------------------

  /** Id estavel do bloco de atividade de uma fase (start e end compartilham). */
  private pipelineActivityId(projectId: string, phase: number): string {
    return `pipeline:${projectId}:phase:${phase}`;
  }

  /** Rotulo "Fase N - <nome>" para o bloco. */
  private pipelinePhaseLabel(pipelineType: string | undefined, phase: number, phaseName?: string): string {
    const name =
      phaseName ??
      getPhasesForProject({ pipelineType }).find((p) => p.number === phase)?.name ??
      `Fase ${phase}`;
    return `Fase ${phase} - ${name}`;
  }

  /**
   * Emite um `LiveActivityEvent` no canal `chat:stream` da sessao do drive,
   * delegando ao sink `recordActivity` (stream + persistencia). O `send` injeta o
   * sessionId no chunk (o chat-store filtra activity por sessao). Fire-and-forget:
   * uma falha aqui NUNCA pode quebrar o coordenador / o drive.
   */
  private emitPipelineActivity(rt: DriveRuntimeState, ev: LiveActivityEvent): void {
    const sessionId = rt.drive.sessionId;
    if (!sessionId) return;
    try {
      const turnIndex = getLatestUserTurnIndex(sessionId);
      const win = this.resolveWindow();
      const send = (chunk: StreamChunk): void => {
        if (win && !win.isDestroyed()) {
          win.webContents.send('chat:stream', { ...chunk, sessionId });
        }
      };
      recordActivity(sessionId, turnIndex, ev, send);
    } catch (err) {
      logger.warn(
        { sessionId, activityId: ev.id, error: (err as Error).message },
        'emitPipelineActivity falhou (drive nao afetado)',
      );
    }
  }

  /**
   * `phase:'start'` do bloco da fase. So dispara no INICIO real da fase
   * (status 'started'/'loop-ready'); idempotente por fase (nao reabre um bloco ja
   * aberto). Carimba o instante de inicio para o `durationMs` do `end`.
   */
  private recordPipelineBlockStart(
    rt: DriveRuntimeState,
    payload: PhaseChangedPayload,
    status: string,
  ): void {
    if (status !== 'started' && status !== 'loop-ready') return;
    const phase = typeof payload.phase === 'number' ? payload.phase : null;
    if (phase === null) return;
    // Idempotente: se ja ha um bloco aberto para esta fase, nao reabre.
    if (rt.activityPhaseStart.has(phase)) return;

    const project = getHarnessProject(payload.projectId ?? '');
    const startedAt = new Date().toISOString();
    rt.activityPhaseStart.set(phase, startedAt);

    this.emitPipelineActivity(rt, {
      id: this.pipelineActivityId(payload.projectId ?? '', phase),
      kind: 'pipeline',
      phase: 'start',
      label: this.pipelinePhaseLabel(project?.pipelineType, phase, payload.phaseName),
      status: 'running',
      startedAt,
      // I2: projectId fim-a-fim, habilita o clique do bloco no painel.
      projectId: payload.projectId,
    });
  }

  /**
   * `phase:'end'` do bloco da fase (done/error/stopped) + summary. No-op se nao
   * houver bloco aberto para a fase. Limpa o registro de inicio.
   */
  private recordPipelineBlockEnd(
    rt: DriveRuntimeState,
    projectId: string,
    phase: number,
    status: NonNullable<LiveActivityEvent['status']>,
  ): void {
    const startedAt = rt.activityPhaseStart.get(phase);
    if (!startedAt) return; // sem start correspondente -> nada a fechar
    rt.activityPhaseStart.delete(phase);

    const project = getHarnessProject(projectId);
    const endedAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.parse(endedAt) - Date.parse(startedAt));
    const summary =
      status === 'done'
        ? 'fase concluida'
        : status === 'error'
          ? 'fase falhou'
          : 'fase interrompida';

    this.emitPipelineActivity(rt, {
      id: this.pipelineActivityId(projectId, phase),
      kind: 'pipeline',
      phase: 'end',
      label: this.pipelinePhaseLabel(project?.pipelineType, phase),
      status,
      summary,
      endedAt,
      durationMs,
      // I2: projectId fim-a-fim, habilita o clique do bloco no painel.
      projectId,
    });
  }

  /**
   * (I5) True se `phase` e a fase do Open Design Studio de um projeto dev-v2.
   * Resolvida por AGENTID na tabela de fases (renumeracao-safe, mesmo padrao do
   * requiresHuman), nunca por numero hardcoded.
   */
  private isOpenDesignStudioPhase(projectId: string, phase: number): boolean {
    const project = getHarnessProject(projectId);
    if (project?.pipelineType !== 'development-v2') return false;
    const def = getPhasesForProject({ pipelineType: project.pipelineType }).find(
      (p) => p.number === phase,
    );
    return def?.agentId === 'open-design-studio';
  }

  /**
   * (C-05) True se `phase` e a fase de geracao da Spec do dev-v2 (loop
   * builder<->validator). Resolvida por AGENTID na tabela de fases (renumeracao-safe,
   * mesmo padrao do isOpenDesignStudioPhase), NUNCA por numero hardcoded.
   *
   * Essa fase e SIMULTANEAMENTE auto (DEVELOPMENT_V2_AUTO_PHASES) e conversacional
   * (CONVERSATION_OVER_AUTO_OVERRIDES['development-v2']): durante o loop o handler
   * emite statuses intermediarios (started/running/spec-builder-running/
   * spec-validator-running) e so abre a revisao conversacional no fim
   * (awaiting-spec-review). Como isConversationPhase a ve como conversacional, o
   * coordinator armaria o greeting-gate na ENTRADA da fase e o estouro do timeout
   * escalaria o drive a toa (BUG-09). Este helper isola a fase para silencia-la
   * por STATUS ate o review (ver isDevV2SpecLoopActive).
   */
  private isDevV2SpecLoopPhase(projectId: string, phase: number): boolean {
    const project = getHarnessProject(projectId);
    if (project?.pipelineType !== 'development-v2') return false;
    const def = getPhasesForProject({ pipelineType: project.pipelineType }).find(
      (p) => p.number === phase,
    );
    return def?.agentId === 'pipe2-spec-builder';
  }

  /**
   * (C-05) True se `phase` e a fase da Spec do dev-v2 E o `status` ainda e de LOOP
   * (qualquer coisa diferente de 'awaiting-spec-review'). Quando true, o coordinator
   * trata a fase como AUTO: NAO arma o greeting-gate e NAO semeia turno do
   * orquestrador. Quando o handler emite o gate de revisao (awaiting-spec-review,
   * development-v2.ts:674) este helper passa a retornar false e a fase volta a ser
   * conversacional normal (o turno de review dispara).
   *
   * O conjunto de status de loop e ABERTO de proposito (negacao de
   * 'awaiting-spec-review' em vez de allow-list de started/running/
   * spec-builder-running/spec-validator-running): qualquer status intermediario
   * futuro do loop fica silenciado por construcao; so o gate de review acorda o
   * drive.
   */
  private isDevV2SpecLoopActive(projectId: string, phase: number, status: string): boolean {
    return status !== 'awaiting-spec-review' && this.isDevV2SpecLoopPhase(projectId, phase);
  }

  /**
   * (Parte D / D-T3) True se `phase` e uma fase de TIPO loop (coder/evaluator) no
   * pipelineType do projeto. Resolvida por PhaseDefinition.type na tabela de fases
   * (renumeracao-safe, mesmo padrao do isOpenDesignStudioPhase), NUNCA por numero
   * hardcoded. E o gatilho do desligamento do tick no "Iniciar desenvolvimento".
   */
  private isLoopPhase(projectId: string, phase: number): boolean {
    const project = getHarnessProject(projectId);
    const def = getPhasesForProject({ pipelineType: project?.pipelineType }).find(
      (p) => p.number === phase,
    );
    return def?.type === 'loop';
  }

  // -------------------------------------------------------------------------
  // (Parte D / SPRINT-D) TICK DE RECONCILIACAO: a rede FINAL.
  //
  // Por projeto em drive, um turno de VERIFICACAO barato roda a cada 5 min
  // (DRIVE_TICK_INTERVAL_MS, FIXO). Cobre o caso patologico de um webhook que
  // nunca chega: sem o tick, se o engine deixar de emitir o phase-changed/stream
  // de um gate, o motorista dormiria para sempre.
  //
  // CONTRATOS (todos honrados pelo onTick):
  //  - D1 / D-T1: o disparo passa pelo caminho CENTRAL evaluate() ->
  //    fireOrchestratorTurn (NUNCA um caminho paralelo direto). O onTick seta a
  //    flag transitoria `rt.pendingTickTurn` e chama evaluate; o fireOrchestrator-
  //    Turn consome a flag e troca SO o TEXTO do prompt (buildTickPrompt em vez de
  //    buildSeededPrompt). Assim o tick HERDA DE FATO os 3 STOP gates anti-runaway,
  //    o handoff requiresHuman, o one-in-flight e o greeting-gate do evaluate.
  //  - D1.1 / D-T2: fase OD (C-03, faixa silenciosa) -> NO-OP TOTAL (nao dispara,
  //    nao conta ocioso, nao reseta). A fase do design e 100% do dono na UI.
  //  - D2 / D-T3: transicao para fase tipo loop ("Iniciar desenvolvimento") desliga
  //    o tick (resolvido em onPhaseChanged por PhaseDefinition.type, nunca numero).
  //  - D3 / D-T4: 3 ticks OCIOSOS consecutivos desligam (snapshot DB-first identico);
  //    EVENTO REAL reseta o contador, EXCETO sinais do PROPRIO tick (tickTurnIds).
  //  - D4 / D-T5: gate one-in-flight -> o tick PULA (no-op; NAO arma pendingFollowup,
  //    para nao virar fila de rondas). Coberto duas vezes: o onTick pula antes de
  //    fireTickTurn, e o proprio fireOrchestratorTurn nao arma followup quando
  //    pendingTickTurn esta setado. Nunca fura o greeting-gate (o evaluate cobre).
  //
  // ANTI-RUNAWAY (correcao do finding P1, spec linha 389): o disparo de tick passa
  // pelo evaluate, entao os 3 STOP gates (DRIVE_TOKEN_BUDGET, MAX_TURNS_PER_DRIVE,
  // MAX_ORCHESTRATOR_TURNS_PER_PHASE) e o handoff requiresHuman valem PARA o tick:
  // um tick com turnsThisDrive>=60, turnsThisPhase>=15 ou acima do budget de tokens
  // NAO dispara: o evaluate escala+para, igual a qualquer outro caminho. Alem disso,
  // a ronda no-op CONTA um turno em turnsThisPhase/turnsThisDrive como qualquer
  // turno, e o desligamento por OCIOSIDADE (D3, 3 ticks) corta o ciclo bem antes do
  // teto por-fase (15) ou global (60): entao rondas legitimas no-op nem chegam
  // perto do STOP. Em fases longas e ATIVAS (muitos eventos reais resetando o
  // ocioso) os turnos somam, mas ai sao turnos PRODUTIVOS do proprio fluxo; o tick
  // e oportunista e raro (1 a cada 5 min). Decisao: NAO dar tratamento especial ao
  // turno de tick nos contadores; o anti-runaway central ja e a rede certa.
  // -------------------------------------------------------------------------

  /**
   * (D1) Arma (ou re-arma) o tick de reconciliacao de `projectId`. Idempotente:
   * cancela o timer antigo do rt antes de criar o novo e zera o estado de
   * ociosidade (contador + snapshot). No-op se o projeto nao tem rt vivo dirigindo.
   */
  private armTick(projectId: string): void {
    const rt = this.states.get(projectId);
    if (!rt) return;
    if (rt.tickTimer) clearTimeout(rt.tickTimer);
    rt.tickIdleCount = 0;
    rt.tickLastSnapshot = null;
    rt.tickTimer = setTimeout(() => {
      this.onTick(projectId);
    }, DRIVE_TICK_INTERVAL_MS);
  }

  /**
   * (D2/D3) Desliga o tick de `projectId` (cancela o timer, zera o estado de
   * ociosidade). O drive CONTINUA (so a rede final dorme). Idempotente.
   */
  private clearTick(projectId: string, reason: string): void {
    const rt = this.states.get(projectId);
    if (!rt) return;
    if (rt.tickTimer) {
      clearTimeout(rt.tickTimer);
      logger.info({ projectId, reason }, 'clearTick: tick de reconciliacao desligado (drive segue)');
    }
    rt.tickTimer = null;
    rt.tickIdleCount = 0;
    rt.tickLastSnapshot = null;
  }

  /**
   * (D3) RESETA o contador de ociosos por EVENTO REAL (transicao real, gate/pergunta
   * aberto, human-message, sprint-complete, erro/stall). NAO chamado pelos sinais do
   * PROPRIO tick (D-T4: esses sao filtrados no onDriveTurnComplete/onDriveTurnUsage).
   * No-op se o tick nem esta armado (rede final ja desligada). Zera tambem o snapshot
   * para o proximo tick comparar contra o estado FRESCO pos-evento.
   */
  private resetTickIdle(projectId: string): void {
    const rt = this.states.get(projectId);
    if (!rt || rt.tickTimer === null) return;
    rt.tickIdleCount = 0;
    rt.tickLastSnapshot = null;
  }

  /**
   * (D3) Snapshot de OCIOSIDADE lido DB-first (a MESMA precedencia do inspect/
   * reconcileWithDb): fase corrente + gate/pergunta pendente (cache de phase-changed)
   * + status do projeto. String canonica; dois ticks com o mesmo snapshot = ociosos.
   * "Ultima atividade" e capturada por (fase, gate aberto, status): qualquer avanco
   * real muda um desses (e o reset por evento real cobre o resto).
   */
  private computeIdleSnapshot(projectId: string): string {
    const project = getHarnessProject(projectId);
    if (!project) return 'no-project';
    const dbPhase =
      project.pipelineCurrentPhase ?? project.pipelineStartPhase ?? null;
    const cached = getCachedPhaseChanged(projectId);
    const gateOpen =
      cached !== null &&
      cached.phase === dbPhase &&
      (cached.awaitingUser === true ||
        cached.status === 'awaiting-dev-confirmation' ||
        cached.status === 'awaiting-spec-review' ||
        cached.status === 'awaiting-input');
    return `phase=${dbPhase ?? '-'}|status=${project.status}|gate=${gateOpen ? '1' : '0'}`;
  }

  /**
   * (Parte D / D1-D5) Handler do tick: roda a cada DRIVE_TICK_INTERVAL_MS por
   * projeto em drive. Re-arma o proximo tick no FIM (cadeia de setTimeout, nao
   * setInterval, para o re-arme respeitar o desligamento). Ordem dos gates:
   *  1. drive vivo? (liveStateOf) - senao cancela o tick e sai (drive parou/pausou).
   *  2. terminal no DB? - cancela e sai (o handleTerminal cuidara do resto).
   *  3. (D-T2 / C-03) fase OD? - NO-OP TOTAL (nao dispara, nao conta ocioso, nao
   *     reseta); re-arma e sai. Faixa silenciosa: a fase do design e do dono na UI.
   *  4. (D-T5) turno em voo (one-in-flight fresco)? - PULA (no-op, sem pendingFollowup);
   *     re-arma e sai. NAO conta ociosidade (nao houve ronda efetiva).
   *  5. (D-T4) snapshot de ociosidade igual ao anterior? incrementa o contador; ao
   *     bater DRIVE_TICK_MAX_IDLE, DESLIGA o tick e sai (sem disparar a ronda). Senao
   *     atualiza o snapshot, zera/segue o contador e dispara a RONDA via evaluate com
   *     prompt de tick. Re-arma no fim.
   */
  private onTick(projectId: string): void {
    const rt = this.liveStateOf(projectId);
    if (!rt) {
      // Drive parou/pausou (awaiting-human/stopped) entre o arm e o disparo:
      // cancela o tick e sai. O resume re-arma.
      this.clearTick(projectId, 'tick:drive-not-driving');
      return;
    }

    const project = getHarnessProject(projectId);
    if (!project || this.isTerminalStatus(project.status)) {
      this.clearTick(projectId, 'tick:terminal');
      return;
    }

    const phase =
      project.pipelineCurrentPhase ?? project.pipelineStartPhase ?? rt.lastTurnPhase ?? null;

    // (C-03 / D-T2) Faixa silenciosa do design: NO-OP TOTAL na fase do Open Design
    // Studio. Nao dispara, NAO conta ocioso, NAO reseta nada. A fase OD e 100% do
    // humano ate o lock; o tick nunca semeia nela (re-arma e sai).
    if (phase !== null && this.isOpenDesignStudioPhase(projectId, phase)) {
      logger.info({ projectId, phase }, 'onTick: fase OD (faixa silenciosa), no-op total; re-armando');
      this.rearmTick(projectId);
      return;
    }

    // (D-T5) Gate one-in-flight: ha turno em voo fresco -> PULA (no-op). NAO arma
    // pendingFollowup (nao vira fila de rondas) e NAO conta ociosidade (nao houve
    // ronda efetiva; foi so um pulo oportunista).
    if (
      rt.turnInFlightSince !== null &&
      Date.now() - rt.turnInFlightSince < TURN_INFLIGHT_TIMEOUT_MS
    ) {
      logger.info({ projectId, phase }, 'onTick: turno em voo, tick pula (one-in-flight); re-armando');
      this.rearmTick(projectId);
      return;
    }

    // (D-T4) Anti-polling: snapshot DB-first identico ao do tick anterior = OCIOSO.
    const snapshot = this.computeIdleSnapshot(projectId);
    if (rt.tickLastSnapshot !== null && rt.tickLastSnapshot === snapshot) {
      rt.tickIdleCount += 1;
      logger.info(
        { projectId, phase, idleCount: rt.tickIdleCount, snapshot },
        'onTick: tick OCIOSO (snapshot identico ao anterior)',
      );
      if (rt.tickIdleCount >= DRIVE_TICK_MAX_IDLE) {
        // 3 ticks ociosos consecutivos: a rede final dorme. O drive segue (eventos
        // reais ainda acordam o motorista; so o timer periodico para).
        this.clearTick(projectId, `tick:idle-${rt.tickIdleCount}`);
        return;
      }
      // Ainda nao bateu o teto: nao dispara a ronda (estado nao mudou), so re-arma.
      this.rearmTick(projectId);
      return;
    }

    // Estado MUDOU (ou 1o tick): registra o snapshot, zera o contador de ociosos e
    // dispara a RONDA. O snapshot novo serve de base para o proximo tick comparar.
    rt.tickLastSnapshot = snapshot;
    rt.tickIdleCount = 0;
    this.fireTickTurn(projectId, rt);
    // (Parte D / D1) So re-arma se o drive AINDA esta dirigindo apos o disparo. O
    // evaluate interno do tick pode pausar o drive por um caminho NON-STOP (greeting
    // timedOut -> escalate; requiresHuman -> handoffTemporary) ou para-lo (anti-runaway
    // STOP / budget). Esses caminhos ja cancelam o tickTimer; re-armar aqui criaria um
    // timer ZUMBI num drive pausado, contrariando o contrato D1 (cancelar nos
    // desligamentos). liveStateOf so retorna o rt se status==='driving' (cobre
    // awaiting-human do escalate/handoffTemporary E stopped/removido do stopDrive); um
    // resumeDrive futuro re-arma o tick quando o drive voltar a dirigir.
    if (this.liveStateOf(projectId)) {
      this.rearmTick(projectId);
    }
  }

  /**
   * (D1) Re-arma SO o timer do proximo tick (cadeia de setTimeout), sem mexer no
   * contador/snapshot de ociosidade (diferente de armTick, que zera tudo). No-op se
   * o tick foi desligado nesse meio tempo (rt ausente ou tickTimer ja limpo por um
   * clearTick concorrente).
   */
  private rearmTick(projectId: string): void {
    const rt = this.states.get(projectId);
    if (!rt) return;
    if (rt.tickTimer) clearTimeout(rt.tickTimer);
    rt.tickTimer = setTimeout(() => {
      this.onTick(projectId);
    }, DRIVE_TICK_INTERVAL_MS);
  }

  /**
   * (D1 / D-T1) Dispara a RONDA de verificacao do tick pelo caminho CENTRAL:
   * evaluate() -> fireOrchestratorTurn. NUNCA um caminho paralelo direto.
   *
   * Por que central (correcao do finding P1): o `evaluate` e o UNICO ponto que
   * aplica os 3 STOP gates anti-runaway (DRIVE_TOKEN_BUDGET, MAX_TURNS_PER_DRIVE,
   * MAX_ORCHESTRATOR_TURNS_PER_PHASE) e o handoff requiresHuman. A versao antiga
   * chamava `runOrchestratorTurn` direto e re-implementava SO one-in-flight +
   * reacting + greeting-gate inline, INCREMENTANDO os contadores mas nunca
   * checando os tetos: um tick furava o anti-runaway (turno mesmo com
   * turnsThisDrive>=60 / turnsThisPhase>=15 / acima do budget de tokens) e, no
   * ramo greeting `timedOut`, caia atraves e disparava em vez de escalar.
   *
   * O turno de tick e injetado SEM caminho novo: armamos a flag transitoria
   * `rt.pendingTickTurn`, o `evaluate` corre seus gates (qualquer STOP/handoff/
   * greeting-gate early-returna E limpa a flag), e o `fireOrchestratorTurn`
   * CONSOME a flag, usando `buildTickPrompt` no lugar de `buildSeededPrompt` e
   * marcando o `driveTurnId` em `tickTurnIds` (D-T4). O gate one-in-flight (D-T5)
   * tambem e o do `fireOrchestratorTurn`: turno em voo -> coalesce; mas o onTick
   * ja PULOU esse caso antes (no-op sem pendingFollowup), entao aqui o coalescing
   * praticamente nunca arma residual de tick.
   */
  private fireTickTurn(projectId: string, rt: DriveRuntimeState): void {
    if (!rt.drive.sessionId) return;

    logger.info({ projectId }, 'fireTickTurn: roteando RONDA de tick pelo evaluate central');

    // (D-T1) Arma a flag ANTES do evaluate; o evaluate decide a fase FRESCA do DB
    // e aplica anti-runaway/handoff/greeting. Como o evaluate e 100% SINCRONO, o
    // unico ponto que alcanca fireOrchestratorTurn nesta chamada e o caminho de
    // disparo normal, que CONSOME a flag (prompt de tick + tickTurnIds). Todos os
    // early-returns (rt.reacting, os 3 STOP anti-runaway, requiresHuman handoff, e
    // os dois ramos do greeting-gate) retornam com a flag ainda armada; o clear
    // AQUI, logo apos o evaluate retornar, e a limpeza AUTORITATIVA unica desses
    // casos (nao precisa espalhar clears por cada branch). Um pendingFollowup
    // 'greeting-gate' armado no branch in-flight so dispara num evento FUTURO, ja
    // com a flag em false, entao um turno real posterior nunca e mal-rotulado.
    rt.pendingTickTurn = true;
    this.evaluate(projectId, rt, { phase: rt.lastTurnPhase, status: 'tick' });
    rt.pendingTickTurn = false;
  }

  /**
   * (D1) Prompt do TICK de reconciliacao: DISTINTO do buildSeededPrompt. Contrato:
   * ronda periodica de verificacao; se alguma fase espera acao do motorista (gate,
   * OD, erro/stall) ele age, senao ENCERRA sem fazer nada. Curto e barato.
   *
   * Visibilidade PUBLICA so para o teste de contrato (drive-tick.test.ts checa o
   * prompt distinto). Fora dos testes o unico caller e fireTickTurn.
   */
  buildTickPrompt(
    project: NonNullable<ReturnType<typeof getHarnessProject>>,
    phase: number,
    mode: 'semi' | 'full',
  ): string {
    const phaseDef = getPhasesForProject({ pipelineType: project.pipelineType }).find(
      (p) => p.number === phase,
    );
    const phaseName = phaseDef?.name ?? `Fase ${phase}`;
    const lines: string[] = [];
    lines.push(
      `[DRIVE DE PIPELINE - RONDA PERIODICA] Verificacao de rotina do pipeline ` +
        `"${project.name}" (id: ${project.id}, tipo: ${project.pipelineType ?? 'development'}).`,
    );
    lines.push(`Fase atual: ${phase} - ${phaseName}.`);
    lines.push('');
    lines.push(
      'Esta e uma RONDA PERIODICA automatica (a cada 5 minutos), nao um evento novo. ' +
        'Rode pipeline_inspect UMA vez e confira se alguma fase espera UMA acao SUA agora:',
    );
    lines.push('- um gate de aprovacao aberto aguardando pipeline_approve/pipeline_reply;');
    lines.push('- um erro/stall que exija escalar para o dono.');
    lines.push('');
    lines.push(
      'Se houver uma acao pendente, AJA agora (respeitando o modo ' +
        `${mode === 'semi' ? 'SEMI: escale gates ao dono' : 'FULL: aprove so gates de baixo risco'}). ` +
        'Se NADA espera por voce, ENCERRE o turno IMEDIATAMENTE sem fazer nada (nao monitore, ' +
        'nao faca polling, nao poste no chat): a proxima ronda ou um evento real te acordam.',
    );
    return lines.join('\n');
  }

  /**
   * (I1) Notifica o renderer que as mensagens persistidas de uma fase mudaram
   * (canal NOVO `pipeline:messages-updated`, R2: aditivo, sem rename). O
   * pipeline-store re-busca o historico via loadPhaseHistory; o re-fetch e
   * idempotente. Fire-and-forget: uma falha aqui NUNCA pode quebrar o
   * coordenador / o drive.
   */
  private notifyMessagesUpdated(projectId: string, phase: number): void {
    try {
      emitIPC('pipeline:messages-updated', { projectId, phase });
    } catch (err) {
      logger.warn(
        { projectId, phase, error: (err as Error).message },
        'notifyMessagesUpdated falhou (drive nao afetado)',
      );
    }
  }

  /**
   * (S8) Notifica o renderer que o DriveState de `projectId` mudou. Broadcast
   * pelo `emitIPC` no canal `drive:state-changed` (NAO comeca com `pipeline:`,
   * entao NAO vai pro bus interno — so pro window). O store leve do driver
   * (renderer) faz upsert do estado por projectId, sem polling. Fire-and-forget:
   * uma falha aqui NUNCA pode quebrar o coordenador / o drive.
   *
   * `drive` pode ser null quando o drive encerrou (Assumir/stop/conclusao): o
   * renderer remove o projeto do mapa e o badge some.
   */
  private notifyDriveChanged(projectId: string, drive: DriveState | null): void {
    try {
      emitIPC('drive:state-changed', { projectId, drive });
    } catch (err) {
      logger.warn(
        { projectId, error: (err as Error).message },
        'notifyDriveChanged falhou (drive nao afetado)',
      );
    }
  }

  /**
   * (C-12) Aviso de handoff do drive pro Telegram. So envia quando o bot esta
   * rodando E a flag `notifyOnDriveHandoff` esta ON (a checagem vive em
   * telegram-bridge.notifyDriveHandoff). Disparado quando o drive cede ao humano
   * (awaiting-human, via escalate) e ao entrar na faixa de design (transition
   * handler). NUNCA quando o orquestrador decide sozinho no FULL (esse caminho nao
   * passa por escalate).
   *
   * Import DINAMICO de proposito: o coordenador NAO depende estaticamente do
   * telegram-bridge (que puxa node-telegram-bot-api). Assim o modulo so e carregado
   * se este caminho rodar de fato. Fire-and-forget: uma falha aqui (ou o Telegram
   * desligado) NUNCA pode quebrar o coordenador / o drive.
   */
  private notifyTelegramHandoff(text: string): void {
    void import('./telegram-bridge')
      .then((mod) => mod.notifyDriveHandoff(text))
      .catch((err) => {
        logger.warn(
          { error: (err as Error).message },
          'notifyTelegramHandoff falhou (drive nao afetado)',
        );
      });
  }

  /** Janela alvo para o `chat:stream`, com fallback single-window (espelha chat-push). */
  private resolveWindow(): BrowserWindow | null {
    try {
      const win = this.getWindow();
      if (win) return win;
    } catch {
      // cai no fallback
    }
    const wins = BrowserWindow.getAllWindows();
    return wins.length > 0 ? wins[0] : null;
  }

  private tokensFromMetrics(metrics: SprintCompletePayload['metrics']): number {
    if (!metrics || typeof metrics !== 'object') return 0;
    const m = metrics as Record<string, unknown>;
    const total = m['totalTokens'];
    if (typeof total === 'number') return total;
    const tin = typeof m['tokensIn'] === 'number' ? (m['tokensIn'] as number) : 0;
    const tout = typeof m['tokensOut'] === 'number' ? (m['tokensOut'] as number) : 0;
    return tin + tout;
  }

  private enforceBudget(projectId: string, rt: DriveRuntimeState): void {
    if (rt.tokensSpent >= DRIVE_TOKEN_BUDGET) {
      this.escalate(
        projectId,
        rt,
        `O drive atingiu o budget de tokens (${DRIVE_TOKEN_BUDGET.toLocaleString('pt-BR')}). ` +
          `Parei por seguranca. Quer que eu continue (responda "retomar") ou prefere assumir?`,
        { stop: true, reason: 'budget' },
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Singleton + acesso (boot em index.ts).
// ---------------------------------------------------------------------------

let _coordinator: PipelineDriveCoordinator | null = null;

/**
 * Inicializa o coordenador (uma vez, no boot). Assina o bus e roda o recovery.
 */
export function initPipelineDriveCoordinator(
  getWindow: () => BrowserWindow | null,
): PipelineDriveCoordinator {
  if (_coordinator) return _coordinator;
  _coordinator = new PipelineDriveCoordinator(getWindow);
  _coordinator.start();
  _coordinator.recoverInterruptedDrives();
  return _coordinator;
}

/** Instancia ativa do coordenador, ou null se ainda nao inicializada. */
export function getPipelineDriveCoordinator(): PipelineDriveCoordinator | null {
  return _coordinator;
}

/** FOR TESTING ONLY. Zera o singleton. */
export function _resetPipelineDriveCoordinatorForTesting(): void {
  if (process.env['NODE_ENV'] !== 'test' && !process.env['VITEST']) {
    throw new Error(
      '_resetPipelineDriveCoordinatorForTesting can only be called in test environment',
    );
  }
  if (_coordinator) _coordinator.stop();
  _coordinator = null;
}
