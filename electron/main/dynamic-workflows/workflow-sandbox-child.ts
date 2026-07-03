/**
 * Entry do PROCESSO FILHO do sandbox (SPEC 8.0.1).
 *
 * Este modulo roda num processo Node descartavel (via utilityProcess.fork no
 * Electron, ou child_process.fork com ELECTRON_RUN_AS_NODE como fallback - ver
 * workflow-sandbox.ts). Ele:
 *  - cria um contexto `node:vm` LIMPO cujo global so tem as primitivas da host
 *    API + `budget` (capability vazia: sem fs/process/rede/require - SPEC 8.0);
 *  - compila a fonte JA transformada pelo compiler (workflow-js-compiler) e a
 *    executa, obtendo `__run`;
 *  - cada primitiva chamada pelo script vira uma mensagem `call` para o pai e
 *    bloqueia ate `primitive-result`/`primitive-error` (SPEC 8.0.1: toda guarda
 *    no pai);
 *  - manda heartbeat periodico (SPEC 8.0.1: idle timeout do pai);
 *  - reporta `result`/`fatal` ao final.
 *
 * O ponto-chave de seguranca: o contexto vm NAO recebe `require`, `process`,
 * `globalThis` do host, `Buffer`, timers ilimitados nem qualquer Node global. Se
 * o script tentar usa-los, da ReferenceError DENTRO do filho (contido), nunca
 * efeito real. Os timers do heartbeat vivem no escopo do MODULO (Node), nao no
 * contexto vm.
 *
 * NOTA: este arquivo e o ALVO do fork. Ele e carregado como entry de processo,
 * entao mantemos os imports de runtime minimos (so `node:vm`) e o protocolo por
 * import de tipo + helpers puros.
 */

import vm from 'node:vm';
import {
  PROXIED_PRIMITIVES,
  SANDBOX_PROTOCOL_VERSION,
  parseParentMessage,
  type SandboxChildMessage,
  type SandboxParentMessage,
  type SandboxParentRun,
  type SandboxBudgetSnapshot,
} from './sandbox-protocol';

/**
 * Teto defensivo child-side de quantos thunks de `parallel()`/`pipeline()` iniciar
 * de uma vez. NAO e o teto de agentes vivos: o teto REAL de concorrencia de
 * `agent()` (SPEC 7.3 secao 9: `manifest.parallelism.maxConcurrentAgents`) e
 * enforced no PAI por um semaforo global sobre as chamadas `agent` que chegam como
 * `call` (workflow-host-api: createAgentSemaphore). Aqui no filho so escalonamos
 * QUANTOS thunks disparar; este valor evita um fan-out absurdo de uma vez, mas o
 * efeito real de cada agent() e serializado/limitado pelo semaforo do pai.
 */
const CHILD_PARALLEL_HARD_CAP = 64;

// ---------------------------------------------------------------------------
// Transporte: utilityProcess (process.parentPort) OU child_process (process.send)
// ---------------------------------------------------------------------------

interface ChildTransport {
  send(msg: SandboxChildMessage): void;
  onMessage(cb: (msg: unknown) => void): void;
}

/**
 * Detecta o transporte disponivel. `process.parentPort` existe quando o filho
 * roda sob `utilityProcess.fork` do Electron; caso contrario usamos o canal IPC
 * classico de `child_process.fork` (`process.send` + `process.on('message')`).
 */
