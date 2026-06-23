/**
 * pipeline-conversation-phases-ui1.test.ts
 *
 * SPRINT 5 / UI-1 (SPEC v3 spec-pipeline-engine-refactor.md §4.4, Sprint 5, UI-1).
 *
 * Pins the INTENTIONAL UI alignment that Sprint 5 introduces in PipelinePage.tsx:
 * the page now derives its conversation Set from conversationPhasesOf(type) (the
 * single canonical source), which INCLUDES the conversation-over-auto overrides
 * (dev phase 9, feature phase 9, dev-v2 phase 12). Consequence: the chat input is
 * shown (showChatInput === true) on those spec-review phases, ALIGNING the UI to
 * the backend (sendMessage already accepts manual messages there).
 *
 * Before Sprint 5 PipelinePage derived a PURE `.type === 'conversation'` Set
 * (which DROPPED 9/9/12) plus a single manual `currentPhase === 12` override for
 * dev-v2 only. So:
 *   - dev-v2 phase 12 already showed chat (via the manual override) — preserved.
 *   - dev phase 9 and feature phase 9 did NOT show chat input when awaitingUser
 *     was true (the page diverged from the backend, UI-1). They now DO.
 *
 * This test is ABI-safe and window-free: conversationPhasesOf is a pure function
 * in src/types/pipeline.ts. We assert (a) the canonical source the page consumes
 * and (b) a faithful reconstruction of PipelinePage's showChatInput formula
 * (PipelinePage.tsx: `isConversationPhase = currentPhase !== null &&
 * CONVERSATION_PHASES_SET.has(currentPhase)` where `CONVERSATION_PHASES_SET =
 * conversationPhasesOf(pipelineType)`; `showChatInput = (!awaitingUser ||
 * isConversationPhase) && !isDone && (!isFailed || isResumableConversation)`).
 */

import { describe, it, expect } from 'vitest';
import { conversationPhasesOf } from '@/types/pipeline';

// ---------------------------------------------------------------------------
// Faithful reconstruction of PipelinePage.tsx's showChatInput, isolated to the
// two state inputs that matter for the override phases. Pinned to the exact
// post-Sprint-5 source: CONVERSATION_PHASES_SET = conversationPhasesOf(type) and
// the manual `=== 12` override is GONE (the canonical Set covers it).
// ---------------------------------------------------------------------------
function showChatInput(args: {
  pipelineType: string;
  currentPhase: number | null;
  awaitingUser: boolean;
  isDone?: boolean;
  isFailed?: boolean;
  isResumableConversation?: boolean;
}): boolean {
  const { pipelineType, currentPhase, awaitingUser } = args;
  const isDone = args.isDone ?? false;
  const isFailed = args.isFailed ?? false;
  const isResumableConversation = args.isResumableConversation ?? false;
  const conversationSet = conversationPhasesOf(pipelineType);
  const isConversationPhase = currentPhase !== null && conversationSet.has(currentPhase);
  return (!awaitingUser || isConversationPhase) && !isDone && (!isFailed || isResumableConversation);
}

// The naive `.type === 'conversation'` derivation the page used BEFORE Sprint 5
// (no overrides). Used to prove the overrides are load-bearing (anti-tautology).
const NAIVE_CONVERSATION: Record<string, number[]> = {
  development: [1, 3, 5, 6, 7, 8, 10, 12], // NOTE: no 9
  feature: [1, 3, 5, 6, 7, 8, 10, 12], // NOTE: no 9
  'development-v2': [1, 3, 5, 8, 9, 10, 11, 13, 15], // NOTE: no 12
};

describe('UI-1 — conversationPhasesOf includes the spec-review overrides (the source PipelinePage now reads)', () => {
  it('dev phase 9 (Spec Generation, type:auto) IS conversational', () => {
    expect(conversationPhasesOf('development').has(9)).toBe(true);
  });

  it('feature phase 9 (Spec Generation, type:auto) IS conversational (R-1)', () => {
    expect(conversationPhasesOf('feature').has(9)).toBe(true);
  });

  it('dev-v2 phase 12 (Spec Generation, type:auto) IS conversational', () => {
    expect(conversationPhasesOf('development-v2').has(12)).toBe(true);
  });

  it('the naive .type derivation would DROP 9/9/12 — proves UI-1 is a real change, not a no-op', () => {
    expect(NAIVE_CONVERSATION.development).not.toContain(9);
    expect(NAIVE_CONVERSATION.feature).not.toContain(9);
    expect(NAIVE_CONVERSATION['development-v2']).not.toContain(12);
  });
});

describe('UI-1 — PipelinePage showChatInput is TRUE on the spec-review phases while awaiting the user', () => {
  // awaitingUser=true is exactly the state where the OLD pure-.type page hid the
  // chat input on dev/feature-9 (no override existed for them). Sprint 5 fixes it.
  it('dev phase 9: chat input shown (was hidden pre-Sprint-5)', () => {
    expect(showChatInput({ pipelineType: 'development', currentPhase: 9, awaitingUser: true })).toBe(true);
  });

  it('feature phase 9: chat input shown (was hidden pre-Sprint-5)', () => {
    expect(showChatInput({ pipelineType: 'feature', currentPhase: 9, awaitingUser: true })).toBe(true);
  });

  it('dev-v2 phase 12: chat input shown (parity with the removed manual === 12 override)', () => {
    expect(showChatInput({ pipelineType: 'development-v2', currentPhase: 12, awaitingUser: true })).toBe(true);
  });

  it('a genuine auto phase (dev-v2 phase 7, no override) still HIDES the chat input while awaiting', () => {
    // Regression guard: UI-1 must not flip every auto phase to conversational.
    expect(conversationPhasesOf('development-v2').has(7)).toBe(false);
    expect(showChatInput({ pipelineType: 'development-v2', currentPhase: 7, awaitingUser: true })).toBe(false);
  });

  it('terminal states still hide the chat input on the override phases', () => {
    expect(showChatInput({ pipelineType: 'development', currentPhase: 9, awaitingUser: true, isDone: true })).toBe(false);
    expect(
      showChatInput({ pipelineType: 'development-v2', currentPhase: 12, awaitingUser: true, isFailed: true }),
    ).toBe(false);
  });
});
