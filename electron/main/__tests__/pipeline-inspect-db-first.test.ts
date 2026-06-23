/**
 * pipeline-inspect-db-first.test.ts
 *
 * (W5 - SPEC drive-webhooks-od rev5) pipelineInspectCore / pipelineListCore
 * resolvem a FASE com precedencia DB-FIRST (a mesma do coordinator): o
 * `pipelineCurrentPhase` do DB e a fonte primaria; o estado live do engine (RAM)
 * entra so como COMPLEMENTO de status, NUNCA como fonte da fase.
 *
 * Run real que motivou o fix: o MCP reportou fase 2 com o DB ja em 3, e o agente
 * contornou lendo o SQLite direto. O inspect/list agora reflete a fase do DB
 * IMEDIATAMENTE apos a avancao, mesmo com o engine RAM defasado (W5-AC1).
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

// ---- Mock db: fase do DB controlavel por teste ----
interface FakeProject {
  id: string;
  name: string;
  pipelineType?: string;
  status: string;
  pipelineCurrentPhase?: number | null;
  pipelineStartPhase?: number | null;
  projectPath?: string;
  specPath?: string | null;
}
const projects = new Map<string, FakeProject>();

vi.mock('../db', () => ({
  getHarnessProject: vi.fn((id: string) => projects.get(id)),
  listHarnessProjects: vi.fn(() => [...projects.values()]),
  // resolvePendingQuestion le o historico; vazio = sem pergunta pendente.
  getPipelinePhaseMessagesAsChatHistory: vi.fn(() => []),
  getActiveChatSession: vi.fn(() => null),
  getDriveState: vi.fn(() => null),
}));

// ---- Mock engine-ref: estado LIVE (RAM) defasado de proposito ----
let liveCurrentPhase: { phase: number; status: string } | null = null;
vi.mock('../pipeline-engine-ref', () => ({
  getPipelineEngineRef: vi.fn(() => ({
    getCurrentPhase: (_id: string) => liveCurrentPhase,
  })),
}));

// ---- Mocks de modulos com efeito colateral no import (nao usados aqui) ----
vi.mock('../pipeline-create', () => ({
  createPipelineProject: vi.fn(),
}));
vi.mock('../pipeline-drive-coordinator', () => ({
  getPipelineDriveCoordinator: vi.fn(() => null),
}));
vi.mock('../pipeline-event-bus', () => ({
  pipelineEventBus: { on: vi.fn(() => () => {}), emit: vi.fn() },
}));
vi.mock('../pipeline-shared/ipc-emitter', () => ({
  emitIPC: vi.fn(),
}));
vi.mock('../pipeline-shared/lock', () => ({
  ensureProjectLock: vi.fn(),
}));

// ---- Imports after mocks ----
import { pipelineInspectCore, pipelineListCore } from '../pipeline-control-core';

function seed(over: Partial<FakeProject> = {}): FakeProject {
  const p: FakeProject = {
    id: over.id ?? 'proj_a',
    name: over.name ?? 'Demo',
    pipelineType: over.pipelineType ?? 'development',
    status: over.status ?? 'running',
    // Respeita null EXPLICITO (o `?? 1` o transformaria em 1 e mascararia o teste
    // de fallback para o startPhase).
    pipelineCurrentPhase:
      'pipelineCurrentPhase' in over ? over.pipelineCurrentPhase : 1,
    pipelineStartPhase: 'pipelineStartPhase' in over ? over.pipelineStartPhase : 1,
    projectPath: over.projectPath ?? '/tmp/demo',
    specPath: over.specPath ?? null,
  };
  projects.set(p.id, p);
  return p;
}

describe('inspect/list DB-first (W5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    projects.clear();
    liveCurrentPhase = null;
  });

  it('W5-AC1: inspect reflete a fase do DB mesmo com o engine RAM defasado', () => {
    // DB ja avancou para a fase 3; o engine RAM ainda diz 2 (defasado).
    seed({ pipelineCurrentPhase: 3 });
    liveCurrentPhase = { phase: 2, status: 'running' };

    const res = pipelineInspectCore('proj_a');
    expect(res.ok).toBe(true);
    if (res.ok) {
      // A FASE vem do DB (3), NAO do live (2).
      expect((res.value as { phase: number }).phase).toBe(3);
      // O STATUS pode complementar do live (RAM).
      expect((res.value as { status: string }).status).toBe('running');
    }
  });

  it('inspect usa o status LIVE como complemento quando ha engine; cai no DB sem engine', () => {
    seed({ pipelineCurrentPhase: 5, status: 'paused' });
    liveCurrentPhase = { phase: 5, status: 'running' };

    const withLive = pipelineInspectCore('proj_a');
    if (withLive.ok) {
      expect((withLive.value as { phase: number }).phase).toBe(5);
      // status live tem precedencia sobre o persistido (complemento RAM).
      expect((withLive.value as { status: string }).status).toBe('running');
    }

    // Sem engine: fase segue do DB, status cai no persistido.
    liveCurrentPhase = null;
    const noLive = pipelineInspectCore('proj_a');
    if (noLive.ok) {
      expect((noLive.value as { phase: number }).phase).toBe(5);
      expect((noLive.value as { status: string }).status).toBe('paused');
    }
  });

  it('inspect: sem pipelineCurrentPhase cai no startPhase (DB-first), nao no live', () => {
    seed({ pipelineCurrentPhase: null, pipelineStartPhase: 2 });
    liveCurrentPhase = { phase: 9, status: 'running' };

    const res = pipelineInspectCore('proj_a');
    if (res.ok) {
      // startPhase do DB (2) tem precedencia sobre o live (9).
      expect((res.value as { phase: number }).phase).toBe(2);
    }
  });

  it('W5-AC1 (list): currentPhase vem do DB, nunca do estado live do engine', () => {
    seed({ id: 'p1', pipelineCurrentPhase: 4 });
    seed({ id: 'p2', pipelineCurrentPhase: null, pipelineStartPhase: 1 });
    // Engine RAM defasado nao afeta a lista (list nem consulta o engine).
    liveCurrentPhase = { phase: 99, status: 'running' };

    const res = pipelineListCore();
    expect(res.ok).toBe(true);
    if (res.ok) {
      const rows = res.value as Array<{ id: string; currentPhase: number | null }>;
      expect(rows.find((r) => r.id === 'p1')?.currentPhase).toBe(4);
      expect(rows.find((r) => r.id === 'p2')?.currentPhase).toBe(1);
    }
  });
});