function resolveTransport(): ChildTransport | null {
  const proc = process as unknown as {
    parentPort?: {
      postMessage(value: unknown): void;
      on(event: 'message', cb: (e: { data: unknown }) => void): void;
    };
    send?: (msg: unknown) => void;
    on?: (event: 'message', cb: (msg: unknown) => void) => void;
  };
  if (proc.parentPort && typeof proc.parentPort.postMessage === 'function') {
    const port = proc.parentPort;
    return {
      send: (msg) => port.postMessage(msg),
      onMessage: (cb) => port.on('message', (e) => cb(e?.data)),
    };
  }
  if (typeof proc.send === 'function' && typeof proc.on === 'function') {
    const send = proc.send.bind(process);
    return {
      send: (msg) => send(msg),
      onMessage: (cb) => proc.on!('message', (msg) => cb(msg)),
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Estado do filho
// ---------------------------------------------------------------------------

const HEARTBEAT_INTERVAL_MS = 1_000;
const startedAt = Date.now(); // relogio do MODULO (fora do vm); ok para uptime

let transport: ChildTransport | null = null;
let nextCallId = 1;
const pendingCalls = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (err: Error) => void }
>();

function sendToParent(msg: SandboxChildMessage): void {
  if (transport) transport.send(msg);
}

function fatal(message: string, stack?: string): void {
  sendToParent({ t: 'fatal', message, stack });
}

/**
 * Erro de uma primitiva rejeitada pelo pai. Carrega o discriminador `fatal` do
 * `primitive-error` (SPEC 7.3): dentro de parallel()/pipeline(), erro recuperavel
 * vira `null` no array, mas FATAL cancela o grupo e RE-LANCA (propaga ate
 * runWorkflow -> mensagem `fatal` -> run failed/blocked). Fora desses grupos, o
 * thunk simplesmente lanca (o script ja recebe `null` de agent() recuperavel).
 */
class PrimitiveRejection extends Error {
  readonly fatal: boolean;
  constructor(message: string, fatal: boolean) {
    super(message);
    this.name = 'PrimitiveRejection';
    this.fatal = fatal;
  }
}

/** true se o erro pego dentro de um grupo deve cancelar+re-lancar (fatal). */
function isFatalRejection(err: unknown): boolean {
  return err instanceof PrimitiveRejection && err.fatal === true;
}

/**
 * Invoca uma primitiva no pai e devolve uma Promise que resolve/rejeita quando
 * a resposta correlata chega. Esta funcao e o UNICO efeito externo disponivel ao
 * script - tudo passa por aqui e e policiado no pai.
 */
function callPrimitive(primitive: string, arg: unknown): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const callId = nextCallId++;
    pendingCalls.set(callId, { resolve, reject });
    sendToParent({ t: 'call', callId, primitive: primitive as never, arg });
  });
}

// ---------------------------------------------------------------------------
// Construcao do contexto vm LIMPO (capability vazia + primitivas + budget)
// ---------------------------------------------------------------------------

function buildBudget(snapshot: SandboxBudgetSnapshot) {
  // O budget e um snapshot: spent/remaining sao funcoes que leem o snapshot
  // entregue pelo pai no inicio. Atualizacoes finas de gasto durante o run sao
  // refletidas pelo pai bloqueando novas chamadas (SPEC 7.3), nao por mutacao
  // aqui (manter determinismo do coordinator).
  return {
    total: snapshot.totalUsd,
    spent: () => snapshot.spentUsd,
    remaining: () => snapshot.totalUsd - snapshot.spentUsd,
  };
}

/** Opcoes de `parallel(thunks, options)` (SPEC 7.3); espelha ParallelOptions do host. */
interface ChildParallelOptions {
  id?: string;
  maxConcurrency?: number;
  failFast?: boolean;
}

type ChildThunk = () => Promise<unknown> | unknown;
type ChildStage = (prevResult: unknown, originalItem: unknown, index: number) => Promise<unknown> | unknown;

