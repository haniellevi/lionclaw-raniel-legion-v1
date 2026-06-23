/**
 * Conversation message router (SPEC v3 §4.6, Sprint 4).
 *
 * Before this module, `sendMessage` (index.ts) routed a manual user message to
 * the right per-phase handler via a 4-branch `if (pipelineType)` cadence whose
 * leaves were `switch (phase)` blocks (architecture-review / security /
 * dev+feature), plus a delegation into `handleDevV2Message`, whose body was its
 * own `if (phase === ...)` chain with per-phase briefing / design-lock-prefix
 * message transforms.
 *
 * Now a single declarative table `(pipelineType, phase) -> descriptor` drives
 * the dispatch. Adding a conversation phase for existing pipeline behavior is a
 * table entry, not another `case`.
 *
 * INVARIANTS PRESERVED
 *  - INV-16 / RK-6 (spies): every descriptor invokes its handler through the
 *    live engine instance (`ctx.engine.handleX(...)`), i.e. LATE-BOUND `this`.
 *    Tests replace `engine.handleDevV2Phase12SpecReview` AFTER construction
 *    (dev-v2-phase12-gate.test.ts:437) and the router must observe the spy. The
 *    handlers stay methods of PipelineEngine; the router never captures a bound
 *    reference nor swaps a handler for a free function.
 *  - INV-19 (persist-original / route-enriched): the router operates on the
 *    media-enriched `finalMessage`; persisting the raw `message` and the
 *    auto-phase rejection text stay in `sendMessage` (the router is invoked only
 *    after those have run).
 *  - INV-8 (three conversation-over-auto overrides): the routing table includes
 *    the override phases (dev-9, feature-9, dev-v2-12) so a manual message on
 *    them routes instead of being rejected as an auto-phase, matching
 *    `conversationPhasesOf(type)`.
 *  - dev-v2 phase 5 dualidade: phase 5 is in the conversation Set (it pauses)
 *    but `handleDevV2Message` REFUSED chat (use the Studio UI). The descriptor
 *    carries `refuseChat: true` so the router signals the caller to emit the same
 *    silent `done` without persisting a placeholder.
 *
 * NOTE — `isConversationPhase` (engine) is a DIFFERENT notion than "the routing
 * table has an entry". It is the pure `!auto && !loop` predicate WITHOUT the
 * overrides (drives the `awaitingUser` flag + greeting auto-send) and is
 * preserved byte-for-byte. See `isPureConversationPhase`.
 */

import { autoPhasesOf, loopPhasesOf } from '../../../src/types/pipeline';
import { getPhaseAgentId } from './registry';
import { getDevV2Briefing } from './dev-v2-briefings';

// ---------------------------------------------------------------------------
// Engine surface the router needs (late-bound handler methods + helpers).
//
// This is the subset of PipelineEngine the descriptors call. PipelineEngine
// implements it structurally; the router receives the instance as `ctx.engine`
// so every call is `ctx.engine.handleX(...)` (late binding -> spies honoured).
//
// PhaseState and the resolved project live in index.ts and are passed straight
// through to the handlers, so the router treats them as opaque aliases.
// ---------------------------------------------------------------------------

/** Opaque PhaseState (defined in index.ts). The router only reads continueSessions. */
export type PhaseStateArg = {
  continueSessions: Map<string, { alive?: boolean }>;
};
/** Opaque resolved project (NonNullable<getHarnessProject>). */
export type ProjectArg = { pipelineType?: string } & object;

export interface MessageRouterEngine {
  // dev / feature shared handlers
  handlePhase1Message(projectId: string, message: string, state: PhaseStateArg): Promise<void>;
  handlePhase3Message(projectId: string, message: string, state: PhaseStateArg): Promise<void>;
  handlePhase9Message(projectId: string, message: string, state: PhaseStateArg): Promise<void>;
  handlePhase10Message(projectId: string, message: string, state: PhaseStateArg): Promise<void>;
  handleTechPhaseMessage(
    projectId: string,
    message: string,
    state: PhaseStateArg,
    phaseNumber: number,
    agentId: string,
  ): Promise<void>;
  handlePhase12Message(
    projectId: string,
    message: string,
    state: PhaseStateArg,
    phaseNumber?: number,
    briefing?: string | null,
  ): Promise<void>;

