/**
 * Lado PAI do sandbox de `workflow.js` (SPEC 8.0.1).
 *
 * Sobe um processo filho descartavel, plugando a host API real (injetada pelo
 * runner na S11) atras de callbacks por primitiva, e garante o BLAST RADIUS
 * contido (AC-2.1): wall timeout, idle timeout (sem heartbeat) e crash do filho
 * sao tratados matando SOMENTE o filho - o Electron main sobrevive.
 *
 * Decisao de fork (SPEC 8.0.1 nota): em Electron main, preferir
 * `utilityProcess.fork` (API nativa para processos Node filhos), evitando o node
 * do PATH (armadilha do `~/node_modules`). Fallback aceitavel:
 * `child_process.fork` + `ELECTRON_RUN_AS_NODE`. Para deixar AC-2.1 testavel sob
 * vitest/Node (onde `utilityProcess` NAO instancia), o spawn fica atras de
 * `SandboxProcessFactory`: os testes injetam um fork de Node puro / fake; o
 * UNICO residuo nao-automatizavel e a casca `utilityProcess.fork` real, coberta
 * por smoke manual pos-merge (SPEC secao 16, item 5).
 */

import { createLogger } from '../logger';
import {
  parseChildMessage,
  isSafeArtifactRelativePath,
  SANDBOX_PROTOCOL_VERSION,
  type SandboxChildMessage,
  type SandboxParentMessage,
  type SandboxBudgetSnapshot,
  type SandboxPrimitive,
  type SandboxAutonomy,
} from './sandbox-protocol';

const logger = createLogger('dynamic-workflow-sandbox');

// ---------------------------------------------------------------------------
// Factory de processo (injetavel) - SPEC 8.0.1 / nota da S03
// ---------------------------------------------------------------------------

/** Handle minimo de um processo filho, abstraindo utilityProcess vs child_process. */
export interface SandboxProcessHandle {
  /** Envia uma mensagem do protocolo ao filho. */
  send(message: SandboxParentMessage): void;
  /** Registra callback de mensagem vinda do filho (payload cru, validado depois). */
  onMessage(cb: (raw: unknown) => void): void;
  /** Registra callback de saida do filho (exit code + signal). */
  onExit(cb: (code: number | null, signal: string | null) => void): void;
  /** Mata o filho. Idempotente. */
  kill(): void;
  /** PID quando disponivel (diagnostico). */
  readonly pid?: number;
}

/** Cria um processo filho do sandbox. Implementacao real vs fake de teste. */
export interface SandboxProcessFactory {
  spawn(): SandboxProcessHandle;
}

// ---------------------------------------------------------------------------
// Configuracao e resultado
// ---------------------------------------------------------------------------

export interface WorkflowSandboxOptions {
  /** Fonte JA transformada pelo compiler (workflow-js-compiler). */
  transformedSource: string;
  /** Snapshot de budget injetado no ctx (SPEC 7.3). */
  budget: SandboxBudgetSnapshot;
  /**
   * Autonomia corrente do run exposta como `ctx.autonomy` (SPEC-010 sec 6,
   * FASE 4b-D2). OPCIONAL: ausente => o `.js` cai no fallback humano-estrito do
   * gate de entrega.
   */
  autonomy?: SandboxAutonomy;
  /**
   * Snapshot read-only do input do run exposto como `ctx.input` (ex:
   * `pauseAfterPlan`). OPCIONAL: ausente => o `.js` ve `{}`.
   */
  input?: Record<string, unknown>;
  /**
   * Teto de RE-PLAN exposto como `ctx.maxPlanRounds` (SPEC-010 redesign FIX-F2a).
   * FONTE UNICA = `manifest.sprintPlan`. OPCIONAL: ausente => o `.js` usa 3.
   */
  maxPlanRounds?: number;
  /**
   * Teto do fix loop por sprint exposto como `ctx.maxDevRounds` (FIX-F2a/b).
   * FONTE UNICA = `manifest.sprintPlan`. OPCIONAL: ausente => o `.js` usa 3.
   */
  maxDevRounds?: number;
  /**
   * Catalogo de agentes (id+name+description) exposto como `ctx.agentCatalog`.
   * FONTE = `agentCatalogSnapshot` do bundle PERSISTIDO (mesmo path no resume =
   * deterministico). O Sprint Planner o LE para escolher o coder especialista por
   * stack. OPCIONAL: ausente (bundle legado) => o `.js` ve `[]`.
   */
  agentCatalog?: Array<{ id: string; name: string; description?: string }>;
  /** Teto de wall-clock do coordinator inteiro (ms). Estouro = kill. */
  wallTimeoutMs: number;
  /** Janela maxima sem heartbeat do filho (ms). Estouro = kill (idle). */
  idleTimeoutMs: number;
  /** Factory do processo (default: utilityProcess/child_process; testes injetam). */
  factory: SandboxProcessFactory;
  /**
   * Host API: um handler por primitiva. Recebe o argumento cru do node e devolve
   * o valor (ou rejeita). TODA guarda (path/policy/budget/custo) roda AQUI, no
   * pai (SPEC 8.0.1). `artifact` ja chega com o path validado pelo guard do
   * protocolo; handlers podem revalidar.
   */
  handlers: WorkflowSandboxHandlers;
  /** Hook opcional de eventos de ciclo de vida (para stream/log do runner). */
  onLifecycle?: (event: WorkflowSandboxLifecycleEvent) => void;
}

