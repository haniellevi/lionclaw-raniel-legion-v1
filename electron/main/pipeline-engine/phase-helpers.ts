/**
 * Thin re-export of phase-resolution helpers from the pipeline engine.
 * Import from here in tests / callers that don't need the full engine.
 */
export { getPhaseNumberForAgent, getPhaseAgentId, getArchitectureReviewConversationGreeting } from './index';