  // security handlers (take the resolved project)
  handleSecurityPhase4Message(projectId: string, message: string, state: PhaseStateArg, project: ProjectArg): Promise<void>;
  handleSecurityPhase5Message(projectId: string, message: string, state: PhaseStateArg, project: ProjectArg): Promise<void>;
  handleSecurityPhase7Message(projectId: string, message: string, state: PhaseStateArg, project: ProjectArg): Promise<void>;
  handleSecurityPhase9Message(projectId: string, message: string, state: PhaseStateArg, project: ProjectArg): Promise<void>;

  // architecture-review handlers (take the resolved project)
  handleArchitecturePhase2TriageMessage(projectId: string, message: string, state: PhaseStateArg, project: ProjectArg): Promise<void>;
  handleArchitecturePhase4DecisionMessage(projectId: string, message: string, state: PhaseStateArg, project: ProjectArg): Promise<void>;
  handleArchitecturePhase6SpecValidationMessage(projectId: string, message: string, state: PhaseStateArg, project: ProjectArg): Promise<void>;
  handleArchitecturePhase7SpecEnricherMessage(projectId: string, message: string, state: PhaseStateArg, project: ProjectArg): Promise<void>;

  // dev-v2 handlers
  handlePhase1MessageDevV2(projectId: string, message: string, state: PhaseStateArg, briefing: string | null): Promise<void>;
  handlePhase3MessageDevV2(projectId: string, message: string, state: PhaseStateArg, briefing: string | null): Promise<void>;
  handleDevV2Phase12SpecReview(projectId: string, message: string, state: PhaseStateArg): Promise<void>;
  handleDevV2Phase13SpecEnricher(projectId: string, message: string, state: PhaseStateArg): Promise<void>;

  // dev-v2 message-transform helper (the design-lock paths block, first turn only)
  buildDesignLockPathsBlock(project: ProjectArg): string | null;
}

// ---------------------------------------------------------------------------
// Descriptor + dispatch context.
// ---------------------------------------------------------------------------

/**
 * Everything a descriptor's `invoke` needs. `message` is the media-enriched
 * `finalMessage` (INV-19). `project` is the already-resolved project.
 * `resolveTechAgentId(phase)` returns the EXACT agent id the original dispatch
 * used for a tech phase (dev: TECH_*, feature: FEAT_TECH_*, dev-v2: the dev-v2
 * literals) — kept caller-supplied so the agent-id mapping is provably identical.
 */
export interface RouterDispatchCtx {
  engine: MessageRouterEngine;
  projectId: string;
  message: string;
  state: PhaseStateArg;
  project: ProjectArg;
  resolveTechAgentId: (phase: number) => string;
}

/**
 * Outcome of a dispatch:
 *  - 'routed'  : a handler ran (errors propagate to the caller's try/catch).
 *  - 'refused' : the descriptor declined chat (dev-v2 phase 5).
 *  - 'none'    : no descriptor matched (caller logs "no handler").
 */
export type RouterOutcome = 'routed' | 'refused' | 'none';

interface ConversationHandlerDescriptor {
  /** Invokes the phase handler via the live engine instance (late-bound). */
  invoke: (ctx: RouterDispatchCtx) => Promise<void>;
  /**
   * dev-v2 phase 5 only: the phase pauses (so it is in the conversation Set) but
   * does not accept chat. Router short-circuits and the caller emits a silent
   * `done`.
   */
  refuseChat?: boolean;
}

// ---------------------------------------------------------------------------
// dev-v2 message-transform constants (mirror handleDevV2Message exactly).
// ---------------------------------------------------------------------------

/** dev-v2 phases that receive a dev-v2 briefing prefix (Sprint 6 task 6.5: +15). */
const DEV_V2_BRIEFING_PHASES = new Set([1, 2, 3, 8, 9, 11, 15]);
/** dev-v2 tech phases that receive the design-lock paths block on the first turn. */
const DEV_V2_LOCK_PREFIX_PHASES = new Set([8, 9, 10, 11]);

/**
 * dev-v2 briefing for a phase: `getDevV2Briefing(getPhaseAgentId(phase))`, gated
 * by DEV_V2_BRIEFING_PHASES — identical to the original
 * `(briefingPhases.has(phase) && agentId) ? getDevV2Briefing(agentId) : null`.
 */
