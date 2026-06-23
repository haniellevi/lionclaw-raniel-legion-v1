/**
 * Protocolo IPC allowlist entre o processo filho do sandbox e o processo pai
 * (SPEC 8.0.1: "processo Node filho com protocolo IPC allowlist entre filho e pai").
 *
 * Toda mensagem que cruza o canal e tipada e discriminada por `t`. Qualquer
 * mensagem fora deste protocolo (forma desconhecida, primitiva nao listada,
 * payload malformado) e tratada como violacao: o pai mata o filho (SPEC 8.0
 * regra P0, "Toda mensagem fora do protocolo = kill"). O filho so consegue
 * falar com o mundo real por estas mensagens, porque o contexto vm tem
 * capability vazia (sem fs/process/rede), entao cada efeito colateral passa
 * pela host API host-controlada (SPEC 8.0.1 ponto "Toda guarda no pai").
 *
 * As primitivas espelham SPEC 7.3: phase/agent/parallel/pipeline/gate/artifact/
 * checkpoint/log/budget. handshake/heartbeat/result/fatal sao o controle de
 * ciclo de vida (SPEC 8.0.1: blast radius / heartbeat).
 *
 * SPEC-010 (redesign por sprints, sec 5.1) adiciona DUAS primitivas proxied de
 * manifest dinamico - `validateSprintPlan` (check deterministico + normalizacao
 * do plano gerado pelo Planner) e `materializeSprintPlan` (insere os nodes de
 * dev no manifest a partir do plano JA validado). Sao guardas no PAI (toda
 * guarda no pai), entao entram tanto na allowlist de validacao estatica quanto
 * em PROXIED_PRIMITIVES (cruzam o canal como `call`, igual a phase/agent/gate).
 */

/** Versao do protocolo. Incompativel = handshake recusado pelo pai. */
export const SANDBOX_PROTOCOL_VERSION = 1 as const;

/**
 * Nomes de TODOS os globais da host API que o coordinator pode referenciar
 * (SPEC 7.3). Esta e a allowlist de VALIDACAO ESTATICA: o compiler/validator do
 * subset (workflow-js-compiler / workflow-validator) aceita estes nomes como
 * globais validos do script. NEM TODOS sao roteados ao pai - ver
 * `PROXIED_PRIMITIVES` abaixo.
 *
 * `parallel` e `pipeline` sao CONTROL-FLOW: rodam LOCALMENTE no processo filho
 * (workflow-sandbox-child) orquestrando os globais proxied (`agent`/`gate`/...).
 * Eles continuam globais validos do script, mas NAO cruzam o canal IPC como
 * `call` (seus thunks/stages sao funcoes JS que o structured clone descartaria).
 */
export const SANDBOX_PRIMITIVES = [
  'phase',
  'agent',
  'parallel',
  'pipeline',
  'gate',
  'artifact',
  'checkpoint',
  'log',
  'budget',
  // SPEC-010 sec 5.1: primitivas de manifest dinamico (proxied ao host).
  'validateSprintPlan',
  'materializeSprintPlan',
  // F1-S3 (green-check objetivo por rodada): check host NAO-BLOQUEANTE que roda
  // a verificacao do projeto (typecheck/test/+build) e devolve os checks vermelhos
  // como findings, SEM abortar o run (ao contrario do `gate(auto)` que da throw).
  // E proxied (cruza como `call`, igual validateSprintPlan): o arg e serializavel
  // (lista de comandos simbolicos) e a guarda/execucao roda no PAI.
  'greenCheck',
] as const;

export type SandboxPrimitive = (typeof SANDBOX_PRIMITIVES)[number];

const SANDBOX_PRIMITIVE_SET: ReadonlySet<string> = new Set(SANDBOX_PRIMITIVES);

export function isSandboxPrimitive(value: unknown): value is SandboxPrimitive {
  return typeof value === 'string' && SANDBOX_PRIMITIVE_SET.has(value);
}

