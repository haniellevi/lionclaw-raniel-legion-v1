/**
 * pipeline-control-core.ts
 *
 * Logica COMPARTILHADA das tools `pipeline_*` do drive do orquestrador (SPEC
 * orchestrator-pipeline-control). Extraida do S4 (`pipeline-control-mcp.ts`) para
 * que os 3 mecanismos de runtime reusem a MESMA implementacao:
 *   - Claude/compat: in-process SDK MCP (`pipeline-control-mcp.ts`).
 *   - Codex: metodos JSON-RPC no bridge local (`local-ipc/jsonrpc-methods.ts`).
 *   - Lion: tool handler nativo (`lion-sdk/tools/pipeline-control.ts`).
 *
 * Cada funcao chama os metodos PUBLICOS do `PipelineEngine` (a mesma porta dos
 * handlers IPC de `ipc/pipeline.ts`) ou o helper compartilhado
 * `createPipelineProject`. NAO toca pipeline-engine/** nem agent-runtime/**.
 *
 * A correlacao forte do `pipeline_reply` (A6/AC-3 - resolve no proximo evento de
 * FIM no bus, com timeout) e IDENTICA a do S4: `awaitNextPause` aqui e a fonte
 * unica.
 */

import {
  getHarnessProject,
  listHarnessProjects,
  getPipelinePhaseMessagesAsChatHistory,
  getActiveChatSession,
  getDriveState,
  isDriveEngaged,
} from './db';
import { createPipelineProject, type CreatablePipelineType } from './pipeline-create';
import { getPipelineEngineRef } from './pipeline-engine-ref';
import { getPipelineDriveCoordinator } from './pipeline-drive-coordinator';
import { pipelineEventBus } from './pipeline-event-bus';
import { emitIPC } from './pipeline-shared/ipc-emitter';
// (F5 - SPEC estrada-fixes, paridade S4.1) mesmos seams de lock dos botoes
// Retomar (`pipeline:resume`) e Enviar (`pipeline:send`) em ipc/pipeline.ts.
import { ensureProjectLock } from './pipeline-shared/lock';
// (F8 - SPEC estrada-fixes, Trilho A) sonda de integridade (sha256+bytes) da
// pendingQuestion (costura 3 do caminho investigado na anomalia #6).
import { textProbe } from './pipeline-shared/text-probe';
import {
  conversationPhasesOf,
  getPhaseNumberForAgent,
  getPhasesForProject,
} from '../../src/types/pipeline';
import { createLogger } from './logger';

const logger = createLogger('pipeline-control-core');

// Timeout do await-next-pause do pipeline_reply (A6). Generoso: fases
// conversacionais podem levar minutos. Apos isto, aborta a espera (sem pendurar).
export const REPLY_TIMEOUT_MS = 10 * 60 * 1000;

export const PIPELINE_TYPES = [
  'development',
  'development-v2',
  'security',
  'feature',
  'architecture-review',
] as const;

export type PipelineControlType = (typeof PIPELINE_TYPES)[number];

/**
 * Resultado uniforme de uma operacao de pipeline-control: `ok` carrega o objeto
 * JSON-serializavel (que os runtimes stringificam pro modelo); `error` carrega a
 * mensagem. Os adaptadores (MCP/jsonrpc/lion) traduzem para o formato de cada um.
 */
export type ControlResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

function fail(error: string): ControlResult {
  return { ok: false, error };
}

function done(value: unknown): ControlResult {
  return { ok: true, value };
}

/**
 * Pergunta pendente da fase conversacional atual de um projeto, derivada do
 * historico (ultima mensagem do agente). Vazio se a fase nao for conversacional
 * ou nao houver pergunta.
 */
export function resolvePendingQuestion(
  projectId: string,
  pipelineType: string | undefined,
  phase: number,
): string | null {
  const conversational = conversationPhasesOf(pipelineType);
  if (!conversational.has(phase)) return null;
  try {
    const history = getPipelinePhaseMessagesAsChatHistory(projectId, phase);
    for (let i = history.length - 1; i >= 0; i--) {
      const m = history[i];
      if (m && m.role === 'assistant' && typeof m.content === 'string' && m.content.trim().length > 0) {
        // (F8 Trilho A, costura 3) Sonda da SAIDA do resolvePendingQuestion
        // (sha256 + byte-length; comparavel com as costuras 1/2/4/5).
        logger.debug(
          { projectId, phase, probe: textProbe(m.content) },
          '(F8) resolvePendingQuestion saida',
        );
        return m.content;
      }
    }
  } catch (err) {
    logger.warn({ projectId, phase, error: (err as Error).message }, 'resolvePendingQuestion failed');
  }
  return null;
}

// ---------------------------------------------------------------------------
// (F4 - SPEC estrada-fixes) Cache em RAM do ultimo `pipeline:phase-changed` por
// projectId.
//
// Por que existe: o estado `awaiting-dev-confirmation` (gate pre-codigo do
// Sprint Validator -> Coder) NAO e consultavel no engine — nao aparece em
// `engine.getCurrentPhase().status` (union RAM 'idle'|'running'|'paused'|
// 'aborted') nem no status persistido do DB (HarnessProjectStatus). Ele SO
// transita no payload de `pipeline:phase-changed`. Mesmo padrao do coordinator
// (pipeline-drive-coordinator.ts, assinatura do bus no start()).
//
// Limpeza: entrada e SOBRESCRITA a cada phase-changed subsequente (status
// diferente substitui), DELETADA nos status terminais e em pipeline:reset-complete.
// ---------------------------------------------------------------------------

/** Snapshot do ultimo `pipeline:phase-changed` de um projeto. */
export interface PhaseChangedCacheEntry {
  phase: number | null;
  status: string;
  awaitingUser: boolean;
}

const phaseChangedCache = new Map<string, PhaseChangedCacheEntry>();
let phaseCacheCleanups: Array<() => void> | null = null;

/** Status terminais de `pipeline:phase-changed`: pipe encerrou; cache fora. */
const PHASE_CACHE_TERMINAL_STATUSES = new Set<string>([
  'done',
  'failed',
  'aborted',
  'pipeline-completed',
]);

/**
 * Assina o bus e mantem o cache de phase-changed. Idempotente. Chamado uma vez
 * no boot (index.ts), logo apos initPipelineDriveCoordinator — ANTES de
 * qualquer pipeline emitir eventos.
 */
