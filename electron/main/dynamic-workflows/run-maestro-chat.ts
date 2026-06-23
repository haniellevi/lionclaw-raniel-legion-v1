/**
 * dynamic-workflows/run-maestro-chat.ts (SPEC-010, smoke SM-1)
 *
 * "Chat do Maestro QUE AGE". Antes do SM-1 o canal `dynamic-workflow:send-message`
 * so ENFILEIRAVA uma intervencao (adjust-next-node/reply) e NUNCA rodava o Maestro
 * para RESPONDER: a UI ficava "respondendo" para sempre. Este modulo fecha o gap:
 * quando o humano fala no chat do Maestro, o Maestro e RODADO DE VERDADE (pelo
 * executor dedicado lean `executeMaestro`) com o ESTADO do run + a mensagem, e:
 *
 *  (a) ECOA a mensagem do humano no thread (persistida) e, ao final, a resposta
 *      do Maestro (persistida) - trilha auditavel em `dynamic_workflow_messages`;
 *  (b) deixa o Maestro AGIR pelas tools de conducao JA EXISTENTES (o MCP do
 *      dominio dynamic-workflow, injetado pelo `executeMaestro`): aprovar gate,
 *      pausar, retomar, re-planejar, voltar pro coder, trocar agente - tudo
 *      conforme a autonomia/modo de gate (os guardrails vivem no seed do Maestro
 *      e no enforcement das proprias tools, nao aqui).
 *
 * NUNCA TRAVA: o turno SEMPRE fecha. `executeMaestro` ja tem o watchdog de 3min
 * (prova-de-vida); aqui ainda colocamos um TETO DURO (timeout absoluto) + um
 * fallback que SEMPRE emite uma linha `kind: 'narrator'` no stream, mesmo em erro
 * ou timeout. Isso garante que o estado de "respondendo" do renderer (que so limpa
 * quando chega um chunk `kind: 'narrator'` ou um `done`) SEMPRE limpe.
 *
 * Containment: este modulo vive no dominio dynamic-workflow e consome o executor
 * dedicado por IMPORT (`./workflow-maestro-executor`). NAO toca agent-runtime,
 * SDK, pipeline-engine nem permission-guard. Todos os efeitos (persistencia,
 * broadcast, leitura de estado, execucao do Maestro) chegam por INJECAO
 * (`RunMaestroChatDeps`), de modo que o teste roda sob vitest (Node) sem tocar o
 * nativo (better-sqlite3) nem o SDK.
 *
 * CANAL DEDICADO (sec 14.1 / SM-1): este caminho e SEPARADO do composer de
 * intervencao S14. O composer (`send-message` sem marcador) continua ENFILEIRANDO
 * ajuste/reply para o caso "agendar ajuste". O chat do Maestro carrega o marcador
 * `MAESTRO_CHAT_MARKER` no slot de `attachments` (canal tipado que ja chega ao
 * handler), e o handler roteia para ESTE modulo - sem precisar de canal IPC novo
 * nem de tocar preload/types (zona fora do containment do SM-1).
 */

import type { AgentExecutionResult } from '../agent-runtime/types';
import type {
  DynamicWorkflowRun,
  DynamicWorkflowMessage,
  DynamicWorkflowMessageInsertInput,
  DynamicWorkflowStreamChunk,
} from './types';
import type { ExecuteMaestroInput, MaestroIntent } from './workflow-maestro-executor';
import { createLogger } from '../logger';

const logger = createLogger('dynamic-workflow-run-maestro-chat');

/**
 * Marcador (sentinela) carregado no slot `attachments` do canal `send-message`
 * para sinalizar "esta e uma fala do CHAT DO MAESTRO: rode o Maestro de verdade",
 * distinguindo do composer de intervencao S14 (que enfileira ajuste). E um canal
 * tipado que ja chega ao handler IPC (`attachments?: string[]`), entao nao exige
 * preload novo. Reservado: nunca colide com um caminho real de anexo (13.2 ainda
 * nao define anexos do composer).
 */
