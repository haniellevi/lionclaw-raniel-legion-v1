/**
 * kimi-session-config.ts
 *
 * The scoped Kimi config generator: per `createSession`, it materializes the
 * resolved profile's Lion tools as Kimi `externalTools` and reconciles the
 * resolved system prompt so it NEVER announces a tool the live session does not
 * have. This is the structural per-session MCP / subagent / user-question gate
 * (SPEC-011 §9, N6): a tool literally does not exist in the Kimi session unless
 * its profile granted it; the gate is never enforced by prompt text.
 *
 * Profile table (SPEC-011 §9, exact mirror):
 *
 *   | Profile         | Lion tools materialized as externalTools            |
 *   |-----------------|-----------------------------------------------------|
 *   | chat            | EVERYTHING: subagent-trigger + user-question +      |
 *   |                 | the core MCP catalog the chat surface exposes       |
 *   | pipeline        | NONE (empty / lean)                                 |
 *   | agent-scoped    | ONLY the agent's own resolved allowlist             |
 *   | one-shot        | NONE (empty)                                        |
 *
 * Profile resolution (T2 - decided by the kimi-executor from request fields the
 * pipeline ALREADY injects, GROUND-TRUTH §0 invariant 2, no pipeline-engine
 * change):
 *
 *   chat surface                                            => 'chat'
 *   req.onCodexSessionCreated / req.codexSession present
 *     OR req.projectId set (pipeline-injection signals)     => 'pipeline'
 *   agent with a non-empty own allowlist, run standalone    => 'agent-scoped'
 *   otherwise                                               => 'one-shot'
 *
 * `buildKimiSessionTools` is PURE / STATELESS per call (T9): it returns a fresh
 * `externalTools` array bound to THAT call's cwd / abortController / projectId,
 * with no module-level mutable state shared between concurrent sessions. This is
 * what makes the per-session isolation hold.
 *
 * Honesty reconciliation (SPEC-011 §9 last bullet) covers EVERY tool the resolver
 * can announce, not only the skills block: after materializing, the resolved
 * prompt is swept for any `mcp__server__tool` token (including ones in
 * user-authored RULES.md / seed prompts) and any token absent from the live
 * session is stripped, so the prompt never announces a tool the session lacks.
 *
 * NEW isolated module (SPEC-011 §0.1, §4.2 "convenience layer, never leaks to
 * pipeline-engine"). Touches no frozen path. Reads the MCP catalog and triggers
 * subagents via lazy imports (no static execute.ts / Electron / native ABI at
 * module load).
 */

import { createLogger } from '../logger';
import type { AgentQueryConfig } from '../agent-config-resolver';
import { appendRepoGraphSection } from '../prompt-builder-repo-graph';
import {
  buildSubagentTriggerTool,
  buildUserQuestionTool,
  buildCoreMcpCatalogTools,
  buildAllowlistTool,
  KIMI_SUBAGENT_TOOL_NAME,
  type KimiExternalTool,
} from './kimi-external-tools';

const logger = createLogger('kimi-session-config');

/**
 * The four scopes that decide which Lion tools a Kimi session receives
 * (SPEC-011 §9). The union drives an exhaustive switch with a `never`-guard
 * default (GROUND-TRUTH §0): adding a profile is a compile error until handled.
 */
export type KimiToolProfile = 'chat' | 'pipeline' | 'agent-scoped' | 'one-shot';

export interface BuildKimiSessionToolsArgs {
  profile: KimiToolProfile;
  config: AgentQueryConfig;
  cwd: string;
  abortController: AbortController;
  projectId?: string;
}

export interface KimiSessionTools {
  externalTools: KimiExternalTool[];
  systemPrompt: string;
}

/**
 * The `## Skills Disponiveis (via MCP)` header injected by agent-config-resolver
 * (agent-config-resolver.ts:226, READ-ONLY). The honesty reconciliation anchors
 * on this HEADER (not a fixed line range, which drifts) so a future
 * resolver-injected block that announces unmaterialized tools cannot silently
 * leak (SPEC-011 §9 last bullet).
 */
const SKILLS_BLOCK_HEADER = '## Skills Disponiveis (via MCP)';

/** The `mcp__skills__*` tools the skills block announces. */
const SKILLS_BLOCK_TOOLS = [
  'mcp__skills__list_skills',
  'mcp__skills__load_skill',
  'mcp__skills__get_skill_metadata',
];