export function startPipelineControlPhaseCache(): void {
  if (phaseCacheCleanups) return;
  phaseCacheCleanups = [
    pipelineEventBus.on('pipeline:phase-changed', (payload) => {
      const projectId = payload.projectId;
      if (!projectId) return;
      const status = payload.status ?? '';
      if (PHASE_CACHE_TERMINAL_STATUSES.has(status)) {
        phaseChangedCache.delete(projectId);
        return;
      }
      phaseChangedCache.set(projectId, {
        phase: typeof payload.phase === 'number' ? payload.phase : null,
        status,
        awaitingUser: payload.awaitingUser === true,
      });
    }),
    pipelineEventBus.on('pipeline:reset-complete', (payload) => {
      if (payload.projectId) phaseChangedCache.delete(payload.projectId);
    }),
  ];
  logger.info('pipeline-control phase-changed cache subscribed (F4)');
}

/** Ultimo phase-changed cacheado de um projeto, ou null. */
export function getCachedPhaseChanged(projectId: string): PhaseChangedCacheEntry | null {
  return phaseChangedCache.get(projectId) ?? null;
}

/** FOR TESTING ONLY. Desassina o bus e limpa o cache. */
export function _resetPipelineControlPhaseCacheForTesting(): void {
  if (process.env['NODE_ENV'] !== 'test' && !process.env['VITEST']) {
    throw new Error(
      '_resetPipelineControlPhaseCacheForTesting can only be called in test environment',
    );
  }
  if (phaseCacheCleanups) {
    for (const off of phaseCacheCleanups) {
      try {
        off();
      } catch {
        // teardown nao pode quebrar o reset
      }
    }
  }
  phaseCacheCleanups = null;
  phaseChangedCache.clear();
}

/**
 * Correlacao forte do pipeline_reply (A6 / AC-3): registra o listener no BUS
 * ANTES do sendMessage, filtrando por projectId; resolve no 1o evento de FIM
 * correlacionado. NUNCA pendura.
 *
 * Resolve em:
 *  - `pipeline:agent-completed` { projectId }  -> sucesso (sinal canonico de fim)
 *  - `pipeline:stream` { projectId, type:'done' } -> sucesso (fim da fase)
 *  - `pipeline:stream` { projectId, type:'error', message } -> falha
 *  - `pipeline:error`  { projectId, error }    -> falha
 * O que vier PRIMEIRO resolve.
 *
 * Timeout + abort: apos REPLY_TIMEOUT_MS resolve com timeout (sem travar).
 *
 * IDENTICO ao S4 (`pipeline-control-mcp.ts`); fonte unica aqui.
 */
export async function awaitNextPause(
  projectId: string,
  send: () => { error: string } | void | Promise<{ error: string } | void>,
): Promise<{ status: 'completed' | 'error' | 'timeout'; detail?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const cleanups: Array<() => void> = [];
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: { status: 'completed' | 'error' | 'timeout'; detail?: string }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      for (const off of cleanups) {
        try {
          off();
        } catch {
          // cleanup nao pode quebrar a resolucao
        }
      }
      resolve(result);
    };

    // (S7-b) Payloads chegam TIPADOS do bus; so falta filtrar por projectId.
    const matchesProject = (id: string | undefined): boolean => id === projectId;

    // agent-completed: { projectId } -> sucesso
    cleanups.push(
      pipelineEventBus.on('pipeline:agent-completed', (payload) => {
        if (matchesProject(payload.projectId)) finish({ status: 'completed' });
      }),
    );

    // pipeline:stream: done -> sucesso; error -> falha (correlacionado)
    cleanups.push(
      pipelineEventBus.on('pipeline:stream', (payload) => {
        if (!matchesProject(payload.projectId)) return;
        if (payload.type === 'done') {
          finish({ status: 'completed' });
        } else if (payload.type === 'error') {
          finish({
            status: 'error',
            detail: typeof payload.message === 'string' ? payload.message : 'pipeline stream error',
          });
        }
      }),
    );

    // pipeline:error: { projectId, error } -> falha
    cleanups.push(
      pipelineEventBus.on('pipeline:error', (payload) => {
        if (!matchesProject(payload.projectId)) return;
        finish({
          status: 'error',
          detail: typeof payload.error === 'string' ? payload.error : 'pipeline error',
        });
      }),
    );

    timer = setTimeout(() => {
      finish({ status: 'timeout', detail: `sem evento de fim apos ${Math.round(REPLY_TIMEOUT_MS / 1000)}s` });
    }, REPLY_TIMEOUT_MS);

    // Dispara o sendMessage SO depois de o listener estar armado (A6). Um
    // { error } SINCRONO do sendMessage falha imediatamente, sem esperar timeout.
    Promise.resolve()
      .then(send)
      .then((res) => {
        if (res && typeof res === 'object' && 'error' in res) {
          finish({ status: 'error', detail: String(res.error) });
        }
      })
      .catch((err) => {
        finish({ status: 'error', detail: err instanceof Error ? err.message : String(err) });
      });
  });
}

// ---------------------------------------------------------------------------
// Operacoes (read + write). Cada uma retorna ControlResult; os adaptadores
// traduzem. Mesma logica do S4.
// ---------------------------------------------------------------------------

export function pipelineListCore(): ControlResult {
  try {
    const projects = listHarnessProjects();
    const rows = projects.map((p) => ({
      id: p.id,
      name: p.name,
      pipelineType: p.pipelineType ?? 'development',
      status: p.status,
      // (W5) FASE DB-FIRST (a mesma precedencia do coordinator e do inspect): o
      // DB e a fonte de verdade da fase; nao consultamos o estado live do engine
      // (RAM, defasavel durante a avancao) para resolver o numero da fase aqui.
      currentPhase: p.pipelineCurrentPhase ?? p.pipelineStartPhase ?? null,
    }));
    return done(rows);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ error: msg }, 'pipeline_list failed');
    return fail(`Erro ao listar pipelines: ${msg}`);
  }
}

export function pipelineInspectCore(id: string): ControlResult {
  try {
    if (!id) return fail('Erro: id obrigatorio');
    const project = getHarnessProject(id);
    if (!project) {
      return fail(`Erro: pipeline "${id}" nao encontrado`);
    }
    const engine = getPipelineEngineRef();
    const live = engine ? engine.getCurrentPhase(id) : null;
    // (W5) FASE com precedencia DB-FIRST - a MESMA do coordinator (evaluate:
    // `project.pipelineCurrentPhase ?? ctx.phase ?? 1`). O DB e a fonte de verdade
    // da fase: o estado live do engine (RAM) pode ficar defasado durante a
    // avancao (run real: MCP reportou fase 2 com o DB ja em 3, e o agente
    // contornou lendo o SQLite direto). O live entra so como COMPLEMENTO de
    // status (RAM 'running'/'paused'/etc), nunca como fonte da fase.
    const phase = project.pipelineCurrentPhase ?? project.pipelineStartPhase ?? live?.phase ?? 1;
    const status = live?.status ?? project.status;
    const pendingQuestion = resolvePendingQuestion(id, project.pipelineType, phase);

    return done({
      id: project.id,
      name: project.name,
      pipelineType: project.pipelineType ?? 'development',
      phase,
      status,
      projectPath: project.projectPath,
      specPath: project.specPath || null,
      pendingQuestion,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ id, error: msg }, 'pipeline_inspect failed');
    return fail(`Erro ao inspecionar pipeline "${id}": ${msg}`);
  }
}