/**
 * Subconjunto de `SANDBOX_PRIMITIVES` efetivamente ROTEADO ao pai como mensagem
 * `call` (toda guarda no pai - SPEC 8.0.1). Cada um e um efeito atomico cujo
 * argumento e serializavel (node descriptor, mensagem de log, etc).
 *
 * Fora desta lista (de proposito): `parallel`/`pipeline` (control-flow local no
 * filho, ver acima) e `budget` (objeto injetado no ctx, nao funcao). O loop que
 * cria os proxies no filho itera EXCLUSIVAMENTE este conjunto; um `call` cujo
 * `primitive` nao esteja aqui nunca e emitido pelo filho real.
 */
export const PROXIED_PRIMITIVES = [
  'phase',
  'agent',
  'gate',
  'artifact',
  'checkpoint',
  'log',
  // SPEC-010 sec 5.1: ambas sao efeitos atomicos com argumento serializavel (o
  // plano cru / o plano normalizado). A guarda (schema/grafo/transacao) e no PAI.
  'validateSprintPlan',
  'materializeSprintPlan',
  // F1-S3: green-check por rodada. O arg (comandos simbolicos) e serializavel; a
  // EXECUCAO dos comandos (reuso do runner de gate) e o veredito ficam no PAI.
  // Sem este nome aqui, o filho real nunca emitiria o `call` e o handler do pai
  // viraria caminho morto (o loop em workflow-sandbox-child itera SO esta lista).
  'greenCheck',
] as const;

export type ProxiedPrimitive = (typeof PROXIED_PRIMITIVES)[number];

const PROXIED_PRIMITIVE_SET: ReadonlySet<string> = new Set(PROXIED_PRIMITIVES);

export function isProxiedPrimitive(value: unknown): value is ProxiedPrimitive {
  return typeof value === 'string' && PROXIED_PRIMITIVE_SET.has(value);
}

// ---------------------------------------------------------------------------
// Mensagens FILHO -> PAI
// ---------------------------------------------------------------------------

/** Filho subiu, contexto vm pronto, aguarda o pai mandar rodar. */
export interface SandboxChildHello {
  t: 'hello';
  protocol: number;
}

/** Sinal periodico de vida do coordinator (SPEC 8.0.1: idle timeout). */
export interface SandboxChildHeartbeat {
  t: 'heartbeat';
  /** Marca monotonica do filho APENAS para diagnostico; o pai usa relogio proprio. */
  uptimeMs: number;
}

/**
 * Chamada de uma primitiva PROXIED da host API. O filho fica bloqueado esperando
 * `primitive-result` com o mesmo `callId` (as primitivas sao async no script).
 *
 * `primitive` e restrito a `ProxiedPrimitive`: so estas cruzam o canal. Um `call`
 * para `parallel`/`pipeline`/`budget` e forma invalida (o filho real nunca os
 * emite); o pai trata como violacao de protocolo e mata o filho (SPEC 8.0 P0).
 */
export interface SandboxChildCall {
  t: 'call';
  callId: number;
  primitive: ProxiedPrimitive;
  /** Argumento serializavel da primitiva (node descriptor, mensagem de log, etc). */
  arg: unknown;
}

/** Script terminou retornando objeto serializavel (SPEC 7.2 "retorna objeto final"). */
export interface SandboxChildResult {
  t: 'result';
  value: unknown;
}

/**
 * Erro NAO recuperavel no filho (excecao do script, escape de vm, parse, etc).
 * Vira erro tipado no pai sem derrubar o Electron main (SPEC 8.0.1 blast radius).
 */
export interface SandboxChildFatal {
  t: 'fatal';
  message: string;
  stack?: string;
}

export type SandboxChildMessage =
  | SandboxChildHello
  | SandboxChildHeartbeat
  | SandboxChildCall
  | SandboxChildResult
  | SandboxChildFatal;

// ---------------------------------------------------------------------------
// Mensagens PAI -> FILHO
// ---------------------------------------------------------------------------

