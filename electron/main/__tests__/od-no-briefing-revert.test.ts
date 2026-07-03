/**
 * od-no-briefing-revert.test.ts
 *
 * (A1 / A4 - SPEC drive-resiliente) Prova do REVERT da amarra do Open Design:
 *
 *  - A-AC1: o prompt SEMEADO REAL do coordinator para a fase do Open Design
 *    Studio (buildSeededPrompt fase OD + gateContractLines dev-v2) NAO menciona
 *    mais "briefing". Pos-GO a fase OD e 100% do dono na UI. Tambem confirma, por
 *    leitura do FONTE, que a amarra do briefing sumiu do schema/linhas das tools
 *    (prompt-builder + subprocess design_session_config).
 *
 *  - A-AC6: a tool design_prompt esta AUSENTE do catalogo do orquestrador em
 *    TODAS as camadas: prompt-builder (nao anunciada), PIPELINE_WRITE_ACTIONS
 *    (nao listada), dispatch jsonrpc (sem case -> -32601) e subprocess
 *    (sem server.tool('design_prompt')).
 *
 * Parte 1 (prompt semeado) usa os mesmos mocks do seeded-prompt-contracts.test.ts
 * (db/chat-push/activity-log/orchestrator/pipeline-control-core/electron/logger);
 * as tabelas de fases (src/types/pipeline) sao REAIS. Parte 2 le o FONTE dos
 * arquivos como texto (sem import), entao nao sofre dos mocks. ABI-safe: nao toca
 * SQLite/node-pty.
 */

import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import type { HarnessProject, HarnessConfig } from '../../../src/types';

// ---- Mocks para carregar o coordinator sem o engine real ----
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../db', () => ({
  getHarnessProject: vi.fn(() => undefined),
  listHarnessProjects: vi.fn(() => []),
  getDriveState: vi.fn(() => null),
  setDriveState: vi.fn(),
  getLatestUserTurnIndex: vi.fn(() => 0),
}));
vi.mock('../chat-push', () => ({ pushAssistantMessage: vi.fn(() => 1) }));
vi.mock('../activity-log', () => ({ recordActivity: vi.fn() }));
vi.mock('../orchestrator', () => ({ submitMessage: vi.fn() }));
vi.mock('../pipeline-control-core', () => ({ resolvePendingQuestion: vi.fn(() => null) }));

import { PipelineDriveCoordinator } from '../pipeline-drive-coordinator';

const BASE_CONFIG: HarnessConfig = {
  maxRoundsPerSprint: 3,
  usePlaywright: false,
  evaluatorAgentId: 'harness-evaluator',
  plannerAgentId: 'harness-planner',
  stack: [],
};

function devV2Project(): HarnessProject {
  return {
    id: 'proj_od',
    name: 'Demo',
    projectPath: '/tmp/demo-project',
    specPath: '/tmp/demo-project/SPEC.md',
    status: 'running',
    config: { ...BASE_CONFIG },
    currentSprintIndex: 0,
    totalSprints: 0,
    totalFeatures: 0,
    plannerInputTokens: 0,
    plannerOutputTokens: 0,
    plannerCacheTokens: 0,
    plannerCostUsd: 0,
    plannerDurationMs: 0,
    createdAt: '2026-06-10T00:00:00.000Z',
    updatedAt: '2026-06-10T00:00:00.000Z',
    pipelineType: 'development-v2',
  };
}

const coord = new PipelineDriveCoordinator(() => null);

// Fase 5 = Open Design Studio no DEVELOPMENT_V2_PIPELINE_PHASES.
const OD_STUDIO_PHASE = 5;

function odStudioPrompt(): string {
  return coord.buildSeededPrompt({
    project: devV2Project(),
    phase: OD_STUDIO_PHASE,
    pendingQuestion: null,
    mode: 'semi',
    // Fase OD (open-design-studio) e human gate (C-02). O teste so checa
    // ausencia de briefing/design_prompt, nao a politica de gate, mas mantemos
    // fidelidade semantica com a nova assinatura de buildSeededPrompt.
    controlGate: false,
    humanGate: true,
  });
}

// ---------------------------------------------------------------------------
// A-AC1: o prompt semeado REAL da fase OD nao tem briefing
// ---------------------------------------------------------------------------

