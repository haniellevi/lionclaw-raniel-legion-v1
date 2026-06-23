// ---- Pipeline Type ----

export type PipelineType =
  | 'development'
  | 'development-v2'
  | 'security'
  | 'feature'
  | 'architecture-review';

// ---- Pipeline Phase Numbers ----

export type PipelinePhaseNumber = number;

// ---- Security Pipeline Phase Number ----

export type SecurityPipelinePhaseNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10;

// ---- Pipeline Phase Status ----

export type PipelinePhaseStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'interrupted';

// ---- Pipeline Phase Type ----

export type PipelinePhaseType = 'conversation' | 'auto' | 'loop';

// ---- Discovery Block IDs ----

export type DiscoveryBlockId = 'vision' | 'features' | 'monetization' | 'technical' | 'context';

// ---- Agent Effort ----

export type AgentEffort = 'low' | 'medium' | 'high';

// ---- Phase Definition ----

export interface PhaseDefinition {
  number: PipelinePhaseNumber;
  name: string;
  type: PipelinePhaseType;
  agentId: string;
  abbreviation: string;
  stage: number;
  stageName: string;
  groupId?: 'tech' | 'skeptic';
  groupLabel?: string;
  resetable: boolean;
}

// ---- PIPELINE_PHASES const ----

export const PIPELINE_PHASES: PhaseDefinition[] = [
  { number: 1,  name: 'Discovery',        type: 'conversation', agentId: 'discovery-agent',  abbreviation: 'Disc',   stage: 1, stageName: 'Discovery',  resetable: true  },
  { number: 2,  name: 'PRD Generator',    type: 'auto',         agentId: 'prd-generator',    abbreviation: 'PRD',    stage: 2, stageName: 'PRD',        resetable: true  },
  { number: 3,  name: 'PRD Validator',    type: 'conversation', agentId: 'prd-validator',    abbreviation: 'Val',    stage: 2, stageName: 'PRD',        resetable: false },
  { number: 4,  name: 'PRD Completo',     type: 'auto',         agentId: 'prd-generator',    abbreviation: 'PRD+',   stage: 2, stageName: 'PRD',        resetable: true  },
  { number: 5,  name: 'Database',         type: 'conversation', agentId: 'tech-database',    abbreviation: 'DB',     stage: 3, stageName: 'Tech',       groupId: 'tech', groupLabel: 'TECH', resetable: false },
  { number: 6,  name: 'Backend',          type: 'conversation', agentId: 'tech-backend',     abbreviation: 'BE',     stage: 3, stageName: 'Tech',       groupId: 'tech', groupLabel: 'TECH', resetable: false },
  { number: 7,  name: 'Frontend',         type: 'conversation', agentId: 'tech-frontend',    abbreviation: 'FE',     stage: 3, stageName: 'Tech',       groupId: 'tech', groupLabel: 'TECH', resetable: false },
  { number: 8,  name: 'Security',         type: 'conversation', agentId: 'tech-security',    abbreviation: 'SEC',    stage: 3, stageName: 'Tech',       groupId: 'tech', groupLabel: 'TECH', resetable: false },
  { number: 9,  name: 'Spec Generation',  type: 'auto',         agentId: 'spec-builder',     abbreviation: 'Spec',   stage: 4, stageName: 'Spec',       resetable: true  },
  { number: 10, name: 'Spec Enricher',    type: 'conversation', agentId: 'spec-enricher',    abbreviation: 'Enrich', stage: 4, stageName: 'Spec',       resetable: false },
  { number: 11, name: 'Planner',          type: 'auto',         agentId: 'harness-planner',  abbreviation: 'Plan',   stage: 5, stageName: 'Execution',  resetable: true  },
  { number: 12, name: 'Sprint Validator', type: 'conversation', agentId: 'sprint-validator', abbreviation: 'SVal',   stage: 5, stageName: 'Execution',  resetable: true  },
  { number: 13, name: 'Coder',            type: 'loop',         agentId: 'harness-coder',    abbreviation: 'Code',   stage: 5, stageName: 'Execution',  resetable: false },
  { number: 14, name: 'Evaluator',        type: 'loop',         agentId: 'harness-evaluator', abbreviation: 'Eval',  stage: 5, stageName: 'Execution',  resetable: false },
];

// ---- SECURITY_PIPELINE_PHASES const ----

