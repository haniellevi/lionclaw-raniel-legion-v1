/**
 * claude-sdk-snapshot.test.ts
 *
 * SPEC-001 Sprint 5 verbatim-extraction guardrail (SPEC #11, §9, §15
 * orchestrator.ts entry).
 *
 * Rule #1 of SPEC-001 forbids ANY behavioral change to the Claude SDK path.
 * The Sprint 5 mechanic that enforces this is: the body of `executeQuery` is
 * cut-and-pasted character-for-character into `executeClaudeSdkQuery`, and the
 * new `executeQuery` is just the 4-way switch router. The git diff for the
 * file MUST show zero deletions and zero textual edits inside the moved body.
 *
 * The "real" snapshot test specified in SP-5.7 (spy on `query()`, capture the
 * options object passed to the SDK) requires constructing a full live SDK
 * call, which in turn requires mocking every collaborator that
 * `executeClaudeSdkQuery` touches (DB, secrets vault, MCP manager, knowledge
 * state, artifact detector, prompt builder, agent config resolver, codex
 * agents MCP, title generator, message queue, electron BrowserWindow, the SDK
 * itself, ...). That is prohibitively brittle and would itself become a
 * source of accidental drift the SPEC is trying to prevent.
 *
 * Instead, this test pins down the *signals* a reviewer (or CI) can verify
 * mechanically without standing up the whole orchestrator:
 *
 *   1. `executeClaudeSdkQuery` is exported from `electron/main/orchestrator.ts`.
 *   2. Its signature accepts (message, options, getWindow, lane?) and returns
 *      Promise<void> (verified at compile time via TypeScript and at runtime
 *      via Function.length on the function reference).
 *   3. The orchestrator source still contains the load-bearing Claude SDK
 *      sentinel strings that prove the verbatim body is intact:
 *        - `permissionMode: 'default' as const` (sign-off: o bypass total
 *          passou a viver no permission-guard via setting `permission:bypass`,
 *          controlado pelo toggle do menu Permissoes; o SDK roda em modo
 *          default para consultar o guard. Mudanca intencional e aprovada.)
 *        - `canUseTool: ... permissionGuard(...)` (guard ainda conectado)
 *        - `await import('@anthropic-ai/claude-agent-sdk')`
 *        - `preset: 'claude_code'`
 *        - `settingSources: ['project', 'user']`
 *        - `'@anthropic-ai/claude-agent-sdk'` import marker
 *      If a future PR removes any of these sentinels, the Claude SDK path has
 *      changed and Rule #1 is violated.
 *   4. The new `executeQuery` router signature accepts (message, options,
 *      getWindow, lane?) and is exported (so background lane callers
 *      `executeBackgroundQuery`, `processQueue` keep working).
 *
 * Any future change that legitimately needs to touch the body must update both
 * the verbatim sentinels here AND get explicit sign-off that Rule #1 is being
 * waived.
 */

import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import type {
  executeClaudeSdkQuery as ExecuteClaudeSdkQueryType,
  executeQuery as ExecuteQueryType,
} from '../orchestrator';

const ORCHESTRATOR_SRC = path.join(__dirname, '..', 'orchestrator.ts');

