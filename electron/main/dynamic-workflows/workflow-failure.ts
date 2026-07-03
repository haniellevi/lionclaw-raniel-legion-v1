/**
 * workflow-failure.ts (SPEC-010 S08)
 *
 * Classificador de falha de attempt POR RUNTIME (SPEC 10.4). Toda falha de
 * attempt recebe `failure_class`, persistida em
 * `dynamic_workflow_node_runs.failure_class`. O cenario mais provavel de morte
 * de um run longo NAO e bug: e LIMITE DE PROVIDER no meio de um node (rate
 * limit/quota do Claude, janela esgotada, GLM/MiniMax sem credito, Codex
 * pedindo re-login). O que nao pode e tratar limite como `failed` generico.
 *
 * Modulo PURO/folha: nao importa db.ts nem better-sqlite3 (ABI trap dos testes)
 * e NAO importa os executors. As classes de erro do codex
 * (`CodexAuthError`/`CodexUnavailableError`) sao reconhecidas por NOME
 * (`error.name`/`constructor.name`) em vez de `instanceof`, para nao arrastar
 * `codex-bridge.ts` (zona protegida) para o grafo do teste e para tolerar erros
 * re-serializados que perdem a cadeia de prototype. O criterio (10.4) e
 * heuristico por design: usa o que cada runtime ja expoe (status/mensagem HTTP,
 * nome de erro, flags de timeout/schema).
 *
 * specRefs: 8.7 (matriz por runtime), 10.4 (classificacao + retry policy);
 *           AC-7 (failure_class faz parte do registro do node run); risco 19.
 */

import type {
  DynamicWorkflowFailureClass,
  DynamicWorkflowRetryPolicy,
} from '../../../src/types/dynamic-workflow';

/**
 * Runtimes do universo de NODE (espelha `AgentConfig['runtime']`,
 * src/types/index.ts:388). O classificador despacha por estes 6 valores; o
 * teste de DRIFT (risco 19) compara este union com o do adapter e com
 * `AgentConfig['runtime']`.
 */
export type WorkflowFailureRuntime =
  | 'cloud'
  | 'local'
  | 'external'
  | 'codex'
  | 'kimi'
  | 'zai'
  | 'minimax-tp';

/**
 * Contexto da falha para classificar. Tudo opcional menos o runtime: o
 * classificador funciona com o minimo (so o erro), mas usa os sinais extras
 * quando o adapter os fornece (ex: a attempt estourou o timeoutMs do node, ou a
 * camada de schema ja esgotou os retries).
 */
export interface FailureClassificationInput {
  runtime: WorkflowFailureRuntime;
  /** Erro cru lancado pelo executor/bridge (Error, string, ou objeto). */
  error: unknown;
  /**
   * true quando a attempt foi abortada por estouro do `timeoutMs` do node
   * (watchdog/abort do adapter). Tem precedencia sobre a heuristica de mensagem.
   */
  timedOut?: boolean;
  /**
   * true quando a camada de structured output (workflow-schema.ts) ja esgotou
   * os retries de schema. Mapeia direto para `'schema'`.
   */
  schemaExhausted?: boolean;
  /**
   * Status HTTP quando o runtime o expoe (Claude-compatible/external). Tem
   * precedencia sobre a heuristica de mensagem para 401/403/429/5xx.
   */
  httpStatus?: number;
}

/** Nomes das classes de erro do codex-bridge (reconhecidas por NOME, nao import). */
const CODEX_AUTH_ERROR_NAME = 'CodexAuthError';
const CODEX_UNAVAILABLE_ERROR_NAME = 'CodexUnavailableError';

/**
 * A4 (fail-fast, anti doom-loop) - SPEC 4.5.
 *
 * `CodexUnavailableError` e uma classe LARGA: cobre causas PERMANENTES de infra
 * do app-server (binario ausente, falha de handshake no thread/start) E causas
 * TRANSITORIAS que MERECEM retry (timeout, stall, abort, transport closed,
 * shutting down, pool reset). Por isso NAO bloqueamos a classe inteira: so as
 * causas inequivocamente PERMANENTES, identificadas pela MENSAGEM do erro de
 * forma conservadora. Na duvida, deixa retryavel (melhor sub-bloquear que
 * sobre-bloquear).
 *
 * Permanentes (-> fail-fast/block via provider-auth, mesmo estado recuperavel):
 *  - binario ausente: 'codex binary not found' / 'resolveCodexBinary returned null'
 *    (official-app-server-driver.ts:918, codex-bridge.ts:509);
 *  - handshake do thread/start sem threadId: 'thread/start returned no threadId'
 *    (official-app-server-driver.ts:462).
 *
 * Transitorios (NAO casam aqui, seguem retryaveis como provider-limit): timed out,
 * stalled: no progress, aborted, app-server transport closed, write failed,
 * shutting down, pool reset, app-server exited, etc.
 *
 * SO Codex: Kimi (KimiQuotaError / 429) nao passa por aqui (regra por nome do erro
 * do Codex). A regra reusa o `blockOn: ['provider-auth']` ja existente, que poe o
 * run no MESMO estado bloqueado-recuperavel do provider-limit por node_runs
 * (plano/sprints/codigo/worktree intactos, run retomavel) - sem ramo de falha novo.
 */
