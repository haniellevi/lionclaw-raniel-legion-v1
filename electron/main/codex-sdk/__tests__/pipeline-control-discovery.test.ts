/**
 * I6 (cleanup "um MCP so") / W6 - anuncio de pipeline-control no prompt FINAL
 * do orquestrador Codex, sem duplicacao.
 *
 * Substitui o teste antigo de discovery (que assertava o bloco de anuncio
 * embutido no prompt V1, hoje congelado). Apos o I6 o anuncio canonico vem de
 * `buildPipelineControlSection()` (prompt-builder.ts), incluido via
 * `buildSystemPrompt` full-mode, e a `CODEX_SDK_SYSTEM_PROMPT_V2` NAO duplica o
 * bloco. Este teste monta o prompt FINAL real de `createChatCodexSession`
 * (codex-sdk/session.ts) e valida que a secao de pipeline aparece EXATAMENTE
 * uma vez.
 *
 * Mocka `codex-bridge` (captura o systemPrompt passado a createCodexSession),
 * `db`, `mcp-manager`, `paths`, `skills`, `local-agent-tools` e
 * `codex-agent-tools`. O prompt-builder e o codex-sdk/prompt sao REAIS.
 * ABI-safe: nao toca SQLite/node-pty.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- Captura do systemPrompt passado ao codex-bridge ----
// NOTA: session.ts importa '../codex-bridge' (electron/main/codex-bridge);
// deste arquivo de teste o mesmo modulo e '../../codex-bridge'.
const capturedSessions: Array<{ systemPrompt: string }> = [];
vi.mock('../../codex-bridge', () => ({
  createCodexSession: vi.fn(async (opts: { systemPrompt: string }) => {
    capturedSessions.push({ systemPrompt: opts.systemPrompt });
    return { __mock: 'codex-session' };
  }),
}));

// db: usado por session.ts (getAllMCPServers) e pelo prompt-builder real.
vi.mock('../../db', () => ({
  getAllMCPServers: vi.fn(() => [
    { id: 'lionclaw-pipeline-control', name: 'LionClaw Pipeline Control', isActive: true, description: 'drive' },
  ]),
  getAllAgents: vi.fn(() => []),
  getAgent: vi.fn(() => undefined),
  getSetting: vi.fn(() => undefined),
  getCompletedDocsCount: vi.fn(() => 0),
  getPermissionBypass: () => false,
}));

vi.mock('../../mcp-manager', () => ({
  getAllMCPServers: vi.fn(() => []),
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  }),
}));

vi.mock('../../paths', () => ({
  getAgentCwd: () => '/tmp',
  getLionClawHome: () => '/tmp/lionclaw-test-i6-inexistente',
}));

vi.mock('../../skills', () => ({
  buildSkillsPromptSection: vi.fn(() => ''),
  buildAgentSkillsPromptSection: vi.fn(() => ''),
}));

vi.mock('../../local-agent-tools', () => ({
  getLocalAgentsDescription: vi.fn(() => ''),
  getExternalAgentsDescription: vi.fn(() => ''),
}));

vi.mock('../../codex-agent-tools', () => ({
  getCodexAgentsDescription: vi.fn(() => ''),
}));

// ---- Imports (AFTER mocks): prompt-builder e codex-sdk/prompt REAIS ----
import { createChatCodexSession } from '../session';
import { buildPipelineControlSection } from '../../prompt-builder';
import { CODEX_SDK_SYSTEM_PROMPT_V2 } from '../prompt';

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

beforeEach(() => {
  capturedSessions.length = 0;
  vi.clearAllMocks();
});

describe('I6/W6 - prompt final do Codex contem a secao de pipeline UMA vez', () => {
  it('createChatCodexSession monta o prompt com buildPipelineControlSection EXATAMENTE uma vez', async () => {
    await createChatCodexSession({ sessionId: 's1', model: 'gpt-5.5' });

    expect(capturedSessions).toHaveLength(1);
    const finalPrompt = capturedSessions[0].systemPrompt;

    // A secao canonica (vinda do buildSystemPrompt full-mode) aparece 1x.
    const section = buildPipelineControlSection();
    expect(countOccurrences(finalPrompt, section)).toBe(1);
    expect(
      countOccurrences(finalPrompt, '## Dirigir Pipelines (tools pipeline-control)'),
    ).toBe(1);
  });

  it('as tools pipeline_* continuam descobriveis no prompt final (via secao canonica)', async () => {
    await createChatCodexSession({ sessionId: 's2', model: 'gpt-5.5' });
    const finalPrompt = capturedSessions[0].systemPrompt;

    for (const tool of [
      'pipeline_list',
      'pipeline_inspect',
      'pipeline_create',
      'pipeline_drive',
      'pipeline_reply',
      'pipeline_approve',
      'pipeline_abort',
      'pipeline_pause',
    ]) {
      expect(finalPrompt).toContain(tool);
    }
    expect(finalPrompt).toContain('lionclaw-pipeline-control');
  });

  it('CODEX_SDK_SYSTEM_PROMPT_V2 nao duplica o bloco de anuncio das pipeline_*', async () => {
    // O bloco removido da V1 anunciava as tools dentro de Capabilities.
    expect(CODEX_SDK_SYSTEM_PROMPT_V2).not.toContain(
      'Driving LionClaw pipelines via the',
    );
    expect(CODEX_SDK_SYSTEM_PROMPT_V2).not.toContain('pipeline_list()');

    // E o prompt final tambem nao traz o bloco antigo.
    await createChatCodexSession({ sessionId: 's3', model: 'gpt-5.5' });
    const finalPrompt = capturedSessions[0].systemPrompt;
    expect(finalPrompt).not.toContain('Driving LionClaw pipelines via the');
  });

  it('V2 preserva a guidance "Driving Pipelines" e o guardrail sem em-dashes', () => {
    expect(CODEX_SDK_SYSTEM_PROMPT_V2).toContain('Driving Pipelines');
    expect(CODEX_SDK_SYSTEM_PROMPT_V2).toContain('drive in one step');
    expect(CODEX_SDK_SYSTEM_PROMPT_V2.includes('—')).toBe(false);
  });
});