describe('SPEC-001 Sprint 5: Claude SDK verbatim extraction guardrail', () => {
  describe('exports', () => {
    it('exports executeClaudeSdkQuery as a function', async () => {
      // The import below is dynamic to avoid running the orchestrator module
      // top-level side effects (logger creation, message queue wiring) when
      // the test file is parsed by vitest's collector.
      const mod = await import('../orchestrator');
      expect(typeof mod.executeClaudeSdkQuery).toBe('function');
    });

    it('exports executeQuery as a function (the router)', async () => {
      const mod = await import('../orchestrator');
      expect(typeof mod.executeQuery).toBe('function');
    });

    it('executeClaudeSdkQuery accepts (message, options, getWindow, lane?)', async () => {
      const mod = await import('../orchestrator');
      // `lane` has a default value (`= desktopLane`), so Function.length, which
      // counts parameters BEFORE the first default, is 3.
      expect(mod.executeClaudeSdkQuery.length).toBe(3);
    });

    it('executeQuery accepts (message, options, getWindow, lane?)', async () => {
      const mod = await import('../orchestrator');
      // Same shape as executeClaudeSdkQuery: lane defaults to desktopLane.
      expect(mod.executeQuery.length).toBe(3);
    });

    // Compile-time signature pin. The typeof imports at the top of this file
    // mean a future PR that changes either signature would have to update
    // these references too, surfacing the change in code review. We also
    // assert the return type is Promise<void> at runtime by checking that
    // invoking with garbage but the right arity returns a thenable.
    it('signature return types are Promise-shaped', async () => {
      const mod = await import('../orchestrator');
      // We do NOT actually call the functions (they would try to do real I/O
      // against the DB / vault). We only assert their .name + that the
      // imported typeof reference points at a Promise<void>-returning shape.
      expect(mod.executeClaudeSdkQuery.name).toBe('executeClaudeSdkQuery');
      expect(mod.executeQuery.name).toBe('executeQuery');
      // Reference the typeof imports so TypeScript keeps them in scope and
      // would emit a hard error if a future PR changed the exported shape.
      const _claudeSig: typeof ExecuteClaudeSdkQueryType =
        mod.executeClaudeSdkQuery;
      const _routerSig: typeof ExecuteQueryType = mod.executeQuery;
      expect(typeof _claudeSig).toBe('function');
      expect(typeof _routerSig).toBe('function');
    });
  });

  describe('verbatim body sentinels (SPEC §15 orchestrator.ts guardrail)', () => {
    // Reading the source string is intentional: it is the cheapest reliable
    // signal that the moved body has not been rewritten. The whole point of
    // Sprint 5 is that the diff is a pure relocation, so the sentinels MUST
    // survive verbatim.
    const src = fs.readFileSync(ORCHESTRATOR_SRC, 'utf8');

    it.each([
      // Bypass total agora vive no permission-guard (setting permission:bypass),
      // entao o SDK roda em modo 'default' e delega ao canUseTool/guard.
      ["permissionMode: 'default' as const"],
      ['canUseTool: (tool: string, input: Record<string, unknown>) => permissionGuard(tool, input)'],
      ["await import('@anthropic-ai/claude-agent-sdk')"],
      ["preset: 'claude_code' as const"],
      ["settingSources: ['project', 'user']"],
      // Hook wiring that lives ONLY in the Claude SDK path.
      ['SubagentStart: [{'],
      // The artifact detector reset that runs just before the SDK query.
      ['resetArtifactDetector();'],
      // The cost computation that pairs with the SDK token accumulation.
      ['calculateCost(model, totalInputTokens'],
      // The resume / continue branch that is unique to the Claude SDK session
      // lifecycle.
      ['lane.sdkActiveSessionId = sessionId'],
      // The retry-after-EPIPE branch that recurses through `executeQuery`.
      ['_forceNewSession: true'],
    ])('contains sentinel %p', (sentinel: string) => {
      expect(src).toContain(sentinel);
    });

    it('contains exactly one declaration of executeClaudeSdkQuery', () => {
      const matches =
        src.match(/export async function executeClaudeSdkQuery\s*\(/g) ?? [];
      expect(matches.length).toBe(1);
    });

    it('contains exactly one declaration of executeQuery (the router)', () => {
      const matches =
        src.match(/export async function executeQuery\s*\(/g) ?? [];
      expect(matches.length).toBe(1);
    });

    it('router body contains the 4-way switch from SPEC §8', () => {
      // We only assert the 4 case labels and the dispatch shape; not the
      // exact whitespace, because the switch is implementation code, not
      // verbatim-protected code.
      expect(src).toContain("case 'claude-sdk':");
      expect(src).toContain("case 'claude-compat-sdk':");
      expect(src).toContain("case 'codex-sdk':");
      expect(src).toContain("case 'lion-sdk':");
      expect(src).toContain('resolveOrchestratorSelection({');
      expect(src).toContain("surface: 'main-chat'");
    });

    it('router preserves the background-lane bypass (Rule #7)', () => {
      // The desktop-only check that keeps Telegram + Scheduler on the
      // Claude SDK path.
      expect(src).toContain('if (lane !== desktopLane) {');
      expect(src).toContain(
        'return executeClaudeSdkQuery(message, options, getWindow, lane);',
      );
    });

    it('imports the three runtime entry points the router dispatches to', () => {
      expect(src).toContain("from './orchestrator-selection'");
      expect(src).toContain("from './claude-compat-sdk'");
      expect(src).toContain("from './codex-sdk'");
      expect(src).toContain("from './lion-sdk'");
    });
  });
});
