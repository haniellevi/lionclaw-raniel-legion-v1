/**
 * pending-question-roundtrip.test.ts
 *
 * SPEC estrada-fixes rev3, Sprint S3 — F8 Trilho B (b2): round-trip BYTE A BYTE
 * da pendingQuestion multibyte pelo caminho investigado na anomalia #6 (texto
 * embaralhado no retorno do reply):
 *
 *   persistMessage (REAL, pipeline-shared/persist)
 *     -> savePipelineMessage (store em RAM fiel ao contrato do db.ts; SQLite
 *        real e ABI-Electron, fora do alcance do vitest — armadilha conhecida)
 *     -> getPipelinePhaseMessagesAsChatHistory (mesmo store)
 *     -> resolvePendingQuestion (REAL, pipeline-control-core)
 *     -> payload do pipelineReplyCore (REAL, engine fake via pipeline-engine-ref
 *        + bus real — mesmo padrao do pipeline-reply-core.test.ts / F1-AC1)
 *
 * A fixture e MULTIBYTE longa (acentos + emoji com ZWJ/tom de pele + cirilico/
 * CJK + paths >200 chars), commitada em __tests__/fixtures/.
 *
 * (F8-AC4 — justificativa da fixture do run real) A spec pedia extrair a
 * mensagem corrompida do run real (DB pipeline_messages, projeto ebbbdfe8...,
 * fase 3) para fixture redigida. A extracao foi TENTADA em read-only no DB do
 * dono em 2026-06-10: (a) o DB do checkout principal
 * (/Users/.../LionClaw/.lionclaw/data/lionclaw.db) e um residuo de schema
 * ANTIGO (sem as tabelas harness_projects/pipeline_messages; WAL vazio de
 * 24/05); (b) o DB vivo (~/.lionclaw/data/lionclaw.db, getLionClawHome) tem
 * 861 rows em pipeline_messages mas NENHUM project_id 'ebbbdfe8%' e nenhum
 * content com 'multichat'/'macbook5' — o projeto foi deletado pelo dono (T1 do
 * relato) e as mensagens foram junto (cascade). A fixture e portanto SINTETICA
 * anonimizada, modelada no padrao documentado do run real (paths longos em
 * docs/Docs20260610_104808, acentuacao pesada, pergunta de gate no fim).
 *
 * ABI-safe: nao toca SQLite/node-pty.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

// ---- Mock logger ----
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// ---- Store em RAM de pipeline_messages (fiel ao contrato do db.ts) ----
//
// savePipelineMessage: INSERT append-only.
// getPipelinePhaseMessagesAsChatHistory: rows do projeto+fase em ordem de id;
// user passa direto; assistant SEM tool_calls vira { role:'assistant', content }
// (mesmo mapeamento do db.ts:5859 para rows sem tool_calls).

interface StoredRow {
  id: number;
  projectId: string;
  phaseNumber: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
}

const store: StoredRow[] = [];
let nextRowId = 1;

vi.mock('../db', () => ({
  getHarnessProject: vi.fn(),
  listHarnessProjects: vi.fn(() => []),
  getActiveChatSession: vi.fn(),
  getDriveState: vi.fn(() => null),
  savePipelineMessage: (data: {
    projectId: string;
    phaseNumber: number;
    role: 'user' | 'assistant' | 'system';
    content: string;
  }) => {
    store.push({
      id: nextRowId++,
      projectId: data.projectId,
      phaseNumber: data.phaseNumber,
      role: data.role,
      content: data.content,
    });
  },
  getPipelinePhaseMessagesAsChatHistory: (projectId: string, phaseNumber: number) =>
    store
      .filter((r) => r.projectId === projectId && r.phaseNumber === phaseNumber)
      .sort((a, b) => a.id - b.id)
      .filter((r) => r.role === 'user' || r.role === 'assistant')
      .map((r) => ({ role: r.role, content: r.content })),
  insertEnrichMessage: vi.fn(),
  insertHarnessRound: vi.fn(),
  updateHarnessRound: vi.fn(),
}));

vi.mock('../pipeline-create', () => ({ createPipelineProject: vi.fn() }));
vi.mock('../pipeline-drive-coordinator', () => ({ getPipelineDriveCoordinator: vi.fn(() => null) }));
vi.mock('../pipeline-shared/ipc-emitter', () => ({ emitIPC: vi.fn() }));

// ---- Imports after mocks ----

import type { Mock } from 'vitest';
import { getHarnessProject } from '../db';
import { pipelineEventBus } from '../pipeline-event-bus';
import {
  registerPipelineEngineRef,
  _resetPipelineEngineRefForTesting,
} from '../pipeline-engine-ref';
import { pipelineReplyCore, resolvePendingQuestion } from '../pipeline-control-core';
import { persistMessage } from '../pipeline-shared/persist';
import { textProbe } from '../pipeline-shared/text-probe';

const FIXTURE = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'f8-pending-question-multibyte.txt'),
  'utf8',
);

const PROJECT = {
  id: 'proj_rt',
  name: 'RoundTrip',
  pipelineType: 'development',
  status: 'running',
  pipelineCurrentPhase: 1,
  pipelineStartPhase: 1,
  projectPath: '/tmp/demo',
  specPath: null,
};

function installEngine(): void {
  registerPipelineEngineRef(((/* */) => ({
    getCurrentPhase: vi.fn(() => ({ phase: 1, status: 'running' })),
    sendMessage: vi.fn(() => {
      queueMicrotask(() => {
        pipelineEventBus.emit('pipeline:stream', { projectId: 'proj_rt', phase: 1, type: 'done' });
      });
      return undefined;
    }),
  })) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  store.length = 0;
  nextRowId = 1;
  pipelineEventBus._resetForTesting();
  _resetPipelineEngineRefForTesting();
  (getHarnessProject as Mock).mockReturnValue({ ...PROJECT });
  installEngine();
});

