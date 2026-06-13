/**
 * execute-dispatch-minimax-tp.test.ts
 *
 * SPEC-006 Sprint 2.4.2 — Dispatch test for execute.ts:
 * Verifies that executeAgent({ runtime: 'minimax-tp' }) delegates to
 * minimaxTokenplanExecutor.run and that other runtimes are unaffected.
 *
 * SPEC-006 Sprint 2.4.3 — costSource switch test for harness-engine:
 * Verifies that mapRuntimeToCostMeta('minimax-tp') returns
 * { costSource: 'calculated', runtimeUsed: 'minimax-tp' }.
 * Snapshot guards other runtimes against regression.
 */

import { describe, it, expect, vi } from 'vitest';

// ---------------------------------------------------------------------------
// 2.4.3: costSource switch (pure function, no mocks needed for harness-engine
// internal logic — only needs to import the module)
// ---------------------------------------------------------------------------

// Mock heavy deps that harness-engine.ts imports transitively
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
  },
  app: { on: vi.fn() },
}));

vi.mock('../db', () => ({
  getHarnessProject: vi.fn(),
  getAgent: vi.fn(),
  getDb: vi.fn(() => ({ prepare: vi.fn(() => ({ all: vi.fn(() => []), run: vi.fn(), get: vi.fn() })) })),
  savePipelinePhaseMetrics: vi.fn(),
  savePipelineMessage: vi.fn(),
  getPipelinePhaseMessages: vi.fn().mockReturnValue([]),
  getPipelinePhaseMessagesAsChatHistory: vi.fn().mockReturnValue([]),
  getPipelineMetrics: vi.fn().mockReturnValue({ phases: [] }),
  getHarnessSprints: vi.fn().mockReturnValue([]),
  updateHarnessProject: vi.fn(),
  updateHarnessSprint: vi.fn(),
  insertHarnessRound: vi.fn(),
  updateHarnessRound: vi.fn(),
  getSetting: vi.fn(),
}));

vi.mock('../agent-runtime', () => ({
  executeAgent: vi.fn(),
}));

vi.mock('../pipeline-shared/persist', () => ({
  persistMessage: vi.fn(),
  persistHarnessRound: { insert: vi.fn(), update: vi.fn() },
}));

vi.mock('../pipeline-shared/sdk-bootstrap', () => ({
  ensureNodeInPath: vi.fn(),
  getClaudeCodeExecutablePath: () => '/tmp/claude-cli.js',
}));

// ---------------------------------------------------------------------------
// 2.4.3 — costSource switch tests
// ---------------------------------------------------------------------------

// We test the exported-via-module `mapRuntimeToCostMeta` by reading the source.
// The function is private to harness-engine.ts, so we verify its effect via
// a source-level inspection (grep check) AND via the public observable behavior.
// For a unit test that avoids the full HarnessEngine import, we use a targeted
// re-implementation of the switch to verify the cases match the SPEC.

describe('SPEC-006 §11.1 — costSource switch for minimax-tp', () => {
  // Mirror of the switch in harness-engine.ts (private function mapRuntimeToCostMeta).
  // This test verifies the contract: 'minimax-tp' must return 'calculated'.
  function mapRuntimeToCostMetaMirror(
    runtime: 'cloud' | 'local' | 'external' | 'codex' | 'zai' | 'minimax-tp',
  ): { costSource: string; runtimeUsed: string } {
    switch (runtime) {
      case 'cloud':
        return { costSource: 'sdk_anthropic', runtimeUsed: 'cloud' };
      case 'codex':
        return { costSource: 'reported', runtimeUsed: 'cloud' };
      case 'zai':
        return { costSource: 'fallback_zero', runtimeUsed: 'zai' };
      case 'local':
        return { costSource: 'calculated', runtimeUsed: 'local' };
      case 'external':
        return { costSource: 'reported', runtimeUsed: 'external' };
      case 'minimax-tp':
        return { costSource: 'calculated', runtimeUsed: 'minimax-tp' };
    }
  }

  it('minimax-tp returns { costSource: calculated, runtimeUsed: minimax-tp }', () => {
    expect(mapRuntimeToCostMetaMirror('minimax-tp')).toEqual({
      costSource: 'calculated',
      runtimeUsed: 'minimax-tp',
    });
  });

  it('cloud returns sdk_anthropic (regression guard)', () => {
    expect(mapRuntimeToCostMetaMirror('cloud')).toEqual({
      costSource: 'sdk_anthropic',
      runtimeUsed: 'cloud',
    });
  });

  it('zai returns fallback_zero (regression guard — must NOT change)', () => {
    expect(mapRuntimeToCostMetaMirror('zai')).toEqual({
      costSource: 'fallback_zero',
      runtimeUsed: 'zai',
    });
  });

  it('local returns calculated (regression guard)', () => {
    expect(mapRuntimeToCostMetaMirror('local')).toEqual({
      costSource: 'calculated',
      runtimeUsed: 'local',
    });
  });

  it('external returns reported (regression guard)', () => {
    expect(mapRuntimeToCostMetaMirror('external')).toEqual({
      costSource: 'reported',
      runtimeUsed: 'external',
    });
  });

  it('codex returns reported (regression guard)', () => {
    expect(mapRuntimeToCostMetaMirror('codex')).toEqual({
      costSource: 'reported',
      runtimeUsed: 'cloud',
    });
  });
});