export const SECURITY_PIPELINE_PHASES: PhaseDefinition[] = [
  { number: 1,  name: 'Repo Profiler',    type: 'auto',         agentId: 'repo-profiler',              abbreviation: 'Prof',   stage: 1, stageName: 'Scan',      resetable: true  },
  { number: 2,  name: 'Security Audit',   type: 'auto',         agentId: 'multi-agent',                abbreviation: 'Audit',  stage: 1, stageName: 'Scan',      resetable: true  },
  { number: 3,  name: 'Deduplicador',     type: 'auto',         agentId: 'security-deduplicator',      abbreviation: 'Dedup',  stage: 1, stageName: 'Scan',      resetable: true  },
  { number: 4,  name: 'Skeptic Security', type: 'conversation', agentId: 'security-skeptic-security',  abbreviation: 'Sec',    stage: 2, stageName: 'Validacao', groupId: 'skeptic', groupLabel: 'VALIDAÇÃO', resetable: false },
  { number: 5,  name: 'Skeptic Quality',  type: 'conversation', agentId: 'security-skeptic-quality',   abbreviation: 'Qual',   stage: 2, stageName: 'Validacao', groupId: 'skeptic', groupLabel: 'VALIDAÇÃO', resetable: false },
  { number: 6,  name: 'SPEC Generator',   type: 'auto',         agentId: 'spec-builder',               abbreviation: 'Spec',   stage: 3, stageName: 'Spec',      resetable: true  },
  { number: 7,  name: 'SPEC Enricher',    type: 'conversation', agentId: 'spec-enricher',              abbreviation: 'Enrich', stage: 3, stageName: 'Spec',      resetable: false },
  { number: 8,  name: 'Planner',          type: 'auto',         agentId: 'harness-planner',            abbreviation: 'Plan',   stage: 4, stageName: 'Execucao',  resetable: true  },
  { number: 9,  name: 'Sprint Validator', type: 'conversation', agentId: 'sprint-validator',           abbreviation: 'SVal',   stage: 4, stageName: 'Execucao',  resetable: true  },
  { number: 10, name: 'Coder',            type: 'loop',         agentId: 'harness-coder',              abbreviation: 'Code',   stage: 4, stageName: 'Execucao',  resetable: false },
  { number: 11, name: 'Evaluator',        type: 'loop',         agentId: 'harness-evaluator',          abbreviation: 'Eval',   stage: 4, stageName: 'Execucao',  resetable: false },
];

// ---- FEATURE_PIPELINE_PHASES const ----

export const FEATURE_PIPELINE_PHASES: PhaseDefinition[] = [
  { number: 1,  name: 'Feature Discovery',  type: 'conversation', agentId: 'feat-discovery',       abbreviation: 'FDisc', stage: 1, stageName: 'Discovery',  resetable: true  },
  { number: 2,  name: 'PRD Generator',      type: 'auto',         agentId: 'feat-prd-generator',   abbreviation: 'PRD',   stage: 2, stageName: 'PRD',        resetable: true  },
  { number: 3,  name: 'PRD Validator',      type: 'conversation', agentId: 'feat-prd-validator',   abbreviation: 'Val',   stage: 2, stageName: 'PRD',        resetable: false },
  { number: 4,  name: 'PRD Completo',       type: 'auto',         agentId: 'feat-prd-completo',    abbreviation: 'PRD+',  stage: 2, stageName: 'PRD',        resetable: true  },
  { number: 5,  name: 'Database',           type: 'conversation', agentId: 'feat-tech-database',   abbreviation: 'DB',    stage: 3, stageName: 'Tech',       groupId: 'tech', groupLabel: 'TECH', resetable: false },
  { number: 6,  name: 'Backend',            type: 'conversation', agentId: 'feat-tech-backend',    abbreviation: 'BE',    stage: 3, stageName: 'Tech',       groupId: 'tech', groupLabel: 'TECH', resetable: false },
  { number: 7,  name: 'Frontend',           type: 'conversation', agentId: 'feat-tech-frontend',   abbreviation: 'FE',    stage: 3, stageName: 'Tech',       groupId: 'tech', groupLabel: 'TECH', resetable: false },
  { number: 8,  name: 'Security',           type: 'conversation', agentId: 'feat-tech-security',   abbreviation: 'SEC',   stage: 3, stageName: 'Tech',       groupId: 'tech', groupLabel: 'TECH', resetable: false },
  { number: 9,  name: 'Spec Generation',    type: 'auto',         agentId: 'spec-builder',         abbreviation: 'Spec',  stage: 4, stageName: 'Spec',       resetable: true  },
  { number: 10, name: 'Spec Enricher',      type: 'conversation', agentId: 'spec-enricher',        abbreviation: 'Enrich',stage: 4, stageName: 'Spec',       resetable: false },
  { number: 11, name: 'Planner',            type: 'auto',         agentId: 'harness-planner',      abbreviation: 'Plan',  stage: 5, stageName: 'Execution',  resetable: true  },
  { number: 12, name: 'Sprint Validator',   type: 'conversation', agentId: 'sprint-validator',     abbreviation: 'SVal',  stage: 5, stageName: 'Execution',  resetable: true  },
  { number: 13, name: 'Coder',              type: 'loop',         agentId: 'harness-coder',        abbreviation: 'Code',  stage: 5, stageName: 'Execution',  resetable: false },
  { number: 14, name: 'Evaluator',          type: 'loop',         agentId: 'harness-evaluator',    abbreviation: 'Eval',  stage: 5, stageName: 'Execution',  resetable: false },
];

// ---- ARCHITECTURE_REVIEW_PIPELINE_PHASES const ----