/**
 * Ordem de execucao: o pai entrega a fonte ja transformada (subset ESM ->
 * funcao executavel por vm; ver workflow-js-compiler) e o snapshot de budget
 * que vira o `budget` injetado no ctx (SPEC 7.3).
 *
 * SPEC-010 redesign sec 6 (FASE 4b-D2): o pai tambem entrega o ESTADO do run que
 * o `.js` plan-driven le do ctx para escolher o gate de ENTREGA pela autonomia
 * corrente e para decidir a pausa opcional pos-plano:
 *  - `autonomy`: a autonomia ATUAL do run ('semi' | 'full'), lida do
 *    `input_json.autonomy` no momento em que o runner monta o ctx. O `.js`
 *    escolhe `gate-delivery-orchestrator` (full) ou `gate-delivery-human`
 *    (qualquer outra). Deterministico o suficiente para o resume: e ESTADO do
 *    run (o resume re-le o mesmo valor persistido). Ausente -> o `.js` cai no
 *    fallback humano-estrito.
 *  - `input`: snapshot read-only do `input_json` do run (ex: `pauseAfterPlan`).
 *    Serializavel; o `.js` so o LE (nunca muta). Ausente -> `{}`.
 */
export interface SandboxParentRun {
  t: 'run';
  /** Fonte transformada pelo compiler do subset; NUNCA o workflow.js cru. */
  transformedSource: string;
  /** Snapshot do budget para o ctx (total/spent/remaining em USD). */
  budget: SandboxBudgetSnapshot;
  /**
   * Autonomia corrente do run ('semi' | 'full'), exposta como `ctx.autonomy`
   * (SPEC-010 sec 6). OPCIONAL: ausente => o `.js` usa o fallback humano-estrito.
   */
  autonomy?: SandboxAutonomy;
  /**
   * Snapshot read-only do input do run, exposto como `ctx.input` (ex:
   * `pauseAfterPlan`). OPCIONAL: ausente => o `.js` ve `{}`.
   */
  input?: Record<string, unknown>;
  /**
   * Teto de RE-PLAN (SPEC-010 redesign FIX-F2a). FONTE UNICA = `manifest.sprintPlan`
   * (lido pelo runner via `readSprintPlanConfig`), exposto como `ctx.maxPlanRounds`.
   * O `.js` LE este do ctx para limitar o loop de planejamento em vez de usar uma
   * constante BAKED no proprio script (que divergiria do numero de planner-rN
   * pre-expandidos no manifest). OPCIONAL: ausente => o `.js` cai no fallback 3.
   */
  maxPlanRounds?: number;
  /**
   * Teto do fix loop POR SPRINT (SPEC-010 redesign FIX-F2a/b). FONTE UNICA =
   * `manifest.sprintPlan`, exposto como `ctx.maxDevRounds`. O `.js` clampa o teto
   * por sprint em `min(sprint.maxRounds || maxDevRounds, maxDevRounds)`. OPCIONAL:
   * ausente => fallback 3.
   */
  maxDevRounds?: number;
  /**
   * Catalogo de agentes (id+name+description) do bundle PERSISTIDO, exposto como
   * `ctx.agentCatalog`. FONTE = `agentCatalogSnapshot` do context bundle do create
   * (lido pelo runner via `loadBundle` -> `contextBundlePath`, mesmo path no
   * resume = deterministico/journal estavel). O Sprint Planner LE este do ctx para
   * ESCOLHER o coder especialista por stack em vez de inventar ids. OPCIONAL:
   * ausente (bundle legado sem o snapshot) => o `.js` ve `[]` (fallback ao generico).
   */
  agentCatalog?: SandboxAgentCatalogEntry[];
}

/** Autonomia corrente do run exposta ao ctx do sandbox (espelha DynamicWorkflowAutonomyMode). */
export type SandboxAutonomy = 'semi' | 'full';

/**
 * Entrada do catalogo de agentes exposta ao ctx do sandbox. Subset serializavel
 * do `DynamicWorkflowAgentSummary` (so id/name/description) - o suficiente para o
 * Sprint Planner escolher o coder especialista no prompt do node de planejamento.
 */
export interface SandboxAgentCatalogEntry {
  id: string;
  name: string;
  description?: string;
}

/** Resposta a uma `call`: resolve a primitiva no filho. */
export interface SandboxParentResolve {
  t: 'primitive-result';
  callId: number;
  value: unknown;
}

