/**
 * SPEC-011 S8 - isolation gate (T17).
 *
 * The byte-identical / frozen-path gate. For each SPRINT-S8 §3.2 frozen path, assert
 * `git diff --exit-code -- <path>` is EMPTY after S8 (the path is byte-identical to HEAD). Also
 * assert that no agent-runtime/orchestrator PUBLIC runtime union literal was mutated by S8: the
 * public Codex runtime stays 'codex'; official-vs-legacy is internal metadata (codexImplementation),
 * never a new public runtime literal (GROUND-TRUTH §0; SPEC-011 §0.1/§13).
 *
 * This test shells `git` (read-only) - it does NOT load any native dep.
 */

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const REPO_ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf8',
}).trim();

// NOTE (SPEC-011 S9 reconciliation): S9 is the Codex surface-wiring sprint and legitimately edits
// `agent-runtime/codex-executor.ts` (T3 flag branch) and `codex-sdk/session.ts` (T4 chat surface).
// Those are NOT frozen for S9 (SPRINT-S9 §3.4 explicitly excludes them from the FROZEN list). So
// `codex-executor.ts` is dropped here, and the codex-sdk freeze is narrowed to `codex-sdk/index.ts`
// (which S9 keeps byte-identical), not the whole directory. The S8 invariants this test protects
// (pipeline-engine, bridge, cloud, harness, windows-prep, codex-sdk/index.ts) remain frozen.
const FROZEN_PATHS = [
  'electron/main/pipeline-engine/index.ts',
  'electron/main/pipeline-engine/codex-sessions.ts',
  'electron/main/codex-bridge.ts',
  'electron/main/agent-runtime/cloud-executor.ts',
  'electron/main/harness-engine.ts',
  'electron/main/codex-windows-prep.ts',
];

function gitDiffEmpty(relPath: string): { empty: boolean; diff: string } {
  try {
    // --exit-code: exit 1 if there is a diff. We capture output either way.
    const out = execFileSync('git', ['diff', '--', relPath], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    return { empty: out.trim().length === 0, diff: out };
  } catch (err) {
    const e = err as { stdout?: string };
    return { empty: false, diff: e.stdout ?? String(err) };
  }
}

describe('S8 isolation: frozen paths byte-identical (T17)', () => {
  for (const p of FROZEN_PATHS) {
    it(`git diff is empty for frozen path ${p}`, () => {
      const { empty, diff } = gitDiffEmpty(p);
      expect(empty, `frozen path changed:\n${diff.slice(0, 4000)}`).toBe(true);
    });
  }

  it('codex-sdk/index.ts is byte-identical (S9 edits only session.ts, not index.ts)', () => {
    const { empty, diff } = gitDiffEmpty('electron/main/codex-sdk/index.ts');
    expect(empty, `codex-sdk/index.ts changed:\n${diff.slice(0, 4000)}`).toBe(true);
  });
});

describe('S8 isolation: no public runtime-union mutation (T17)', () => {
  it("does NOT add a 'codex-official' literal to the canonical public runtime union", () => {
    // The canonical public AgentConfig['runtime'] union lives in src/types/index.ts (GROUND-TRUTH
    // §3). S8 keeps the PUBLIC Codex runtime as 'codex'; official-vs-legacy is internal metadata
    // (codexImplementation), NOT a new public AGENT runtime literal. ('kimi' is a separate Kimi
    // sprint, not S8.)
    //
    // SPEC-011 S9 reconciliation: S9 §3.3 ADDS 'codex-official' to the OrchestratorProvider union
    // (a purely additive provider LABEL for the codex-official health probe; it is never selected as
    // a runtime). So a bare `not.toContain("'codex-official'")` over the whole file is now stale.
    // The invariant S8 actually owns is that the canonical AgentConfig['runtime'] union did NOT gain
    // it; assert that precisely (mirror codex-surface-wiring.test.ts L411).
    const typesPath = path.join(REPO_ROOT, 'src/types/index.ts');
    const src = fs.readFileSync(typesPath, 'utf8');
    expect(src).not.toMatch(/runtime:\s*'cloud'[^\n]*'codex-official'/);
    // The official driver keeps the public 'codex' runtime; it must still be present.
    expect(src).toMatch(/runtime:\s*'cloud'[^\n]*'codex'/);
    // S8 owns NO public runtime literal: the codex-runtime types use 'official-app-server' as an
    // INTERNAL CodexImplementation, never as an AgentConfig runtime.
    const driverTypes = fs.readFileSync(
      path.join(REPO_ROOT, 'electron/main/codex-runtime/types.ts'),
      'utf8',
    );
    expect(driverTypes).toContain("'official-app-server'");
  });

  it('the S7-owned codex-runtime package is the ONLY S8 surface (factory resolves official)', () => {
    const factoryPath = path.join(REPO_ROOT, 'electron/main/codex-runtime/factory.ts');
    const factory = fs.readFileSync(factoryPath, 'utf8');
    // S8's only permitted edit: the additive official-app-server arm inside the S7 factory.
    expect(factory).toContain("official-app-server");
    expect(factory).toContain('OfficialAppServerDriver');
    // The legacy-bridge arm and default flag-off behavior are unchanged.
    expect(factory).toContain("if (settings.codexOfficialEnabled !== true) return 'legacy-bridge'");
  });
});