export const ARCHITECTURE_REVIEW_PIPELINE_PHASES: PhaseDefinition[] = [
  { number: 1,  name: 'Mapeamento Arquitetural',   type: 'auto',         agentId: 'architecture-mapper',                abbreviation: 'Map',    stage: 1, stageName: 'Review',    resetable: true  },
  { number: 2,  name: 'Triagem de Alvos',          type: 'conversation', agentId: 'architecture-target-triage',         abbreviation: 'Target', stage: 1, stageName: 'Review',    resetable: true  },
  { number: 3,  name: 'Diagnostico Arquitetural',  type: 'auto',         agentId: 'architecture-diagnostician',         abbreviation: 'Diag',   stage: 2, stageName: 'Evidence',  resetable: true  },
  { number: 4,  name: 'Entrevista de Decisao',     type: 'conversation', agentId: 'architecture-decision-interviewer',  abbreviation: 'Decide', stage: 3, stageName: 'Decision',  resetable: true  },
  { number: 5,  name: 'Spec Generation',           type: 'auto',         agentId: 'spec-builder',                       abbreviation: 'Spec',   stage: 4, stageName: 'Spec',      resetable: true  },
  { number: 6,  name: 'Spec Validation',           type: 'conversation', agentId: 'arch-spec-validator',                abbreviation: 'Val',    stage: 4, stageName: 'Spec',      resetable: false },
  { number: 7,  name: 'Spec Enricher',             type: 'conversation', agentId: 'architecture-spec-enricher',         abbreviation: 'Enrich', stage: 4, stageName: 'Spec',      resetable: false },
  { number: 8,  name: 'Planner',                   type: 'auto',         agentId: 'harness-planner',                    abbreviation: 'Plan',   stage: 5, stageName: 'Execution', resetable: true  },
  { number: 9,  name: 'Sprint Validator',          type: 'conversation', agentId: 'sprint-validator',                   abbreviation: 'SVal',   stage: 5, stageName: 'Execution', resetable: true  },
  { number: 10, name: 'Coder',                     type: 'loop',         agentId: 'harness-coder',                      abbreviation: 'Code',   stage: 5, stageName: 'Execution', resetable: false },
  { number: 11, name: 'Evaluator',                 type: 'loop',         agentId: 'harness-evaluator',                  abbreviation: 'Eval',   stage: 5, stageName: 'Execution', resetable: false },
];

// ---- DEVELOPMENT_V2_PIPELINE_PHASES const ----

export const DEVELOPMENT_V2_PIPELINE_PHASES: PhaseDefinition[] = [
  { number: 1,  name: 'Discovery',            type: 'conversation', agentId: 'discovery-agent',   abbreviation: 'Disc',   stage: 1, stageName: 'Discovery',  resetable: true  },
  { number: 2,  name: 'User Stories',         type: 'auto',         agentId: 'prd-generator',     abbreviation: 'Story',  stage: 2, stageName: 'PRD',        resetable: true  },
  { number: 3,  name: 'PRD Validator',        type: 'conversation', agentId: 'prd-validator',     abbreviation: 'Val',    stage: 2, stageName: 'PRD',        resetable: false },
  { number: 4,  name: 'Design Plan',          type: 'auto',         agentId: 'design-plan',        abbreviation: 'DPlan', stage: 3, stageName: 'Design',     resetable: true  },
  { number: 5,  name: 'Open Design Studio',   type: 'conversation', agentId: 'open-design-studio',abbreviation: 'ODS',    stage: 3, stageName: 'Design',     resetable: true  },
  { number: 6,  name: 'Design Lock',          type: 'auto',         agentId: 'design-lock',       abbreviation: 'Lock',   stage: 3, stageName: 'Design',     resetable: false },
  { number: 7,  name: 'PRD Completo',         type: 'auto',         agentId: 'pipe2-prd-completo',abbreviation: 'PRD+',   stage: 4, stageName: 'PRD+',       resetable: true  },
  { number: 8,  name: 'Database',             type: 'conversation', agentId: 'tech-database',     abbreviation: 'DB',     stage: 5, stageName: 'Tech',       groupId: 'tech', groupLabel: 'TECH', resetable: false },
  { number: 9,  name: 'Backend',              type: 'conversation', agentId: 'tech-backend',      abbreviation: 'BE',     stage: 5, stageName: 'Tech',       groupId: 'tech', groupLabel: 'TECH', resetable: false },
  { number: 10, name: 'Frontend Tecnico',     type: 'conversation', agentId: 'pipe2-tech-frontend',abbreviation: 'FE',    stage: 5, stageName: 'Tech',       groupId: 'tech', groupLabel: 'TECH', resetable: false },
  { number: 11, name: 'Security',             type: 'conversation', agentId: 'tech-security',     abbreviation: 'SEC',    stage: 5, stageName: 'Tech',       groupId: 'tech', groupLabel: 'TECH', resetable: false },
  { number: 12, name: 'Spec Generation',      type: 'auto',         agentId: 'pipe2-spec-builder',abbreviation: 'Spec',   stage: 6, stageName: 'Spec',       resetable: true  },
  { number: 13, name: 'Spec Enricher',        type: 'conversation', agentId: 'pipe2-spec-enricher',abbreviation: 'Enrich',stage: 6, stageName: 'Spec',       resetable: false },
  { number: 14, name: 'Planner',              type: 'auto',         agentId: 'harness-planner',   abbreviation: 'Plan',   stage: 7, stageName: 'Execution',  resetable: true  },
  { number: 15, name: 'Sprint Validator',     type: 'conversation', agentId: 'sprint-validator',  abbreviation: 'SVal',   stage: 7, stageName: 'Execution',  resetable: true  },
  { number: 16, name: 'Coder',                type: 'loop',         agentId: 'harness-coder',     abbreviation: 'Code',   stage: 7, stageName: 'Execution',  resetable: false },
  { number: 17, name: 'Evaluator',            type: 'loop',         agentId: 'harness-evaluator', abbreviation: 'Eval',    stage: 7, stageName: 'Execution',  resetable: false },
];