/**
 * Matches any free-standing `mcp__<server>__<tool>` token in the prompt. This is
 * the SAME pattern the per-session isolation done-criterion uses
 * (kimi-session-isolation.test.ts `assertNoUnannouncedTool`), so the strip pass
 * and the invariant check agree on what counts as an announced tool.
 */
const MCP_TOOL_TOKEN = /mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+/g;

/**
 * T1 + T6 + T7: build the per-session Kimi tools and the honesty-reconciled
 * system prompt for the given profile.
 *
 * Returns a FRESH externalTools array on every call (T9 concurrency safety): no
 * two calls share an array reference, and each tool's handler is bound to THIS
 * call's cwd / abortController / projectId.
 */
/**
 * Kimi-ONLY runtime steering appended to the kimi system prompt. LEAK-SAFE by location: it lives in
 * this kimi-specific builder, NOT in the shared buildSystemPrompt or CLAUDE.md, so Claude / Codex
 * orchestrators never receive it. kimi-code's native AgentSwarm tool hangs under our ACP client and
 * is denied at the driver permission gate; we tell the model upfront (so it does not waste a turn
 * trying it) and point it at the LionClaw sub-agent tool when that tool is materialized.
 */
function appendKimiSwarmSteering(prompt: string, hasSubagentTool: boolean): string {
  const parts = [
    'Runtime: a ferramenta nativa de paralelismo do Kimi (AgentSwarm) NAO esta disponivel aqui e sera recusada; nao tente usa-la.',
  ];
  if (hasSubagentTool) {
    parts.push(
      'Para delegar trabalho a sub-agentes, use a ferramenta lion_run_subagent (os sub-agentes do LionClaw).',
    );
  }
  return `${prompt}\n\n${parts.join(' ')}`.trimEnd();
}

export async function buildKimiSessionTools(
  args: BuildKimiSessionToolsArgs,
): Promise<KimiSessionTools> {
  const { profile, config, cwd, abortController, projectId } = args;

  let externalTools: KimiExternalTool[];

  switch (profile) {
    case 'chat': {
      // Everything: subagent-trigger + user-question + the core MCP catalog the
      // chat surface exposes (SPEC-011 §9 chat row).
      const [subagent, userQuestion, catalog] = await Promise.all([
        buildSubagentTriggerTool({ cwd, abortController, projectId }),
        buildUserQuestionTool(),
        buildCoreMcpCatalogTools(config),
      ]);
      externalTools = [subagent, userQuestion, ...catalog];
      break;
    }
    case 'pipeline': {
      // Lean: nothing materialized (SPEC-011 §9 "Vazio (lean)").
      externalTools = [];
      break;
    }
    case 'one-shot': {
      // Empty (SPEC-011 §9 "Vazio").
      externalTools = [];
      break;
    }
    case 'agent-scoped': {
      // ONLY the agent's own resolved allowlist (SPEC-011 §9 "Somente a allowlist
      // daquele agente"), and within it ONLY the Lion surface: `mcp__server__tool`
      // entries. Pure builtin tool names (Read/Edit/Bash/Glob/Grep/...) are owned
      // by the Kimi CLI's own native tools (SPEC-011 §6.6) - materializing a no-op
      // externalTool with the same name would SHADOW the native tool and return an
      // empty result if the model routed a call to it, so they are skipped here.
      const mcpAllowlist = config.allowedTools.filter((toolName) => toolName.startsWith('mcp__'));
      externalTools = await Promise.all(
        mcpAllowlist.map((toolName) => buildAllowlistTool(toolName)),
      );
      break;
    }
    default: {
      // Exhaustiveness guard (GROUND-TRUTH §0): a new KimiToolProfile is a
      // compile error here until handled.
      const _exhaustive: never = profile;
      throw new Error(`unhandled KimiToolProfile: ${String(_exhaustive)}`);
    }
  }

  // --- Honesty reconciliation (T7, all profiles, ALL announced tools) ---
  // Materialized tool names = exactly what the session actually has.
  const materializedNames = new Set(externalTools.map((t) => t.name));
  const strippedPrompt = stripUnmaterializedToolInstructions(config.systemPrompt, materializedNames);
  // Repo-graph (CodeGraph) steering: when the live session actually carries the
  // repo_graph_* tools (the chat catalog materializes them because repo-graph is
  // visibleTo 'all'; an agent allowlist may also include them) AND the turn has an
  // active repo with a ready/stale graph, announce them so the orchestrator
  // prefers the graph over raw Glob/Grep/Read. The tools already reach the
  // in-process handler (catalog -> repo-graph subprocess -> local-IPC -> turn-context);
  // this closes the prompt gap kimi-sdk had vs the claude/compat/codex/lion chat
  // lanes (the only 4 call-sites of appendRepoGraphSection). appendRepoGraphSection
  // returns the prompt UNCHANGED when there is no active repo this turn (AC-1).
  const hasRepoGraphTools = [...materializedNames].some((n) => n.startsWith('mcp__repo-graph__'));
  let steeredPrompt = strippedPrompt;
  if (hasRepoGraphTools) {
    const withRepoGraph = appendRepoGraphSection(strippedPrompt, 'mcp');
    if (withRepoGraph !== strippedPrompt) {
      // Kimi materializes these tools WITH the mcp__repo-graph__ prefix; the shared
      // section lists the bare names, so name the exact tokens for this runtime.
      steeredPrompt = `${withRepoGraph}\n\nNeste runtime as tools do repo-graph aparecem com o prefixo mcp__repo-graph__ (ex: mcp__repo-graph__repo_graph_search, mcp__repo-graph__repo_graph_minimal_context); chame-as por esse nome exato.`;
    }
  }
  // Kimi-only runtime steering, appended HERE (the kimi-specific tool builder) so it NEVER leaks
  // into the shared buildSystemPrompt / CLAUDE.md that Claude and Codex orchestrators inherit.
  const systemPrompt = appendKimiSwarmSteering(steeredPrompt, materializedNames.has(KIMI_SUBAGENT_TOOL_NAME));

  logger.debug(
    { profile, toolCount: externalTools.length, materialized: [...materializedNames] },
    'kimi session tools built',
  );

  return { externalTools, systemPrompt };
}