export const MAESTRO_CHAT_MARKER = '__lionclaw_maestro_chat__';

/** True se a lista de anexos carrega o marcador do chat do Maestro. */
export function isMaestroChatMessage(attachments?: string[]): boolean {
  return Array.isArray(attachments) && attachments.includes(MAESTRO_CHAT_MARKER);
}

/** Teto duro do turno do chat do Maestro (alem do watchdog de 3min do executor). */
export const MAESTRO_CHAT_TIMEOUT_MS = 5 * 60 * 1000;

/** Linha de fallback quando o turno do Maestro nao produz texto / falha / estoura. */
const MAESTRO_FALLBACK_TIMEOUT =
  'Nao consegui concluir a resposta a tempo. O run segue no estado atual: tente de novo ou use os botoes de controle (pausar, retomar, aprovar gate).';
const MAESTRO_FALLBACK_ERROR =
  'Tive um problema ao processar sua mensagem agora. O run segue no estado atual: tente de novo em instantes ou use os botoes de controle.';
const MAESTRO_FALLBACK_EMPTY =
  'Recebi sua mensagem. Sem novidades para relatar agora: o run segue no estado atual.';

/** Subset do snapshot do run que o teste injeta sem montar o snapshot inteiro. */
export interface RunMaestroChatSnapshot {
  status: string;
  currentPhaseId?: string;
  currentNodeId?: string;
  pendingDecision?: { type: string; id?: string; prompt?: string };
  recentEvents: Array<{ type: string; summary: string; at: string }>;
  costActualUsd?: number;
}

/**
 * SM-47: tools de CONTROLE do MCP do dominio que MUDAM o estado do run. Quando
 * uma delas dispara, o Maestro AGIU (nao so respondeu): a narracao precisa
 * relatar o RESULTADO REAL (inspecionado APOS a acao), nunca presumir que a
 * intencao virou resultado. Read/Glob/Grep/inspect sao leitura pura e NAO contam
 * como acao de controle (nao mudam estado).
 */
const MAESTRO_CONTROL_TOOL_SUFFIXES = [
  'approve',
  'abort',
  'intervene',
  'edit_coordinator',
] as const;

/**
 * SM-47: True se o nome da tool (possivelmente prefixado pelo namespace MCP, ex:
 * `mcp__dynamic-workflow__approve`) e uma tool de CONTROLE que muda o estado do
 * run. Casa pelo SUFIXO (token final por `_`/`__`) para nao depender do prefixo
 * exato do servidor MCP do dominio. `inspect` (leitura) NUNCA casa.
 */
export function isMaestroControlTool(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  return MAESTRO_CONTROL_TOOL_SUFFIXES.some(
    (suffix) => lower === suffix || lower.endsWith(`_${suffix}`) || lower.endsWith(`__${suffix}`),
  );
}