const CODEX_PERMANENT_INFRA_HINTS = [
  'codex binary not found',
  'resolvecodexbinary returned null',
  'thread/start returned no threadid',
];

/**
 * true quando a mensagem do `CodexUnavailableError` indica causa PERMANENTE de
 * infra (binario ausente / handshake do thread/start falho). Conservador: so
 * casa os sinais inequivocos; qualquer outra mensagem (transitoria) -> false.
 */
function isCodexPermanentInfra(error: unknown): boolean {
  const msg = errorMessage(error);
  if (!msg) return false;
  return CODEX_PERMANENT_INFRA_HINTS.some((h) => msg.includes(h));
}

/**
 * Nomes das classes de erro do runtime Kimi (CLI-owned, mesma logica do codex:
 * reconhecidas por NOME, sem import - SPEC-011). KimiUnavailableError cobre o
 * caso "nao autenticado / login necessario" (humano reconecta -> provider-auth);
 * KimiQuotaError cobre 429/quota (retryavel com espera -> provider-limit).
 */
const KIMI_UNAVAILABLE_ERROR_NAME = 'KimiUnavailableError';
const KIMI_QUOTA_ERROR_NAME = 'KimiQuotaError';

/**
 * Extrai o `name` de um erro de forma tolerante: usa `error.name`, senao
 * `error.constructor.name`. Strings e primitivos nao tem nome util.
 */
function errorName(error: unknown): string | null {
  if (error && typeof error === 'object') {
    const named = error as { name?: unknown; constructor?: { name?: unknown } };
    if (typeof named.name === 'string' && named.name.length > 0) {
      return named.name;
    }
    if (
      named.constructor &&
      typeof named.constructor.name === 'string' &&
      named.constructor.name.length > 0
    ) {
      return named.constructor.name;
    }
  }
  return null;
}

/** Mensagem do erro em minusculas para matching heuristico; '' quando nao ha. */
function errorMessage(error: unknown): string {
  if (typeof error === 'string') return error.toLowerCase();
  if (error && typeof error === 'object') {
    const m = (error as { message?: unknown }).message;
    if (typeof m === 'string') return m.toLowerCase();
  }
  return '';
}

/** Lê um status HTTP do proprio erro quando o adapter nao o passou explicito. */
function httpStatusFromError(error: unknown): number | undefined {
  if (error && typeof error === 'object') {
    const e = error as { status?: unknown; statusCode?: unknown };
    if (typeof e.status === 'number') return e.status;
    if (typeof e.statusCode === 'number') return e.statusCode;
  }
  return undefined;
}

// Sinais de mensagem por classe (heuristica 10.4). Conjuntos pequenos e
// auditaveis; ordem de avaliacao definida em `classifyFromMessage`.
const AUTH_HINTS = [
  'unauthorized',
  'invalid api key',
  'invalid_api_key',
  'authentication',
  'authentication_error',
  'forbidden',
  're-login',
  'relogin',
  'login required',
  'reconnect',
  'credential',
];

const LIMIT_HINTS = [
  'rate limit',
  'rate_limit',
  'rate-limit',
  'too many requests',
  'quota',
  'insufficient credit',
  'insufficient_quota',
  'out of credit',
  'no credit',
  'sem credito',
  'billing',
  'usage limit',
  'limit reached',
  'window',
];

const TRANSIENT_HINTS = [
  'overloaded',
  'overloaded_error',
  'service unavailable',
  'temporarily unavailable',
  'bad gateway',
  'gateway timeout',
  'internal server error',
  'econnreset',
  'etimedout',
  'socket hang up',
  'fetch failed',
];