// ---- development-v2 derived sets ----

export const DEVELOPMENT_V2_AUTO_PHASES = new Set([2, 4, 6, 7, 12, 14]);
export const DEVELOPMENT_V2_LOOP_PHASES = new Set([16, 17]);
export const DEVELOPMENT_V2_CONVERSATION_PHASES = new Set([1, 3, 5, 8, 9, 10, 11, 12, 13, 15]);

/**
 * Phases resetable before Design Lock (config.openDesign.locked !== true).
 * Phase 4 (Design Plan) and phase 5 (Open Design Studio) are resetable before
 * the Design Lock. After lock, both are excluded to protect the approved design.
 */
export const DEVELOPMENT_V2_RESETABLE_PHASES_BEFORE_LOCK = new Set([1, 2, 3, 4, 5]);

/**
 * Phases resetable after Design Lock (config.openDesign.locked === true).
 */
export const DEVELOPMENT_V2_RESETABLE_PHASES_AFTER_LOCK = new Set([7, 8, 9, 10, 11, 12, 13, 14, 15]);

// ---- Runtime helpers ----

/**
 * Returns the phase definitions array for the given project.
 */
export function getPhasesForProject(project: { pipelineType?: string }): readonly PhaseDefinition[] {
  if (project.pipelineType === 'security') return SECURITY_PIPELINE_PHASES;
  if (project.pipelineType === 'feature') return FEATURE_PIPELINE_PHASES;
  if (project.pipelineType === 'architecture-review') return ARCHITECTURE_REVIEW_PIPELINE_PHASES;
  if (project.pipelineType === 'development-v2') return DEVELOPMENT_V2_PIPELINE_PHASES;
  return PIPELINE_PHASES;
}

/**
 * Returns true if `phase` is a valid phase number for the given project's pipeline type.
 */
export function isValidPhaseForProject(project: { pipelineType?: string }, phase: number): boolean {
  return getPhasesForProject(project).some((p) => p.number === phase);
}

/**
 * Resolve o numero de fase de um agentId dentro de um pipelineType.
 * Fonte unica DINAMICA: deriva das tabelas de fases em vez de numeros magicos,
 * entao renumeracoes (ex: dev-v2 +1 do Design Plan) sao tratadas automaticamente.
 */
export function getPhaseNumberForAgent(
  pipelineType: string | undefined,
  agentId: string,
): number | undefined {
  return getPhasesForProject({ pipelineType }).find((p) => p.agentId === agentId)?.number;
}

/** True se `phase` e a fase do Coder (harness-coder) do pipelineType. */
export function isCoderPhaseForProject(pipelineType: string | undefined, phase: number | null): boolean {
  return phase !== null && phase === getPhaseNumberForAgent(pipelineType, 'harness-coder');
}

/** True se `phase` e a fase do Evaluator (harness-evaluator) do pipelineType. */
export function isEvaluatorPhaseForProject(pipelineType: string | undefined, phase: number | null): boolean {
  return phase !== null && phase === getPhaseNumberForAgent(pipelineType, 'harness-evaluator');
}

// ---------------------------------------------------------------------------
// Pure phase-set derivations (SPEC v3 §4.1, Sprint 1).
//
// Single source of truth: the 5 *_PIPELINE_PHASES arrays above. These pure
// helpers replace the ~14 hardcoded Sets re-coded by hand in the engine. They
// are renderer-safe (no electron/main imports). Adding a pipeline = one entry
// in PIPELINE_TYPES + the array; nothing here needs editing.
//
// Invariants honored:
//  - INV-8: THREE conversation-over-auto overrides (dev-9, feature-9,
//    dev-v2-12). Those phases are type:'auto' yet accept manual messages, so a
//    naive `!auto` derivation would WRONGLY drop them and break sendMessage +
//    the feature spec-review (R-1).
//  - INV-9: dev-v2 resetable is the lock-dependent Set, NOT the .resetable flag.
//  - M-3 / RK-19: cross-type helpers. FLAT variants (deletes, metrics) union
//    all loop phases; the PER-ROLE variant (coder/evaluator model fallback)
//    keeps coder ({10,13,16}) and evaluator ({11,14,17}) separate — using the
//    flat there would let the coder pick the evaluator's row and vice-versa.
//  - The "history" tail (LOOP_HISTORY_BY_TYPE) preserves legacy phase_number
//    values (13/14) that pre-date pipeline-type-aware persistence.
// ---------------------------------------------------------------------------