export interface PipelineCreateInput {
  projectPath: string;
  pipelineType: PipelineControlType;
  name: string;
  brief: string;
  /**
   * (FX1) Se presente, apos criar e iniciar o pipeline, engata o coordenador de
   * drive na sessao de chat ATIVA (mesmo passo: "cria e dirige"). O sessionId e
   * resolvido do chat ativo (mesmo padrao do codex p/ activity); se nao houver
   * sessao ativa, a criacao SUCEDE mas o drive nao engata (campo `drive` no
   * retorno carrega o erro, sem derrubar o create).
   */
  drive?: DriveMode;
}

export type DriveMode = 'semi' | 'full';

/**
 * (FX1) BOOTSTRAP SEAM. Resolve a sessao de chat ATIVA e engata o coordenador de
 * drive (`startDrive`) para `projectId` no modo dado. Fonte UNICA reusada por:
 *  - `pipeline_drive` (tool nativa nos 3 runtimes),
 *  - `pipeline_create(..., drive)` ("cria e dirige" num passo),
 *  - `drive:start` (ipc/drive.ts) quando nao ha sessionId persistido.
 *
 * O sessionId vem de `getActiveChatSession()?.id` (MESMO padrao que o Codex ja
 * usa para a activity em jsonrpc-methods.ts). Sem sessao ativa -> erro claro.
 * NAO toca pipeline-engine/** nem agent-runtime/**; so chama o coordenador.
 */
export function engageOrchestratorDrive(
  projectId: string,
  mode: DriveMode,
): { ok: true; sessionId: string } | { ok: false; error: string } {
  const coordinator = getPipelineDriveCoordinator();
  if (!coordinator) {
    return { ok: false, error: 'coordenador de drive nao inicializado' };
  }
  const sessionId = getActiveChatSession()?.id;
  if (!sessionId) {
    return {
      ok: false,
      error:
        'nenhuma sessao de chat ativa para dirigir o pipeline. Abra/foque um chat e tente de novo.',
    };
  }
  // (F5 - SPEC estrada-fixes) Re-engage com pipeline pausado/interrompido:
  // reabre o turno ANTES de o coordinator avaliar o estado (startDrive ->
  // evaluateNow). Cobre fases AUTO/LOOP (resume vira o DB para 'running' e
  // re-executa a fase). Para fases CONVERSACIONAIS o resume e no-op de status
  // (BUG-20); la quem destrava a anomalia #14 e o pipelineReplyCore, que trata
  // DB 'interrupted' como retomavel (sendMessage auto-resume).
  maybeResumePipelineBeforeEngage(projectId);
  const result = coordinator.startDrive(projectId, sessionId, mode);
  if (!result.ok) {
    return { ok: false, error: result.error };
  }
  return { ok: true, sessionId };
}

/**
 * (F5 - SPEC estrada-fixes) Se o pipeline esta `interrupted`/`paused` (pause via
 * tool encerra o turno da fase), chama `engine.resumePipeline(id)` — a MESMA API
 * publica do botao Retomar (`pipeline:resume`) — para reabrir o turno antes do
 * coordinator avaliar o estado.
 *
 * Fire-and-forget de proposito: `resumePipeline` de fase auto/loop AWAITA a fase
 * inteira (runAutoPhase/runSprint) e o engage nao pode pendurar nisso. O prologo
 * SINCRONO do resume ja vira o estado (status/emit) antes do startDrive rodar, e
 * os eventos do bus guiam o coordinator dali em diante. Erros sao logados e
 * NUNCA derrubam o engage.
 *
 * NOTA (finding do validador): em fase CONVERSACIONAL este resume e no-op de
 * status no engine (BUG-20) — o DB permanece 'interrupted'. O caminho central
 * da anomalia #14 (pergunta pendente irrespondivel) e resolvido no
 * pipelineReplyCore, que NAO trata 'interrupted' como terminal.
 */
function maybeResumePipelineBeforeEngage(projectId: string): void {
  try {
    const engine = getPipelineEngineRef();
    if (!engine) return;
    const dbStatus = getHarnessProject(projectId)?.status;
    const liveStatus = engine.getCurrentPhase(projectId)?.status ?? null;
    const needsResume =
      dbStatus === 'interrupted' || dbStatus === 'paused' || liveStatus === 'paused';
    if (!needsResume) return;
    // (F5) Paridade com o botao Retomar (S4.1): readquire o lock per-project
    // perdido no restart ANTES do resume — sem isto, fase auto retomada via
    // tool rodaria sem a exclusao same-project (R7). Idempotente: adota lock
    // existente, nunca lanca (mesma chamada bare do handler `pipeline:resume`).
    ensureProjectLock(projectId);
    logger.info(
      { projectId, dbStatus, liveStatus },
      '(F5) re-engage com pipeline pausado/interrompido: resumePipeline antes de avaliar o estado',
    );
    Promise.resolve(engine.resumePipeline(projectId)).catch((err: unknown) => {
      logger.error(
        { projectId, error: err instanceof Error ? err.message : String(err) },
        '(F5) resumePipeline no re-engage falhou',
      );
    });
  } catch (err) {
    logger.error(
      { projectId, error: err instanceof Error ? err.message : String(err) },
      '(F5) checagem de resume no re-engage falhou (engage segue)',
    );
  }
}

/**
 * (F1 - SPEC estrada-fixes) Background do create: `startPipeline` despacha a
 * fase 1 (greeting/spawn) e pode levar MINUTOS — awaitar aqui era a causa do
 * "Connection closed mas cria" (anomalias #1/#2/#7) e do retry duplicador.
 * Mesmo padrao do `runFinalizeInBackground` do engine: fire-and-forget com
 * catch logado; o motorista confirma via `pipeline_inspect` (padrao de
 * sobrevivencia F9). Falha de start/engate NUNCA vira unhandled rejection.
 */
function runStartAndEngageInBackground(
  engine: NonNullable<ReturnType<typeof getPipelineEngineRef>>,
  projectId: string,
  drive: DriveMode | undefined,
): void {
  void (async () => {
    const startRes = await engine.startPipeline(projectId, 1);
    if (startRes && typeof startRes === 'object' && 'error' in startRes) {
      logger.error(
        { projectId, error: (startRes as { error: string }).error },
        'pipeline_create (background): pipeline criado mas nao iniciou',
      );
      return; // sem start nao ha o que dirigir; o inspect mostra o estado real
    }
    // (FX1) "cria e dirige": se drive presente, engata o coordenador na sessao
    // de chat ativa. Falha de engate NAO derruba nada (o pipeline ja iniciou).
    if (drive) {
      const engaged = engageOrchestratorDrive(projectId, drive);
      if (!engaged.ok) {
        logger.warn(
          { projectId, mode: drive, error: engaged.error },
          'pipeline_create (background): pipeline iniciado mas drive nao engatou',
        );
      }
    }
  })().catch((err: unknown) => {
    logger.error(
      { projectId, error: err instanceof Error ? err.message : String(err) },
      'pipeline_create (background): startPipeline/engage falhou apos early-ack',
    );
  });
}