/**
 * `parallel(thunks, options)` LOCAL no filho (SPEC 7.3). Control-flow: nao cruza
 * o IPC. Cada thunk e uma funcao preguicosa que tipicamente chama `agent()` (que
 * SIM cruza como `call`). BARRIER (espera todos). Concorrencia limitada por
 * `options.maxConcurrency` e por um teto defensivo child-side (CHILD_PARALLEL_HARD_CAP).
 *
 * Teto do MANIFEST (`parallelism.maxConcurrentAgents`, SPEC 7.3 secao 9): NAO e
 * aplicado aqui no filho - e enforced no PAI por um semaforo global sobre as
 * chamadas `agent()` que chegam como `call` (workflow-host-api). Assim, um script
 * que omita `maxConcurrency` e dependa do teto do host fica limitado mesmo que o
 * fan-out de thunks daqui seja maior; o `maxConcurrency` daqui so limita QUANTOS
 * thunks iniciar de uma vez, nao o numero de agentes vivos.
 *
 * Contrato de erro (SPEC 7.3, EXATO): thunk com falha RECUPERAVEL vira `null`
 * naquela posicao (o array nunca rejeita; recuperavel de `agent()` ja chega como
 * `null` sem lancar). Erro FATAL (PrimitiveRejection.fatal) CANCELA o grupo e
 * RE-LANCA (propaga ate runWorkflow -> `fatal` -> run failed/blocked). `failFast`
 * (opt-in) cancela os thunks ainda nao iniciados no primeiro erro recuperavel.
 * Retorna os resultados NA ORDEM dos thunks.
 */
async function runParallelLocal(
  thunksArg: unknown,
  optionsArg: unknown,
): Promise<unknown[]> {
  const thunks: ChildThunk[] = Array.isArray(thunksArg)
    ? (thunksArg.filter((t) => typeof t === 'function') as ChildThunk[])
    : [];
  const options: ChildParallelOptions =
    optionsArg && typeof optionsArg === 'object' ? (optionsArg as ChildParallelOptions) : {};
  const requested =
    typeof options.maxConcurrency === 'number' && options.maxConcurrency > 0
      ? Math.floor(options.maxConcurrency)
      : thunks.length || 1;
  const concurrency = Math.max(1, Math.min(requested, CHILD_PARALLEL_HARD_CAP, thunks.length || 1));
  const failFast = options.failFast === true;

  const results = new Array<unknown>(thunks.length);
  let nextIndex = 0;
  let cancelled = false;
  // Primeiro erro fatal capturado: cancela o grupo e e re-lancado apos a barrier.
  let fatalErr: unknown = null;

  async function worker(): Promise<void> {
    while (true) {
      if (cancelled || fatalErr) return;
      const idx = nextIndex++;
      if (idx >= thunks.length) return;
      try {
        results[idx] = await thunks[idx]();
      } catch (err) {
        if (isFatalRejection(err)) {
          // FATAL cancela o grupo e propaga (nunca vira null silencioso).
          if (!fatalErr) fatalErr = err;
          return;
        }
        // Recuperavel: null naquela posicao (SPEC 7.3: nunca rejeita o array).
        results[idx] = null;
        if (failFast) {
          cancelled = true; // cancela os thunks ainda NAO iniciados
          return;
        }
      }
    }
  }

  const workers: Promise<void>[] = [];
  for (let i = 0; i < concurrency; i++) workers.push(worker());
  await Promise.all(workers);
  // Barrier: se algum thunk foi fatal, RE-LANCA agora (bloqueia o run).
  if (fatalErr) throw fatalErr;
  return results;
}

/**
 * `pipeline(items, ...stages)` LOCAL no filho (SPEC 7.3). Cada item passa por
 * TODAS as stages independentemente, SEM barrier entre stages (item A pode estar
 * na stage 3 enquanto B esta na stage 1). Cada stage recebe
 * `(prevResult, originalItem, index)`. Concorrencia limitada pelo teto defensivo
 * child-side (CHILD_PARALLEL_HARD_CAP); o teto do MANIFEST
 * (`parallelism.maxConcurrentAgents`) e enforced no PAI pelo semaforo global
 * sobre as chamadas `agent()` (ver runParallelLocal e workflow-host-api).
 *
 * Contrato de erro (SPEC 7.3): stage com falha RECUPERAVEL naquele item derruba
 * AQUELE item para `null` (os demais seguem). Erro FATAL
 * (PrimitiveRejection.fatal) CANCELA tudo e RE-LANCA (propaga ate runWorkflow ->
 * `fatal` -> run failed/blocked). Retorna um resultado por item, na ordem.
 */
