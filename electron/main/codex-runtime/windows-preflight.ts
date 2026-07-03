/**
 * SPEC-011 §5 / SPEC-009 §10.1 - Windows preflight for the official Codex driver.
 *
 * Re-derives the pre-flight that the FROZEN `codex-executor.ts` runs (its local `runPreFlight`,
 * which is NOT exported) from the EXPORTED pure building blocks of `codex-windows-prep.ts`:
 * `resolveGitRoot`, `detectCodexWindowsIssues`, `countActionableIssues`, `runPrep`,
 * `shouldSilenceWarning`, plus the consent reader `getCodexWindowsPrepConsent` and
 * `CODEX_PREP_VERSION_CURRENT`. It emits the SAME `codex:windows-health-warning` IPC the executor
 * emits, so the official driver has Windows preflight parity.
 *
 * mac/Linux = strict no-op (every prep building block early-returns on non-Windows; this wrapper
 * also short-circuits so no IPC is emitted off-Windows).
 *
 * This module does NOT edit or import the frozen executor's local helpers; it re-derives the same
 * sequence from the public prep API (GROUND-TRUTH §3.2: codex-windows-prep imported READ-ONLY).
 */

import {
  resolveGitRoot,
  detectCodexWindowsIssues,
  countActionableIssues,
  runPrep,
  shouldSilenceWarning,
} from '../codex-windows-prep';
// The consent reader + current prep version live in db.ts (the executor imports them from there
// too, at codex-executor L22-25). db is NOT a frozen path. On mac/Linux runOfficialPreFlight
// short-circuits before reaching these, so no native dep loads in the non-Windows path / tests.
import { getCodexWindowsPrepConsent, CODEX_PREP_VERSION_CURRENT } from '../db';
import { emitIPC } from '../pipeline-shared/ipc-emitter';
import { createLogger } from '../logger';

const logger = createLogger('codex-runtime:windows-preflight');

/**
 * Tracks repos already auto-prepped this process run, so the silent auto-prep does not re-run on
 * every spawn (mirrors the executor's `sessionPreparedRepos` set, scoped to the official driver).
 */
const officialPreparedRepos = new Set<string>();

export interface OfficialPreFlightResult {
  /** 'not-windows' on mac/Linux; otherwise the outcome of the Windows preflight. */
  status: 'not-windows' | 'not-git-repo' | 'silenced' | 'clean' | 'warned';
  repoRoot?: string;
  actionableCount?: number;
}

/**
 * T16: run the official-driver Windows preflight BEFORE spawning `codex app-server`.
 *
 * On Windows:
 *  1. resolve the canonical git root;
 *  2. detect issues + count actionable ones;
 *  3. silent auto-prep when consent exists, is current, action='prepared', and there are still
 *     actionable issues (rede de seguranca caso o usuario tenha trocado de branch);
 *  4. respect the explicit 'skip' opt-out (shouldSilenceWarning);
 *  5. emit `codex:windows-health-warning` parity when actionable issues remain.
 *
 * mac/Linux: no-op (returns 'not-windows', emits nothing).
 */
export function runOfficialPreFlight(
  cwd: string,
  projectId?: string,
  agentId?: string,
): OfficialPreFlightResult {
  if (process.platform !== 'win32') {
    return { status: 'not-windows' };
  }

  const repoRoot = resolveGitRoot(cwd);
  if (!repoRoot) {
    return { status: 'not-git-repo' };
  }

  let issues = detectCodexWindowsIssues(repoRoot);
  let actionableCount = countActionableIssues(issues);

  // ---- silent auto-prep (Fluxo B parity) ----
  const consent = getCodexWindowsPrepConsent(repoRoot);
  let prepSucceededThisRun = false;
  if (
    consent &&
    consent.prepVersion >= CODEX_PREP_VERSION_CURRENT &&
    consent.action === 'prepared' &&
    !officialPreparedRepos.has(repoRoot)
  ) {
    if (actionableCount === 0) {
      officialPreparedRepos.add(repoRoot);
      logger.info(
        { projectId, repoRoot },
        'official codex auto-prep skipped: no actionable issues remain',
      );
    } else {
      const result = runPrep(repoRoot);
      if (result.applied) {
        officialPreparedRepos.add(repoRoot);
        prepSucceededThisRun = true;
        logger.info(
          { projectId, repoRoot, filesAffected: result.filesAffected },
          'official codex auto-prep applied silently',
        );
      } else {
        logger.warn(
          { projectId, repoRoot, reason: result.reason },
          'official codex auto-prep skipped',
        );
        // CRITICAL: never abort the run (Camadas 1+4 compensate).
      }
    }
  }

  // ---- explicit skip opt-out ----
  if (shouldSilenceWarning(repoRoot)) {
    return { status: 'silenced', repoRoot };
  }

  // Re-detect after a successful prep so the warning reflects real post-prep state.
  if (prepSucceededThisRun) {
    issues = detectCodexWindowsIssues(repoRoot);
    actionableCount = countActionableIssues(issues);
  }

  if (actionableCount === 0) {
    return { status: 'clean', repoRoot, actionableCount: 0 };
  }

  emitIPC('codex:windows-health-warning', {
    projectId,
    agentId,
    cwd,
    repoRoot,
    timestamp: Date.now(),
    issues,
  });
  logger.warn(
    { projectId, repoRoot, actionableCount, totalIssues: issues.length },
    'official codex windows pre-flight warning',
  );
  return { status: 'warned', repoRoot, actionableCount };
}

/** Test/diagnostic helper: clear the per-process auto-prep memo. */
export function resetOfficialPreparedRepos(): void {
  officialPreparedRepos.clear();
}