/** Dependencias de efeito injetaveis (default: as reais, ligadas no IPC). */
export interface RunMaestroChatDeps {
  /** Leitura do run (CRUD S01). A CRUD real devolve `null`; aceita ambos. */
  getRun: (runId: string) => DynamicWorkflowRun | null | undefined;
  /** Persiste uma mensagem (eco do humano + resposta do Maestro). */
  insertMessage: (input: DynamicWorkflowMessageInsertInput) => DynamicWorkflowMessage;
  /** Historico recente do thread para dar contexto ao Maestro. */
  listMessages: (runId: string) => DynamicWorkflowMessage[];
  /** Broadcast de UM chunk no canal unico `dynamic-workflow:stream`. */
  broadcast: (chunk: DynamicWorkflowStreamChunk) => void;
  /**
   * Roda o Maestro pelo caminho dedicado lean. Default: `executeMaestro` do
   * `workflow-maestro-executor`. O teste injeta um fake e NUNCA toca o SDK.
   */
  runMaestro: (input: ExecuteMaestroInput) => Promise<AgentExecutionResult>;
  /**
   * SM-16: SOMA o custo/duracao da NARRACAO do Maestro ao total do run. A
   * conversa do Maestro custa token (cada turno e uma chamada real ao modelo) e
   * ate o SM-16 esse custo ficava FORA do total do run (so os nodes contavam).
   * Mesma assinatura/efeito do `addRunCost` do runner (getRun + updateRun
   * somando totalCostUsd/totalDurationMs). Idempotencia nao se aplica: cada turno
   * e um custo NOVO (uma chamada distinta ao modelo). Injetavel; o teste passa um
   * fake e nunca toca o DB. Opcional para retrocompat dos testes existentes.
   */
  addRunCost?: (runId: string, addUsd: number, addDurationMs: number) => void;
  /** Monta o snapshot resumido do run (estado para o prompt do Maestro). */
  buildSnapshot: (runId: string) => RunMaestroChatSnapshot | undefined;
  /** Resolve o cwd (run dir / worktree) que confina o Read/Glob/Grep do Maestro. */
  resolveCwd: (runId: string) => string;
  /** Teto duro do turno (ms). Default `MAESTRO_CHAT_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Relogio injetavel (default Date.now), so para ids/log estaveis no teste. */
  now?: () => number;
}

/** Entrada do turno do chat do Maestro. */
export interface RunMaestroChatInput {
  runId: string;
  message: string;
}

/** Resultado: ok (com a resposta efetiva) ou erro de pre-condicao. */
export type RunMaestroChatResult =
  | { ok: true; reply: string; intent: MaestroIntent }
  | { error: string };

/**
 * Heuristica leve de intencao: o chat do Maestro pede ABERTAMENTE para reescrever
 * o workflow / a topologia -> promove o executor para opus (`edit-coordinator`).
 * Caso contrario, conducao/resposta com sonnet (`control`). A decisao final de
 * COMO editar e do Maestro (pela tool transacional); aqui so escolhemos o modelo.
 */
export function detectMaestroIntent(message: string): MaestroIntent {
  const m = message.toLowerCase();
  const editHints = [
    'reescreve',
    'reescrever',
    'edita o workflow',
    'editar o workflow',
    'muda o workflow',
    'mudar o workflow',
    'altera o workflow',
    'alterar o workflow',
    'edita o coordinator',
    'editar o coordinator',
    'muda a topologia',
    'mudar a topologia',
    'altera a topologia',
    'reescreve o js',
    'edita o js',
  ];
  return editHints.some((h) => m.includes(h)) ? 'edit-coordinator' : 'control';
}

/**
 * SM-47: deriva uma linha DETERMINISTICA "Resultado real" comparando o estado do
 * run ANTES e DEPOIS da acao do Maestro, mais qual tool de controle disparou.
 *
 * O bug do SM-47: o Maestro narrava a INTENCAO como se fosse o RESULTADO ("rejeitei
 * e mandei pro planner apos a rodada de replan") mesmo quando NENHUM replan rodou.
 * O modelo nao sabe se a tool foi aceita ou recusada: so o ESTADO REAL do run diz.
 * Esta funcao reinspeciona o snapshot e narra o que DE FATO mudou (status, node,
 * fase, gate reaberto, eventos novos como planner-replan), sem presumir nada.
 *
 * Retorna `undefined` quando NENHUMA tool de controle disparou (o Maestro so
 * respondeu/leu) - nesse caso nao ha "resultado de acao" a relatar e a resposta do
 * modelo fica intacta.
 */
