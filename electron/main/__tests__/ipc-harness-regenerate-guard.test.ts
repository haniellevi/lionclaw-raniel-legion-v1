/**
 * ipc-harness-regenerate-guard.test.ts
 *
 * Fix de duplicacao de sprints (spec-sprint-dup-fix rev2, N1/AC-9): o handler
 * IPC 'harness:regenerate-sprints' ganhou guard de status. Com a Parte A,
 * regenerate() apaga rounds via replace do plano - uma chamada fora de hora
 * (ex: projeto em 'running') destruiria progresso real. O guard so deixa
 * passar projetos em 'reviewing' (unico estado em que a UI expoe "Regenerar").
 *
 * Estrategia: mocka 'electron' capturando os handlers registrados por
 * registerHarnessHandlers (ipc/harness.ts) e invoca o handler REAL do canal.
 * '../db' e mockado por completo - melhor: evita carregar better-sqlite3
 * (addon nativo compilado para o Electron, ABI != Node do vitest).
 *
 * O QUE E TESTADO AQUI:
 *  - Projeto inexistente -> { error }, engine.regenerate NAO chamado.
 *  - Projeto em 'running' (e demais status fora de 'reviewing') -> { error }
 *    com o status atual na mensagem, engine.regenerate NAO chamado.
 *  - Projeto em 'reviewing' -> engine.regenerate chamado com (projectId,
 *    feedback), sem { error }.
 *  - Convencao IPC: erro via { error: string }, handler nunca lanca.
 *  - Engine nao inicializado (guard passou) -> { error } de withHarnessEngine.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { HarnessProject } from '../../../src/types';
import type { HarnessEngine } from '../harness-engine';
import type { IpcContext } from '../ipc/context';

// ---------------------------------------------------------------------------
// Mocks (hoisted)
// ---------------------------------------------------------------------------

// Registry dos handlers capturados do ipcMain.handle (hoisted: o factory do
// vi.mock roda antes dos imports do modulo sob teste).
const ipcRegistry = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (
      channel: string,
      fn: (event: unknown, ...args: unknown[]) => unknown,
    ) => {
      ipcRegistry.handlers.set(channel, fn);
    },
  },
}));

vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  }),
}));

// Mock completo de ../db: nenhum SQL roda no teste e o better-sqlite3 nativo
// (ABI do Electron) nunca e carregado sob o Node do vitest.
vi.mock('../db', () => ({
  insertHarnessProject: vi.fn(),
  updateHarnessProject: vi.fn(),
  getHarnessProject: vi.fn(),
  listHarnessProjects: vi.fn(),
  deleteHarnessProject: vi.fn(),
  getHarnessSprints: vi.fn(),
  getHarnessRounds: vi.fn(),
  getHarnessProjectMetrics: vi.fn(),
}));

// status.ts importa ../db e ipc-emitter (electron) - mock raso basta.
vi.mock('../pipeline-shared/status', () => ({
  setProjectStatus: vi.fn(),
}));

vi.mock('../harness-planner', () => ({
  readHarnessSprintsJson: vi.fn(),
}));

vi.mock('../pipeline-paths', () => ({
  getLegacyHarnessSprintArtifactDir: vi.fn(() => '/tmp/legacy'),
  resolveHarnessProjectDir: vi.fn(() => '/tmp/project'),
  resolveHarnessSprintArtifactDir: vi.fn(() => '/tmp/sprint'),
}));

// withHarnessEngine (pipeline-shared/ipc-helpers) e puro e so importa tipos:
// usa a implementacao REAL (contrato { error } sem throw incluso no teste).

import { registerHarnessHandlers } from '../ipc/harness';
import { getHarnessProject } from '../db';

const mockedGetHarnessProject = vi.mocked(getHarnessProject);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const CHANNEL = 'harness:regenerate-sprints';

type ProjectStatus = HarnessProject['status'];

function makeProject(status: ProjectStatus): HarnessProject {
  // subset minimo: o guard so le project.status (e a existencia do projeto)
  return { id: 'proj-1', status } as unknown as HarnessProject;
}

function isErrorResult(result: unknown): result is { error: string } {
  return typeof result === 'object' && result !== null && 'error' in result;
}

interface Setup {
  regenerate: ReturnType<typeof vi.fn>;
  invoke: (projectId: string, feedback: string) => Promise<unknown>;
}

function setupHandlers(opts: { engineAvailable?: boolean } = {}): Setup {
  const engineAvailable = opts.engineAvailable ?? true;
  ipcRegistry.handlers.clear();

  const regenerate = vi.fn(() => Promise.resolve());
  const fakeEngine = { regenerate } as unknown as HarnessEngine;

  const ctx: IpcContext = {
    getMainWindow: () => null,
    getHarnessEngine: () => (engineAvailable ? fakeEngine : null),
    getPipelineEngine: () => null,
  };
  registerHarnessHandlers(ctx);

  const invoke = async (projectId: string, feedback: string): Promise<unknown> => {
    const handler = ipcRegistry.handlers.get(CHANNEL);
    expect(handler).toBeDefined();
    return await handler!(null, projectId, feedback);
  };

  return { regenerate, invoke };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// Estrutural
// ---------------------------------------------------------------------------

describe('harness:regenerate-sprints - registro', () => {
  it('registerHarnessHandlers registra o canal harness:regenerate-sprints', () => {
    setupHandlers();
    expect(ipcRegistry.handlers.has(CHANNEL)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Guard de status (N1 / AC-9)
// ---------------------------------------------------------------------------

describe('harness:regenerate-sprints - guard de status (N1/AC-9)', () => {
  it('projeto inexistente: retorna { error } e NAO chama engine.regenerate', async () => {
    const { regenerate, invoke } = setupHandlers();
    mockedGetHarnessProject.mockReturnValue(undefined);

    const result = await invoke('proj-missing', 'feedback qualquer');

    expect(isErrorResult(result)).toBe(true);
    expect((result as { error: string }).error).toBe('Projeto nao encontrado');
    expect(regenerate).not.toHaveBeenCalled();
  });

  it("status 'running': retorna { error } citando o status atual e NAO chama engine.regenerate", async () => {
    const { regenerate, invoke } = setupHandlers();
    mockedGetHarnessProject.mockReturnValue(makeProject('running'));

    const result = await invoke('proj-1', 'feedback');

    expect(isErrorResult(result)).toBe(true);
    const error = (result as { error: string }).error;
    expect(error).toMatch(/reviewing/);
    expect(error).toMatch(/running/);
    expect(regenerate).not.toHaveBeenCalled();
  });

  it('todos os demais status fora de reviewing tambem sao recusados', async () => {
    const blocked: ProjectStatus[] = [
      'idle',
      'planning',
      'ready',
      'running',
      'paused',
      'done',
      'failed',
      'aborted',
      'interrupted',
    ];
    for (const status of blocked) {
      const { regenerate, invoke } = setupHandlers();
      mockedGetHarnessProject.mockReturnValue(makeProject(status));

      const result = await invoke('proj-1', 'feedback');

      expect(isErrorResult(result), `status '${status}' deveria ser recusado`).toBe(true);
      expect((result as { error: string }).error).toContain(status);
      expect(regenerate, `status '${status}' nao pode chamar regenerate`).not.toHaveBeenCalled();
    }
  });

  it("status 'reviewing': chama engine.regenerate(projectId, feedback) sem { error }", async () => {
    const { regenerate, invoke } = setupHandlers();
    mockedGetHarnessProject.mockReturnValue(makeProject('reviewing'));

    const result = await invoke('proj-1', 'refaca o sprint 2');

    expect(isErrorResult(result)).toBe(false);
    expect(regenerate).toHaveBeenCalledTimes(1);
    expect(regenerate).toHaveBeenCalledWith('proj-1', 'refaca o sprint 2');
    expect(mockedGetHarnessProject).toHaveBeenCalledWith('proj-1');
  });

  it('convencao IPC: caminho de erro NUNCA lanca (resolve com { error })', async () => {
    const { invoke } = setupHandlers();
    mockedGetHarnessProject.mockReturnValue(makeProject('failed'));

    await expect(invoke('proj-1', 'feedback')).resolves.toSatisfy(isErrorResult);
  });

  it("guard passou mas engine nao inicializado: { error } de withHarnessEngine", async () => {
    const { regenerate, invoke } = setupHandlers({ engineAvailable: false });
    mockedGetHarnessProject.mockReturnValue(makeProject('reviewing'));

    const result = await invoke('proj-1', 'feedback');

    expect(isErrorResult(result)).toBe(true);
    expect((result as { error: string }).error).toBe('HarnessEngine nao inicializado');
    expect(regenerate).not.toHaveBeenCalled();
  });
});