export async function pipelineCreateCore(input: PipelineCreateInput): Promise<ControlResult> {
  const { projectPath, pipelineType, name, brief, drive } = input;
  try {
    if (!projectPath || !name || !pipelineType) {
      return fail('Erro: projectPath, name e pipelineType sao obrigatorios');
    }
    if (!PIPELINE_TYPES.includes(pipelineType)) {
      return fail(`Erro: pipelineType invalido "${pipelineType}". Use: ${PIPELINE_TYPES.join(' | ')}`);
    }
    if (drive && drive !== 'semi' && drive !== 'full') {
      return fail(`Erro: drive invalido "${drive}". Use: semi | full`);
    }
    const engine = getPipelineEngineRef();
    if (!engine) {
      return fail('Erro: PipelineEngine nao inicializado');
    }
    const project = createPipelineProject({
      name,
      description: brief,
      projectPath,
      startPhase: 1,
      pipelineType: pipelineType as CreatablePipelineType,
    });

    // (F1) Early-ack: a criacao (sincrona, rapida) e confirmada JA; o
    // startPipeline + engate do drive rodam em background. Antes, o await do
    // startPipeline segurava o retorno por minutos e o transporte caia no meio
    // (erro mentiroso + risco de duplicacao via retry).
    runStartAndEngageInBackground(engine, project.id, drive);

    return done({
      id: project.id,
      name: project.name,
      pipelineType: project.pipelineType ?? pipelineType,
      started: false,
      driveEngaging: Boolean(drive),
      note:
        'pipeline criado; o inicio da fase 1' +
        (drive ? ' e o engate do drive rodam' : ' roda') +
        ' em background. Confirme o estado com pipeline_inspect.',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ name, pipelineType, error: msg }, 'pipeline_create failed');
    return fail(`Erro ao criar pipeline: ${msg}`);
  }
}

/**
 * (FX1) `pipeline_drive(id, mode)` - engata o coordenador de drive num pipeline
 * JA existente (criado por `pipeline_create` ou pelo humano via UI). Resolve o
 * sessionId do chat ativo e chama `coordinator.startDrive`. Este e o BOOTSTRAP
 * SEAM que faltava: sem ele nenhuma tool chamava `startDrive`, entao o
 * orquestrador nunca conseguia ASSUMIR a conducao de um pipeline.
 */
export function pipelineDriveCore(id: string, mode: DriveMode): ControlResult {
  try {
    if (!id) return fail('Erro: id obrigatorio');
    if (mode !== 'semi' && mode !== 'full') {
      return fail(`Erro: mode invalido "${mode}". Use: semi | full`);
    }
    if (!getHarnessProject(id)) {
      return fail(`Erro: pipeline "${id}" nao encontrado`);
    }
    const engaged = engageOrchestratorDrive(id, mode);
    if (!engaged.ok) {
      return fail(`Erro ao iniciar o drive do pipeline "${id}": ${engaged.error}`);
    }
    return done({ id, driving: true, mode, sessionId: engaged.sessionId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ id, mode, error: msg }, 'pipeline_drive failed');
    return fail(`Erro ao iniciar o drive do pipeline "${id}": ${msg}`);
  }
}

/**
 * (S7-c) Reply hardening: status terminais em que o pipe NAO recebe mais
 * `sendMessage`. Cobrimos tanto o status persistido (DB `harness_projects.status`)
 * quanto o status vivo do engine (`getCurrentPhase().status`, RAM). Se o pipe ja
 * abortou/concluiu/falhou, mandar reply so penduraria ate o timeout de 10min
 * (nenhum `pipeline:stream {type:'done'}` viria) — entao falhamos NA HORA.
 *
 * (F5 - SPEC estrada-fixes, finding do validador) `interrupted` NAO esta aqui:
 * ele e RETOMAVEL. Unico writer e o boot recovery (recoverInterruptedPipelines),
 * e `engine.sendMessage` ja auto-resume de 'interrupted'/'paused' — o MESMO
 * caminho do humano via `pipeline:send` (que nao tem gate nenhum de status).
 * Para fases CONVERSACIONAIS, `resumePipeline` e deliberadamente no-op de status
 * (BUG-20: re-emite awaiting-input sem tocar o DB), entao o resume do re-engage
 * (maybeResumePipelineBeforeEngage) NUNCA tira o DB de 'interrupted' — este gate
 * era a unica barreira restante e reproduzia a anomalia #14 ('pipeline esta
 * "interrupted" (encerrado)') exatamente no caso central: pergunta pendente
 * irrespondivel. O tratamento por fase vive em `pipelineReplyCore`.
 */
const DB_TERMINAL_STATUSES = new Set<string>(['done', 'failed', 'aborted']);
const ENGINE_TERMINAL_STATUSES = new Set<string>(['aborted']);

/**
 * (I1 - SPEC drive-ux-pack) Notifica o renderer que as mensagens persistidas de
 * uma fase mudaram. Canal IPC NOVO `pipeline:messages-updated` com payload
 * { projectId, phase } (R2/G4: aditivo, nenhum canal renomeado), emitido pelo
 * MESMO helper de IPC que o coordinator usa (padrao notifyDriveChanged). O
 * pipeline-store re-busca o historico da fase via loadPhaseHistory; o re-fetch
 * e idempotente. Fire-and-forget: uma falha aqui NUNCA quebra o reply.
 */
export function notifyPipelineMessagesUpdated(projectId: string, phase: number): void {
  try {
    emitIPC('pipeline:messages-updated', { projectId, phase });
  } catch (err) {
    logger.warn(
      { projectId, phase, error: (err as Error).message },
      'notifyPipelineMessagesUpdated falhou (reply nao afetado)',
    );
  }
}


/**
 * Enforcement do STOP/Assumir (bug: "cliquei Parar/Assumir e o orquestrador
 * continuou"). As tools de CONDUCAO (reply/approve/abort/pause) sao rejeitadas
 * quando o humano parou ou assumiu o drive — mesmo que um turno do orquestrador
 * ja estivesse em voo quando o botao foi clicado (o turno atrasado bate aqui).
 * `awaiting-human` NAO bloqueia: e o estado da escalacao do modo semi, em que o
 * orquestrador legitimamente age apos o OK do humano no chat. Sem DriveState,
 * uso ad-hoc segue permitido (comportamento atual).
 */