/**
 * T7: pure function. Remove any announcing block from the system prompt whose
 * tools are NOT in `materializedNames`. Never emit a prompt that names a tool
 * absent from the live session (SPEC-011 §9 last bullet, N6).
 *
 * Two passes, BOTH scoped to EVERY tool the resolver can announce - not only the
 * skills block (SPEC-011 §9 last bullet: the reconciliation covers any
 * `mcp__server__tool` mention the resolved prompt carries, including ones in
 * user-authored RULES.md / seed prompts, so a non-skills injection cannot
 * silently leak):
 *
 *   1. KNOWN anchored block: the `## Skills Disponiveis (via MCP)` block. If ANY
 *      of the `mcp__skills__*` tools it announces is NOT materialized, the whole
 *      block is removed (it announces three tools that come as a set). If all
 *      three ARE materialized, the block stays (the chat / agent-scoped
 *      materialize path).
 *
 *   2. GENERIC sweep: after the known block is reconciled, scan the remaining
 *      prompt for any free-standing `mcp__<server>__<tool>` token. For each token
 *      NOT in `materializedNames`, strip its enclosing `## ` block when it sits
 *      under a markdown header, otherwise strip just the announcing line. This is
 *      what makes the implementation actually satisfy the `assertNoUnannouncedTool`
 *      done-criterion for ANY mcp token, not just the skills set, so a future
 *      resolver-injected block or a stray user-RULES.md mention cannot ship a
 *      prompt that names a tool the live session does not have.
 */
export function stripUnmaterializedToolInstructions(
  systemPrompt: string,
  materializedNames: Set<string>,
): string {
  if (!systemPrompt || systemPrompt.length === 0) return systemPrompt;

  let result = systemPrompt;

  // --- Pass 1: KNOWN anchored skills block ---
  const headerIdx = result.indexOf(SKILLS_BLOCK_HEADER);
  if (headerIdx !== -1) {
    const allSkillsMaterialized = SKILLS_BLOCK_TOOLS.every((t) => materializedNames.has(t));
    if (!allSkillsMaterialized) {
      // Pass the announced skills tokens so the removed region is bounded to the
      // announcing block ONLY (Finding 1): the resolver appends header-less
      // trailing content (e.g. the DECIDIDO conversational-gate invite, see
      // agent-config-resolver.ts:240-241) directly after the skills block with no
      // following `## ` header. The naive "until next `## ` / EOS" boundary would
      // swallow that legitimate trailing paragraph; bounding to the announced
      // block preserves it (SPEC-011 §9: strip only the announcing instruction).
      result = removeBlockFromHeader(result, SKILLS_BLOCK_HEADER, SKILLS_BLOCK_TOOLS);
    }
  }

  // --- Pass 2: GENERIC sweep over any remaining mcp__server__tool token ---
  // Iterate to a fixed point: stripping a block can change which tokens remain,
  // and a single block may announce several unmaterialized tools at once. Each
  // round finds the FIRST surviving token that is NOT materialized, strips its
  // enclosing block/line, and rescans (positions shifted). Bounded by the token
  // count, so it always terminates.
  for (;;) {
    const offending = findFirstUnmaterializedToken(result, materializedNames);
    if (offending === null) break;
    result = removeEnclosingBlockOrLine(result, offending.index, offending.token);
  }

  return result;
}