export type WorkflowSandboxHandlers = {
  [K in SandboxPrimitive]?: (arg: unknown) => Promise<unknown> | unknown;
};

export type WorkflowSandboxLifecycleEvent =
  | { type: 'hello' }
  | { type: 'heartbeat'; uptimeMs: number }
  | { type: 'primitive'; primitive: SandboxPrimitive }
  | { type: 'killed'; reason: WorkflowSandboxKillReason };

export type WorkflowSandboxKillReason =
  | 'wall-timeout'
  | 'idle-timeout'
  | 'protocol-violation'
  | 'crash'
  | 'parent-abort';

export type WorkflowSandboxResult =
  | { status: 'completed'; value: unknown }
  | { status: 'failed'; reason: WorkflowSandboxKillReason; message: string };

/** Erro tipado de falha do sandbox (crash/timeout/violacao). */
export class WorkflowSandboxError extends Error {
  readonly reason: WorkflowSandboxKillReason;
  constructor(reason: WorkflowSandboxKillReason, message: string) {
    super(message);
    this.name = 'WorkflowSandboxError';
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------
// Execucao
// ---------------------------------------------------------------------------

/**
 * Roda o coordinator no filho e resolve quando ele termina (result) ou falha
 * (timeout/idle/crash/violacao). NUNCA rejeita por erro do filho - devolve um
 * resultado tipado `{ status: 'failed', reason, message }`; o runner decide o
 * que fazer. Erros de PROGRAMACAO do proprio host (ex: factory nula) ainda
 * lancam.
 */
export function runWorkflowSandbox(options: WorkflowSandboxOptions): Promise<WorkflowSandboxResult> {
  const {
    transformedSource,
    budget,
    autonomy,
    input,
    maxPlanRounds,
    maxDevRounds,
    agentCatalog,
    wallTimeoutMs,
    idleTimeoutMs,
    factory,
    handlers,
    onLifecycle,
  } = options;

  return new Promise<WorkflowSandboxResult>((resolve) => {
    const child = factory.spawn();
    let settled = false;
    let helloSeen = false;

    let wallTimer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const clearTimers = () => {
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = null;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const finish = (result: WorkflowSandboxResult, killReason?: WorkflowSandboxKillReason) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (killReason) {
        onLifecycle?.({ type: 'killed', reason: killReason });
        try {
          child.kill();
        } catch (err) {
          logger.warn({ err }, 'falha ao matar filho do sandbox (provavelmente ja morto)');
        }
      }
      resolve(result);
    };

    const killWith = (reason: WorkflowSandboxKillReason, message: string) => {
      logger.warn({ reason, message }, 'sandbox: matando filho');
      finish({ status: 'failed', reason, message }, reason);
    };

    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        killWith('idle-timeout', `filho sem heartbeat por ${idleTimeoutMs}ms`);
      }, idleTimeoutMs);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
    };

    // Wall timer: teto absoluto do coordinator (SPEC 8.0.1). Loop infinito do
    // script trava aqui e o filho e morto.
    wallTimer = setTimeout(() => {
      killWith('wall-timeout', `coordinator excedeu ${wallTimeoutMs}ms de wall-clock`);
    }, wallTimeoutMs);
    if (typeof wallTimer.unref === 'function') wallTimer.unref();

    // Idle timer comeca a contar imediatamente; o primeiro heartbeat re-arma.
    armIdle();

    // Saida do filho: se ainda nao resolvemos, e crash (SPEC 8.0.1).
    child.onExit((code, signal) => {
      if (settled) return;
      const msg = `filho do sandbox saiu antes do resultado (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      finish({ status: 'failed', reason: 'crash', message: msg }, undefined);
    });

    // Mensagens do filho: TODA mensagem e validada; forma desconhecida = kill
    // (SPEC 8.0 P0: "Toda mensagem fora do protocolo = kill").
    child.onMessage((raw) => {
      if (settled) return;
      const msg: SandboxChildMessage | null = parseChildMessage(raw);
      if (!msg) {
        killWith('protocol-violation', 'mensagem do filho fora do protocolo allowlist');
        return;
      }
      switch (msg.t) {
        case 'hello': {
          if (msg.protocol !== SANDBOX_PROTOCOL_VERSION) {
            killWith('protocol-violation', `protocolo do filho incompativel: ${msg.protocol}`);
            return;
          }
          helloSeen = true;
          onLifecycle?.({ type: 'hello' });
          // Entrega a ordem de execucao so apos o handshake. SPEC-010 sec 6:
          // autonomia + input do run viram ctx.autonomy/ctx.input no filho;
          // incluidos so quando presentes (ausencia = fallback do `.js`).
          const runMsg: SandboxParentMessage = { t: 'run', transformedSource, budget };
          if (autonomy !== undefined) runMsg.autonomy = autonomy;
          if (input !== undefined) runMsg.input = input;
          // FIX-F2a: tetos dos loops (FONTE UNICA = manifest.sprintPlan) viram
          // ctx.maxPlanRounds/ctx.maxDevRounds no filho; ausencia = fallback do `.js`.
          if (maxPlanRounds !== undefined) runMsg.maxPlanRounds = maxPlanRounds;
          if (maxDevRounds !== undefined) runMsg.maxDevRounds = maxDevRounds;
          // Catalogo de agentes (FONTE = bundle persistido) vira ctx.agentCatalog
          // no filho; ausencia = o `.js` ve []. Incluido so quando presente.
          if (agentCatalog !== undefined) runMsg.agentCatalog = agentCatalog;
          child.send(runMsg);
          return;
        }
        case 'heartbeat':
          armIdle();
          onLifecycle?.({ type: 'heartbeat', uptimeMs: msg.uptimeMs });
          return;
        case 'call':
          // Antes de qualquer guarda, exige que o handshake tenha ocorrido.
          if (!helloSeen) {
            killWith('protocol-violation', 'call antes do handshake hello');
            return;
          }
          void dispatchCall(msg.callId, msg.primitive, msg.arg);
          return;
        case 'result':
          finish({ status: 'completed', value: msg.value }, undefined);
          // O filho terminou seu trabalho; encerra o processo descartavel.
          try {
            child.kill();
          } catch {
            /* ja pode ter saido sozinho */
          }
          return;
        case 'fatal':
          finish({ status: 'failed', reason: 'crash', message: msg.message }, undefined);
          try {
            child.kill();
          } catch {
            /* idem */
          }
          return;
      }
    });

    async function dispatchCall(callId: number, primitive: SandboxPrimitive, arg: unknown): Promise<void> {
      onLifecycle?.({ type: 'primitive', primitive });

      // Guard do protocolo para `artifact`: path precisa ser relativo e contido
      // (SPEC 7.3/3.2). Primeira linha de defesa, antes do handler real.
      if (primitive === 'artifact') {
        const rel = (arg as { path?: unknown } | null)?.path;
        if (!isSafeArtifactRelativePath(rel)) {
          reject(callId, 'artifact path invalido: deve ser relativo e dentro do run dir');
          return;
        }
      }

      const handler = handlers[primitive];
      if (!handler) {
        // Primitiva sem host API plugada e erro estrutural do node, nao do filho.
        reject(callId, `primitiva ${primitive} sem handler no host`);
        return;
      }
      try {
        const value = await handler(arg);
        resolveCall(callId, value);
      } catch (err) {
        // Discrimina fatal/estrutural (WorkflowHostFatalError) de recuperavel: o
        // filho usa esse flag para, dentro de parallel()/pipeline(), cancelar o
        // grupo e RE-LANCAR em vez de virar `null` (SPEC 7.3). Deteccao por
        // duck-type para nao acoplar este transporte ao host-api.
        reject(callId, err instanceof Error ? err.message : String(err), isHostFatalError(err));
      }
    }

    function resolveCall(callId: number, value: unknown): void {
      if (settled) return;
      child.send({ t: 'primitive-result', callId, value });
    }

    function reject(callId: number, message: string, fatal = false): void {
      if (settled) return;
      child.send({ t: 'primitive-error', callId, message, fatal });
    }
  });
}

// ---------------------------------------------------------------------------
// Factory real (utilityProcess preferido; child_process como fallback)
// ---------------------------------------------------------------------------

/**
 * Caminho do entry do filho empacotado. O bundle do main process emite o filho
 * ao lado deste modulo; em dev/teste o fork de Node puro injeta a factory e nao
 * usa este caminho.
 */
export const SANDBOX_CHILD_ENTRY_BASENAME = 'workflow-sandbox-child.js';

/**
 * Cria a factory de PRODUCAO. Preferencia: `utilityProcess.fork` do Electron
 * (SPEC 8.0.1 nota). Esta funcao NAO e exercida sob vitest (utilityProcess so
 * existe no main do Electron); por isso fica isolada e e o residuo de smoke
 * manual de AC-2.1. `childEntryPath` deve apontar para o entry empacotado.
 */
export function createUtilityProcessFactory(childEntryPath: string): SandboxProcessFactory {
  return {
    spawn(): SandboxProcessHandle {
      // Import tardio e defensivo: `electron` so resolve no main process real.
      // Mantemos o tipo como unknown e validamos a presenca de utilityProcess.
      const electron = loadElectron();
      const utilityProcess = electron?.utilityProcess as
        | {
            fork(
              modulePath: string,
              args?: string[],
              options?: Record<string, unknown>,
            ): UtilityChild;
          }
        | undefined;
      if (!utilityProcess || typeof utilityProcess.fork !== 'function') {
        throw new WorkflowSandboxError(
          'crash',
          'utilityProcess indisponivel; use createNodeForkFactory como fallback',
        );
      }
      const proc: UtilityChild = utilityProcess.fork(childEntryPath, [], {
        env: { ...process.env, LIONCLAW_WORKFLOW_SANDBOX_CHILD: '1' },
        serviceName: 'lionclaw-dynamic-workflow-sandbox',
        stdio: 'ignore',
      });
      let killed = false;
      return {
        get pid() {
          return proc.pid;
        },
        send: (message) => proc.postMessage(message),
        onMessage: (cb) => proc.on('message', (value: unknown) => cb(value)),
        onExit: (cb) => proc.on('exit', (code: number) => cb(code ?? null, null)),
        kill: () => {
          if (killed) return;
          killed = true;
          try {
            proc.kill();
          } catch {
            /* ja morto */
          }
        },
      };
    },
  };
}

interface UtilityChild {
  readonly pid?: number;
  postMessage(message: unknown): void;
  on(event: 'message', cb: (value: unknown) => void): void;
  on(event: 'exit', cb: (code: number) => void): void;
  kill(): boolean;
}

/**
 * Factory de FALLBACK: `child_process.fork` + `ELECTRON_RUN_AS_NODE` (SPEC 8.0.1
 * nota, alternativa aceitavel). Tambem e o que os testes usam para exercer o
 * blast radius com um processo de SO real sem a casca do Electron. `childEntry`
 * aponta para o entry do filho (em producao o `.js` empacotado; em teste um
 * `.cjs` que fala o protocolo).
 */
export function createNodeForkFactory(childEntry: string, extraEnv?: Record<string, string>): SandboxProcessFactory {
  return {
    spawn(): SandboxProcessHandle {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { fork } = require('child_process') as typeof import('child_process');
      const child = fork(childEntry, [], {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          LIONCLAW_WORKFLOW_SANDBOX_CHILD: '1',
          ...extraEnv,
        },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      let killed = false;
      return {
        get pid() {
          return child.pid;
        },
        send: (message) => {
          try {
            child.send(message);
          } catch (err) {
            logger.warn({ err }, 'falha ao enviar mensagem ao filho (provavelmente morto)');
          }
        },
        onMessage: (cb) => child.on('message', (value: unknown) => cb(value)),
        onExit: (cb) => child.on('exit', (code, signal) => cb(code, signal)),
        kill: () => {
          if (killed) return;
          killed = true;
          try {
            child.kill('SIGKILL');
          } catch {
            /* ja morto */
          }
        },
      };
    },
  };
}

function loadElectron(): { utilityProcess?: unknown } | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('electron') as { utilityProcess?: unknown };
  } catch {
    return null;
  }
}

/**
 * Duck-type de um erro FATAL/estrutural do host (`WorkflowHostFatalError`, S11).
 * Detecta sem importar a classe (este modulo e o transporte do sandbox e nao
 * pode acoplar ao host-api). O contrato e o marcador estavel
 * `isWorkflowHostFatal === true` + `name === 'WorkflowHostFatalError'`; qualquer
 * um dos dois confirma a fatalidade. Erro sem o marcador = recuperavel (o filho
 * o trata como `null` dentro de parallel()/pipeline(), como antes).
 */
function isHostFatalError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { isWorkflowHostFatal?: unknown; name?: unknown };
  return e.isWorkflowHostFatal === true || e.name === 'WorkflowHostFatalError';
}