const TIMEOUT_HINTS = ['timed out', 'timeout', 'deadline exceeded'];

/** Classifica por status HTTP (precedencia sobre mensagem). */
function classifyFromHttpStatus(
  status: number,
): DynamicWorkflowFailureClass | null {
  if (status === 401 || status === 403) return 'provider-auth';
  if (status === 429) return 'provider-limit';
  // 408 = Request Timeout: trata como timeout do node.
  if (status === 408) return 'timeout';
  if (status >= 500 && status <= 599) return 'provider-error';
  return null;
}

/** Classifica pela mensagem (heuristica), na ordem auth > limit > timeout > transient. */
function classifyFromMessage(msg: string): DynamicWorkflowFailureClass | null {
  if (!msg) return null;
  if (AUTH_HINTS.some((h) => msg.includes(h))) return 'provider-auth';
  if (LIMIT_HINTS.some((h) => msg.includes(h))) return 'provider-limit';
  if (TIMEOUT_HINTS.some((h) => msg.includes(h))) return 'timeout';
  if (TRANSIENT_HINTS.some((h) => msg.includes(h))) return 'provider-error';
  return null;
}

/**
 * Classifica a falha de UMA attempt (10.4). Determinista e puro.
 *
 * Ordem de precedencia (do mais especifico/confiavel ao mais generico):
 * 1. `schemaExhausted` -> `schema` (a camada de structured output ja decidiu);
 * 2. classes de erro do codex por nome: `CodexAuthError` -> `provider-auth`,
 *    `CodexUnavailableError` -> `provider-auth` SO se for infra PERMANENTE
 *    (binario ausente / handshake do thread/start; A4/SPEC 4.5 fail-fast),
 *    senao `provider-limit` (CLI indisponivel/limite, transitorio retryavel);
 * 3. `timedOut` (watchdog do node) -> `timeout`;
 * 4. status HTTP (explicito ou do erro) -> auth/limit/timeout/error;
 * 5. heuristica de mensagem -> auth/limit/timeout/error;
 * 6. default -> `logic` (erro do proprio trabalho; retry nao resolve sozinho).
 *
 * Observacao de design: a classificacao NUNCA "inventa" provider-limit; ela so
 * marca limit/auth/error quando ha sinal concreto (nome de erro, status, ou
 * termo de mensagem). Sem sinal, cai em `logic` - que vai para o fluxo normal de
 * falha de node, sem auto-retry as cegas.
 */
export function classifyFailure(
  input: FailureClassificationInput,
): DynamicWorkflowFailureClass {
  // (1) schema ja esgotado pela camada de structured output.
  if (input.schemaExhausted) return 'schema';

  // (2) classes nomeadas do codex / kimi (por NOME, tolerante a re-serializacao).
  const name = errorName(input.error);
  if (name === CODEX_AUTH_ERROR_NAME) return 'provider-auth';
  if (name === CODEX_UNAVAILABLE_ERROR_NAME) {
    // A4 (SPEC 4.5): fail-fast SO para causa PERMANENTE de infra (binario ausente
    // / handshake do thread/start falho), detectada pela mensagem de forma
    // conservadora. Mapeia para `provider-auth` (que esta em `blockOn` -> bloqueia,
    // sem auto-retry) reusando o MESMO estado bloqueado-recuperavel ja existente.
    // Os TRANSITORIOS (timeout/stall/abort/transport/shutting down/pool reset)
    // continuam como `provider-limit` (retryavel). Kimi nao chega aqui.
    if (isCodexPermanentInfra(input.error)) return 'provider-auth';
    return 'provider-limit';
  }
  if (name === KIMI_QUOTA_ERROR_NAME) return 'provider-limit';
  if (name === KIMI_UNAVAILABLE_ERROR_NAME) return 'provider-auth';

  // (3) timeout do node (watchdog/abort por timeoutMs).
  if (input.timedOut) return 'timeout';

  // (4) status HTTP (explicito do adapter ou lido do erro).
  const status = input.httpStatus ?? httpStatusFromError(input.error);
  if (typeof status === 'number') {
    const byStatus = classifyFromHttpStatus(status);
    if (byStatus) return byStatus;
  }

  // (5) heuristica de mensagem.
  const byMessage = classifyFromMessage(errorMessage(input.error));
  if (byMessage) return byMessage;

  // (6) default: erro do proprio trabalho.
  return 'logic';
}

// ---------------------------------------------------------------------------
// Retry policy (10.4): defaults da plataforma + decisao de retry por classe.
// ---------------------------------------------------------------------------