async function runPipelineLocal(
  itemsArg: unknown,
  stagesArg: unknown,
): Promise<unknown[]> {
  const items: unknown[] = Array.isArray(itemsArg) ? itemsArg : [];
  const stages: ChildStage[] = Array.isArray(stagesArg)
    ? (stagesArg.filter((s) => typeof s === 'function') as ChildStage[])
    : [];
  const concurrency = Math.max(1, Math.min(CHILD_PARALLEL_HARD_CAP, items.length || 1));

  const results = new Array<unknown>(items.length);
  let nextIndex = 0;
  // Primeiro erro fatal: cancela o sweep e e re-lancado apos a barrier final.
  let fatalErr: unknown = null;

  async function runItem(item: unknown, index: number): Promise<unknown> {
    let acc: unknown = item;
    for (const stage of stages) {
      if (fatalErr) return null;
      acc = await stage(acc, item, index);
    }
    return acc;
  }

  async function worker(): Promise<void> {
    while (true) {
      if (fatalErr) return;
      const idx = nextIndex++;
      if (idx >= items.length) return;
      try {
        results[idx] = await runItem(items[idx], idx);
      } catch (err) {
        if (isFatalRejection(err)) {
          // FATAL cancela o sweep inteiro e propaga (nunca null silencioso).
          if (!fatalErr) fatalErr = err;
          return;
        }
        // Recuperavel: stage que lanca naquele item -> null (os outros seguem).
        results[idx] = null;
      }
    }
  }

  const workers: Promise<void>[] = [];
  for (let i = 0; i < concurrency; i++) workers.push(worker());
  await Promise.all(workers);
  if (fatalErr) throw fatalErr;
  return results;
}

/**
 * Estado do run injetado no ctx alem das primitivas + budget (SPEC-010 sec 6,
 * FASE 4b-D2). O `.js` plan-driven le `ctx.autonomy` para escolher o gate de
 * ENTREGA (full -> orchestrator; senao -> human) e `ctx.input.pauseAfterPlan`
 * para a pausa opcional pos-plano. Ambos vem do pai no payload `run` e sao
 * READ-ONLY para o script (o sandbox so os expoe; quem persiste autonomia/input
 * e o runner). Ausentes => fallback seguro (autonomy=undefined, input={}).
 */
interface SandboxCtxState {
  autonomy?: 'semi' | 'full';
  input?: Record<string, unknown>;
  /**
   * Tetos dos loops do plano (SPEC-010 redesign FIX-F2a). FONTE UNICA =
   * `manifest.sprintPlan`. O `.js` LE `ctx.maxPlanRounds`/`ctx.maxDevRounds` para
   * limitar os loops em vez de constantes BAKED no script (que divergiriam do
   * numero de planner-rN pre-expandidos no manifest). Ausentes => o `.js` usa 3.
   */
  maxPlanRounds?: number;
  maxDevRounds?: number;
  /**
   * Catalogo de agentes (id+name+description) do bundle PERSISTIDO. O `.js` LE
   * `ctx.agentCatalog` no prompt do Sprint Planner para escolher o coder
   * especialista por stack. Ausente (bundle legado) => o `.js` ve `[]`.
   */
  agentCatalog?: Array<{ id: string; name: string; description?: string }>;
}

