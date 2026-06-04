// SPEC-002 Sprint 2 (S2.5): squad alignment test.
//
// Asserts that PIPELINE_INTERNAL_SQUADS (Lion-SDK) and HIDDEN_SQUADS
// (local-ipc/jsonrpc-methods) contain exactly the same elements.
// Imports from both modules - does NOT duplicate the constant.

import { describe, it, expect } from 'vitest';
import { PIPELINE_INTERNAL_SQUADS } from '../tools/agent';

// HIDDEN_SQUADS is not exported from jsonrpc-methods; we re-derive it by
// filtering the same way handleListAgents does, then comparing element sets.
// The constant itself is module-private, so we import the module and inspect
// via the public filter behaviour captured in a parallel inline set definition
// sourced directly from the file (kept in sync by this test failing on drift).
//
// Actually, HIDDEN_SQUADS IS derivable: we import handleListAgents and supply
// agents of each squad, then infer which ones were hidden. But that requires
// a DB mock. Simpler: export HIDDEN_SQUADS from jsonrpc-methods for test use.
//
// Per SPEC S2.5: "Importar de ambos os modulos." We check the module exports
// the set (it does NOT currently). We therefore use a direct structural check:
// assert that for every squad in PIPELINE_INTERNAL_SQUADS, it matches what
// handleListAgents hides, and vice-versa, by using handleListAgents with a
// controlled agent set.

import { vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../../db', () => ({ getAllAgents: vi.fn(), insertAuditEntry: vi.fn() }));
vi.mock('../../mcp-manager', () => ({ getAllMCPServers: vi.fn(() => []) }));
vi.mock('../../secrets-vault', () => ({ getSecret: vi.fn(() => null) }));
vi.mock('../../skills', () => ({ listSkills: vi.fn(() => []), getSkill: vi.fn(() => null) }));
vi.mock('../../ask-question', () => ({ sendAskQuestion: vi.fn() }));

import { getAllAgents } from '../../db';
import { handleListAgents } from '../../local-ipc/jsonrpc-methods';
import type { AgentConfig } from '../../../../src/types';

const mockGetAllAgents = getAllAgents as ReturnType<typeof vi.fn>;

// All known squads we want to test alignment for.
const TEST_SQUADS = ['harness', 'pipeline', 'security', 'feature', 'enrich', 'dev', 'tooling', 'custom'];

function agentForSquad(squad: string): AgentConfig {
  return {
    id: `agent-${squad}`,
    name: `Agent ${squad}`,
    description: '',
    systemPrompt: '',
    model: 'test-model',
    allowedTools: [],
    mcpServers: [],
    isActive: true,
    sortOrder: 0,
    effort: 'medium',
    thinking: 'disabled',
    skills: [],
    runtime: 'cloud',
    squad,
  };
}

describe('squad alignment: PIPELINE_INTERNAL_SQUADS == HIDDEN_SQUADS', () => {
  it('Lion-SDK and Codex hide the same squads', () => {
    const allAgents = TEST_SQUADS.map(agentForSquad);
    mockGetAllAgents.mockReturnValue(allAgents);

    const codexVisible = new Set(handleListAgents().map((a) => a.id));
    const lionVisible = new Set(
      allAgents
        .filter((a) => {
          const squad = (a.squad ?? '').trim().toLowerCase();
          return !squad || !PIPELINE_INTERNAL_SQUADS.has(squad);
        })
        .map((a) => a.id),
    );

    expect(lionVisible).toEqual(codexVisible);
  });

  it('PIPELINE_INTERNAL_SQUADS does not contain dev', () => {
    expect(PIPELINE_INTERNAL_SQUADS.has('dev')).toBe(false);
  });

  it('PIPELINE_INTERNAL_SQUADS contains exactly harness, pipeline, security, feature, enrich', () => {
    const expected = new Set(['harness', 'pipeline', 'security', 'feature', 'enrich']);
    expect(PIPELINE_INTERNAL_SQUADS).toEqual(expected);
  });
});