export function deriveRealOutcome(
  controlToolsFired: string[],
  before: RunMaestroChatSnapshot | undefined,
  after: RunMaestroChatSnapshot | undefined,
): string | undefined {
  if (controlToolsFired.length === 0) return undefined;

  // `parts` = relato final. `changes` = SO mudancas REAIS (status/node/fase/gate/
  // evento novo). A distincao importa: o `status segue X` e contexto, NAO prova de
  // que a acao surtiu efeito. Se nenhuma `change` real ocorrer, relatamos isso com
  // honestidade (em vez de deixar so o `status segue X` dando falsa sensacao de
  // desfecho - exatamente o bug do SM-47).
  const parts: string[] = [];
  let changes = 0;

  // Mudanca de status (ex: running -> blocked quando um gate reabre; -> aborted;
  // -> delivered/completed). E o sinal mais forte do efeito real.
  if (before && after && before.status !== after.status) {
    parts.push(`status mudou de ${before.status} para ${after.status}`);
    changes += 1;
  } else if (after) {
    parts.push(`status segue ${after.status}`);
  }

  // Mudanca de node/fase em foco (ex: voltou para um planner-replan, ou avancou).
  if (before?.currentNodeId !== after?.currentNodeId && after?.currentNodeId) {
    parts.push(`node atual agora e ${after.currentNodeId}`);
    changes += 1;
  }
  if (before?.currentPhaseId !== after?.currentPhaseId && after?.currentPhaseId) {
    parts.push(`fase atual agora e ${after.currentPhaseId}`);
    changes += 1;
  }

  // Gate: reaberto (decisao pendente nova/persistiu) ou resolvido (sumiu).
  const beforePd = before?.pendingDecision;
  const afterPd = after?.pendingDecision;
  if (!beforePd && afterPd) {
    parts.push(`abriu uma decisao pendente: ${afterPd.type}${afterPd.id ? ` (${afterPd.id})` : ''}`);
    changes += 1;
  } else if (beforePd && !afterPd) {
    parts.push(`a decisao pendente anterior (${beforePd.type}) foi resolvida`);
    changes += 1;
  } else if (beforePd && afterPd && beforePd.id !== afterPd.id) {
    parts.push(
      `a decisao pendente mudou para ${afterPd.type}${afterPd.id ? ` (${afterPd.id})` : ''}`,
    );
    changes += 1;
  }

  // Eventos NOVOS surgidos apos a acao (ex: planner-replan iniciado/concluido,
  // gate reaberto, abort). Compara pelo carimbo `at` + summary para nao repetir os
  // que ja existiam antes da acao.
  const newEvents = diffRecentEvents(before?.recentEvents, after?.recentEvents);
  if (newEvents.length > 0) {
    const rendered = newEvents
      .slice(-4)
      .map((e) => `[${e.type}] ${e.summary}`)
      .join('; ');
    parts.push(`eventos apos a acao: ${rendered}`);
    changes += 1;
  }

  if (changes === 0) {
    // Tool de controle disparou mas o estado observavel nao mudou: relata isso com
    // honestidade em vez de presumir sucesso (ex: replan pedido mas nao executou).
    parts.push('nenhuma mudanca observavel de estado apos a acao');
  }

  return `Resultado real (estado do run apos a acao): ${parts.join('; ')}.`;
}

/**
 * SM-47: eventos presentes no snapshot DEPOIS que nao estavam no de ANTES. Casa
 * pela chave `${at}|${type}|${summary}` (recentEvents e append-only com carimbo
 * temporal), entao "novo" = nao visto no before. Defensivo contra listas ausentes.
 */
function diffRecentEvents(
  before: RunMaestroChatSnapshot['recentEvents'] | undefined,
  after: RunMaestroChatSnapshot['recentEvents'] | undefined,
): RunMaestroChatSnapshot['recentEvents'] {
  const afterList = Array.isArray(after) ? after : [];
  if (afterList.length === 0) return [];
  const seen = new Set(
    (Array.isArray(before) ? before : []).map((e) => `${e.at}|${e.type}|${e.summary}`),
  );
  return afterList.filter((e) => !seen.has(`${e.at}|${e.type}|${e.summary}`));
}