/** All known pipeline types, used to build cross-type unions. */
const PIPELINE_TYPES: PipelineType[] = [
  'development',
  'development-v2',
  'security',
  'feature',
  'architecture-review',
];

/**
 * Conversation-over-auto overrides per pipeline type (INV-8 / R-1). These phase
 * numbers are `type:'auto'` in the canonical array but the engine treats them as
 * conversational (they accept a manual user message before auto-advancing).
 * Derived empty for types without an override.
 */
const CONVERSATION_OVER_AUTO_OVERRIDES: Partial<Record<PipelineType, number[]>> = {
  development: [9],
  feature: [9],
  'development-v2': [12],
};

/**
 * Historical loop phase_numbers per type, layered ON TOP of the canonical loop
 * phases. These are legacy values written before pipeline-type-aware
 * persistence (HarnessEngine hardcoded Coder=13 / Evaluator=14). Preserved so a
 * history read of an old project still finds its sprint messages. Mirrors the
 * `[...,13,14]` tails in db.ts:getSprintMessagePhaseNumbersForProject.
 *
 * NOTE: development / feature have an EMPTY history because 13/14 ARE their
 * canonical loop phases — no extra legacy numbers exist for them.
 */
export const LOOP_HISTORY_BY_TYPE: Record<PipelineType, number[]> = {
  development: [],
  feature: [],
  security: [13, 14],
  'architecture-review': [13, 14],
  'development-v2': [13, 14],
};

/** Auto-advance phases for a pipeline type (derived from `.type === 'auto'`). */
export function autoPhasesOf(type: string | undefined): Set<number> {
  return new Set(
    getPhasesForProject({ pipelineType: type })
      .filter((p) => p.type === 'auto')
      .map((p) => p.number),
  );
}

/** Loop phases (Coder/Evaluator) for a pipeline type (derived from `.type === 'loop'`). */
export function loopPhasesOf(type: string | undefined): Set<number> {
  return new Set(
    getPhasesForProject({ pipelineType: type })
      .filter((p) => p.type === 'loop')
      .map((p) => p.number),
  );
}

/**
 * Conversation phases for a pipeline type. A phase is conversational when it is
 * neither auto nor loop, PLUS the explicit conversation-over-auto overrides
 * (INV-8). `conversationPhasesOf('feature').has(9)` MUST be true (R-1).
 */
export function conversationPhasesOf(type: string | undefined): Set<number> {
  const phases = getPhasesForProject({ pipelineType: type });
  const auto = autoPhasesOf(type);
  const loop = loopPhasesOf(type);
  const result = new Set<number>(
    phases.filter((p) => !auto.has(p.number) && !loop.has(p.number)).map((p) => p.number),
  );
  const overrides = CONVERSATION_OVER_AUTO_OVERRIDES[type as PipelineType] ?? [];
  for (const n of overrides) result.add(n);
  return result;
}

/**
 * Resetable phases for a pipeline type. For development-v2 this is the
 * lock-dependent Set (INV-9), NOT the `.resetable` flag: before the Design Lock,
 * phases 1-5 are resetable; after, phases 7-15 (protecting the approved design).
 * For the other four types it derives from `.resetable`.
 */
export function resetablePhasesOf(type: string | undefined, locked?: boolean): Set<number> {
  if (type === 'development-v2') {
    return locked === true
      ? new Set(DEVELOPMENT_V2_RESETABLE_PHASES_AFTER_LOCK)
      : new Set(DEVELOPMENT_V2_RESETABLE_PHASES_BEFORE_LOCK);
  }
  return new Set(
    getPhasesForProject({ pipelineType: type })
      .filter((p) => p.resetable)
      .map((p) => p.number),
  );
}

/** Highest phase number for a pipeline type. Replaces the magic `: 14` fallback (INV-11). */
export function maxPhaseOf(type: string | undefined): number {
  return getPhasesForProject({ pipelineType: type }).reduce((max, p) => Math.max(max, p.number), 0);
}

/**
 * Resolve the phase number of an agentId within a pipeline type. Alias of
 * `getPhaseNumberForAgent` with a clearer name for the registry call sites.
 */
export function phaseOfAgent(type: string | undefined, agentId: string): number | undefined {
  return getPhaseNumberForAgent(type, agentId);
}

/**
 * FLAT union of the canonical loop phases across ALL pipeline types. For the
 * cross-type sites that aggregate every loop phase regardless of type (M-3).
 */
export function allLoopPhases(): Set<number> {
  const result = new Set<number>();
  for (const type of PIPELINE_TYPES) {
    for (const n of loopPhasesOf(type)) result.add(n);
  }
  return result;
}

