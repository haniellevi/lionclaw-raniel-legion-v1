/**
 * A4 (fail-fast / anti doom-loop) - SPEC 4.5, secao 10.
 *
 * Foco do A4: `CodexUnavailableError` e uma classe LARGA. So as causas
 * inequivocamente PERMANENTES de infra do app-server (binario ausente,
 * handshake do thread/start sem threadId) devem cair em BLOQUEIO (provider-auth,
 * que esta em `blockOn` -> sem auto-retry, run blocked-recuperavel). As causas
 * TRANSITORIAS (timeout, stall, abort, transport closed, shutting down)
 * continuam RETRYAVEIS (provider-limit, que esta em `retryOn`). A classe NAO
 * pode ser bloqueada pelo nome sozinho.
 *
 * Este arquivo cobre o teste de unidade do A4 listado na secao 10 da SPEC (o
 * S08 generico em dynamic-workflow-failure.test.ts nao ancora a distincao
 * permanente vs transitorio do CodexUnavailableError nem o handshake generico).
 *
 * ABI-safe: importa SO o modulo de servico (sem db.ts/better-sqlite3/executors).
 */

import { describe, it, expect } from 'vitest';
import {
  classifyFailure,
  decideRetry,
  DEFAULT_RETRY_POLICY,
  type FailureClassificationInput,
} from '../dynamic-workflows/workflow-failure';

/** Erro com `name` arbitrario (espelha CodexUnavailableError sem importar codex-bridge). */
function namedError(name: string, message = ''): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

/** Helper: classifica e devolve a decisao de retry sob a policy default. */
function classifyAndDecide(input: FailureClassificationInput) {
  const failureClass = classifyFailure(input);
  // attemptsMade=1: primeira falha; ainda haveria retry se a classe for retryavel.
  const decision = decideRetry(failureClass, 1, DEFAULT_RETRY_POLICY);
  return { failureClass, decision };
}

describe('A4 fail-fast: CodexUnavailableError PERMANENTE -> bloqueio', () => {
  it('binario ausente ("codex binary not found ...") -> provider-auth + blockImmediately', () => {
    const { failureClass, decision } = classifyAndDecide({
      runtime: 'codex',
      error: namedError(
        'CodexUnavailableError',
        'codex binary not found on PATH; install Codex CLI',
      ),
    });
    expect(failureClass).toBe('provider-auth');
    expect(decision.blockImmediately).toBe(true);
    expect(decision.shouldRetry).toBe(false);
  });

  it('resolveCodexBinary null ("resolveCodexBinary returned null") -> provider-auth (bloqueio)', () => {
    const { failureClass, decision } = classifyAndDecide({
      runtime: 'codex',
      error: namedError(
        'CodexUnavailableError',
        'resolveCodexBinary returned null',
      ),
    });
    expect(failureClass).toBe('provider-auth');
    expect(decision.blockImmediately).toBe(true);
    expect(decision.shouldRetry).toBe(false);
  });

  it('handshake sem threadId ("thread/start returned no threadId") -> provider-auth (bloqueio)', () => {
    const { failureClass, decision } = classifyAndDecide({
      runtime: 'codex',
      error: namedError(
        'CodexUnavailableError',
        'app-server thread/start returned no threadId',
      ),
    });
    expect(failureClass).toBe('provider-auth');
    expect(decision.blockImmediately).toBe(true);
    expect(decision.shouldRetry).toBe(false);
  });

  it('CodexAuthError -> provider-auth + blockImmediately (re-login humano)', () => {
    const { failureClass, decision } = classifyAndDecide({
      runtime: 'codex',
      error: namedError('CodexAuthError', 'login required'),
    });
    expect(failureClass).toBe('provider-auth');
    expect(decision.blockImmediately).toBe(true);
    expect(decision.shouldRetry).toBe(false);
  });
});

describe('A4 fail-fast: CodexUnavailableError TRANSITORIO -> retryavel', () => {
  // A classe nao pode ser bloqueada por NOME: cada causa transitoria continua
  // como provider-limit (em retryOn) e portanto retryavel com backoff.
  const transientMessages = [
    'app-server timed out waiting for response',
    'stalled: no progress for 90s',
    'attempt aborted by watchdog',
    'app-server transport closed unexpectedly',
    'app-server shutting down',
  ];

  for (const message of transientMessages) {
    it(`"${message}" -> provider-limit + shouldRetry`, () => {
      const { failureClass, decision } = classifyAndDecide({
        runtime: 'codex',
        error: namedError('CodexUnavailableError', message),
      });
      expect(failureClass).toBe('provider-limit');
      expect(decision.shouldRetry).toBe(true);
      expect(decision.blockImmediately).toBe(false);
    });
  }

  it('CodexUnavailableError sem mensagem NAO e bloqueada por nome -> provider-limit', () => {
    const { failureClass, decision } = classifyAndDecide({
      runtime: 'codex',
      error: namedError('CodexUnavailableError'),
    });
    expect(failureClass).toBe('provider-limit');
    expect(decision.shouldRetry).toBe(true);
    expect(decision.blockImmediately).toBe(false);
  });
});

describe('A4 fail-fast: handshake GENERICO -> retryavel (escolha conservadora)', () => {
  // "codex app-server handshake failed: ..." e GENERICO: pode ser transitorio
  // (boot lento, porta ocupada). A impl escolhe deliberadamente NAO casar com os
  // hints permanentes (so binario ausente e thread/start sem threadId casam), o
  // que mantem o handshake generico retryavel. Este teste ancora essa decisao.
  it('"codex app-server handshake failed: ..." -> provider-limit + shouldRetry', () => {
    const { failureClass, decision } = classifyAndDecide({
      runtime: 'codex',
      error: namedError(
        'CodexUnavailableError',
        'codex app-server handshake failed: protocol mismatch',
      ),
    });
    expect(failureClass).toBe('provider-limit');
    expect(decision.shouldRetry).toBe(true);
    expect(decision.blockImmediately).toBe(false);
  });
});

describe('A4 fail-fast: Kimi intocado (retryavel)', () => {
  it('KimiQuotaError -> provider-limit + shouldRetry (Kimi nao passa pela regra do Codex)', () => {
    const { failureClass, decision } = classifyAndDecide({
      runtime: 'kimi',
      error: namedError('KimiQuotaError', 'quota exceeded'),
    });
    expect(failureClass).toBe('provider-limit');
    expect(decision.shouldRetry).toBe(true);
    expect(decision.blockImmediately).toBe(false);
  });

  it('429 generico (Kimi) -> provider-limit + shouldRetry', () => {
    const { failureClass, decision } = classifyAndDecide({
      runtime: 'kimi',
      error: new Error('too many requests'),
      httpStatus: 429,
    });
    expect(failureClass).toBe('provider-limit');
    expect(decision.shouldRetry).toBe(true);
    expect(decision.blockImmediately).toBe(false);
  });
});
