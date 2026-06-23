/**
 * kimi-frozen-paths.test.ts
 *
 * S6 FROZEN gate (SPRINT-S6 §3.2, §6 test 3 / acceptance 6; GROUND-TRUTH §0 both
 * invariants; SPEC-011 §0.1 byte-identical gate).
 *
 * S6 is ADDITIVE: the ONLY existing in-scope edit is kimi-executor.ts (itself a
 * NEW file from S1/S3, not a frozen path); everything else S6 adds is a new file.
 * This test shells `git diff --stat HEAD -- <frozen list>` and asserts the output
 * is EMPTY for every frozen path - if any frozen file moved, this fails loudly.
 *
 * It diffs against HEAD (the sprint base the workflow commits onto): S6's
 * uncommitted working-tree changes must not touch any frozen path. Runs under
 * plain Node (no native ABI): it only shells git.
 */

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import path from 'path';

const REPO_ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf8',
}).trim();

/**
 * The FROZEN list (SPRINT-S6 §3.2). Each MUST be byte-identical after S6.
 * Directories cover all files beneath them.
 */
// NOTE (SPEC-011 S9 reconciliation): the Codex surface-wiring sprint (S9) legitimately edits
// `agent-runtime/codex-executor.ts` (T3), `codex-sdk/session.ts` (T4) and `codex-agents-mcp.ts`
// (T6). Those are CODEX surfaces, NOT Kimi's concern to freeze - the Kimi sprint (S6) must freeze
// the Kimi-relevant paths (HTTP preset lion-sdk + HARNESS_KIMI_KEY, harness loop) and the
// genuinely-shared frozen bits (codex-bridge.ts, pipeline-engine, dispatch switch), but NOT the
// Codex surfaces a LATER Codex sprint is contractually expected to touch. The whole-tree
// `git diff HEAD` mechanism here cannot distinguish sprint ownership, so the S9-owned Codex
// surfaces are dropped from this Kimi freeze; the codex-sdk freeze is narrowed to `index.ts`
// (S9 keeps it byte-identical) since S9 edits `codex-sdk/session.ts`.
const FROZEN_PATHS: string[] = [
  // Resolver: READ-ONLY (the honesty reconciliation lives downstream in the gate).
  'electron/main/agent-config-resolver.ts',
  // Dispatch switch + watchdog wrapping.
  'electron/main/agent-runtime/execute.ts',
  // Legacy Codex bridge (GROUND-TRUTH §0 invariant 2) - frozen for everyone.
  'electron/main/codex-bridge.ts',
  // Chat Codex entry point: S9 edits session.ts, NOT index.ts; freeze index.ts only.
  'electron/main/codex-sdk/index.ts',
  // Cloud / Claude SDK path (SPEC-011 §0.1).
  'electron/main/agent-runtime/cloud-executor.ts',
  // HTTP Kimi preset (SPEC-011 §0.1, §6 dec.7).
  'electron/main/lion-sdk',
  // Harness loop (GROUND-TRUTH §0 invariant 2).
  'electron/main/harness-engine.ts',
  // MCP manager: kimi-sdk visibility landed in S2, NOT S6; S6 only reads.
  'electron/main/mcp-manager.ts',
  // Pipeline engine + codex sessions.
  'electron/main/pipeline-engine',
  // MCP servers reused via existing surface, no server code change.
  'mcp-servers/lionclaw-agents',
  'mcp-servers/lionclaw-user-question',
  'mcp-servers/skills',
];

/** Run `git diff --stat HEAD -- <p>` and return the trimmed stdout. */
function frozenDiff(p: string): string {
  return execFileSync('git', ['diff', '--stat', 'HEAD', '--', p], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
}

describe('S6 FROZEN paths (SPRINT-S6 §3.2, GROUND-TRUTH §0)', () => {
  for (const frozen of FROZEN_PATHS) {
    it(`is byte-identical: ${frozen}`, () => {
      // The path must exist (catch typos / moved files).
      const abs = path.join(REPO_ROOT, frozen);
      const exists = (() => {
        try {
          execFileSync('git', ['ls-files', '--error-unmatch', frozen], {
            cwd: REPO_ROOT,
            stdio: ['ignore', 'ignore', 'ignore'],
          });
          return true;
        } catch {
          // directory: ls-files of the dir returns entries
          try {
            const tracked = execFileSync('git', ['ls-files', frozen], {
              cwd: REPO_ROOT,
              encoding: 'utf8',
            }).trim();
            return tracked.length > 0;
          } catch {
            return false;
          }
        }
      })();
      expect(exists, `frozen path not tracked by git: ${abs}`).toBe(true);

      const diff = frozenDiff(frozen);
      expect(diff, `FROZEN path changed (S6 must be additive): ${frozen}\n${diff}`).toBe('');
    });
  }

  it('the whole frozen set together shows an empty diff vs HEAD', () => {
    const diff = execFileSync('git', ['diff', '--stat', 'HEAD', '--', ...FROZEN_PATHS], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
    expect(diff, `One or more frozen paths changed:\n${diff}`).toBe('');
  });
});