function buildSandboxGlobals(
  snapshot: SandboxBudgetSnapshot,
  ctxState: SandboxCtxState,
): Record<string, unknown> {
  const globals: Record<string, unknown> = {};
  // Cada primitiva PROXIED vira um proxy async para o pai (toda guarda no pai -
  // SPEC 8.0.1). parallel/pipeline NAO entram aqui: sao control-flow LOCAL (os
  // thunks/stages sao funcoes JS que o structured clone descartaria). budget e
  // objeto, nao funcao, e tambem fica fora deste loop.
  //
  // SPEC-010 sec 5.1: `validateSprintPlan` e `materializeSprintPlan` ja estao em
  // PROXIED_PRIMITIVES, entao este loop as expoe AUTOMATICAMENTE como globais
  // async (`validateSprintPlan(rawSprints)` / `materializeSprintPlan(plan)`),
  // pelo mesmo mecanismo de phase/agent/gate. Nenhum tratamento especial: o arg
  // (plano cru / plano normalizado) e serializavel e a guarda roda no pai.
  for (const primitive of PROXIED_PRIMITIVES) {
    globals[primitive] = (arg: unknown) => callPrimitive(primitive, arg);
  }
  // Control-flow local: orquestram os globais proxied acima, com a semantica
  // EXATA da SPEC 7.3 (barrier em parallel; sweep sem barrier em pipeline).
  globals.parallel = (thunks: unknown, options?: unknown) => runParallelLocal(thunks, options);
  globals.pipeline = (items: unknown, ...stages: unknown[]) => runPipelineLocal(items, stages);
  globals.budget = buildBudget(snapshot);
  // SPEC-010 sec 6 (FASE 4b-D2): estado do run para o ctx. VALORES (nao funcoes):
  // o `.js` le `ctx.autonomy` (selecao do gate de entrega) e `ctx.input`
  // (`pauseAfterPlan`). `autonomy` ausente fica undefined (o `.js` cai no
  // fallback humano); `input` sempre e objeto (default {}) para o `.js` poder
  // ler `ctx.input.pauseAfterPlan` sem guard extra. Snapshot do clone do pai:
  // mutacoes do script ficam contidas no vm e nao voltam ao host.
  if (ctxState.autonomy !== undefined) globals.autonomy = ctxState.autonomy;
  globals.input = ctxState.input ?? {};
  // FIX-F2a: tetos dos loops do plano (FONTE UNICA = manifest.sprintPlan) viram
  // ctx.maxPlanRounds/ctx.maxDevRounds. VALORES (nao funcoes). Ausentes ficam
  // undefined: o `.js` cai no fallback 3 (ctx.maxPlanRounds || 3).
  if (ctxState.maxPlanRounds !== undefined) globals.maxPlanRounds = ctxState.maxPlanRounds;
  if (ctxState.maxDevRounds !== undefined) globals.maxDevRounds = ctxState.maxDevRounds;
  // Catalogo de agentes (FONTE = bundle persistido) vira ctx.agentCatalog. VALOR
  // (nao funcao). Default [] (sempre array, igual globals.input = {}) para o `.js`
  // poder iterar ctx.agentCatalog sem guard; ausente/bundle legado => [].
  globals.agentCatalog = ctxState.agentCatalog ?? [];
  // Console minimo redirecionado para a primitiva `log` (sem acesso a stdout
  // real do processo). NAO injetamos process/Buffer/require/timers.
  globals.console = {
    log: (...args: unknown[]) => callPrimitive('log', { message: joinArgs(args) }),
    error: (...args: unknown[]) => callPrimitive('log', { message: joinArgs(args), level: 'error' }),
    warn: (...args: unknown[]) => callPrimitive('log', { message: joinArgs(args), level: 'warn' }),
  };
  return globals;
}

function joinArgs(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === 'string') return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(' ');
}

// ---------------------------------------------------------------------------
// Execucao
// ---------------------------------------------------------------------------

async function runWorkflow(payload: SandboxParentRun): Promise<void> {
  // SPEC-010 sec 6 (FASE 4b-D2): autonomia + input do run do payload viram
  // ctx.autonomy / ctx.input (read-only para o `.js`).
  const sandbox = buildSandboxGlobals(payload.budget, {
    autonomy: payload.autonomy,
    input: payload.input,
    maxPlanRounds: payload.maxPlanRounds,
    maxDevRounds: payload.maxDevRounds,
    agentCatalog: payload.agentCatalog,
  });
  // Contexto LIMPO: o objeto sandbox vira o globalThis do vm. Nada do host
  // vaza (vm.createContext nao herda o global do processo).
  const context = vm.createContext(sandbox, {
    name: 'dynamic-workflow-coordinator',
    codeGeneration: { strings: false, wasm: false }, // bloqueia eval/new Function dentro do vm
  });

  let script: vm.Script;
  try {
    script = new vm.Script(payload.transformedSource, { filename: 'workflow.js' });
  } catch (err) {
    fatal(`falha ao compilar workflow.js no vm: ${errMessage(err)}`, errStack(err));
    return;
  }

  // Executa o corpo: define globalThis.__run (o transform garante isso).
  try {
    script.runInContext(context, { displayErrors: true });
  } catch (err) {
    fatal(`erro ao avaliar workflow.js: ${errMessage(err)}`, errStack(err));
    return;
  }

  const runFn = (sandbox as { __run?: unknown }).__run;
  if (typeof runFn !== 'function') {
    fatal('workflow.js nao definiu run(ctx) executavel apos transform');
    return;
  }

  // ctx = as proprias primitivas (o script desestrutura { phase, agent, ... })
  // + budget + (SPEC-010 sec 6) autonomy/input do run, lidos por ctx.autonomy /
  // ctx.input.pauseAfterPlan para escolher o gate de entrega e a pausa pos-plano.
  const ctx = sandbox;
  try {
    const value = await (runFn as (c: unknown) => unknown)(ctx);
    sendToParent({ t: 'result', value: serializable(value) });
  } catch (err) {
    fatal(`run(ctx) lancou: ${errMessage(err)}`, errStack(err));
  }
}

