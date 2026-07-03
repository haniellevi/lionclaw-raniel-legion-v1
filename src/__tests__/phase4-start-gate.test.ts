/**
 * phase4-start-gate.test.ts
 *
 * (A2-bis / A3 - SPEC drive-resiliente) Teste da decisao PURA do Phase4Container:
 * resolvePhase4StartAction. Dado os predicados canonicos do main
 * (open-design:get-start-status) + estado de boot/sessao, resolve entre
 * 'auto-ensure', 'show-cta' e 'wait'.
 *
 * Cobre os ACs do revert:
 *  - A-AC3: driveEngaged + startPending -> 'show-cta' (NUNCA 'auto-ensure'). Sob
 *    drive a geracao espera o GO do orquestrador (design_session_config) ou o
 *    clique do dono; o renderer nunca fura o gatilho.
 *  - A-AC7: driveEngaged false (fora de drive) -> 'auto-ensure' (fluxo humano
 *    intocado).
 *  - A-AC7b: drive parado/assumido (driveEngaged false) -> 'auto-ensure' (o
 *    auto-inicio volta assim que o humano retoma o comando).
 *
 * vitest puro (sem React/window): a funcao e pura.
 */

import { describe, it, expect } from 'vitest';
import {
  resolvePhase4StartAction,
  type Phase4StartGateInput,
} from '@/components/open-design/phase4-start-gate';

function input(over: Partial<Phase4StartGateInput> = {}): Phase4StartGateInput {
  return {
    driveEngaged: false,
    startPending: false,
    // Por padrao o canal get-start-status JA respondeu (caso normal pos-boot); os
    // testes que exercitam a race de boot sobrescrevem para false explicitamente.
    startStatusLoaded: true,
    bootInstallReady: true,
    sessionConfigPresent: true,
    bootstrapIdle: true,
    ...over,
  };
}

describe('resolvePhase4StartAction - A3 (decisao de inicio da fase OD)', () => {
  it('A-AC3: drive engajado + start pendente -> show-cta (NUNCA auto-ensure)', () => {
    const action = resolvePhase4StartAction(
      input({ driveEngaged: true, startPending: true }),
    );
    expect(action).toBe('show-cta');
    expect(action).not.toBe('auto-ensure');
  });

  it('A-AC7: fora de drive (driveEngaged false) -> auto-ensure', () => {
    const action = resolvePhase4StartAction(
      input({ driveEngaged: false, startPending: false }),
    );
    expect(action).toBe('auto-ensure');
  });

  it('A-AC7b: drive parado/assumido (driveEngaged false) -> auto-inicio mantido', () => {
    // Apos Parar/Assumir, isDriveEngaged vira false (driver human OU status
    // stopped). startPending tambem cai a false (depende de isDriveEngaged). O
    // renderer volta ao auto-inicio: o humano esta no comando.
    const action = resolvePhase4StartAction(
      input({ driveEngaged: false, startPending: false }),
    );
    expect(action).toBe('auto-ensure');
  });

  it('drive engajado mas GO ja dado (startPending false) -> auto-ensure', () => {
    // GO ja dado pelo orquestrador: startPending false. Idempotente, pode
    // re-garantir a sessao sem furar nada.
    const action = resolvePhase4StartAction(
      input({ driveEngaged: true, startPending: false }),
    );
    expect(action).toBe('auto-ensure');
  });

  it('boot install nao pronto -> wait (nada a decidir, mesmo fora de drive)', () => {
    expect(resolvePhase4StartAction(input({ bootInstallReady: false }))).toBe('wait');
  });

  it('sessionConfig ausente -> wait', () => {
    expect(resolvePhase4StartAction(input({ sessionConfigPresent: false }))).toBe('wait');
  });

  it('bootstrap fora de idle -> wait (geracao ja em curso/feita)', () => {
    expect(resolvePhase4StartAction(input({ bootstrapIdle: false }))).toBe('wait');
  });

  it('pre-condicoes mandam: drive engajado + start pendente mas boot nao pronto -> wait', () => {
    // 'wait' tem precedencia sobre 'show-cta': sem boot/sessao nem ha o que
    // mostrar/iniciar.
    const action = resolvePhase4StartAction(
      input({ driveEngaged: true, startPending: true, bootInstallReady: false }),
    );
    expect(action).toBe('wait');
  });
});