/**
 * Defaults da plataforma para `retry_policy_json` (10.4). Usados quando o node
 * nao declara politica propria. `maxAutoRetries` e por attempt-cadeia (nao
 * global); `backoff` exponencial com jitter (30s, 2min, 8min).
 */
export const DEFAULT_RETRY_POLICY: DynamicWorkflowRetryPolicy = {
  maxAutoRetries: 3,
  backoff: 'exponential-jitter',
  retryOn: ['provider-limit', 'provider-error', 'timeout'],
  blockOn: ['provider-auth'],
  escalateAfterRetries: true,
};

/** Base de backoff em ms para a cadeia exponencial (30s, 2min, 8min). */
const BACKOFF_BASE_MS = 30_000;

/**
 * Fator da progressao geometrica do backoff. base * 4^index reproduz a curva
 * NORMATIVA da spec 10.4 (L995): 30s, 2min, 8min (30s -> *4 = 120s -> *4 = 480s).
 */
const BACKOFF_FACTOR = 4;

/**
 * Decisao de retry para uma falha classificada, dada a politica do node (10.4).
 *
 * - `blockOn` (ex: `provider-auth`): NUNCA auto-retry; run vai para `blocked`
 *   aguardando humano (re-login). Tem precedencia sobre `retryOn`;
 * - `retryOn` E ainda ha tentativas (`attempt < maxAutoRetries`): retry com
 *   backoff calculado;
 * - esgotou as tentativas com `escalateAfterRetries`: nao retry, escala para
 *   bloqueio (run `blocked` com decisao pendente);
 * - classe fora de retryOn/blockOn (ex: `schema`/`logic`): segue o fluxo normal
 *   de falha, sem auto-retry.
 *
 * `attempt` e o numero da tentativa que ACABOU de falhar (1-based): apos a 1a
 * falha (attempt=1) com maxAutoRetries=3, ainda ha retry.
 */
export interface RetryDecision {
  shouldRetry: boolean;
  /** Atraso ate a proxima tentativa (so quando shouldRetry). */
  backoffMs: number;
  /** true quando esgotou e deve escalar para bloqueio (run blocked). */
  escalate: boolean;
  /** true quando a classe e de bloqueio imediato (provider-auth). */
  blockImmediately: boolean;
}

/**
 * Backoff exponencial com jitter determinístico-por-fora: progressao geometrica
 * de fator 4 sobre a base de 30s, reproduzindo a curva NORMATIVA da spec 10.4
 * (L995) -> 30s, 2min, 8min. O jitter REAL (aleatorio) fica no runner (S11), que
 * tem a fonte de entropia; aqui devolvemos a base exponencial pura (sem
 * `Math.random`, proibido pela secao 15). O nome 'exponential-jitter' descreve a
 * politica; o jitter e aplicado na borda.
 */
export function computeBackoffMs(retryIndex: number): number {
  // retryIndex 0 -> 30s, 1 -> 120s (2min), 2 -> 480s (8min) (base * 4^index).
  const capped = Math.max(0, retryIndex);
  return BACKOFF_BASE_MS * Math.pow(BACKOFF_FACTOR, capped);
}

/**
 * Calcula a decisao de retry (10.4). `attemptsMade` = quantas tentativas ja
 * falharam (>=1). Puro e sem efeitos.
 */
export function decideRetry(
  failureClass: DynamicWorkflowFailureClass,
  attemptsMade: number,
  policy: DynamicWorkflowRetryPolicy = DEFAULT_RETRY_POLICY,
): RetryDecision {
  const noRetry: RetryDecision = {
    shouldRetry: false,
    backoffMs: 0,
    escalate: false,
    blockImmediately: false,
  };

  // Bloqueio imediato (provider-auth): nunca auto-retry, exige humano.
  if (policy.blockOn.includes(failureClass)) {
    return { ...noRetry, blockImmediately: true };
  }

  // Fora de retryOn (schema/logic): fluxo normal de falha, sem auto-retry.
  if (!policy.retryOn.includes(failureClass)) {
    return noRetry;
  }

  // Dentro de retryOn: retry enquanto houver tentativas; senao escala.
  if (attemptsMade < policy.maxAutoRetries) {
    return {
      shouldRetry: true,
      backoffMs: computeBackoffMs(attemptsMade - 1),
      escalate: false,
      blockImmediately: false,
    };
  }

  return {
    shouldRetry: false,
    backoffMs: 0,
    escalate: policy.escalateAfterRetries,
    blockImmediately: false,
  };
}