/**
 * Resposta a uma `call`: rejeita a primitiva no filho com erro (ex: node fora
 * do manifest, policy invalida, budget estourado). O filho propaga como
 * excecao dentro do script.
 *
 * `fatal` discrimina erro ESTRUTURAL/fatal (7.3: node fora do manifest, policy
 * invalida, budget global estourado, abort, erro do Host API) de falha
 * recuperavel. Dentro de `parallel()`/`pipeline()` no filho a distincao e
 * obrigatoria: recuperavel vira `null` no array, mas FATAL cancela o grupo e
 * RE-LANCA (SPEC 7.3 "erro fatal cancela o grupo" + "bloqueia o run e rejeita
 * com erro tipado"). Ausente/false = recuperavel (compat retro: o filho trata
 * o naoo-marcado como recuperavel, igual ao comportamento anterior).
 */
export interface SandboxParentReject {
  t: 'primitive-error';
  callId: number;
  message: string;
  /** true => erro fatal/estrutural (cancela grupo + bloqueia run no filho). */
  fatal?: boolean;
}

export type SandboxParentMessage =
  | SandboxParentRun
  | SandboxParentResolve
  | SandboxParentReject;

/** Snapshot de budget injetado no ctx do script (SPEC 7.3). */
export interface SandboxBudgetSnapshot {
  totalUsd: number;
  spentUsd: number;
}

// ---------------------------------------------------------------------------
// Type guards (o pai NUNCA confia na forma; mensagem invalida => kill)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Valida ESTRITAMENTE uma mensagem vinda do filho. Retorna a mensagem tipada
 * ou `null` quando a forma e desconhecida/malformada (o pai trata null como
 * violacao de protocolo e mata o filho - SPEC 8.0 P0).
 */
export function parseChildMessage(value: unknown): SandboxChildMessage | null {
  if (!isRecord(value)) return null;
  const t = value.t;
  switch (t) {
    case 'hello':
      return typeof value.protocol === 'number'
        ? { t: 'hello', protocol: value.protocol }
        : null;
    case 'heartbeat':
      return typeof value.uptimeMs === 'number'
        ? { t: 'heartbeat', uptimeMs: value.uptimeMs }
        : null;
    case 'call':
      if (typeof value.callId !== 'number') return null;
      // SO primitivas PROXIED cruzam como `call`. parallel/pipeline rodam local
      // no filho (control-flow) e budget e objeto: nenhum vira `call`. Um `call`
      // para eles e forma invalida => o pai mata o filho (SPEC 8.0 P0).
      if (!isProxiedPrimitive(value.primitive)) return null;
      return { t: 'call', callId: value.callId, primitive: value.primitive, arg: value.arg };
    case 'result':
      return { t: 'result', value: value.value };
    case 'fatal':
      if (typeof value.message !== 'string') return null;
      return {
        t: 'fatal',
        message: value.message,
        stack: typeof value.stack === 'string' ? value.stack : undefined,
      };
    default:
      return null;
  }
}

/**
 * Valida ESTRITAMENTE uma mensagem vinda do pai (defensivo no filho; o filho
 * ignora silenciosamente uma mensagem desconhecida do pai em vez de crashar).
 */