function devV2Briefing(ctx: RouterDispatchCtx, phase: number): string | null {
  if (!DEV_V2_BRIEFING_PHASES.has(phase)) return null;
  const agentId = getPhaseAgentId(phase, ctx.project);
  return agentId ? getDevV2Briefing(agentId) : null;
}

/**
 * Design-lock prefix exactly as handleDevV2Message: only on tech phases (8-11),
 * only on the FIRST conversational turn for that phase, only when a lock block
 * exists.
 */
function devV2LockPrefix(ctx: RouterDispatchCtx, phase: number): string {
  const lockPathsBlock = ctx.engine.buildDesignLockPathsBlock(ctx.project);
  const sessionEntry = ctx.state.continueSessions.get(`phase${phase}`);
  const isFirstTurn = !sessionEntry?.alive;
  return lockPathsBlock && DEV_V2_LOCK_PREFIX_PHASES.has(phase) && isFirstTurn
    ? `${lockPathsBlock}\n\n`
    : '';
}

/**
 * dev-v2 tech-phase invoker: prefixes lock block (first turn) + optional briefing,
 * then routes to handleTechPhaseMessage. `withBriefing` is false for phase 10
 * (the original passes only the lock prefix there).
 */
function devV2TechInvoke(phase: number, withBriefing: boolean): (ctx: RouterDispatchCtx) => Promise<void> {
  return (ctx) => {
    const briefing = withBriefing ? devV2Briefing(ctx, phase) : null;
    const lockPrefix = devV2LockPrefix(ctx, phase);
    const body = briefing ? `${briefing}\n\n${ctx.message}` : ctx.message;
    return ctx.engine.handleTechPhaseMessage(ctx.projectId, `${lockPrefix}${body}`, ctx.state, phase, ctx.resolveTechAgentId(phase));
  };
}

// ---------------------------------------------------------------------------
// The routing tables, one per pipeline family.
// dev + feature share a table (tech agent id resolved via resolveTechAgentId).
// ---------------------------------------------------------------------------

const DEV_FEATURE_ROUTES: Record<number, ConversationHandlerDescriptor> = {
  1: { invoke: (c) => c.engine.handlePhase1Message(c.projectId, c.message, c.state) },
  3: { invoke: (c) => c.engine.handlePhase3Message(c.projectId, c.message, c.state) },
  5: { invoke: (c) => c.engine.handleTechPhaseMessage(c.projectId, c.message, c.state, 5, c.resolveTechAgentId(5)) },
  6: { invoke: (c) => c.engine.handleTechPhaseMessage(c.projectId, c.message, c.state, 6, c.resolveTechAgentId(6)) },
  7: { invoke: (c) => c.engine.handleTechPhaseMessage(c.projectId, c.message, c.state, 7, c.resolveTechAgentId(7)) },
  8: { invoke: (c) => c.engine.handleTechPhaseMessage(c.projectId, c.message, c.state, 8, c.resolveTechAgentId(8)) },
  9: { invoke: (c) => c.engine.handlePhase9Message(c.projectId, c.message, c.state) },
  10: { invoke: (c) => c.engine.handlePhase10Message(c.projectId, c.message, c.state) },
  12: { invoke: (c) => c.engine.handlePhase12Message(c.projectId, c.message, c.state) },
};

const SECURITY_ROUTES: Record<number, ConversationHandlerDescriptor> = {
  4: { invoke: (c) => c.engine.handleSecurityPhase4Message(c.projectId, c.message, c.state, c.project) },
  5: { invoke: (c) => c.engine.handleSecurityPhase5Message(c.projectId, c.message, c.state, c.project) },
  7: { invoke: (c) => c.engine.handleSecurityPhase7Message(c.projectId, c.message, c.state, c.project) },
  9: { invoke: (c) => c.engine.handleSecurityPhase9Message(c.projectId, c.message, c.state, c.project) },
};