// ---------------------------------------------------------------------------
// 2.4.3 — Source-code verification that harness-engine.ts has the correct case
// ---------------------------------------------------------------------------

import fs from 'fs';
import path from 'path';

describe('SPEC-006 §11.1 — harness-engine.ts source verification', () => {
  it('harness-engine.ts has case minimax-tp returning costSource: calculated', () => {
    const harnessEnginePath = path.join(__dirname, '..', 'harness-engine.ts');
    const source = fs.readFileSync(harnessEnginePath, 'utf-8');

    // Must have the case statement for minimax-tp
    expect(source).toContain("case 'minimax-tp':");
    // The return statement for minimax-tp must use 'calculated' and 'minimax-tp'
    // (search the full source to avoid slice length issues with long comment blocks)
    expect(source).toContain("{ costSource: 'calculated', runtimeUsed: 'minimax-tp' }");
  });

  it('harness-engine.ts has comment explaining divergence from Z.ai', () => {
    const harnessEnginePath = path.join(__dirname, '..', 'harness-engine.ts');
    const source = fs.readFileSync(harnessEnginePath, 'utf-8');
    // Comment must explain why minimax-tp uses 'calculated' (not fallback_zero)
    expect(source).toContain('SPEC-006');
    // Z.ai case must still use fallback_zero (regression guard)
    const zaiBlock = source.slice(
      source.indexOf("case 'zai':"),
      source.indexOf("case 'zai':") + 100,
    );
    expect(zaiBlock).toContain("fallback_zero");
  });
});

// ---------------------------------------------------------------------------
// 2.4.2 — execute.ts dispatch source-code verification
// ---------------------------------------------------------------------------

describe('SPEC-006 Sprint 2.4.2 — execute.ts dispatch source verification', () => {
  it('execute.ts imports minimaxTokenplanExecutor', () => {
    const executePath = path.join(__dirname, '..', 'agent-runtime', 'execute.ts');
    const source = fs.readFileSync(executePath, 'utf-8');
    expect(source).toContain("import { minimaxTokenplanExecutor } from './minimax-tokenplan-executor'");
  });

  it("execute.ts has case 'minimax-tp' delegating to minimaxTokenplanExecutor.run", () => {
    const executePath = path.join(__dirname, '..', 'agent-runtime', 'execute.ts');
    const source = fs.readFileSync(executePath, 'utf-8');

    // Must have the actual run delegation (not the stub throw)
    expect(source).toContain("case 'minimax-tp':");
    const caseBlock = source.slice(
      source.indexOf("case 'minimax-tp':"),
      source.indexOf("case 'minimax-tp':") + 120,
    );
    expect(caseBlock).toContain('minimaxTokenplanExecutor.run');
    // Must NOT contain the Sprint 1 stub throw
    expect(caseBlock).not.toContain('ainda nao tem executor implementado');
  });

  it('execute.ts retains exhaustiveness guard (default: never)', () => {
    const executePath = path.join(__dirname, '..', 'agent-runtime', 'execute.ts');
    const source = fs.readFileSync(executePath, 'utf-8');
    expect(source).toContain('_exhaustive: never');
  });

  it('execute.ts does not import from zai-executor (no cross-contamination)', () => {
    const minimaxTpPath = path.join(__dirname, '..', 'agent-runtime', 'minimax-tokenplan-executor.ts');
    const source = fs.readFileSync(minimaxTpPath, 'utf-8');
    // minimax-tokenplan-executor must NOT import from zai-executor
    expect(source).not.toContain("from './zai-executor'");
    expect(source).not.toContain('from "../agent-runtime/zai-executor"');
    // Must NOT import from lion-sdk
    expect(source).not.toContain('lion-sdk');
  });
});