/**
 * Return the first `mcp__server__tool` token in `text` that is NOT in
 * `materializedNames` (its string index and the matched token), or null if every
 * such token is materialized. The token is threaded to `removeEnclosingBlockOrLine`
 * so its block boundary is bounded to the announcing content (preserving a
 * header-less trailing paragraph that does not reference the token).
 */
function findFirstUnmaterializedToken(
  text: string,
  materializedNames: Set<string>,
): { index: number; token: string } | null {
  MCP_TOOL_TOKEN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MCP_TOOL_TOKEN.exec(text)) !== null) {
    if (!materializedNames.has(m[0])) return { index: m.index, token: m[0] };
  }
  return null;
}

/**
 * Strip the announcing region that contains the token at `tokenIndex`. If the
 * token sits under a markdown `## ` header, remove the announcing block bounded to
 * the announced content (so a header-less trailing paragraph that does not
 * reference `offendingToken` is preserved). Otherwise remove just the enclosing
 * line. Pure / no side effects.
 */
function removeEnclosingBlockOrLine(text: string, tokenIndex: number, offendingToken: string): string {
  // Find the start of the line the token is on.
  const lineStart = text.lastIndexOf('\n', tokenIndex) + 1; // 0 if not found
  const lineEol = text.indexOf('\n', tokenIndex);
  const ownLine = lineEol === -1 ? text.slice(lineStart) : text.slice(lineStart, lineEol);
  // Case A: the token is ON a `## ` header line itself -> remove that block.
  if (ownLine.startsWith('## ')) {
    return removeBlockFromHeader(text, ownLine, [offendingToken]);
  }
  // Case B: walk backwards over preceding lines to find the nearest `## ` header
  // that governs this token (stop at a blank line or another header).
  const precedingHeaderStart = findGoverningHeaderStart(text, lineStart);
  if (precedingHeaderStart !== -1) {
    const headerEol = text.indexOf('\n', precedingHeaderStart);
    const headerText =
      headerEol === -1 ? text.slice(precedingHeaderStart) : text.slice(precedingHeaderStart, headerEol);
    return removeBlockFromHeader(text, headerText, [offendingToken]);
  }
  // No governing header: strip just the line.
  const before = text.slice(0, lineStart);
  const after = lineEol === -1 ? '' : text.slice(lineEol + 1);
  const trimmedBefore = before.replace(/\s+$/, '');
  const trimmedAfter = after.replace(/^\s+/, '');
  if (trimmedBefore.length === 0) return trimmedAfter;
  if (trimmedAfter.length === 0) return trimmedBefore;
  return `${trimmedBefore}\n\n${trimmedAfter}`;
}

/**
 * From the line starting at `lineStart`, scan backwards to find the nearest
 * `## ` header that governs the line. Returns the header's start index, or -1 if
 * the line is not under a `## ` header (i.e. there is a blank line or no header
 * between the line and the document start / previous header).
 */
function findGoverningHeaderStart(text: string, lineStart: number): number {
  let pos = lineStart;
  while (pos > 0) {
    // pos is the start of a line; look at the previous line.
    const prevLineEnd = pos - 1; // the '\n' before this line
    const prevLineStart = text.lastIndexOf('\n', prevLineEnd - 1) + 1;
    const prevLine = text.slice(prevLineStart, prevLineEnd);
    if (prevLine.startsWith('## ')) return prevLineStart;
    if (prevLine.trim().length === 0) return -1; // blank line breaks the block
    pos = prevLineStart;
  }
  // Reached document start: check whether the line itself is the header's line.
  const firstLineEnd = text.indexOf('\n', lineStart);
  const firstLine = firstLineEnd === -1 ? text.slice(lineStart) : text.slice(lineStart, firstLineEnd);
  return firstLine.startsWith('## ') ? lineStart : -1;
}