// ---------------------------------------------------------------------------
// S17 (ADITIVO): mapeamentos FINOS por runtime (10.4).
//
// O `classifyFailure` acima ja cobre o caso geral por sinal (nome de erro,
// status, termo de mensagem). A S17 adiciona refinamentos POR RUNTIME para o
// que cada provedor expressa de forma propria e que a heuristica generica
// poderia perder ou classificar como `logic`:
//  - codex: `CodexAuthError`/`CodexUnavailableError` ja sao reconhecidos por
//    nome no classificador base; aqui reforcamos a mensagem do CLI de re-login;
//  - claude-compatible (cloud/zai/minimax-tp): janela de uso ("usage limit
//    reached", "5-hour limit", "weekly limit"), overloaded (529/overloaded_error)
//    e quota de credito (GLM/MiniMax sem saldo);
//  - external/local: 5xx e mensagens de janela/quota do provedor HTTP custom.
//
// O contrato e ESTRITAMENTE ADITIVO: `classifyFailureByRuntime` chama o
// classificador base e, SO quando ele cai em `logic` (sem sinal forte), aplica
// os hints finos do runtime; nunca rebaixa uma classe ja decidida. Assim o
// comportamento existente (e os testes da S08) permanecem identicos quando o
// sinal generico ja basta.
// ---------------------------------------------------------------------------

/** Janela de uso / limite renovavel (claude-compatible): retryavel com espera. */
const WINDOW_LIMIT_HINTS = [
  'usage limit reached',
  'usage limit',
  '5-hour limit',
  'five hour limit',
  'weekly limit',
  'daily limit',
  'limit will reset',
  'limit resets',
  'try again later',
  'please wait',
  'janela',
];

/** Overloaded / sobrecarga transitoria do provedor (retry imediato com backoff). */
const OVERLOADED_HINTS = ['overloaded', 'overloaded_error', 'capacity', 'congestion'];

/** Re-login do CLI (codex): exige humano, nunca auto-retry. */
const CLI_RELOGIN_HINTS = [
  'run /login',
  'please re-authenticate',
  'session expired',
  'token expired',
  'codex login',
];

/**
 * Aplica os hints FINOS de runtime a uma mensagem, na ordem auth > window-limit
 * > overloaded. So roda quando o classificador base nao encontrou sinal forte
 * (degradou para `logic`). Retorna null quando tambem nao reconhece nada fino.
 */
function refineFromRuntimeMessage(
  runtime: WorkflowFailureRuntime,
  msg: string,
): DynamicWorkflowFailureClass | null {
  if (!msg) return null;

  // codex: mensagem de re-login do CLI -> provider-auth (humano reconecta).
  if (runtime === 'codex' && CLI_RELOGIN_HINTS.some((h) => msg.includes(h))) {
    return 'provider-auth';
  }

  // claude-compatible: janela de uso renovavel e o cenario tipico de "limite"
  // (10.4): retryavel com espera. Tratado como provider-limit.
  if (WINDOW_LIMIT_HINTS.some((h) => msg.includes(h))) {
    return 'provider-limit';
  }

  // overloaded / sobrecarga: transitorio, retry imediato com backoff.
  if (OVERLOADED_HINTS.some((h) => msg.includes(h))) {
    return 'provider-error';
  }

  return null;
}

/**
 * Classificacao FINA por runtime (S17/10.4). Chama o classificador base; se ele
 * decidir uma classe concreta (qualquer coisa menos `logic`), respeita. So
 * quando o base cai em `logic` (sem sinal generico) aplica os hints do runtime
 * (janela/quota/re-login/overloaded). NUNCA rebaixa uma classe ja decidida.
 *
 * Mantem a mesma assinatura de input do classificador base + reusa toda a sua
 * precedencia (schema/codex-by-name/timeout/http). E o ponto de entrada que o
 * runner (S17) usa para o auto-retry: o refinamento por runtime importa porque
 * o cenario mais comum de morte de run e justamente limite de provedor com
 * mensagem especifica que o base trataria como `logic` (e nao retentaria).
 */
export function classifyFailureByRuntime(
  input: FailureClassificationInput,
): DynamicWorkflowFailureClass {
  const base = classifyFailure(input);
  if (base !== 'logic') return base;
  const refined = refineFromRuntimeMessage(input.runtime, errorMessage(input.error));
  return refined ?? 'logic';
}