/** Resumo textual e CURTO do estado do run para o prompt do Maestro. */
function renderSnapshot(snap: RunMaestroChatSnapshot | undefined): string {
  if (!snap) return 'Estado do run: indisponivel no momento.';
  const lines: string[] = [];
  lines.push(`status: ${snap.status}`);
  if (snap.currentPhaseId) lines.push(`fase atual: ${snap.currentPhaseId}`);
  if (snap.currentNodeId) lines.push(`node atual: ${snap.currentNodeId}`);
  if (typeof snap.costActualUsd === 'number') {
    lines.push(`custo ate agora (USD): ${snap.costActualUsd.toFixed(4)}`);
  }
  if (snap.pendingDecision) {
    const pd = snap.pendingDecision;
    const target = pd.id ? ` (${pd.id})` : '';
    const detail = pd.prompt ? `: ${pd.prompt}` : '';
    lines.push(`decisao pendente: ${pd.type}${target}${detail}`);
  }
  if (snap.recentEvents.length > 0) {
    const recent = snap.recentEvents
      .slice(-8)
      .map((e) => `- [${e.type}] ${e.summary}`)
      .join('\n');
    lines.push(`eventos recentes:\n${recent}`);
  }
  return lines.join('\n');
}

/** Ultimas trocas do thread do Maestro/humano para dar continuidade. */
function renderHistory(messages: DynamicWorkflowMessage[]): string {
  // So o chat do Maestro (humano <-> maestro), ignorando ruido de agente/runner.
  const relevant = messages.filter(
    (m) => m.kind === 'maestro-chat' || m.kind === 'maestro-reply',
  );
  if (relevant.length === 0) return '';
  const tail = relevant.slice(-8);
  const rendered = tail
    .map((m) => {
      const who = m.role === 'user' ? 'Humano' : 'Maestro';
      return `${who}: ${m.content}`;
    })
    .join('\n');
  return `\n\n## Conversa recente (mais antiga -> mais nova)\n${rendered}`;
}

/** Monta o prompt da vez: estado do run + historico + a fala do humano. */
export function buildMaestroChatPrompt(
  message: string,
  snap: RunMaestroChatSnapshot | undefined,
  history: DynamicWorkflowMessage[],
): string {
  return [
    'O humano falou com voce no chat do run. Leia o estado atual e responda em',
    'portugues do Brasil de forma concisa.',
    '',
    'SM-21 (voce e o plano de controle que AGE): se a fala carrega uma INTENCAO DE',
    'CONTROLE, a palavra do humano JA veio - voce EXECUTA chamando a tool, nao manda',
    'ele clicar em botao. Mapa:',
    '- "aprova" / "aprova o plano" / "aprova a entrega" / "pode mergear" ->',
    '  dynamic_workflow_approve (approve) em QUALQUER gate, incluindo entrega/merge:',
    '  a palavra do humano no chat E o aval, voce EXECUTA (igual ao Claude Code agindo',
    '  a partir do meu aval). Confirme o resultado REAL (mergeou, ou o motivo da recusa).',
    '- "rejeita e refaz" / "replaneja" / "lanca mais validadores" (no plano) ->',
    '  dynamic_workflow_approve com replan=true (volta pro planner com os findings,',
    '  NUNCA mata o run). Mais validadores numa sprint de dev: adjust-next-node ou',
    '  edit_coordinator.',
    '- "pausa" -> intervene pause; "retoma" -> intervene resume.',
    '- "aborta" / "para" -> dynamic_workflow_abort (PARA mas PRESERVA tudo, recuperavel).',
    '- "troca o agente do node X por Y" -> intervene switch-agent (nodeId/newAgentId/reason).',
    '- "reescreve o workflow / muda a topologia" -> dynamic_workflow_edit_coordinator.',
    'Use dynamic_workflow_inspect antes de agir quando precisar do estado, e confirme o',
    'resultado REAL da acao (sucesso ou o motivo da recusa). REGRA MAXIMA: nenhuma acao',
    'pode perder trabalho - so o delete explicito do humano apaga.',
    '',
    '## Estado atual do run',
    renderSnapshot(snap),
    renderHistory(history),
    '',
    '## Mensagem do humano',
    message,
  ].join('\n');
}

