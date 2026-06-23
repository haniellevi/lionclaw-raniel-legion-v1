import { describe, it, expect } from 'vitest';

/**
 * src/__tests__/dynamic-workflow-recovery.test.ts (SPEC-010 P0-RECOVERY)
 *
 * Cobre os reducers PUROS da recuperacao/durabilidade visivel:
 *  - SM-18: acumulacao de deltas do Maestro numa UNICA bolha que cresce
 *    (appendMaestroNarratorDelta) + selagem (sealMaestroStreamingBubble);
 *  - SM-10/SM-22: re-hidratacao dos threads do DB
 *    (deriveMaestroThreadFromMessages / deriveCloserThreadFromMessages) e o
 *    reconcile que preserva a cauda viva no reload durante o run
 *    (reconcileMaestroThread / reconcileCloserThread).
 *
 * Sem DB e sem window: so funcoes puras do store (armadilha ABI nativo evitada).
 */

import {
  appendMaestroNarratorDelta,
  sealMaestroStreamingBubble,
  deriveMaestroThreadFromMessages,
  deriveCloserThreadFromMessages,
  reconcileMaestroThread,
  reconcileCloserThread,
  type MaestroThreadMessage,
  type CloserThreadMessage,
} from '@/stores/dynamic-workflow-store';
import type { DynamicWorkflowMessage } from '@/types';

function msg(
  id: number,
  partial: Partial<DynamicWorkflowMessage>,
): DynamicWorkflowMessage {
  return {
    id,
    runId: 'run-1',
    nodeId: null,
    role: 'assistant',
    source: 'runner',
    kind: 'text',
    content: '',
    toolCallsJson: null,
    agentId: null,
    createdAt: `2026-01-01T00:00:0${id}.000Z`,
    ...partial,
  };
}

describe('SM-18: appendMaestroNarratorDelta (uma bolha que cresce)', () => {
  it('o primeiro delta abre UMA bolha do Maestro marcada streaming', () => {
    const out = appendMaestroNarratorDelta([], 'Ola');
    expect(out).toHaveLength(1);
    expect(out[0].role).toBe('maestro');
    expect(out[0].content).toBe('Ola');
    expect(out[0].streaming).toBe(true);
  });

  it('deltas seguintes do MESMO turno CRESCEM a mesma bolha (nao criam nova)', () => {
    let t: MaestroThreadMessage[] = [];
    t = appendMaestroNarratorDelta(t, 'O cod');
    t = appendMaestroNarratorDelta(t, 'er ter');
    t = appendMaestroNarratorDelta(t, 'minou.');
    expect(t).toHaveLength(1);
    expect(t[0].content).toBe('O coder terminou.');
    expect(t[0].streaming).toBe(true);
  });

  it('apos um eco do usuario, o proximo delta abre uma bolha NOVA', () => {
    let t: MaestroThreadMessage[] = appendMaestroNarratorDelta([], 'resposta 1');
    // selar (o que sendMaestroMessage faz) + eco do usuario
    t = sealMaestroStreamingBubble(t);
    t = [...t, { id: 'u1', role: 'user', content: 'e agora?' }];
    t = appendMaestroNarratorDelta(t, 'resposta 2');
    expect(t.map((m) => m.role)).toEqual(['maestro', 'user', 'maestro']);
    expect(t[0].content).toBe('resposta 1');
    expect(t[0].streaming).toBe(false);
    expect(t[2].content).toBe('resposta 2');
  });

  it('delta vazio nao altera a thread', () => {
    const t: MaestroThreadMessage[] = [{ id: 'm', role: 'maestro', content: 'x', streaming: true }];
    expect(appendMaestroNarratorDelta(t, '')).toBe(t);
  });
});

describe('SM-18: sealMaestroStreamingBubble', () => {
  it('sela a bolha do Maestro em construcao', () => {
    const t: MaestroThreadMessage[] = [{ id: 'm', role: 'maestro', content: 'oi', streaming: true }];
    const out = sealMaestroStreamingBubble(t);
    expect(out[0].streaming).toBe(false);
    expect(out[0].content).toBe('oi');
  });

  it('no-op quando a ultima nao e maestro streaming', () => {
    const t: MaestroThreadMessage[] = [{ id: 'u', role: 'user', content: 'oi' }];
    expect(sealMaestroStreamingBubble(t)).toBe(t);
  });

  it('no-op em thread vazia', () => {
    expect(sealMaestroStreamingBubble([])).toEqual([]);
  });
});

describe('SM-10/SM-22: deriveMaestroThreadFromMessages (re-hidratacao do DB)', () => {
  it('mapeia eco humano (kind maestro-chat) e resposta (kind maestro-reply)', () => {
    const messages = [
      msg(1, { role: 'user', source: 'human', kind: 'maestro-chat', content: 'como ta?' }),
      msg(2, { role: 'assistant', source: 'workflow-orchestrator-agent', kind: 'maestro-reply', content: 'rodando bem.' }),
    ];
    const out = deriveMaestroThreadFromMessages(messages);
    expect(out).toEqual([
      { id: 'db-1', role: 'user', content: 'como ta?' },
      { id: 'db-2', role: 'maestro', content: 'rodando bem.' },
    ]);
    // bolhas re-hidratadas NAO ficam streaming (turno encerrado).
    expect(out[1].streaming).toBeUndefined();
  });

  it('IGNORA mensagens do closer/composer/agente (cada thread tem seu derive)', () => {
    const messages = [
      msg(1, { role: 'user', source: 'human', kind: 'text', content: 'msg do closer' }),
      msg(2, { role: 'assistant', source: 'closer', content: 'resposta do closer' }),
      msg(3, { role: 'assistant', source: 'agent', kind: 'node', content: 'stream de node' }),
    ];
    expect(deriveMaestroThreadFromMessages(messages)).toEqual([]);
  });
});

