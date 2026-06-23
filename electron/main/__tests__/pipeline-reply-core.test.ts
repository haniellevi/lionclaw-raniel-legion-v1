/**
 * pipeline-reply-core.test.ts
 *
 * SPEC orchestrator-pipeline-control, S9 (c) — `pipeline_reply` (A6 / AC-3).
 *
 * Cobre a correlacao forte do `pipelineReplyCore` / `awaitNextPause`
 * (pipeline-control-core.ts), o MOTOR da conversa do drive:
 *  - resolve no 1o `pipeline:stream {type:'done'}` correlacionado (fim do turno).
 *  - FALHA na hora em `{ error }` SINCRONO do sendMessage (ex: auto-phase).
 *  - FALHA na hora em `pipeline:stream {type:'error'}` correlacionado, SEM timeout.
 *  - fail-fast: reply num pipe ja `aborted` (engine LIVE) / terminal (DB) nem despacha.
 *
 * O bus e REAL (pipeline-event-bus). O engine e um fake registrado via o
 * pipeline-engine-ref real. So o `db` e o `pipeline-create` sao mockados.
 *
 * ABI-safe: nao toca SQLite/node-pty.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- Mock logger ----
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// ---- Mock db (so o que o core usa) ----
vi.mock('../db', () => ({
  getHarnessProject: vi.fn(),
  listHarnessProjects: vi.fn(() => []),
  getPipelinePhaseMessagesAsChatHistory: vi.fn(() => []),
  // driveConductBlocked (enforcement STOP/Assumir) le o DriveState em todo
  // reply; sem este export a suite inteira falhava com erro de mock (quebra
  // pre-existente, consertada na sprint estrada-fixes S1). null = sem drive.
  getDriveState: vi.fn(() => null),
}));

// ---- Mock pipeline-create (nao exercitado aqui, evita carregar a cadeia real) ----
vi.mock('../pipeline-create', () => ({
  createPipelineProject: vi.fn(),
}));

// ---- Imports after mocks ----
import { getHarnessProject } from '../db';
import { releaseProjectLock, isProjectLocked } from '../pipeline-shared/lock';
import type { Mock } from 'vitest';
import { pipelineEventBus } from '../pipeline-event-bus';
import {
  registerPipelineEngineRef,
  _resetPipelineEngineRefForTesting,
} from '../pipeline-engine-ref';
import { pipelineReplyCore } from '../pipeline-control-core';

// ---- Fake engine ----
interface FakeEngine {
  getCurrentPhase: Mock;
  sendMessage: Mock;
}

function installEngine(engine: Partial<FakeEngine>): FakeEngine {
  const full: FakeEngine = {
    getCurrentPhase: vi.fn(() => ({ phase: 1, status: 'running' })),
    sendMessage: vi.fn(() => undefined),
    ...engine,
  };
  // O ref real expoe `getPipelineEngineRef()`; aqui injetamos o fake. O cast
  // evita carregar o tipo real do PipelineEngine (que arrastaria SQLite/ABI).
  registerPipelineEngineRef((() => full) as never);
  return full;
}

const PROJECT = {
  id: 'proj_a',
  name: 'Demo',
  pipelineType: 'development',
  status: 'running',
  pipelineCurrentPhase: 1,
  pipelineStartPhase: 1,
  projectPath: '/tmp/demo',
  specPath: null,
};

describe('pipelineReplyCore (SPEC 4.3 / A6 / AC-3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pipelineEventBus._resetForTesting();
    _resetPipelineEngineRefForTesting();
    (getHarnessProject as Mock).mockReturnValue({ ...PROJECT });
  });

  // -------------------------------------------------------------------------
  // Sucesso: resolve no pipeline:stream {type:'done'}
  // -------------------------------------------------------------------------

  it('resolve no 1o pipeline:stream {type:"done"} correlacionado (fim do turno)', async () => {
    installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 1, status: 'running' })),
      // sendMessage despacha e o turno "termina" emitindo done no bus.
      sendMessage: vi.fn(() => {
        queueMicrotask(() => {
          pipelineEventBus.emit('pipeline:stream', {
            projectId: 'proj_a',
            phase: 1,
            type: 'done',
          });
        });
        return undefined;
      }),
    });

    const res = await pipelineReplyCore('proj_a', 'minha resposta');

    expect(res.ok).toBe(true);
    if (res.ok) {
      const value = res.value as { id: string; status: string; phase: number };
      expect(value.id).toBe('proj_a');
      expect(value.status).toBe('completed');
    }
  });

  it('ignora done de OUTRO projeto (correlacao por projectId)', async () => {
    let resolved = false;
    installEngine({
      sendMessage: vi.fn(() => {
        // done de outro projeto NAO resolve; depois o nosso resolve.
        pipelineEventBus.emit('pipeline:stream', { projectId: 'outro', phase: 1, type: 'done' });
        queueMicrotask(() => {
          pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_a', phase: 1, type: 'done' });
        });
        return undefined;
      }),
    });

    const p = pipelineReplyCore('proj_a', 'oi').then((r) => {
      resolved = true;
      return r;
    });
    const res = await p;
    expect(resolved).toBe(true);
    expect(res.ok).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Falha sincrona: sendMessage retorna { error } (ex: auto-phase)
  // -------------------------------------------------------------------------

  it('falha IMEDIATA quando sendMessage retorna { error } (auto-phase)', async () => {
    installEngine({
      sendMessage: vi.fn(() => ({ error: 'fase auto nao aceita mensagem' })),
    });

    const res = await pipelineReplyCore('proj_a', 'oi');

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('fase auto nao aceita mensagem');
    }
  });

  // -------------------------------------------------------------------------
  // Falha em stream: pipeline:stream {type:'error'} SEM esperar timeout
  // -------------------------------------------------------------------------

  it('falha em pipeline:stream {type:"error"} sem esperar timeout', async () => {
    installEngine({
      sendMessage: vi.fn(() => {
        queueMicrotask(() => {
          pipelineEventBus.emit('pipeline:stream', {
            projectId: 'proj_a',
            phase: 1,
            type: 'error',
            message: 'o agente da fase explodiu',
          });
        });
        return undefined;
      }),
    });

    const start = Date.now();
    const res = await pipelineReplyCore('proj_a', 'oi');
    const elapsed = Date.now() - start;

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('o agente da fase explodiu');
    }
    // Resolveu na hora, NAO esperou o REPLY_TIMEOUT_MS (10min).
    expect(elapsed).toBeLessThan(2000);
  });

  it('falha em pipeline:error correlacionado', async () => {
    installEngine({
      sendMessage: vi.fn(() => {
        queueMicrotask(() => {
          pipelineEventBus.emit('pipeline:error', {
            projectId: 'proj_a',
            phase: 1,
            error: 'erro fatal na fase',
          });
        });
        return undefined;
      }),
    });

    const res = await pipelineReplyCore('proj_a', 'oi');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('erro fatal na fase');
    }
  });

  // -------------------------------------------------------------------------
  // fail-fast: pipe ja encerrado nem despacha (S7-c reply hardening)
  // -------------------------------------------------------------------------

  it('fail-fast se o engine LIVE esta "aborted" (nao despacha sendMessage)', async () => {
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => ({ phase: 1, status: 'aborted' })),
    });

    const res = await pipelineReplyCore('proj_a', 'oi');

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('aborted');
    }
    expect(engine.sendMessage).not.toHaveBeenCalled();
  });

  // (F5 - SPEC estrada-fixes, finding do validador) 'interrupted' SAIU da lista
  // terminal: e retomavel (so o boot recovery escreve esse status, e o
  // sendMessage do engine auto-resume dele — mesmo caminho do humano).
  it.each(['done', 'failed', 'aborted'] as const)(
    'fail-fast se o status persistido (DB) e terminal (%s)',
    async (status) => {
      (getHarnessProject as Mock).mockReturnValue({ ...PROJECT, status });
      const engine = installEngine({
        // engine vivo nao terminal, mas o DB ja registrou terminal -> fail-fast pelo DB.
        getCurrentPhase: vi.fn(() => ({ phase: 1, status: 'running' })),
      });

      const res = await pipelineReplyCore('proj_a', 'oi');

      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain(status);
      }
      expect(engine.sendMessage).not.toHaveBeenCalled();
    },
  );

  // -------------------------------------------------------------------------
  // (F5 - SPEC estrada-fixes, finding do validador) DB 'interrupted' retomavel:
  // o caminho CENTRAL da anomalia #14 e status 'interrupted' + fase
  // CONVERSACIONAL com pergunta pendente. resumePipeline e no-op de status em
  // fase conversacional (BUG-20), entao o gate do reply era a unica barreira —
  // reply tem de despachar (sendMessage auto-resume), nunca rejeitar.
  // -------------------------------------------------------------------------

  it('F5-AC1 (caminho central): DB "interrupted" em fase CONVERSACIONAL -> reply despacha e completa', async () => {
    // Cenario pos-restart: boot recovery marcou 'interrupted'; engine sem state
    // RAM (getCurrentPhase null). Fase 1 do development e conversacional.
    (getHarnessProject as Mock).mockReturnValue({ ...PROJECT, status: 'interrupted' });
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => null),
      sendMessage: vi.fn(() => {
        queueMicrotask(() => {
          pipelineEventBus.emit('pipeline:stream', {
            projectId: 'proj_a',
            phase: 1,
            type: 'done',
          });
        });
        return undefined;
      }),
    });

    const res = await pipelineReplyCore('proj_a', 'minha resposta a pergunta pendente');

    expect(res.ok).toBe(true);
    if (res.ok) {
      const value = res.value as { id: string; status: string };
      expect(value.id).toBe('proj_a');
      expect(value.status).toBe('completed');
    }
    // O turno FOI despachado (o engine auto-resume de 'interrupted' por dentro).
    expect(engine.sendMessage).toHaveBeenCalledWith(
      'proj_a',
      'minha resposta a pergunta pendente',
      [],
    );
    // (paridade S4.1 com `pipeline:send`) o reply readquiriu o lock per-project
    // perdido no restart antes do sendMessage reabrir o turno (ensureProjectLock
    // idempotente, mesma chamada bare do handler IPC).
    expect(isProjectLocked('proj_a')).toBe(true);
    releaseProjectLock('proj_a');
  });

  it('DB "interrupted" em fase AUTO -> erro instrutivo (pipeline_drive) SEM despachar sendMessage', async () => {
    // Fase 2 do development (PRD Generator) e auto: reply nao se aplica, e
    // deixar passar dispararia o auto-resume do sendMessage ANTES da rejeicao
    // de auto-phase (DB viraria 'running' sem nada executando).
    (getHarnessProject as Mock).mockReturnValue({
      ...PROJECT,
      status: 'interrupted',
      pipelineCurrentPhase: 2,
    });
    const engine = installEngine({
      getCurrentPhase: vi.fn(() => null),
    });

    const res = await pipelineReplyCore('proj_a', 'oi');

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('interrupted');
      expect(res.error).toContain('pipeline_drive');
    }
    expect(engine.sendMessage).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Guardas basicas
  // -------------------------------------------------------------------------

  it('erro quando o pipeline nao existe', async () => {
    (getHarnessProject as Mock).mockReturnValue(undefined);
    installEngine({});

    const res = await pipelineReplyCore('inexistente', 'oi');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('nao encontrado');
  });

  it('erro quando o engine nao esta inicializado', async () => {
    // Nao registra engine ref -> getPipelineEngineRef() retorna null.
    const res = await pipelineReplyCore('proj_a', 'oi');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('nao inicializado');
  });
});