const ARCHITECTURE_ROUTES: Record<number, ConversationHandlerDescriptor> = {
  2: { invoke: (c) => c.engine.handleArchitecturePhase2TriageMessage(c.projectId, c.message, c.state, c.project) },
  4: { invoke: (c) => c.engine.handleArchitecturePhase4DecisionMessage(c.projectId, c.message, c.state, c.project) },
  6: { invoke: (c) => c.engine.handleArchitecturePhase6SpecValidationMessage(c.projectId, c.message, c.state, c.project) },
  7: { invoke: (c) => c.engine.handleArchitecturePhase7SpecEnricherMessage(c.projectId, c.message, c.state, c.project) },
  // Phase 9 = Sprint Validator (shared handler, phaseNumber=9 in architecture-review).
  9: { invoke: (c) => c.engine.handlePhase12Message(c.projectId, c.message, c.state, 9) },
};

const DEV_V2_ROUTES: Record<number, ConversationHandlerDescriptor> = {
  1: { invoke: (c) => c.engine.handlePhase1MessageDevV2(c.projectId, c.message, c.state, devV2Briefing(c, 1)) },
  3: { invoke: (c) => c.engine.handlePhase3MessageDevV2(c.projectId, c.message, c.state, devV2Briefing(c, 3)) },
  // Phase 5 = Open Design Studio: pauses (conversation Set) but refuses chat.
  5: { invoke: async () => {}, refuseChat: true },
  8: { invoke: devV2TechInvoke(8, true) },
  9: { invoke: devV2TechInvoke(9, true) },
  // Phase 10 omits the briefing in the original (only the lock prefix).
  10: { invoke: devV2TechInvoke(10, false) },
  11: { invoke: devV2TechInvoke(11, true) },
  // Phase 12 = Spec Generation review (no briefing, SPEC-007 5.5).
  12: { invoke: (c) => c.engine.handleDevV2Phase12SpecReview(c.projectId, c.message, c.state) },
  13: { invoke: (c) => c.engine.handleDevV2Phase13SpecEnricher(c.projectId, c.message, c.state) },
  // Phase 15 = Sprint Validator with the touchesUI briefing.
  15: {
    invoke: (c) => {
      const briefing = devV2Briefing(c, 15);
      return c.engine.handlePhase12Message(c.projectId, briefing ? `${briefing}\n\n${c.message}` : c.message, c.state, 15);
    },
  },
};

// ---------------------------------------------------------------------------
// Table selection + public router API.
// ---------------------------------------------------------------------------

function routesForType(pipelineType: string | undefined): Record<number, ConversationHandlerDescriptor> {
  if (pipelineType === 'architecture-review') return ARCHITECTURE_ROUTES;
  if (pipelineType === 'security') return SECURITY_ROUTES;
  if (pipelineType === 'development-v2') return DEV_V2_ROUTES;
  // dev + feature share the same routes (tech agent id resolved by the caller).
  return DEV_FEATURE_ROUTES;
}

/**
 * Resolve the descriptor for `(pipelineType, phase)`, or undefined if none.
 */
export function resolveConversationDescriptor(
  pipelineType: string | undefined,
  phase: number,
): ConversationHandlerDescriptor | undefined {
  return routesForType(pipelineType)[phase];
}

/**
 * Dispatch a manual message to the matching conversation handler. Errors from a
 * routed handler propagate to the caller's try/catch (preserving the original
 * swallow-in-sendMessage semantics).
 */
export async function dispatchConversationMessage(
  ctx: RouterDispatchCtx,
  phase: number,
): Promise<RouterOutcome> {
  const descriptor = resolveConversationDescriptor(ctx.project.pipelineType, phase);
  if (!descriptor) return 'none';
  if (descriptor.refuseChat) return 'refused';
  await descriptor.invoke(ctx);
  return 'routed';
}

/**
 * Pure `!auto && !loop` conversation predicate WITHOUT the
 * conversation-over-auto overrides.
 *
 * This is the value `isConversationPhase` (engine) keeps: it drives the
 * `awaitingUser` flag of `pipeline:phase-changed` and the greeting auto-send.
 * The override phases (dev-9, feature-9, dev-v2-12) are `type:'auto'`; including
 * them here would flip `awaitingUser` to true on those auto phases (an
 * observable IPC change outside this refactor's sanctioned scope). The ROUTING
 * table above DOES include them (a manual message must route) — the two notions
 * are intentionally distinct.
 */
export function isPureConversationPhase(
  phase: number,
  project: { pipelineType?: string } | undefined,
): boolean {
  const type = project?.pipelineType;
  return !autoPhasesOf(type).has(phase) && !loopPhasesOf(type).has(phase);
}