/**
 * Roda UM turno do chat do Maestro. Persiste o eco do humano, executa o Maestro
 * (com teto duro), faz streaming da resposta como `kind: 'narrator'`, persiste a
 * resposta final e SEMPRE fecha (sucesso, vazio, erro ou timeout emitem uma linha
 * `kind: 'narrator'`, garantindo que o "respondendo" do renderer limpe).
 */
export async function runMaestroChat(
  input: RunMaestroChatInput,
  deps: RunMaestroChatDeps,
): Promise<RunMaestroChatResult> {
  const { runId } = input;
  const message = (input.message ?? '').trim();
  if (message.length === 0) return { error: 'mensagem vazia' };

  const run = deps.getRun(runId);
  if (!run) return { error: `run nao encontrado: ${runId}` };

  // (a) ECO do humano no thread (persistido). Best-effort: falha de persistencia
  // nao impede rodar o Maestro (o eco otimista ja apareceu no renderer).
  try {
    deps.insertMessage({
      runId,
      role: 'user',
      source: 'human',
      kind: 'maestro-chat',
      content: message,
    });
  } catch (err) {
    logger.warn({ err, runId }, 'falha ao persistir eco do humano (ignorado)');
  }

  const intent = detectMaestroIntent(message);
  // SM-47: snapshot ANTES da acao - serve tanto para o prompt do Maestro quanto
  // de baseline para diffar o RESULTADO REAL apos a acao (estado antes vs depois).
  const snapshotBefore = safeBuildSnapshot(deps, runId);
  const history = safeListMessages(deps, runId);
  const prompt = buildMaestroChatPrompt(message, snapshotBefore, history);
  const cwd = safeResolveCwd(deps, runId);
  const timeoutMs = deps.timeoutMs ?? MAESTRO_CHAT_TIMEOUT_MS;

  // Acumula o texto que o Maestro vai emitindo: cada chunk ja vai pro stream
  // (`kind: 'narrator'`), e o agregado vira a mensagem persistida ao final.
  let streamed = '';
  // SM-47: captura quais tools de CONTROLE o Maestro de fato disparou (mudam
  // estado). So com isso decidimos se ha "resultado de acao" a re-inspecionar.
  const controlToolsFired: string[] = [];
  const abortController = new AbortController();

  const maestroInput: ExecuteMaestroInput = {
    prompt,
    cwd,
    intent,
    abortController,
    onText: (chunk: string) => {
      if (!chunk) return;
      streamed += chunk;
      // Streaming AO VIVO: cada pedaco de texto e uma linha `kind: 'narrator'`.
      // O renderer ja acumula narrator no maestroThread (role 'maestro') e LIMPA
      // o "respondendo" ao receber qualquer narrator - liveness imediata.
      deps.broadcast({ kind: 'narrator', runId, type: 'text', content: chunk });
    },
    // SM-47: registra cada tool de controle concluida (approve/abort/intervene/
    // edit_coordinator). Leitura (Read/Glob/Grep/inspect) NAO entra: nao muda
    // estado, logo nao gera "resultado de acao" a relatar.
    onToolUseComplete: (tool: string) => {
      if (isMaestroControlTool(tool)) controlToolsFired.push(tool);
    },
  };

  let reply = '';
  try {
    const result = await withHardTimeout(
      deps.runMaestro(maestroInput),
      timeoutMs,
      abortController,
    );
    reply = (result.output ?? '').trim() || streamed.trim();
    // SM-16: o turno do Maestro custou token (chamada real ao modelo). SOMA esse
    // custo/duracao ao total do run para o cockpit refletir o gasto da NARRACAO,
    // nao so o dos nodes. Best-effort: falha de persistencia nao derruba o turno
    // (a resposta ja foi transmitida ao humano). `metrics` sempre presente no
    // AgentExecutionResult; defensivo contra fakes de teste que o omitam.
    recordMaestroCost(deps, runId, result);
  } catch (err) {
    if (isTimeout(err)) {
      logger.warn({ runId, timeoutMs }, 'turno do chat do Maestro estourou o teto');
      finalizeNarration(deps, runId, streamed, MAESTRO_FALLBACK_TIMEOUT);
      return { ok: true, reply: MAESTRO_FALLBACK_TIMEOUT, intent };
    }
    logger.error({ err, runId }, 'turno do chat do Maestro falhou');
    finalizeNarration(deps, runId, streamed, MAESTRO_FALLBACK_ERROR);
    return { ok: true, reply: MAESTRO_FALLBACK_ERROR, intent };
  }

  // Sucesso: garante que o renderer recebeu PELO MENOS uma linha narrator (limpa
  // o "respondendo") e persiste a resposta final.
  const baseReply = reply.length > 0 ? reply : MAESTRO_FALLBACK_EMPTY;

  // SM-47: se o Maestro AGIU (disparou tool de controle), re-inspeciona o estado
  // REAL do run e ANEXA o "Resultado real" derivado do snapshot antes vs depois -
  // NUNCA confia que a intencao do modelo virou resultado. Se nao agiu (so
  // respondeu/leu), nada e anexado e a resposta do modelo fica intacta. O addendum
  // chega ao humano (broadcast quando nada foi transmitido ao vivo, ou como linha
  // propria; sempre persistido junto da resposta).
  const finalReply = appendRealOutcome(deps, runId, baseReply, controlToolsFired, snapshotBefore, streamed);
  finalizeNarration(deps, runId, streamed, finalReply);
  return { ok: true, reply: finalReply, intent };
}