describe('A-AC1: prompt semeado da fase OD sem briefing', () => {
  it('o prompt da fase do Open Design Studio NAO menciona briefing', () => {
    const prompt = odStudioPrompt();
    // (C-03) Sanidade: e mesmo a fase do studio (a linha da faixa silenciosa esta presente).
    expect(prompt).toContain('esta fase e 100% do DONO, na UI');
    // A amarra do briefing foi revertida (e a fase OD nem semeia turno sob drive).
    expect(prompt).not.toContain('briefing');
  });

  it('a fase OD NAO anuncia GO/design_session_config (faixa silenciosa) e segue sem briefing/design_prompt', () => {
    const prompt = odStudioPrompt();
    // (C-03) sem GO algum no prompt da fase do design.
    expect(prompt).not.toContain('design_session_config');
    expect(prompt).not.toContain('da o GO');
    expect(prompt).not.toContain('design_prompt');
    expect(prompt).not.toContain('briefing');
  });
});

// ---------------------------------------------------------------------------
// A-AC1 / A-AC6: leitura do FONTE: schema das tools sem briefing/design_prompt
// ---------------------------------------------------------------------------

const ROOT = process.cwd();
function readSource(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const PROMPT_BUILDER = readSource('electron/main/prompt-builder.ts');
const JSONRPC = readSource('electron/main/local-ipc/jsonrpc-methods.ts');
const CORE = readSource('electron/main/pipeline-control-core.ts');
const SUBPROCESS = readSource('mcp-servers/lionclaw-pipeline-control/src/index.ts');

describe('A-AC1: schema das tools sem amarra de briefing (fonte)', () => {
  it('prompt-builder: NAO anuncia mais design_session_config ao orquestrador (C-03)', () => {
    // (C-03) O anuncio da tool design_session_config foi REMOVIDO do
    // buildPipelineControlSection: a fase do design e do dono na UI, sem GO do
    // motorista. Logo nao ha linha que o anuncie (e, a fortiori, sem briefing).
    const line = PROMPT_BUILDER.split('\n').find((l) => l.includes('design_session_config('));
    expect(line).toBeUndefined();
    expect(PROMPT_BUILDER.toLowerCase()).not.toContain('briefing');
  });

  it('subprocess: a tool design_session_config NAO tem campo briefing no inputSchema', () => {
    // Isola o bloco da tool design_session_config e confirma ausencia do field.
    const start = SUBPROCESS.indexOf("server.tool(\n  'design_session_config'");
    expect(start).toBeGreaterThanOrEqual(0);
    const block = SUBPROCESS.slice(start, start + 1200);
    expect(block).not.toMatch(/briefing\s*:/);
  });

  it('jsonrpc: DesignSessionConfigParams NAO declara briefing (schema do runtime local)', () => {
    // A-AC1 manda grep negativo nos schemas dos 3 runtimes; aqui o local (jsonrpc).
    const start = JSONRPC.indexOf('export interface DesignSessionConfigParams {');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = JSONRPC.indexOf('}', start);
    expect(end).toBeGreaterThan(start);
    const block = JSONRPC.slice(start, end);
    expect(block).not.toContain('briefing');
  });

  it('core: DesignSessionConfigRequest NAO declara briefing (schema do runtime core)', () => {
    // A-AC1: o 3o runtime (pipeline-control-core). Isola o bloco da interface.
    const start = CORE.indexOf('export interface DesignSessionConfigRequest {');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = CORE.indexOf('}', start);
    expect(end).toBeGreaterThan(start);
    const block = CORE.slice(start, end);
    expect(block).not.toContain('briefing');
  });
});

describe('A-AC6: design_prompt ausente do catalogo do orquestrador (fonte)', () => {
  it('prompt-builder: nao anuncia a tool design_prompt', () => {
    expect(PROMPT_BUILDER).not.toContain('design_prompt');
  });

  it('subprocess: nao registra server.tool(design_prompt)', () => {
    expect(SUBPROCESS).not.toMatch(/server\.tool\(\s*'design_prompt'/);
  });

  it('jsonrpc dispatch: nao tem case design_prompt (cai no -32601 Method not found)', () => {
    expect(JSONRPC).not.toMatch(/case\s+'design_prompt'/);
  });

  it('core: design_prompt fora de PIPELINE_WRITE_ACTIONS e sem designPromptCore/constante', () => {
    // A constante DESIGN_PROMPT_DRIVE_BLOCKED e a fn designPromptCore foram removidas.
    expect(CORE).not.toContain('designPromptCore');
    expect(CORE).not.toContain('DESIGN_PROMPT_DRIVE_BLOCKED');
    // Isola o Set PIPELINE_WRITE_ACTIONS e confirma que design_prompt nao esta nele.
    const start = CORE.indexOf('PIPELINE_WRITE_ACTIONS = new Set');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = CORE.indexOf(']);', start);
    const block = CORE.slice(start, end);
    expect(block).not.toContain('design_prompt');
    // design_session_config (o vizinho) segue listado.
    expect(block).toContain('design_session_config');
  });
});