/**
 * FLAT union of canonical loop phases ∪ historical loop phases across ALL
 * types (M-3). Used by the cross-type sites without a pipelineType column:
 * the sprint-reset deletes and getPipelineMetrics. Equals {10,11,13,14,16,17}.
 */
export function allLoopPhasesWithHistory(): Set<number> {
  const result = allLoopPhases();
  for (const type of PIPELINE_TYPES) {
    for (const n of LOOP_HISTORY_BY_TYPE[type]) result.add(n);
  }
  return result;
}

/**
 * PER-ROLE union of loop phases ∪ history across ALL types (M-3 / RK-19). The
 * role is derived from POSITION in the array: the 1st loop phase of each type is
 * the Coder, the 2nd is the Evaluator. Used by the model-fallback site, which
 * separates coder from evaluator with `LIMIT 1` — the flat helper would mix the
 * roles (coder = {10,13,16}, evaluator = {11,14,17}).
 */
export function allLoopPhasesByRoleWithHistory(role: 'coder' | 'evaluator'): Set<number> {
  const roleIndex = role === 'coder' ? 0 : 1;
  const result = new Set<number>();
  for (const type of PIPELINE_TYPES) {
    const loops = [...loopPhasesOf(type)].sort((a, b) => a - b);
    const phase = loops[roleIndex];
    if (phase !== undefined) result.add(phase);
  }
  // Layer the historical numbers for this role. LOOP_HISTORY_BY_TYPE keeps the
  // legacy [coderHistory, evaluatorHistory] order (= [13, 14]) per type.
  for (const type of PIPELINE_TYPES) {
    const history = LOOP_HISTORY_BY_TYPE[type];
    const histPhase = history[roleIndex];
    if (histPhase !== undefined) result.add(histPhase);
  }
  return result;
}

// ---- Development V2 Sprint Metadata ----

/**
 * Metadata attached to each sprint entry in `sprints<id>.json` when the
 * pipeline type is `development-v2`. Captures UI-touching information so the
 * Harness Coder can read the correct design artifact before implementing.
 *
 * Per SPEC L946-974.
 */
export interface DevelopmentV2SprintMetadata {
  touchesUI: boolean;
  affectedScreenIds: string[];
  affectedComponentIds: string[];
  designArtifactPath?: string;
}

// ---- Security Agent Status ----

export interface SecurityAgentStatus {
  agentId: string;
  agentName: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  findingsCount: number;
  error?: string;
}

// ---- Phase Action Button Config ----

export interface PhaseActionButtonConfig {
  label: string;
  variant: 'primary' | 'secondary' | 'danger' | 'warning' | 'success';
  action: string;
  disabled?: boolean;
  tooltip?: string;
}

// ---- Thinking Config ----

export interface ThinkingConfig {
  enabled: boolean;
  budgetTokens?: number;
}

// ---- MCP Server Config (pipeline-specific) ----

export interface McpServerConfigPipeline {
  name: string;
  transport: 'stdio' | 'sse';
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
}

// ---- Agent Query Config ----

export interface AgentQueryConfig {
  agentId: string;
  model: string;
  effort: AgentEffort;
  maxTurns: number;
  maxToolRounds: number;
  thinking?: ThinkingConfig;
  mcpServers?: McpServerConfigPipeline[];
  allowedTools?: string[];
}

// ---- Harness Config Pipeline Extension ----

export interface HarnessConfigPipelineExtension {
  maxRounds: number;
  maxSprints?: number;
  stopOnFirstFailure?: boolean;
}

// ---- Pipeline Project ----

export interface PipelineProject {
  id: string;
  name: string;
  projectPath: string;
  specPath: string;
  status: 'idle' | 'running' | 'paused' | 'done' | 'failed' | 'aborted' | 'interrupted';
  currentPhase: PipelinePhaseNumber | null;
  /**
   * Whether the pipeline is currently awaiting user input. Derived server-side
   * in `pipeline:get-project` for conversation phases so that
   * the frontend can rehydrate the "Aprovar" button state after a main-process
   * restart (see BUG-19).
   */
  awaitingUser?: boolean;
  createdAt: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
  pipelineType?: PipelineType;
  // pipeline:get-project handler enriquece com sprints; pipeline:list-projects nao.
  sprints?: Array<{
    index: number;
    name: string;
    status?: string;
    coderAgentId?: string;
    evaluatorAgentId?: string;
    sprintJsonId?: string;
    sprintId?: string;
    rounds?: number;
    metrics?: Record<string, unknown>;
  }>;
}

// ---- Pipeline Message ----

export interface PipelineMessage {
  role: 'user' | 'assistant';
  content: string;
  toolCalls?: Array<{ tool: string; input: unknown }>;
  attachments?: import('./index').ChatAttachment[];
  metadata?: Record<string, unknown>;
  sprintIndex?: number;
  roundIndex?: number;
  agentId?: string;
}

// ---- Pipeline Sprint Message (returned by getSprintHistory) ----