/**
 * SM-47: re-inspeciona o run APOS a acao e anexa a linha "Resultado real" a resposta
 * do Maestro quando ALGUMA tool de controle disparou. Best-effort: falha ao montar o
 * snapshot DEPOIS apenas devolve a resposta-base (nunca derruba o turno). Quando o
 * texto ja foi transmitido AO VIVO (`streamed` nao-vazio), emite o addendum como uma
 * linha `kind: 'narrator'` propria para o renderer ver o resultado real (o
 * finalizeNarration so re-broadcasta quando NADA foi transmitido).
 */
function appendRealOutcome(
  deps: RunMaestroChatDeps,
  runId: string,
  baseReply: string,
  controlToolsFired: string[],
  snapshotBefore: RunMaestroChatSnapshot | undefined,
  streamed: string,
): string {
  if (controlToolsFired.length === 0) return baseReply;
  const snapshotAfter = safeBuildSnapshot(deps, runId);
  const outcome = deriveRealOutcome(controlToolsFired, snapshotBefore, snapshotAfter);
  if (!outcome) return baseReply;
  // Quando ja houve streaming ao vivo, o renderer ja tem a resposta-base; emite o
  // addendum como linha narrator propria (o finalizeNarration so re-emite quando
  // streamed esta vazio, entao nao duplicamos).
  if (streamed.trim().length > 0) {
    try {
      deps.broadcast({ kind: 'narrator', runId, type: 'text', content: `\n\n${outcome}` });
    } catch (err) {
      logger.warn({ err, runId }, 'falha no broadcast do resultado real (ignorado)');
    }
  }
  return `${baseReply}\n\n${outcome}`;
}

/**
 * Garante a linha final do Maestro: se NADA foi transmitido ao vivo (`streamed`
 * vazio), emite o `finalReply` inteiro como uma linha `kind: 'narrator'` (assim o
 * renderer sempre limpa o "respondendo" e mostra a resposta). Em qualquer caso,
 * persiste a resposta final no thread (auditoria). Tudo best-effort: persistir/
 * broadcast nunca derruba o turno.
 */
