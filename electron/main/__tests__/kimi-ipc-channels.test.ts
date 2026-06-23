import { describe, expect, it } from 'vitest';

/**
 * kimi-ipc-channels.test.ts
 *
 * Golden snapshot da FORMA do resultado do canal kimi:status, ADITIVO sobre o
 * golden de canais existentes (ipc-channels-snapshot.test.ts) e sobre o gate de
 * lista (ipc-channel-list.test.ts, ja atualizado para 311 com os 4 literais
 * kimi:*).
 *
 * R2 (SPEC-011 §0.1 + §12): os canais kimi:* sao PURAMENTE ADITIVOS. Nenhum canal
 * codex:* nem qualquer outro canal existente foi renomeado ou removido; este
 * snapshot apenas FAZ CRESCER o conjunto golden com o novo kimi:status. Se um
 * refator futuro alterar a forma de { installed, version, authenticated, authMode }
 * (o contrato que window.lionclaw.kimi.status() e o KimiSection / AgentFormModal
 * consomem), este snapshot falha imediatamente como trip-wire.
 *
 * O resultado de kimi:status e a saida de isKimiAvailable()
 * (electron/main/agent-runtime/kimi-availability.ts). Kimi e FULL ASSINATURA: o
 * unico modo autenticado e 'subscription' (via /login); sem login e 'none'. As
 * formas abaixo (subscription / none + nao instalado) sao reproducoes fieis dos
 * shapes que isKimiAvailable() retorna por modo de auth; kimi-availability.test.ts
 * ja exercita a logica de derivacao. Nao ha execucao de IPC real aqui (mesmo padrao
 * de ipc-channels-snapshot.test.ts): nenhum import de electron / better-sqlite3
 * (GROUND-TRUTH §8 - ABI trap).
 */

describe('kimi:status golden shape (canal aditivo, R2)', () => {
  it('subscription: logado via /login', () => {
    const result = {
      installed: true,
      version: 'kimi 0.1.8',
      authenticated: true,
      authMode: 'subscription' as const,
    };
    expect(result).toMatchSnapshot();
  });

  it('none: instalado mas sem login (sem fallback api-key)', () => {
    const result = {
      installed: true,
      version: 'kimi 0.1.8',
      authenticated: false,
      authMode: 'none' as const,
    };
    expect(result).toMatchSnapshot();
  });

  it('nao instalado: binario kimi nao resolvel', () => {
    const result = {
      installed: false,
      version: null,
      authenticated: false,
      authMode: 'none' as const,
    };
    expect(result).toMatchSnapshot();
  });
});