export interface PipelineSprintMessage {
  id: number;
  phaseNumber: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  toolCalls?: Array<{ tool: string; input: unknown }>;
  sprintIndex: number | null;
  roundIndex: number | null;
  agentId: string | null;
  createdAt: string;
}

// ---- Pipeline Reset Preview ----

export interface PipelineResetPreview {
  filesToDelete: string[];
  messagesToDelete: number;
  metricsToDelete: number;
  sprintsAffected: number[];
}

// ---- Pipeline Stream Chunk (discriminated union) ----

export type PipelineStreamChunk =
  | {
      type: 'thinking';
      projectId: string;
      phase: number;
    }
  | {
      type: 'text';
      projectId: string;
      phase: number;
      content: string;
      auditAgentId?: string;
      auditAgentSlug?: string;
    }
  | {
      type: 'tool_call';
      projectId: string;
      phase: number;
      tool: string;
      input?: unknown;
      auditAgentId?: string;
      auditAgentSlug?: string;
    }
  | {
      type: 'tool_result';
      projectId: string;
      phase: number;
      tool: string;
      content?: string;
      isError?: boolean;
    }
  | {
      type: 'done';
      projectId: string;
      phase: number;
    }
  | {
      type: 'error';
      projectId: string;
      phase: number;
      message: string;
    }
  | {
      type: 'usage';
      projectId: string;
      phase: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
      costUsd?: number;
    }
  | {
      type: 'phase_changed';
      projectId: string;
      phase: number;
      phaseName?: string;
      status: string;
      awaitingUser: boolean;
      metadata?: Record<string, unknown>;
    }
  | {
      type: 'sprint_complete';
      projectId: string;
      phase: number;
      sprintIndex: number;
      sprintName: string;
      verdict: string;
      reportPath?: string;
      rounds?: number;
      metrics?: Record<string, unknown>;
    };

// ---- Pipeline Event Types ----

export interface PipelinePhaseChangedEvent {
  projectId: string;
  phase: number | null;
  phaseName?: string;
  status: string;
  awaitingUser: boolean;
  metadata?: Record<string, unknown>;
  currentModel?: string | null;
}

export interface PipelineNotesUpdatedEvent {
  projectId: string;
  path: string;
  content: string;
}

export interface PipelineSprintCompleteEvent {
  projectId: string;
  sprintIndex: number;
  sprintName: string;
  verdict: string;
  reportPath?: string;
  rounds?: number;
  metrics?: Record<string, unknown>;
}

// ---- Pipeline Project Updated Event ----

/**
 * Emitted whenever the engine mutates a harness_projects row through
 * `updateProjectColumns`. Carries only the fields that changed so the
 * frontend can patch the project in its store without a full refetch.
 *
 * Introduced by BUG-21 fix: keeps `project.status` and `project.currentPhase`
 * in sync with backend reality so the UI can derive a single mutually
 * exclusive state (streaming | awaiting-input | paused | done | failed | idle).
 */
export interface PipelineProjectUpdatedEvent {
  projectId: string;
  patch: {
    status?: PipelineProject['status'];
    currentPhase?: PipelinePhaseNumber | null;
  };
}

// ---- Pipeline Metrics ----

export interface PipelineMetricsTotals {
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  costUsd: number;
  durationMs: number;
  toolUses: number;
  apiRequests: number;
}

export interface PipelinePhaseMetrics {
  id: number;
  projectId: string;
  phaseNumber: number;
  sprintIndex?: number;
  phaseName: string;
  agentId: string | null;
  status: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  durationMs: number;
  toolUses: number;
  apiRequests: number;
  model: string | null;
  runtime: string | null;
  startedAt: string | null;
  completedAt: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  /**
   * SPEC-005 Sprint 4: count of times this phase ran with unknown cost
   * (provider did not report usage or has no pricing entry).
   * Added in DB migration vNN-unknown-cost-tracking.ts.
   */
  unknownCostCount?: number;
}

export interface RoundDetail {
  roundNumber: number;
  verdict: string | null;
  feedbackSummary: string | null;
  coderModel: string | null;
  evaluatorModel: string | null;
  coderInputTokens: number;
  coderOutputTokens: number;
  coderCostUsd: number;
  coderDurationMs: number;
  evaluatorInputTokens: number;
  evaluatorOutputTokens: number;
  evaluatorCostUsd: number;
  evaluatorDurationMs: number;
  startedAt: string | null;
  completedAt: string | null;
}

export interface PipelineMetricsResult {
  totals: PipelineMetricsTotals;
  cloudCost: number;
  localCost: number;
  phases: PipelinePhaseMetrics[];
  sprintPhases: PipelinePhaseMetrics[];
  /** Map of agent_id -> display name (for UI labels). */
  agentNames: Record<string, string>;
}

// ---- RepoManifest ----
// Copia do tipo definido em electron/main/repo-profiler.ts.
// O renderer nao pode importar de electron/main, entao mantemos uma copia aqui.