function finalizeNarration(
  deps: RunMaestroChatDeps,
  runId: string,
  streamed: string,
  finalReply: string,
): void {
  // Se o streaming ao vivo nao produziu nada, manda a resposta de uma vez. Se ja
  // produziu, o renderer ja limpou o "respondendo" e tem o texto; nao duplicamos.
  if (streamed.trim().length === 0) {
    try {
      deps.broadcast({ kind: 'narrator', runId, type: 'text', content: finalReply });
    } catch (err) {
      logger.warn({ err, runId }, 'falha no broadcast da resposta do Maestro (ignorado)');
    }
  }
  // (a) resposta final persistida no thread (auditoria).
  try {
    deps.insertMessage({
      runId,
      role: 'assistant',
      source: 'workflow-orchestrator-agent',
      kind: 'maestro-reply',
      content: finalReply,
      agentId: 'dynamic-workflow-maestro',
    });
  } catch (err) {
    logger.warn({ err, runId }, 'falha ao persistir resposta do Maestro (ignorado)');
  }
}

/**
 * SM-16: soma o custo/duracao do turno do Maestro ao total do run. Le `metrics`
 * do AgentExecutionResult (costUsd/durationMs), defensivo contra valores ausentes
 * ou nao-finitos (fakes de teste, executores que omitem). So chama `addRunCost`
 * quando ha algo a somar e o dep esta wired. Best-effort: erros sao logados e
 * engolidos (a resposta ja chegou ao humano; nao derruba o turno).
 */
function recordMaestroCost(
  deps: RunMaestroChatDeps,
  runId: string,
  result: AgentExecutionResult,
): void {
  if (!deps.addRunCost) return;
  const metrics = result.metrics;
  const costUsd =
    metrics && Number.isFinite(metrics.costUsd) && metrics.costUsd > 0
      ? metrics.costUsd
      : 0;
  const durationMs =
    metrics && Number.isFinite(metrics.durationMs) && metrics.durationMs > 0
      ? metrics.durationMs
      : 0;
  if (costUsd === 0 && durationMs === 0) return;
  try {
    deps.addRunCost(runId, costUsd, durationMs);
  } catch (err) {
    logger.warn({ err, runId }, 'falha ao somar custo da narracao do Maestro (ignorado)');
  }
}

function safeBuildSnapshot(
  deps: RunMaestroChatDeps,
  runId: string,
): RunMaestroChatSnapshot | undefined {
  try {
    return deps.buildSnapshot(runId);
  } catch (err) {
    logger.warn({ err, runId }, 'falha ao montar snapshot do run (degrada)');
    return undefined;
  }
}

function safeListMessages(
  deps: RunMaestroChatDeps,
  runId: string,
): DynamicWorkflowMessage[] {
  try {
    return deps.listMessages(runId);
  } catch (err) {
    logger.warn({ err, runId }, 'falha ao listar mensagens do run (degrada)');
    return [];
  }
}

function safeResolveCwd(deps: RunMaestroChatDeps, runId: string): string {
  try {
    return deps.resolveCwd(runId);
  } catch (err) {
    logger.warn({ err, runId }, 'falha ao resolver cwd do run (degrada para process.cwd)');
    return process.cwd();
  }
}

/** Marcador de erro de timeout do teto duro. */
const TIMEOUT_FLAG = '__maestro_chat_timeout__';
function isTimeout(err: unknown): boolean {
  return (
    !!err &&
    typeof err === 'object' &&
    (err as Record<string, unknown>)[TIMEOUT_FLAG] === true
  );
}

/**
 * Corre a promise do Maestro contra um teto duro. No estouro, ABORTA o executor
 * (encadeado ao abortController do executeMaestro) e rejeita com a flag de
 * timeout. Nunca deixa o turno pendurado: o setTimeout e limpo nos dois caminhos.
 */
function withHardTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  abortController: AbortController,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        abortController.abort();
      } catch {
        // abort best-effort.
      }
      const e = Object.assign(new Error('maestro chat timeout'), {
        [TIMEOUT_FLAG]: true,
      });
      reject(e);
    }, timeoutMs);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