describe('SM-10/SM-22: deriveCloserThreadFromMessages (re-hidratacao do DB)', () => {
  it('mapeia eco humano (source human, kind text) e resposta (source closer)', () => {
    const messages = [
      msg(1, { role: 'user', source: 'human', kind: 'text', content: 'ajusta o botao' }),
      msg(2, { role: 'assistant', source: 'closer', content: 'feito, ve o diff.' }),
    ];
    expect(deriveCloserThreadFromMessages(messages)).toEqual([
      { id: 'db-1', role: 'human', content: 'ajusta o botao' },
      { id: 'db-2', role: 'closer', content: 'feito, ve o diff.' },
    ]);
  });

  it('NAO captura o eco do Maestro (kind maestro-chat) como humano do closer', () => {
    const messages = [
      msg(1, { role: 'user', source: 'human', kind: 'maestro-chat', content: 'fala com o maestro' }),
    ];
    expect(deriveCloserThreadFromMessages(messages)).toEqual([]);
  });
});

describe('SM-22: reconcileMaestroThread (revisita vs reload ao vivo)', () => {
  it('revisita (thread vazio em memoria) usa o DB puro', () => {
    const fromDb: MaestroThreadMessage[] = [
      { id: 'db-1', role: 'user', content: 'oi' },
      { id: 'db-2', role: 'maestro', content: 'ola' },
    ];
    expect(reconcileMaestroThread([], fromDb)).toEqual(fromDb);
  });

  it('reload AO VIVO preserva a bolha do Maestro streaming ainda nao gravada', () => {
    const current: MaestroThreadMessage[] = [
      { id: 'db-1', role: 'user', content: 'oi' },
      { id: 'db-2', role: 'maestro', content: 'ola' },
      { id: 'live', role: 'maestro', content: 'em voo...', streaming: true },
    ];
    const fromDb: MaestroThreadMessage[] = [
      { id: 'db-1', role: 'user', content: 'oi' },
      { id: 'db-2', role: 'maestro', content: 'ola' },
    ];
    const out = reconcileMaestroThread(current, fromDb);
    expect(out).toHaveLength(3);
    expect(out[2]).toEqual({ id: 'live', role: 'maestro', content: 'em voo...', streaming: true });
  });

  it('preserva o eco humano otimista que o DB ainda nao refletiu', () => {
    const current: MaestroThreadMessage[] = [
      { id: 'db-1', role: 'maestro', content: 'resposta antiga' },
      { id: 'opt', role: 'user', content: 'pergunta nova' },
    ];
    const fromDb: MaestroThreadMessage[] = [
      { id: 'db-1', role: 'maestro', content: 'resposta antiga' },
    ];
    const out = reconcileMaestroThread(current, fromDb);
    expect(out.map((m) => m.content)).toEqual(['resposta antiga', 'pergunta nova']);
  });

  it('idempotente: turno selado e ja no DB nao duplica', () => {
    const fromDb: MaestroThreadMessage[] = [
      { id: 'db-1', role: 'user', content: 'pergunta' },
      { id: 'db-2', role: 'maestro', content: 'resposta' },
    ];
    // current = mesmo conteudo, bolha selada (streaming=false)
    const current: MaestroThreadMessage[] = [
      { id: 'u', role: 'user', content: 'pergunta' },
      { id: 'm', role: 'maestro', content: 'resposta', streaming: false },
    ];
    expect(reconcileMaestroThread(current, fromDb)).toEqual(fromDb);
  });
});

describe('SM-22: reconcileCloserThread', () => {
  it('preserva o eco humano otimista nao refletido no DB', () => {
    const current: CloserThreadMessage[] = [
      { id: 'db-1', role: 'closer', content: 'walkthrough' },
      { id: 'opt', role: 'human', content: 'muda isto' },
    ];
    const fromDb: CloserThreadMessage[] = [
      { id: 'db-1', role: 'closer', content: 'walkthrough' },
    ];
    const out = reconcileCloserThread(current, fromDb);
    expect(out.map((m) => m.content)).toEqual(['walkthrough', 'muda isto']);
  });

  it('idempotente quando o DB ja absorveu tudo', () => {
    const fromDb: CloserThreadMessage[] = [
      { id: 'db-1', role: 'human', content: 'oi' },
      { id: 'db-2', role: 'closer', content: 'resposta' },
    ];
    const current: CloserThreadMessage[] = [
      { id: 'h', role: 'human', content: 'oi' },
      { id: 'c', role: 'closer', content: 'resposta' },
    ];
    expect(reconcileCloserThread(current, fromDb)).toEqual(fromDb);
  });
});