export interface RepoManifest {
  /** Caminho absoluto do projeto auditado. */
  projectPath: string;
  /** Linguagem principal detectada. */
  language: string;
  /** Framework detectado. */
  framework: string;
  /** Timestamp ISO da varredura. */
  scannedAt: string;
  /** Total de arquivos encontrados (incluindo skippados por tamanho). */
  totalFiles: number;
  /** Arquivos que receberam ao menos uma role. */
  classifiedFiles: number;
  /** Diretorios que foram ignorados durante a varredura. */
  ignoredDirs: string[];
  /** Mapa de role -> array de caminhos relativos ao projectPath. */
  filesByRole: Record<string, string[]>;
  /** Path absoluto do SecurityScan-*.json mais recente, ou null. */
  previousScan: string | null;
  /** Arquivos ignorados por excederem o limite de tamanho configurado. */
  skippedLargeFiles?: Array<{ path: string; sizeBytes: number }>;
}

// ---- Pipeline Audit Agent Progress Event ----

export interface PipelineAuditAgentProgressEvent {
  projectId: string;
  agentId: string;
  slug: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  filesAnalyzed: number;
  additionalFilesAfterStart: number;
  toolCallsCount: number;
  costUsd: number;
  durationMs: number;
  findingsCount?: number;
  model?: string | null;
  agentName?: string;
  runtime?: 'cloud' | 'local' | 'external' | 'codex' | 'zai' | 'minimax-tp' | 'kimi' | null;
}

// ---- Audit Agent State (multi-panel security audit) ----

export interface AuditAgentState {
  agentId: string;
  slug: string;
  name: string;
  model: string | null;
  runtime?: 'cloud' | 'local' | 'external' | 'codex' | 'zai' | 'minimax-tp' | 'kimi' | null;
  status: 'queued' | 'running' | 'completed' | 'failed';
  streamContent: string;
  toolCalls: Array<{ tool: string; input: unknown }>;
  filesAnalyzed: number;
  additionalFilesAfterStart: number;
  toolCallsCount: number;
  costUsd: number;
  durationMs: number;
  findingsCount?: number;
  startedAt?: number;
  completedAt?: number;
}

export type AuditPanelSlots = readonly [string | null, string | null, string | null];

// ---- Role + ROLE_METADATA ----
// Copia do tipo definido em electron/main/repo-profiler.ts.

export type Role =
  | 'auth'
  | 'query'
  | 'crypto'
  | 'route'
  | 'middleware'
  | 'template'
  | 'async'
  | 'error-handling'
  | 'config'
  | 'migration';

export const ROLE_METADATA: Record<Role, {
  label: string;
  description: string;
  threshold: number;
  samplePatterns: string[];
}> = {
  auth: { label: 'Auth', description: 'Arquivos com logica de autenticacao', threshold: 2, samplePatterns: ['session', 'token', 'jwt.verify', 'bcrypt'] },
  query: { label: 'Query', description: 'Arquivos com queries de banco', threshold: 1, samplePatterns: ['SELECT', '.query(', 'prisma.', 'findOne'] },
  crypto: { label: 'Crypto', description: 'Arquivos com operacoes criptograficas', threshold: 2, samplePatterns: ['crypto.', 'createHash', 'encrypt', 'pbkdf2'] },
  route: { label: 'Route', description: 'Arquivos de rotas/handlers HTTP', threshold: 2, samplePatterns: ['router.', 'app.get(', '@Get(', '@Post('] },
  middleware: { label: 'Middleware', description: 'Arquivos com middlewares ou interceptors', threshold: 2, samplePatterns: ['middleware', 'next()', 'cors(', 'helmet('] },
  template: { label: 'Template', description: 'Arquivos de template/render HTML', threshold: 1, samplePatterns: ['innerHTML', 'dangerouslySetInnerHTML', '<%', '{{'] },
  async: { label: 'Async', description: 'Arquivos com codigo assincrono pesado', threshold: 5, samplePatterns: ['async', 'await', 'Promise.', 'setTimeout'] },
  'error-handling': { label: 'Error Handling', description: 'Arquivos com try/catch ou throw. NAO significa arquivos com bugs.', threshold: 3, samplePatterns: ['try {', 'catch (', 'throw new', 'Error('] },
  config: { label: 'Config', description: 'Arquivos de configuracao (env, config, settings)', threshold: 1, samplePatterns: ['.env', 'config.json', 'settings.json'] },
  migration: { label: 'Migration', description: 'Arquivos de migration de banco', threshold: 1, samplePatterns: ['migrations/', 'CREATE TABLE', 'ALTER TABLE'] },
};

// ---- SecurityAgentStatusEvent ----

export interface SecurityAgentStatusEvent {
  projectId: string;
  agentId: string;
  agentName: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  findingsCount?: number;
  error?: string;
}

// ---- SecuritySummary ----

export interface SecuritySummary {
  totalFindings?: number;
  bySeverity?: {
    critical?: number;
    high?: number;
    medium?: number;
    low?: number;
  };
  removedByValidator?: number;
  confirmedFindings?: number;
  resolved?: number;
  partiallyResolved?: number;
  unresolved?: number;
}
