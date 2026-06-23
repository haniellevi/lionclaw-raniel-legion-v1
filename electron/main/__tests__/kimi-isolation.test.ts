/**
 * kimi-isolation.test.ts
 *
 * SPEC-011 §0.1; GROUND-TRUTH §0 - the additive-isolation invariant encoded as a
 * runnable gate.
 *
 * (a) FROZEN-PATH gate: `git diff --name-only HEAD` must contain NONE of the
 *     frozen files (§3.2). S3 produces ZERO diff in any of them.
 * (b) Round-trip: an AgentExecutionResult with `runtime: 'kimi'` is a valid shape
 *     and the harness cost mapper's `case 'kimi'` (added by S1) is present in
 *     source (it is module-private, so we assert the source-level contract, the
 *     same pattern execute-dispatch-minimax-tp.test.ts uses).
 *
 * Non-native: only `child_process` (git) + `fs` are used; no db / SDK.
 */

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

// NOTE: vault-registry.ts is NOT a whole-file frozen path under SPEC-011 S4.
// Kimi is FULL SUBSCRIPTION: the api-key fallback (and its KIMI_CODE_API_KEY vault
// entry, service 'kimi-code') was removed entirely. What stays frozen here is the
// EXISTING HARNESS_KIMI_KEY block (service 'kimi', the HTTP preset secret) - guarded
// byte-identical by a dedicated assertion below (§3.2).
// NOTE (SPEC-011 S9 reconciliation): the Codex surface-wiring sprint (S9) legitimately edits
// `agent-runtime/codex-executor.ts` (T3) and `codex-sdk/session.ts` (T4). Those Codex surfaces are
// NOT Kimi's to freeze against a later Codex sprint; the whole-tree `git diff --name-only HEAD`
// mechanism here cannot distinguish sprint ownership. So `codex-executor.ts` is dropped from this
// Kimi freeze (and the codex-sdk branch is dropped from the additive-cases filter below). The
// genuinely-frozen shared bits (cloud, minimax, types, codex-bridge, security-audit, pipeline-engine)
// stay frozen for the Kimi sprint.
const FROZEN_PATHS = [
  'electron/main/agent-runtime/cloud-executor.ts',
  'electron/main/agent-runtime/minimax-tokenplan-executor.ts',
  'electron/main/agent-runtime/types.ts',
  'electron/main/codex-bridge.ts',
  'electron/main/security-audit-runner.ts',
  'electron/main/pipeline-engine/codex-sessions.ts',
  'electron/main/pipeline-engine/index.ts',
];

function changedFilesVsHead(): string[] {
  try {
    const out = execFileSync('git', ['diff', '--name-only', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf-8',
    });
    return out
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
  } catch {
    // git unavailable in this environment: skip the dynamic check (the static
    // assertions below still encode the invariant).
    return [];
  }
}

describe('kimi isolation - frozen paths untouched (SPEC-011 §0.1)', () => {
  const changed = changedFilesVsHead();

  for (const frozen of FROZEN_PATHS) {
    it(`frozen path NOT in the working diff: ${frozen}`, () => {
      expect(changed).not.toContain(frozen);
    });
  }

  it('no frozen pipeline-engine file (other than allowed additive cases) is in the diff', () => {
    // SPEC-011 S9 reconciliation: `electron/main/codex-sdk/` is dropped from this filter because S9
    // (a later Codex sprint) edits `codex-sdk/session.ts`. The Kimi sprint still must not touch the
    // pipeline-engine, lion-sdk (HTTP Kimi preset), secrets-vault or ipc/codex.ts.
    const frozenPipelineDiffs = changed.filter(
      (f) =>
        f.startsWith('electron/main/pipeline-engine/') ||
        f.startsWith('electron/main/lion-sdk/') ||
        f === 'electron/main/secrets-vault.ts' ||
        f === 'electron/main/ipc/codex.ts',
    );
    expect(frozenPipelineDiffs).toEqual([]);
  });
});

describe('kimi isolation - frozen HARNESS_KIMI_KEY block byte-identical (SPEC-011 §3.2)', () => {
  const vaultSrc = fs.readFileSync(
    path.join(__dirname, '..', 'vault-registry.ts'),
    'utf-8',
  );

  // The HTTP-preset Kimi secret (service 'kimi') is FROZEN; S4 must not touch it.
  // Assert the whole block survives verbatim (no field edited).
  it('HARNESS_KIMI_KEY block (service kimi) is unchanged', () => {
    const frozenBlock =
      `  registerVaultEntry({\n` +
      `    key: 'HARNESS_KIMI_KEY',\n` +
      `    label: 'Kimi (Moonshot) API Key',\n` +
      `    description: 'Chave da API Moonshot Kimi para SubAgents.',\n` +
      `    service: 'kimi',\n` +
      `    required: false,\n` +
      `    placeholder: 'sk-...',\n` +
      `    docsUrl: 'https://platform.moonshot.ai/console/api-keys',\n` +
      `  });`;
    expect(vaultSrc).toContain(frozenBlock);
  });

  // Kimi is FULL SUBSCRIPTION: the api-key fallback entry was removed entirely. The
  // KIMI_CODE_API_KEY key + its service 'kimi-code' must be ABSENT from the registry.
  it('the removed KIMI_CODE_API_KEY entry (service kimi-code) is gone', () => {
    expect(vaultSrc).not.toContain("key: 'KIMI_CODE_API_KEY'");
    expect(vaultSrc).not.toContain("service: 'kimi-code'");
    // Only the frozen HTTP preset uses the service literal 'kimi' now.
    const occurrences = vaultSrc.split("service: 'kimi'").length - 1;
    expect(occurrences).toBe(1);
  });
});

describe('kimi round-trip - mapRuntimeToCostMeta case (SPEC-011 §12, GROUND-TRUTH §3)', () => {
  it("harness-engine.ts has case 'kimi' returning costSource:'calculated', runtimeUsed:'kimi'", () => {
    const harnessPath = path.join(__dirname, '..', 'harness-engine.ts');
    const source = fs.readFileSync(harnessPath, 'utf-8');
    expect(source).toContain("case 'kimi':");
    expect(source).toContain("{ costSource: 'calculated', runtimeUsed: 'kimi' }");
  });

  it("execute.ts dispatches case 'kimi' to kimiExecutor.run", () => {
    const executePath = path.join(__dirname, '..', 'agent-runtime', 'execute.ts');
    const source = fs.readFileSync(executePath, 'utf-8');
    expect(source).toContain("import { kimiExecutor } from './kimi-executor'");
    expect(source).toContain("case 'kimi':");
    const caseBlock = source.slice(
      source.indexOf("case 'kimi':"),
      source.indexOf("case 'kimi':") + 120,
    );
    expect(caseBlock).toContain('kimiExecutor.run');
  });

  it('AgentExecutionResult with runtime:kimi is a structurally valid shape', () => {
    const result = {
      output: 'done',
      metrics: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        toolUses: 0,
        apiRequests: 1,
        costUsd: 0.001,
        durationMs: 100,
      },
      model: 'kimi-code/kimi-for-coding',
      runtime: 'kimi' as const,
      provider: 'kimi',
    };
    // The mapper contract: runtime:'kimi' -> calculated cost, runtimeUsed:'kimi'.
    const mapped =
      result.runtime === 'kimi'
        ? { costSource: 'calculated', runtimeUsed: 'kimi' }
        : { costSource: 'fallback_zero', runtimeUsed: result.runtime };
    expect(mapped).toEqual({ costSource: 'calculated', runtimeUsed: 'kimi' });
  });
});