describe('F8-b2 — round-trip multibyte byte a byte (F8-AC2)', () => {
  it('fixture e de fato multibyte pesada (sanidade: bytes > chars, >200 chars de path)', () => {
    const probe = textProbe(FIXTURE);
    expect(probe.bytes).toBeGreaterThan(FIXTURE.length); // multibyte presente
    const pathLine = FIXTURE.split('\n').find((l) => l.startsWith('- /Users/'));
    expect(pathLine && pathLine.length).toBeGreaterThan(200);
  });

  it('persistMessage -> store -> resolvePendingQuestion devolve a fixture INTACTA (hash igual)', () => {
    persistMessage(
      { kind: 'pipeline', projectId: 'proj_rt', phaseNumber: 1 },
      'user',
      'contexto da fase com acentuação própria',
    );
    persistMessage({ kind: 'pipeline', projectId: 'proj_rt', phaseNumber: 1 }, 'assistant', FIXTURE);

    const pending = resolvePendingQuestion('proj_rt', 'development', 1);
    expect(pending).not.toBeNull();
    // Byte a byte: hashes sha256 dos bytes UTF-8 identicos + igualdade estrita.
    expect(textProbe(pending as string)).toEqual(textProbe(FIXTURE));
    expect(pending).toBe(FIXTURE);
  });

  it('payload do pipelineReplyCore carrega a pendingQuestion byte-identica (fim do caminho b2)', async () => {
    // O agente da fase "responde" com a fixture (ultima assistant da fase).
    persistMessage({ kind: 'pipeline', projectId: 'proj_rt', phaseNumber: 1 }, 'assistant', FIXTURE);

    const res = await pipelineReplyCore('proj_rt', 'resposta do motorista com ação e emoji 🚀');

    expect(res.ok).toBe(true);
    if (res.ok) {
      const value = res.value as { status: string; pendingQuestion: string | null };
      expect(value.status).toBe('completed');
      expect(value.pendingQuestion).not.toBeNull();
      const got = value.pendingQuestion as string;
      expect(Buffer.from(got, 'utf8').equals(Buffer.from(FIXTURE, 'utf8'))).toBe(true);
      expect(textProbe(got)).toEqual(textProbe(FIXTURE));
    }
  });

  it('a reply do motorista tambem persiste intacta (caminho de escrita do sendMessage simulado)', () => {
    const reply = 'ajuste: usar codificação UTF-8 ponta a ponta — ação, coração, 🧭✅';
    persistMessage({ kind: 'pipeline', projectId: 'proj_rt', phaseNumber: 1 }, 'user', reply);
    const row = store.find((r) => r.role === 'user');
    expect(row).toBeDefined();
    expect(textProbe(row!.content)).toEqual(textProbe(reply));
  });
});