describe('resolvePhase4StartAction - anti-race de boot (TOCTOU, A3)', () => {
  it('startStatusLoaded false -> wait, NUNCA auto-ensure (canal ainda nao respondeu)', () => {
    // Race de boot: bootInstall/sessionConfig resolveram, mas get-start-status
    // ainda esta in-flight. driveEngaged/startPending ainda sao os defaults
    // (false/false). Sem a guarda, o helper veria !driveEngaged e devolveria
    // 'auto-ensure' -> o componente auto-iniciaria a geracao sob drive antes do
    // GO (viola A3). Com a guarda, 'wait' ate o predicado canonico chegar.
    const action = resolvePhase4StartAction(
      input({
        startStatusLoaded: false,
        driveEngaged: false,
        startPending: false,
        bootInstallReady: true,
        sessionConfigPresent: true,
        bootstrapIdle: true,
      }),
    );
    expect(action).toBe('wait');
    expect(action).not.toBe('auto-ensure');
  });

  it('startStatusLoaded false sob autostart config-only semeado -> wait (cenario real da race)', () => {
    // drive-autostart.ts semeia sessionConfig de proposito sob drive; se o fetch
    // de get-start-status chega por ultimo, todas as outras pre-condicoes ja estao
    // true. A guarda startStatusLoaded e a unica coisa que impede o auto-ensure.
    const action = resolvePhase4StartAction(
      input({ startStatusLoaded: false, sessionConfigPresent: true }),
    );
    expect(action).toBe('wait');
  });

  it('startStatusLoaded true reabilita a decisao normal (auto-ensure fora de drive)', () => {
    const action = resolvePhase4StartAction(
      input({ startStatusLoaded: true, driveEngaged: false }),
    );
    expect(action).toBe('auto-ensure');
  });
});

describe('resolvePhase4StartAction - A-AC3b (invariante do componente: so auto-ensure dispara ensureSession)', () => {
  // O componente (Phase4Container.tsx) so chama triggerEnsureSession quando
  // startAction === 'auto-ensure' (useEffect guard). Sob show-cta o ensureSession
  // so corre no onClick do CTA. Aqui espelhamos essa guarda: sob o estado do canal
  // get-start-status {driveEngaged:true, startPending:true} a decisao e 'show-cta'
  // e, replicando o branch do componente (action === 'auto-ensure'), ensureSession
  // NUNCA seria chamado automaticamente.
  function wouldAutoEnsure(action: string): boolean {
    return action === 'auto-ensure';
  }

  it('mock do canal {driveEngaged:true, startPending:true} -> show-cta e ensureSession NAO auto-dispara', () => {
    const action = resolvePhase4StartAction(
      input({ startStatusLoaded: true, driveEngaged: true, startPending: true }),
    );
    expect(action).toBe('show-cta');
    // Espelha o useEffect do componente: so 'auto-ensure' dispara ensureSession.
    expect(wouldAutoEnsure(action)).toBe(false);
  });

  it('enquanto o canal nao respondeu (startStatusLoaded false) ensureSession tambem NAO auto-dispara', () => {
    const action = resolvePhase4StartAction(
      input({ startStatusLoaded: false, driveEngaged: false, startPending: false }),
    );
    expect(wouldAutoEnsure(action)).toBe(false);
  });

  it('fora de drive e com o canal resolvido, ensureSession auto-dispara (fluxo humano)', () => {
    const action = resolvePhase4StartAction(input({ startStatusLoaded: true, driveEngaged: false }));
    expect(wouldAutoEnsure(action)).toBe(true);
  });
});