/**
 * Remove a markdown block that starts at `header`. The hard upper bound is the
 * next top-level `## ` header or end of string. When `blockTokens` is provided
 * (the tools that block ANNOUNCES), the removed region is bounded to the
 * announcing content ONLY (Finding 1): the block consists of the header paragraph
 * plus the contiguous run of paragraphs (split on blank-line `\n\n` gaps) that
 * belong to the announcement - a paragraph belongs if it contains an announced
 * token, OR it is the single paragraph of trailing prose immediately following a
 * token-bearing paragraph (the resolver's "Skills vinculadas ... use load_skill"
 * tail). Removal STOPS before the first paragraph that does NOT belong, so a
 * header-less trailing paragraph the resolver appended after the block (e.g. the
 * DECIDIDO conversational-gate invite, agent-config-resolver.ts:240-241) is
 * preserved (SPEC-011 §9: strip only the announcing instruction, not adjacent
 * legitimate content). Without `blockTokens` the legacy "until next `## ` / EOS"
 * boundary is kept. Trims dangling whitespace so the seam stays clean. Pure / no
 * side effects.
 */
function removeBlockFromHeader(text: string, header: string, blockTokens?: readonly string[]): string {
  const start = text.indexOf(header);
  if (start === -1) return text;

  // Find the next `## ` header AFTER this one (start of the next block).
  const afterHeader = start + header.length;
  const nextHeaderRel = text.slice(afterHeader).search(/\n## /);
  const hardEnd = nextHeaderRel === -1 ? text.length : afterHeader + nextHeaderRel + 1; // +1 keeps the leading \n with the next block

  let end = hardEnd;
  if (blockTokens && blockTokens.length > 0) {
    const boundedEnd = boundRemovalToAnnouncingBlock(text, start, hardEnd, blockTokens);
    if (boundedEnd !== -1) end = boundedEnd;
  }

  const before = text.slice(0, start);
  const after = text.slice(end);
  // Collapse the seam: drop trailing whitespace/newlines left dangling before
  // the removed block, then rejoin with a single separating newline if both
  // sides have content.
  const trimmedBefore = before.replace(/\s+$/, '');
  const trimmedAfter = after.replace(/^\s+/, '');
  if (trimmedBefore.length === 0) return trimmedAfter;
  if (trimmedAfter.length === 0) return trimmedBefore;
  return `${trimmedBefore}\n\n${trimmedAfter}`;
}

/**
 * Compute the end index (exclusive) of the announcing block inside `[start,
 * hardEnd)`: the header paragraph plus the contiguous run of paragraphs that
 * belong to the announcement (contain an announced token, or are the single
 * paragraph of trailing prose immediately after a token-bearing paragraph). Stops
 * before the first non-belonging paragraph so a legitimate header-less trailing
 * paragraph survives. Returns -1 if no paragraph in the region carries an
 * announced token (caller then keeps the legacy `hardEnd` boundary). Pure.
 */
function boundRemovalToAnnouncingBlock(
  text: string,
  start: number,
  hardEnd: number,
  blockTokens: readonly string[],
): number {
  const paras = paragraphRanges(text, start, hardEnd);
  const hasToken = (s: number, e: number): boolean => {
    const slice = text.slice(s, e);
    return blockTokens.some((tok) => slice.includes(tok));
  };
  let lastEnd = -1;
  let prevHadToken = false;
  for (const [s, e] of paras) {
    const tok = hasToken(s, e);
    if (tok || prevHadToken) {
      lastEnd = e;
      prevHadToken = tok;
    } else {
      break;
    }
  }
  return lastEnd;
}

/**
 * Split `[from, hardEnd)` of `text` into paragraph ranges, where paragraphs are
 * separated by blank-line (`\n\n`) gaps. Leading blank lines are skipped. Each
 * returned range is `[startInclusive, endExclusive)` covering the paragraph's
 * text without its trailing blank-line gap. Pure.
 */
function paragraphRanges(text: string, from: number, hardEnd: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let i = from;
  while (i < hardEnd) {
    // Skip blank lines between paragraphs.
    while (i < hardEnd && text[i] === '\n') i++;
    if (i >= hardEnd) break;
    const startP = i;
    const gap = text.indexOf('\n\n', i);
    if (gap === -1 || gap >= hardEnd) {
      ranges.push([startP, hardEnd]);
      break;
    }
    ranges.push([startP, gap]);
    i = gap + 2;
  }
  return ranges;
}