/** Garante que o valor de retorno e serializavel (SPEC 7.2). */
function serializable(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value ?? null));
  } catch {
    return null;
  }
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function errStack(err: unknown): string | undefined {
  return err instanceof Error ? err.stack : undefined;
}

// ---------------------------------------------------------------------------
// Loop de mensagens do pai
// ---------------------------------------------------------------------------

function handleParentMessage(raw: unknown): void {
  const msg: SandboxParentMessage | null = parseParentMessage(raw);
  if (!msg) return; // mensagem desconhecida do pai: ignora (defensivo)
  switch (msg.t) {
    case 'run':
      void runWorkflow(msg);
      return;
    case 'primitive-result': {
      const pending = pendingCalls.get(msg.callId);
      if (pending) {
        pendingCalls.delete(msg.callId);
        pending.resolve(msg.value);
      }
      return;
    }
    case 'primitive-error': {
      const pending = pendingCalls.get(msg.callId);
      if (pending) {
        pendingCalls.delete(msg.callId);
        // Propaga o discriminador `fatal` do protocolo para o erro: parallel/
        // pipeline locais re-lancam quando fatal; recuperavel vira null.
        pending.reject(new PrimitiveRejection(msg.message, msg.fatal === true));
      }
      return;
    }
  }
}

/**
 * Bootstrap do filho. Exportado para teste (um fork de Node puro chama isto). Em
 * producao, o modulo se auto-inicia quando carregado como entry de processo.
 */
export function startSandboxChild(): void {
  transport = resolveTransport();
  if (!transport) {
    // Sem canal IPC: nao ha como reportar; encerra silenciosamente.
    return;
  }
  transport.onMessage(handleParentMessage);

  // Heartbeat: timer do MODULO Node, fora do contexto vm.
  const heartbeat = setInterval(() => {
    sendToParent({ t: 'heartbeat', uptimeMs: Date.now() - startedAt });
  }, HEARTBEAT_INTERVAL_MS);
  // Nao seguramos o event loop so pelo heartbeat.
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  // Avisa o pai que subiu e esta pronto.
  sendToParent({ t: 'hello', protocol: SANDBOX_PROTOCOL_VERSION });

  // Erros nao capturados no filho viram `fatal` (o pai mata mesmo assim, mas
  // damos a ele uma mensagem util) - SPEC 8.0.1 blast radius.
  process.on('uncaughtException', (err) => {
    fatal(`uncaughtException no filho: ${errMessage(err)}`, errStack(err));
  });
  process.on('unhandledRejection', (reason) => {
    fatal(`unhandledRejection no filho: ${errMessage(reason)}`);
  });
}

// Auto-start quando carregado como entry de processo (nao sob import de teste).
// O guard evita auto-iniciar quando o modulo e apenas importado para unit test
// dos helpers puros: so inicia se houver um transporte de processo presente.
if (process.env.LIONCLAW_WORKFLOW_SANDBOX_CHILD === '1') {
  startSandboxChild();
}