export function parseParentMessage(value: unknown): SandboxParentMessage | null {
  if (!isRecord(value)) return null;
  const t = value.t;
  switch (t) {
    case 'run': {
      if (typeof value.transformedSource !== 'string') return null;
      if (!isBudgetSnapshot(value.budget)) return null;
      const run: SandboxParentRun = {
        t: 'run',
        transformedSource: value.transformedSource,
        budget: value.budget,
      };
      // SPEC-010 sec 6: autonomia + input do run para o ctx (ambos OPCIONAIS;
      // forma invalida e descartada, o `.js` ve o fallback). Aceita so os
      // valores conhecidos de autonomia; qualquer outra string e ignorada.
      if (value.autonomy === 'semi' || value.autonomy === 'full') {
        run.autonomy = value.autonomy;
      }
      if (isRecord(value.input)) {
        run.input = value.input;
      }
      // FIX-F2a: tetos dos loops vindos do manifest.sprintPlan (FONTE UNICA),
      // expostos como ctx.maxPlanRounds/ctx.maxDevRounds. So inteiros finitos >=1
      // sobrevivem; qualquer outra coisa e descartada (o `.js` cai no fallback 3).
      if (isPositiveInt(value.maxPlanRounds)) {
        run.maxPlanRounds = value.maxPlanRounds;
      }
      if (isPositiveInt(value.maxDevRounds)) {
        run.maxDevRounds = value.maxDevRounds;
      }
      // Catalogo de agentes (FONTE = agentCatalogSnapshot do bundle persistido),
      // exposto como ctx.agentCatalog. Filtra defensivamente entradas validas
      // (id+name strings; description opcional); forma invalida e descartada (o
      // `.js` cai no fallback [] e usa o coder generico).
      if (Array.isArray(value.agentCatalog)) {
        run.agentCatalog = value.agentCatalog
          .filter(
            (e): e is Record<string, unknown> =>
              isRecord(e) && typeof e.id === 'string' && typeof e.name === 'string',
          )
          .map((e) => ({
            id: e.id as string,
            name: e.name as string,
            description: typeof e.description === 'string' ? e.description : undefined,
          }));
      }
      return run;
    }
    case 'primitive-result':
      return typeof value.callId === 'number'
        ? { t: 'primitive-result', callId: value.callId, value: value.value }
        : null;
    case 'primitive-error':
      if (typeof value.callId !== 'number') return null;
      if (typeof value.message !== 'string') return null;
      return {
        t: 'primitive-error',
        callId: value.callId,
        message: value.message,
        // Default false: mensagem antiga (sem o campo) = recuperavel, como antes.
        fatal: value.fatal === true,
      };
    default:
      return null;
  }
}

/** Inteiro finito >=1 (tetos dos loops do plano, FIX-F2a). */
function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isBudgetSnapshot(value: unknown): value is SandboxBudgetSnapshot {
  return (
    isRecord(value) &&
    typeof value.totalUsd === 'number' &&
    typeof value.spentUsd === 'number'
  );
}

// ---------------------------------------------------------------------------
// Guard de path do artifact no protocolo (SPEC 7.3 / 3.2)
// ---------------------------------------------------------------------------

/**
 * O artifact so pode ser escrito DENTRO do run dir (SPEC 3.2/7.3: "escreve
 * artefato somente no run dir; nunca escreve em arquivo arbitrario"). O path
 * declarado pelo node de artifact precisa ser RELATIVO e nao pode escapar do
 * run dir por `..`, raiz absoluta, drive do Windows, byte nulo ou home (`~`).
 *
 * Esta e a primeira linha de defesa, no proprio protocolo: o pai rejeita a
 * `call` da primitiva `artifact` antes de qualquer fs real (o guard de path
 * canonico final, com realpath/symlink, vive em workflow-path-guard.ts - S04).
 */
export function isSafeArtifactRelativePath(rel: unknown): rel is string {
  if (typeof rel !== 'string') return false;
  if (rel.length === 0) return false;
  // Byte nulo e caracteres de controle: truncamento/injecao classica de path.
  // Construido por codigo para nao embutir caractere de controle literal no fonte.
  if (rel.indexOf(String.fromCharCode(0)) !== -1) return false;
  // Qualquer outro caractere de controle (0x01-0x1F) tambem invalida o path.
  for (let i = 0; i < rel.length; i++) {
    if (rel.charCodeAt(i) < 0x20) return false;
  }
  // Path absoluto POSIX ou home.
  if (rel.startsWith('/') || rel.startsWith('~')) return false;
  // Drive ou UNC do Windows (C:\, \\server).
  if (/^[a-zA-Z]:[\\/]/.test(rel)) return false;
  if (rel.startsWith('\\')) return false;
  // Traversal por segmento `..` (cobre `a/../../etc`, `..\\x`, etc).
  const segments = rel.split(/[\\/]+/);
  for (const seg of segments) {
    if (seg === '..') return false;
  }
  return true;
}