export function driveConductBlocked(projectId: string): string | null {
  const drive = getDriveState(projectId);
  if (!drive) return null;
  if (drive.driver === 'human') {
    return (
      'O humano ASSUMIU este pipeline (handoff permanente). NAO continue a conduzi-lo: ' +
      'nada de pipeline_reply/approve/abort/pause aqui, e NAO re-engaje com pipeline_drive ' +
      'por conta propria. Aguarde instrucoes do humano no chat.'
    );
  }
  if (drive.status === 'stopped') {
    return (
      'O drive deste pipeline foi PARADO pelo humano. NAO continue a conduzi-lo ' +
      '(sem pipeline_reply/approve/abort/pause) e NAO re-engaje com pipeline_drive por conta ' +
      'propria. Se o humano quiser que voce volte, ele vai pedir explicitamente (ou usar Retomar).'
    );
  }
  return null;
}

export async function pipelineReplyCore(id: string, message: string): Promise<ControlResult> {
  try {
    if (!id || typeof message !== 'string') {
      return fail('Erro: id e message sao obrigatorios');
    }
    const engine = getPipelineEngineRef();
    if (!engine) {
      return fail('Erro: PipelineEngine nao inicializado');
    }
    const project = getHarnessProject(id);
    if (!project) {
      return fail(`Erro: pipeline "${id}" nao encontrado`);
    }

    const conductBlocked = driveConductBlocked(id);
    if (conductBlocked) return fail(conductBlocked);

    // (S7-c) Checa o status LIVE ANTES de despachar. Sem isto, um reply num pipe
    // ja abortado/concluido esperaria o timeout inteiro (nunca chega o evento de
    // fim). Falha imediata e acionavel.
    const live = engine.getCurrentPhase(id);
    if (live && ENGINE_TERMINAL_STATUSES.has(live.status)) {
      return fail(
        `pipeline_reply: o pipeline "${id}" esta "${live.status}" (encerrado) - nao ha turno para responder. Reavalie com pipeline_inspect.`,
      );
    }
    if (DB_TERMINAL_STATUSES.has(project.status)) {
      return fail(
        `pipeline_reply: o pipeline "${id}" esta "${project.status}" (encerrado) - nao ha turno para responder. Reavalie com pipeline_inspect.`,
      );
    }

    // (I1) Fase corrente NO MOMENTO do reply: a reply do orquestrador e
    // persistida nesta fase pelo sendMessage (mesmo caminho da reply humana, C2).
    const phaseAtReply = live?.phase ?? project.pipelineCurrentPhase ?? project.pipelineStartPhase ?? 1;

    // (F5 - SPEC estrada-fixes, finding do validador) DB 'interrupted' (boot
    // recovery) e RETOMAVEL, nao terminal:
    //  - Fase CONVERSACIONAL: deixa passar. `engine.sendMessage` auto-resume de
    //    'interrupted'/'paused' (pipeline-engine/index.ts, mesmo caminho do
    //    humano via `pipeline:send`) e `getState` rehidrata a fase do DB apos
    //    restart — o turno reabre e a pergunta pendente vira respondivel.
    //  - Fase AUTO/LOOP: reply nao se aplica (nao ha pergunta) e NAO pode chegar
    //    ao engine: o auto-resume do sendMessage roda ANTES da rejeicao de
    //    auto-phase e deixaria o DB 'running' sem nada executando. Erro
    //    instrutivo: `pipeline_drive` re-engaja e retoma a fase via
    //    resumePipeline (maybeResumePipelineBeforeEngage).
    // O check usa conversationPhasesOf — a MESMA fonte que o sendMessage usa
    // para aceitar mensagem manual (inclui os overrides conversation-over-auto).
    if (project.status === 'interrupted') {
      if (!conversationPhasesOf(project.pipelineType).has(phaseAtReply)) {
        return fail(
          `pipeline_reply: o pipeline "${id}" esta "interrupted" numa fase nao-conversacional ` +
            `(${phaseAtReply}) - nao ha pergunta para responder. Use pipeline_drive(id, mode) para ` +
            're-engajar o drive (a retomada da fase e automatica) e reavalie com pipeline_inspect.',
        );
      }
      // (F5) Paridade com o botao Enviar (`pipeline:send`, S4.1): o sendMessage
      // vai auto-resumir e reabrir o turno — readquire o lock per-project
      // perdido no restart antes disso (idempotente, mesma chamada bare do
      // handler IPC; nunca lanca).
      ensureProjectLock(id);
      logger.info(
        { id, phase: phaseAtReply },
        '(F5) reply em pipeline "interrupted" de fase conversacional: turno retomavel via sendMessage auto-resume',
      );
    }

    const result = await awaitNextPause(id, async () => {
      const sendResult = await engine.sendMessage(id, message, []);
      // (I1) Refresh de replies do drive: logo apos o sendMessage retornar, a
      // mensagem do user ja esta persistida - mas nenhum sinal mandava a UI
      // re-buscar (so a 1a reply aparecia, por timing de stream/mount). Se a
      // persistencia for tardia, emitir mesmo assim e inofensivo: o re-fetch
      // do renderer e idempotente.
      notifyPipelineMessagesUpdated(id, phaseAtReply);
      return sendResult;
    });

    if (result.status === 'completed') {
      const liveAfter = engine.getCurrentPhase(id);
      const phase = liveAfter?.phase ?? project.pipelineCurrentPhase ?? 1;
      const pendingQuestion = resolvePendingQuestion(id, project.pipelineType, phase);
      return done({
        id,
        status: 'completed',
        phase,
        liveStatus: liveAfter?.status ?? null,
        pendingQuestion,
      });
    }
    if (result.status === 'timeout') {
      return fail(
        `pipeline_reply: timeout aguardando o fim do turno (${result.detail}). O drive nao travou; reavalie com pipeline_inspect.`,
      );
    }
    return fail(`pipeline_reply falhou: ${result.detail ?? 'erro desconhecido'}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ id, error: msg }, 'pipeline_reply failed');
    return fail(`Erro no pipeline_reply "${id}": ${msg}`);
  }
}

/**
 * Visao minima do engine que o POS-check do approve precisa (evita importar o
 * tipo PipelineEngine — zero acoplamento com pipeline-engine/**).
 */
interface EnginePhaseReader {
  getCurrentPhase(projectId: string): { phase: number; status: string } | null;
}

/**
 * (F1 - SPEC estrada-fixes) Janela de graca do early-ack do approve: tempo
 * maximo que aguardamos o `approvePhase`/`confirmStartDevelopment` resolver
 * SINCRONAMENTE (cobre validacoes rapidas do engine, ex: decisions.md do
 * arch-review, e no-ops). Passada a janela, o avanco segue em BACKGROUND
 * (cascatas de fases auto podem levar minutos — anomalia #15: timeout de 15min
 * num approve que SUCEDEU) e o retorno ja sai com o pos-check do momento.
 */
export const APPROVE_EARLY_ACK_GRACE_MS = 1500;

/**
 * (F1) Aguarda `work` ate a janela de graca. Rejeicao DENTRO da janela e
 * propagada (mesmo comportamento de antes: o catch do caller vira { error }).
 * Pendente apos a janela -> retorna `settledWithinGrace: false` e anexa um
 * catch de background (erro logado, NUNCA unhandled rejection).
 */
async function awaitAcceptanceWithGrace(
  work: Promise<void>,
  projectId: string,
  action: string,
): Promise<{ settledWithinGrace: boolean }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const outcome = await Promise.race([
    work.then(
      () => ({ kind: 'resolved' as const }),
      (err: unknown) => ({ kind: 'rejected' as const, err }),
    ),
    new Promise<{ kind: 'pending' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'pending' as const }), APPROVE_EARLY_ACK_GRACE_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (outcome.kind === 'rejected') {
    throw outcome.err instanceof Error ? outcome.err : new Error(String(outcome.err));
  }
  if (outcome.kind === 'pending') {
    work.catch((err: unknown) => {
      logger.error(
        { projectId, action, error: err instanceof Error ? err.message : String(err) },
        '(F1) approve aceito (early-ack) mas o avanco em background falhou; use pipeline_inspect para o estado real',
      );
    });
    return { settledWithinGrace: false };
  }
  return { settledWithinGrace: true };
}

/**
 * (F3 fix 2) POS-check do approve: rele a fase apos o aceite; o retorno ganha
 * `advanced: true|false` + warning explicito quando o aceite NAO avancou a fase
 * (nunca mais `approved: true` mentiroso — anomalias #16/#22).
 */
function buildApproveResult(
  engine: EnginePhaseReader,
  id: string,
  phaseBefore: number,
  action: 'approve-phase' | 'confirm-start-development',
): ControlResult {
  const liveAfter = engine.getCurrentPhase(id);
  const phaseAfter = liveAfter?.phase ?? null;
  const advanced = phaseAfter !== null && phaseAfter !== phaseBefore;
  let warning: string | undefined;
  if (!advanced) {
    const cachedAfter = getCachedPhaseChanged(id);
    if (action === 'approve-phase' && cachedAfter?.status === 'awaiting-dev-confirmation') {
      warning =
        'aprovacao aceita: a conversa do Sprint Validator finalizou e o gate pre-codigo abriu ' +
        '(awaiting-dev-confirmation). Chame pipeline_approve de novo neste pipeline para iniciar o Coder.';
    } else {
      warning =
        'aprovacao aceita mas a fase NAO avancou ate aqui (a proxima fase pode estar finalizando em ' +
        'background, ou o approve foi no-op no engine). Confirme o estado real com pipeline_inspect antes de repetir.';
    }
  }
  return done({
    id,
    approved: true,
    action,
    phase: phaseAfter,
    liveStatus: liveAfter?.status ?? null,
    advanced,
    ...(warning ? { warning } : {}),
  });
}

/**
 * (F3/F4 - SPEC estrada-fixes rev3) pipeline_approve com PRE-check por allowlist
 * e POS-check de avanco. Antes, `approvePhase` era chamado sem validar
 * pre-condicao e o retorno `approved: true` MENTIA quando o approve virava no-op
 * ou agia no gate errado (anomalias #16/#22, T21/T22).
 *
 * Ordem de avaliacao do PRE-check (a ordem E contrato da spec):
 *  (0) Gate pre-codigo (F4) PRIMEIRO: `awaiting-dev-confirmation` na fase do
 *      Sprint Validator mapeia para `engine.confirmStartDevelopment(id)` (a
 *      MESMA API publica do botao "Iniciar Desenvolvimento"). NUNCA repassado a
 *      `engine.approvePhase` (re-emitiria o gate sem avancar — anomalia #16 em
 *      loop) e NUNCA recebe a rejeicao generica de gate fechado. A fase do
 *      Sprint Validator e resolvida DINAMICAMENTE via getPhaseNumberForAgent.
 *  (1) Allowlist de fases approve-aceitas por familia = fases conversacionais
 *      (`conversationPhasesOf`, fonte unica em src/types/pipeline.ts, inclui os
 *      overrides conversation-over-auto). CRITICO no dev-v2: o engine NAO tem
 *      whitelist propria (else generico finaliza QUALQUER fase) — esta e a
 *      UNICA barreira contra um approve atrasado numa fase auto (ex: 14 Planner).
 *  (2) Requisitos de metadata por fase: arch-review Triagem exige
 *      `selectedCandidateId`; dev-v2 Open Design Studio exige
 *      `action: 'lock-and-continue'` — erro instrutivo ANTES de chamar o engine.
 *  (3) Sinal de turno com PRECEDENCIA explicita (rev3): pendingQuestion != null
 *      OU gate aberto no cache (awaitingUser / awaiting-dev-confirmation)
 *      GANHAM de `live.status === 'running'` — no codigo atual `running` NAO
 *      significa "agente trabalhando" (o pipe permanece running aguardando
 *      approve apos a resposta da fase). Rejeita `running` SOMENTE sem nenhum
 *      sinal de gate aberto. NAO usamos resolvePendingQuestion para distinguir o
 *      gate pre-codigo — ele segue retornando a ultima mensagem do agente DEPOIS
 *      do awaiting-dev-confirmation; o passo (0) decide isso pelo cache.
 */
export async function pipelineApproveCore(
  id: string,
  metadata?: Record<string, unknown>,
): Promise<ControlResult> {
  try {
    if (!id) return fail('Erro: id obrigatorio');
    const engine = getPipelineEngineRef();
    if (!engine) {
      return fail('Erro: PipelineEngine nao inicializado');
    }
    const project = getHarnessProject(id);
    if (!project) {
      return fail(`Erro: pipeline "${id}" nao encontrado`);
    }
    const conductBlocked = driveConductBlocked(id);
    if (conductBlocked) return fail(conductBlocked);

    const pipelineType = project.pipelineType ?? 'development';
    const live = engine.getCurrentPhase(id);
    const phaseBefore =
      live?.phase ?? project.pipelineCurrentPhase ?? project.pipelineStartPhase ?? 1;
    const cached = getCachedPhaseChanged(id);

    // (0) Gate pre-codigo (F4): awaiting-dev-confirmation no Sprint Validator ->
    // confirmStartDevelopment. Resolucao dinamica da fase (dev/feature=12,
    // security=9, architecture-review=9, development-v2=15) — nunca hardcodar.
    const sprintValidatorPhase = getPhaseNumberForAgent(pipelineType, 'sprint-validator');
    if (
      cached?.status === 'awaiting-dev-confirmation' &&
      sprintValidatorPhase !== undefined &&
      phaseBefore === sprintValidatorPhase
    ) {
      logger.info(
        { id, phase: phaseBefore, pipelineType },
        'pipeline_approve em awaiting-dev-confirmation -> confirmStartDevelopment (F4)',
      );
      // (F1) Early-ack: confirmStartDevelopment dispara o loop Coder/Evaluator;
      // a janela de graca captura erro/avanco rapido, o resto segue em background.
      await awaitAcceptanceWithGrace(
        Promise.resolve(engine.confirmStartDevelopment(id)),
        id,
        'confirm-start-development',
      );
      return buildApproveResult(engine, id, phaseBefore, 'confirm-start-development');
    }

    // (1) Allowlist de fases approve-aceitas da familia.
    const allowedPhases = conversationPhasesOf(pipelineType);
    if (!allowedPhases.has(phaseBefore)) {
      const def = getPhasesForProject({ pipelineType }).find((p) => p.number === phaseBefore);
      const phaseLabel = def ? `${phaseBefore} (${def.name})` : String(phaseBefore);
      const phaseKind = def?.type === 'loop' ? 'loop' : 'auto';
      return fail(
        `pipeline_approve: fase ${phaseLabel} nao aceita aprovacao no pipeline ${pipelineType}; ` +
          `a fase atual e ${phaseKind} (sem gate de aprovacao). Use pipeline_inspect para ver o estado real.`,
      );
    }

    // (2) Requisitos de metadata por fase (erro instrutivo ANTES do engine).
    if (
      pipelineType === 'architecture-review' &&
      phaseBefore === getPhaseNumberForAgent(pipelineType, 'architecture-target-triage')
    ) {
      const selectedCandidateId = metadata?.['selectedCandidateId'];
      if (typeof selectedCandidateId !== 'string' || selectedCandidateId.trim().length === 0) {
        return fail(
          `pipeline_approve: a fase ${phaseBefore} (Triagem de Alvos) do architecture-review exige ` +
            'metadata.selectedCandidateId (string nao-vazia) com o id do candidato escolhido. ' +
            'Exemplo: pipeline_approve(id, { selectedCandidateId: "C1" }).',
        );
      }
    }
    if (
      pipelineType === 'development-v2' &&
      phaseBefore === getPhaseNumberForAgent(pipelineType, 'open-design-studio')
    ) {
      // (W4.1) Bloqueio perimetral do Design Lock via DRIVE. Este core e o
      // caminho EXCLUSIVO do motorista: o humano lockando na UI passa pelo IPC
      // `pipeline:approve` (ipc/pipeline.ts), que chama engine.approvePhase
      // direto e NUNCA toca aqui. Logo, gatear neste ponto bloqueia SO o drive,
      // jamais o dono. A validacao visual do design e do humano em qualquer modo
      // (semi/full): com o orquestrador ENGAJADO, lock-and-continue via tool e
      // recusado com erro instrutivo e o lock NAO acontece. `isDriveEngaged`
      // (orquestrador dirigindo/awaiting-human, NAO parado nem assumido) em vez de
      // `getDriveState !== null`: apos stop/Assumir o config.drive persiste, mas
      // o motorista nao conduz mais - o predicado nao deve barrar o que ja era
      // permitido sem drive (driveConductBlocked, rodado antes, ja cobre
      // stop/assumir com a msg correta; aqui mantemos o predicado auto-suficiente).
      const driveEngaged = isDriveEngaged(id);
      if (driveEngaged && metadata?.['action'] === 'lock-and-continue') {
        return fail(
          'Design Lock e gate humano: o dono valida e trava na UI; voce sera ' +
            'acordado quando a fase avancar',
        );
      }
      if (metadata?.['action'] !== 'lock-and-continue') {
        return fail(
          `pipeline_approve: a fase ${phaseBefore} (Open Design Studio) do development-v2 exige ` +
            'metadata.action === "lock-and-continue" para travar o design e avancar. ' +
            'Exemplo: pipeline_approve(id, { action: "lock-and-continue" }).',
        );
      }
    }

    // (3) Sinal de turno (precedencia rev3: gate aberto GANHA de live 'running').
    const pendingQuestion = resolvePendingQuestion(id, pipelineType, phaseBefore);
    const gateOpenCached =
      cached !== null && (cached.awaitingUser || cached.status === 'awaiting-dev-confirmation');
    if (live?.status === 'running' && pendingQuestion === null && !gateOpenCached) {
      return fail(
        `pipeline_approve: a fase ${phaseBefore} esta "running" SEM pergunta pendente nem gate aberto - ` +
          'o agente da fase provavelmente ainda esta trabalhando; aprovar agora agiria no gate errado. ' +
          'Aguarde o fim do turno e reavalie com pipeline_inspect.',
      );
    }

    // (F1) Early-ack: retorna assim que o approve foi ACEITO. Cascatas de fases
    // auto (ex: SPEC Generation -> Planner) NAO seguram o retorno — antes, o
    // await completo estourava o timeout do transporte num approve que SUCEDEU
    // (anomalia #15). Erros DENTRO da janela de graca continuam virando { error }
    // (ex: validacao do decisions.md no arch-review fase 4).
    await awaitAcceptanceWithGrace(
      Promise.resolve(engine.approvePhase(id, metadata)),
      id,
      'approve-phase',
    );
    return buildApproveResult(engine, id, phaseBefore, 'approve-phase');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ id, error: msg }, 'pipeline_approve failed');
    return fail(`Erro ao aprovar pipeline "${id}": ${msg}`);
  }
}

export function pipelineAbortCore(id: string): ControlResult {
  try {
    if (!id) return fail('Erro: id obrigatorio');
    const engine = getPipelineEngineRef();
    if (!engine) {
      return fail('Erro: PipelineEngine nao inicializado');
    }
    if (!getHarnessProject(id)) {
      return fail(`Erro: pipeline "${id}" nao encontrado`);
    }
    const conductBlocked = driveConductBlocked(id);
    if (conductBlocked) return fail(conductBlocked);
    engine.abortPipeline(id);
    return done({ id, aborted: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ id, error: msg }, 'pipeline_abort failed');
    return fail(`Erro ao abortar pipeline "${id}": ${msg}`);
  }
}

export function pipelinePauseCore(id: string): ControlResult {
  try {
    if (!id) return fail('Erro: id obrigatorio');
    const engine = getPipelineEngineRef();
    if (!engine) {
      return fail('Erro: PipelineEngine nao inicializado');
    }
    if (!getHarnessProject(id)) {
      return fail(`Erro: pipeline "${id}" nao encontrado`);
    }
    const conductBlocked = driveConductBlocked(id);
    if (conductBlocked) return fail(conductBlocked);
    engine.pausePipeline(id);
    return done({ id, paused: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ id, error: msg }, 'pipeline_pause failed');
    return fail(`Erro ao pausar pipeline "${id}": ${msg}`);
  }
}

/**
 * (C-02) pipeline_escalate: o orquestrador CEDE ao humano por decisao propria -
 * control gate em semi OU divergencia num control gate em full. Posta a mensagem
 * no chat e PAUSA o drive em awaiting-human (via coordinator.escalateFromOrchestrator,
 * que reusa o mesmo escalate() interno). So assim a retomada multi-canal (C-07)
 * tem o que retomar - confiar no prompt-only NAO muda o estado do drive.
 *
 * NAO toca pipeline-engine/** nem agent-runtime/**; so chama o coordenador.
 */
export function pipelineEscalateCore(id: string, message: string): ControlResult {
  try {
    if (!id || typeof message !== 'string' || message.trim().length === 0) {
      return fail('Erro: id e message sao obrigatorios');
    }
    if (!getHarnessProject(id)) {
      return fail(`Erro: pipeline "${id}" nao encontrado`);
    }
    // (paridade com as demais tools de CONDUCAO) se o humano PAROU ou ASSUMIU o
    // drive, nao ha o que escalar - mensagem instrutiva.
    const conductBlocked = driveConductBlocked(id);
    if (conductBlocked) return fail(conductBlocked);
    const coordinator = getPipelineDriveCoordinator();
    if (!coordinator) {
      return fail('Erro: coordenador de drive nao inicializado');
    }
    const escalated = coordinator.escalateFromOrchestrator(id, message);
    if (!escalated.ok) {
      return fail(`Erro ao escalar o pipeline "${id}": ${escalated.error}`);
    }
    return done({ id, escalated: true, status: escalated.drive.status });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ id, error: msg }, 'pipeline_escalate failed');
    return fail(`Erro ao escalar pipeline "${id}": ${msg}`);
  }
}

/**
 * (F6 - SPEC estrada-fixes) design_session_config: configura a sessao do Open
 * Design Studio de um pipeline development-v2 (agente/modelo/reasoning/design
 * system) sem a UI — o passo que travava o Design Lock (anomalia #11). Gate
 * aqui (mesmo enforcement das demais tools de CONDUCAO): driveConductBlocked
 * bloqueia quando o drive foi parado/assumido. Validacoes de dominio (projeto
 * existe, e dev-v2) + merge/setSessionConfig/ensureSession vivem no HANDLER do
 * integration layer (open-design/session-config-tool.ts). Import DINAMICO do
 * handler: evita puxar o integration layer do OD pra dentro deste modulo em
 * testes que mockam parcialmente.
 */
export interface DesignSessionConfigRequest {
  id: string;
  agentId?: string;
  model?: string;
  reasoning?: 'low' | 'medium' | 'high';
  designSystemId?: string;
}

export async function designSessionConfigCore(
  req: DesignSessionConfigRequest,
): Promise<ControlResult> {
  const { id, agentId, model, reasoning, designSystemId } = req;
  try {
    if (!id) {
      return fail('Erro: id e obrigatorio');
    }
    const conductBlocked = driveConductBlocked(id);
    if (conductBlocked) return fail(conductBlocked);

    const { applyDesignSessionConfig } = await import('./open-design/session-config-tool');
    const result = await applyDesignSessionConfig(id, {
      agentId,
      model,
      reasoning,
      designSystemId,
    });
    if ('error' in result) return fail(result.error);
    return done(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ id, error: msg }, 'design_session_config failed');
    return fail(`Erro no design_session_config "${id}": ${msg}`);
  }
}

/**
 * (F2 - SPEC estrada-fixes) Normalizacao do `metadata` do pipeline_approve no
 * MAIN PROCESS (defesa em profundidade do method jsonrpc). Alguns clientes
 * MCP/runtimes entregam o objeto aninhado serializado como STRING JSON (o
 * schema `z.record` nao da dica de propriedades e a ponte repassa o que o
 * modelo gerou) — sem normalizar, o Design Lock era impossivel via tool
 * (anomalia #10). A camada PRIMARIA vive no subprocess
 * (mcp-servers/lionclaw-pipeline-control/src/approve-metadata.ts) — copia
 * deliberada: o subprocess nao pode importar codigo do electron/main.
 *
 * String invalida -> THROW com erro instrutivo (o dispatch jsonrpc converte em
 * RPC error, mesmo caminho dos demais erros de approve).
 */
export function normalizeApproveMetadata(
  metadata: Record<string, unknown> | string | undefined,
): Record<string, unknown> | undefined {
  if (metadata === undefined) return undefined;
  if (typeof metadata !== 'string') return metadata;

  const hint =
    'metadata deve ser um objeto JSON (ou a string JSON equivalente). ' +
    'Exemplos: { "action": "lock-and-continue" } para o Design Lock do development-v2; ' +
    '{ "selectedCandidateId": "C1" } para a Triagem do architecture-review.';

  const trimmed = metadata.trim();
  if (trimmed.length === 0) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`metadata chegou como string mas nao e JSON valido (${msg}). ${hint}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      'metadata chegou como string JSON mas nao representa um objeto ' +
        `(recebi ${Array.isArray(parsed) ? 'array' : typeof parsed}). ${hint}`,
    );
  }
  return parsed as Record<string, unknown>;
}

/**
 * Lista de actions de WRITE (risco alto). Usada pelos gates de permissao no
 * dispatch do Codex/Lion (espelha o gate do Claude em permission-guard.ts).
 */
export const PIPELINE_WRITE_ACTIONS = new Set<string>([
  'pipeline_create',
  'pipeline_drive',
  'pipeline_reply',
  'pipeline_approve',
  // (C-02) cede o volante ao humano (pausa o drive em awaiting-human) - write de
  // conducao, mesmo gate de caller/permissao das demais pipeline_*.
  'pipeline_escalate',
  'pipeline_abort',
  'pipeline_pause',
  'preview_open', // (I8 drive-ux-pack) abre HTML/URL local pro humano - risco alto, mesmo gate das WRITE
  // (F6 - SPEC estrada-fixes) configura agente/modelo da sessao OD e reboota a
  // sessao - write de risco alto, mesmo gate. ATENCAO: sem esta entrada o
  // gatePipelineWrite vira no-op silencioso e o permission-guard auto-aprova
  // como READ (unico elo do checklist F6 que falha ABERTO; coberto por teste).
  'design_session_config',
]);

export function isPipelineWriteAction(action: string): boolean {
  return PIPELINE_WRITE_ACTIONS.has(action);
}
