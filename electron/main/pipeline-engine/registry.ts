/**
 * Pipeline registry — collapses the per-pipelineType `if/else-if` dispatch
 * chains (SPEC v3 §4.2, Sprint 3) into thin wrappers over the pure canonical
 * derivations in `src/types/pipeline.ts`.
 *
 * Before this module, the engine re-coded ~14 phase Sets by hand (AUTO / LOOP /
 * RESETABLE per type) and 7 functions repeated the same 5-branch
 * `if (project.pipelineType === ...)` cadence. The literal Sets were the same
 * failure mode as the phase-14/15 gate bug: a renumbering of a canonical array
 * would silently drift from the hardcoded copy.
 *
 * Now:
 *  - `getAutoPhases` / `getLoopPhases` / `getResetablePhases` delegate to
 *    `autoPhasesOf` / `loopPhasesOf` / `resetablePhasesOf` (single source of
 *    truth = the 5 *_PIPELINE_PHASES arrays).
 *  - `getMaxPhase` delegates to `maxPhaseOf` (INV-11, dynamic).
 *  - `getPhaseName` / `getPhaseAgentId` / `getPhaseArtifactMap` keep their
 *    per-type Record dispatch — these carry reset info / display names that are
 *    NOT derivable from `.type` / `.resetable`.
 *
 * INV-10 (sub-line metrics are NOT phases): the `91` key in `PHASE_NAMES` /
 * `PHASE_AGENT_IDS` is the Spec-Generation validator metric sub-line, not a
 * phase. It is preserved here as a metric constant, never treated as a phase.
 *
 * T-1 / INV-17: `getPhaseAgentId` and `getPhaseNumberForAgent` are re-exported
 * from `index.ts` (and through `phase-helpers.ts`) and keep their OBJECT-FIRST
 * signatures — 13+ test asserts + 11 engine call-sites depend on them.
 */

import type { PhaseDefinition } from '../../../src/types/pipeline';
import {
  SECURITY_PIPELINE_PHASES,
  PIPELINE_PHASES,
  FEATURE_PIPELINE_PHASES,
  ARCHITECTURE_REVIEW_PIPELINE_PHASES,
  DEVELOPMENT_V2_PIPELINE_PHASES,
  autoPhasesOf,
  loopPhasesOf,
  resetablePhasesOf,
  maxPhaseOf,
  getPhaseNumberForAgent as getPhaseNumberForAgentByType,
} from '../../../src/types/pipeline';
import {
  DISCOVERY_AGENT_ID,
  PRD_GENERATOR_ID,
  PRD_VALIDATOR_ID,
  SPRINT_VALIDATOR_ID,
  SPEC_ENRICHER_ID,
  SPEC_BUILDER_ID,
  SPEC_VALIDATOR_ID,
  TECH_DATABASE_ID,
  TECH_BACKEND_ID,
  TECH_FRONTEND_ID,
  TECH_SECURITY_ID,
} from '../seed-agents/index';

// ---------------------------------------------------------------------------
// Artifact map shape (reset info — NOT derivable from the canonical arrays).
// ---------------------------------------------------------------------------

export type PhaseArtifactMapEntry = { files: string[]; fromPhase: number; wipeSprints: boolean };
type PhaseArtifactMap = Record<number, PhaseArtifactMapEntry>;

// ---------------------------------------------------------------------------
// Security pipeline Records
// ---------------------------------------------------------------------------

/** Phase number -> human-readable name (security pipeline). */
export const SECURITY_PHASE_NAMES: Record<number, string> = Object.fromEntries(
  SECURITY_PIPELINE_PHASES.map((p) => [p.number, p.name]),
);

/** Phase number -> agent ID (security pipeline). */
const SECURITY_PHASE_AGENT_IDS: Record<number, string> = Object.fromEntries(
  SECURITY_PIPELINE_PHASES.map((p) => [p.number, p.agentId]),
);

/**
 * Artifact map for security pipeline reset.
 * Files paths are relative to project.projectPath.
 */
const SECURITY_PHASE_ARTIFACT_MAP: PhaseArtifactMap = {
  1: { files: ['.lionclaw/manifest.json'], fromPhase: 1, wipeSprints: true },
  2: { files: [], fromPhase: 2, wipeSprints: true },
  3: { files: [], fromPhase: 3, wipeSprints: true },
  6: { files: [], fromPhase: 6, wipeSprints: true },
  8: { files: [], fromPhase: 8, wipeSprints: true },
  9: { files: [], fromPhase: 9, wipeSprints: false },
};

// ---------------------------------------------------------------------------
// Feature pipeline Records
// ---------------------------------------------------------------------------

/** Phase number -> human-readable name (feature pipeline). */
const FEATURE_PHASE_NAMES: Record<number, string> = Object.fromEntries(
  FEATURE_PIPELINE_PHASES.map((p) => [p.number, p.name]),
);

/** Phase number -> agent ID (feature pipeline). */
const FEATURE_PHASE_AGENT_IDS: Record<number, string> = Object.fromEntries(
  FEATURE_PIPELINE_PHASES.map((p) => [p.number, p.agentId]),
);

/**
 * Artifact map para reset da feature pipeline.
 * Caminhos de arquivo relativos a project.projectPath.
 * O arquivo feature-discovery-notes tem nome dinamico (timestamp), por isso
 * o reset da fase 1 nao pode deletar o arquivo pelo nome, deleta apenas mensagens do DB.
 */
const FEATURE_PHASE_ARTIFACT_MAP: PhaseArtifactMap = {
  1: { files: ['stories-requisitos.md', 'PRD.md', 'SPEC.md'], fromPhase: 1, wipeSprints: true },
  2: { files: ['stories-requisitos.md', 'PRD.md', 'SPEC.md'], fromPhase: 2, wipeSprints: true },
  4: { files: ['PRD.md', 'SPEC.md'], fromPhase: 4, wipeSprints: true },
  9: { files: ['SPEC.md'], fromPhase: 9, wipeSprints: true },
  11: { files: [], fromPhase: 11, wipeSprints: true },
  12: { files: [], fromPhase: 12, wipeSprints: false },
};

// ---------------------------------------------------------------------------
// Architecture-review pipeline Records
// ---------------------------------------------------------------------------

/** Phase number -> human-readable name (architecture-review pipeline). */
export const ARCHITECTURE_PHASE_NAMES: Record<number, string> = Object.fromEntries(
  ARCHITECTURE_REVIEW_PIPELINE_PHASES.map((p) => [p.number, p.name]),
);

/** Phase number -> agent ID (architecture-review pipeline). */
const ARCHITECTURE_PHASE_AGENT_IDS: Record<number, string> = Object.fromEntries(
  ARCHITECTURE_REVIEW_PIPELINE_PHASES.map((p) => [p.number, p.agentId]),
);

/**
 * Artifact map for architecture-review pipeline reset (per SPEC §9 reset table).
 * Files are paths *relative to the runDir* — handler do reset combina com
 * `<runDir>` resolvido via `getArchitectureReviewContext`.
 *
 * Convencao: o nome literal aqui e o stem do basename (sem `<runId>`),
 * porque o reset handler interpola `<runId>` real ao apagar.
 *
 * Reset rules:
 *  - Reset fase 1: deleta tudo do runDir (representado por '*' aqui).
 *  - Reset fase N: deleta artefatos de N..MAX (em §9 da SPEC).
 */
const ARCHITECTURE_PHASE_ARTIFACT_MAP: PhaseArtifactMap = {
  1: { files: ['*'],                                                                                                  fromPhase: 1, wipeSprints: true  },
  2: { files: ['ArchitectureCandidates', 'ArchitectureDiagnosis', 'ArchitectureDecisions', 'SPEC', 'sprints'],         fromPhase: 2, wipeSprints: true  },
  3: { files: ['ArchitectureDiagnosis', 'ArchitectureDecisions', 'SPEC', 'sprints'],                                   fromPhase: 3, wipeSprints: true  },
  4: { files: ['ArchitectureDecisions', 'SPEC', 'sprints'],                                                            fromPhase: 4, wipeSprints: true  },
  5: { files: ['SPEC', 'sprints'],                                                                                     fromPhase: 5, wipeSprints: true  },
  8: { files: ['sprints'],                                                                                             fromPhase: 8, wipeSprints: true  },
  9: { files: [],                                                                                                      fromPhase: 9, wipeSprints: false },
};

// ---------------------------------------------------------------------------
// Development-v2 pipeline Records
// ---------------------------------------------------------------------------

/** Phase number -> human-readable name (development-v2 pipeline). */
const DEV_V2_PHASE_NAMES: Record<number, string> = Object.fromEntries(
  DEVELOPMENT_V2_PIPELINE_PHASES.map((p) => [p.number, p.name]),
);

/** Phase number -> agent ID (development-v2 pipeline). */
const DEV_V2_PHASE_AGENT_IDS: Record<number, string> = Object.fromEntries(
  DEVELOPMENT_V2_PIPELINE_PHASES.map((p) => [p.number, p.agentId]),
);

/**
 * Artifact map for development-v2 pipeline reset.
 * Files paths are relative to the pipeline docs directory
 * (<projectPath>/docs/Docs<pipelineDocsId>/).
 */
const DEV_V2_PHASE_ARTIFACT_MAP: PhaseArtifactMap = {
  1:  { files: [], fromPhase: 1,  wipeSprints: true  },
  2:  { files: [], fromPhase: 2,  wipeSprints: true  },
  3:  { files: [], fromPhase: 3,  wipeSprints: true  },
  // Fase 4 (Design Plan): gera o prompt oficial que a fase 5 enviara ao OD.
  4:  { files: [], fromPhase: 4,  wipeSprints: true  },
  // Fase 5 (Open Design Studio): reset faz o FULL-WIPE do design via
  // wipeOpenDesign (ramo dev-v2 em resetPhase, abaixo): para o daemon, apaga
  // o projeto do sidecar (.od/projects/<id>) e o snapshot do lock
  // (`<docs>/design/`), e ZERA os ponteiros de config (locked,
  // openDesignProjectId, conversationId, initialPromptHash). PRESERVA o
  // `open-design-prompt.md` (fase 4) — ao reabrir, o bootstrap recria
  // projeto+conversa e reinjeta o prompt, gerando o primeiro design do zero.
  // (files:[] aqui porque a delecao real e feita pelo wipeOpenDesign.)
  5:  { files: [], fromPhase: 5,  wipeSprints: true  },
  // Fase 6 (Design Lock auto): nao e resetavel diretamente (fora dos Sets
  // RESETABLE); o full-wipe acontece pelo reset da fase 5 ou via destructiveUnlock.
  6:  { files: [], fromPhase: 5,  wipeSprints: true  },
  7:  { files: [], fromPhase: 7,  wipeSprints: true  },
  8:  { files: [], fromPhase: 8,  wipeSprints: false },
  9:  { files: [], fromPhase: 9,  wipeSprints: false },
  10: { files: [], fromPhase: 10, wipeSprints: false },
  11: { files: [], fromPhase: 11, wipeSprints: false },
  12: { files: [], fromPhase: 12, wipeSprints: true  },
  13: { files: [], fromPhase: 13, wipeSprints: false },
  14: { files: [], fromPhase: 14, wipeSprints: true  },
  15: { files: [], fromPhase: 15, wipeSprints: false },
};

// ---------------------------------------------------------------------------
// Legacy development (dev) pipeline Records
// ---------------------------------------------------------------------------

/**
 * Mapping from a resetable phase number to the artifact files it produced,
 * the minimum phase_number to delete from the DB tables, and whether all
 * harness_sprints for the project should be wiped.
 *
 * File paths are relative to project.projectPath.
 */
const PHASE_ARTIFACT_MAP: PhaseArtifactMap = {
  1: {
    files: ['discovery-notes.md', 'stories-requisitos.md', 'PRD.md', 'SPEC.md'],
    fromPhase: 1,
    wipeSprints: true,
  },
  2: {
    files: ['stories-requisitos.md', 'PRD.md', 'SPEC.md'],
    fromPhase: 2,
    wipeSprints: true,
  },
  4: {
    files: ['PRD.md', 'SPEC.md'],
    fromPhase: 4,
    wipeSprints: true,
  },
  9: {
    files: ['SPEC.md'],
    fromPhase: 9,
    wipeSprints: true,
  },
  11: {
    files: [],
    fromPhase: 11,
    wipeSprints: true,
  },
  12: {
    files: [],
    fromPhase: 12,
    wipeSprints: false,
  },
};

/**
 * Phase number -> human-readable name (legacy dev pipeline).
 * INV-10: `91` is the Spec-Generation validator metric sub-line, NOT a phase.
 */
const PHASE_NAMES: Record<number, string> = {
  1: 'Discovery',
  2: 'PRD Generator (Modo 1)',
  3: 'PRD Validator',
  4: 'PRD Generator (Modo 2)',
  5: 'Tech: Database',
  6: 'Tech: Backend',
  7: 'Tech: Frontend',
  8: 'Tech: Security',
  9: 'Spec Generation',
  91: 'Spec Generation (Validator)',
  10: 'Spec Enricher',
  11: 'Planner',
  12: 'Sprint Validator',
  13: 'Coder',
  14: 'Evaluator',
};

/**
 * Phase number -> agent id used for that phase (legacy dev pipeline).
 * INV-10: `91` is the Spec-Generation validator metric sub-line, NOT a phase.
 */
const PHASE_AGENT_IDS: Record<number, string> = {
  1: DISCOVERY_AGENT_ID,
  2: PRD_GENERATOR_ID,
  3: PRD_VALIDATOR_ID,
  4: PRD_GENERATOR_ID,
  5: TECH_DATABASE_ID,
  6: TECH_BACKEND_ID,
  7: TECH_FRONTEND_ID,
  8: TECH_SECURITY_ID,
  9: SPEC_BUILDER_ID,
  91: SPEC_VALIDATOR_ID,
  10: SPEC_ENRICHER_ID,
  11: 'harness-planner',
  12: SPRINT_VALIDATOR_ID,
  13: 'harness-coder',
  14: 'harness-evaluator',
};

export { PHASE_NAMES, PHASE_AGENT_IDS };

// ---------------------------------------------------------------------------
// Dispatch wrappers (collapsed if/else-if chains).
//
// The auto/loop/resetable wrappers delegate to the pure canonical derivations
// in pipeline.ts — the file-local literal Sets are gone (single source of
// truth). The name/agentId/artifact wrappers keep their per-type Record
// dispatch (reset/display info not derivable from .type/.resetable).
// ---------------------------------------------------------------------------

/**
 * Returns the phase definitions array for the given project.
 * Security projects use SECURITY_PIPELINE_PHASES; feature projects use FEATURE_PIPELINE_PHASES;
 * architecture-review projects use ARCHITECTURE_REVIEW_PIPELINE_PHASES;
 * development-v2 projects use DEVELOPMENT_V2_PIPELINE_PHASES;
 * all others use PIPELINE_PHASES.
 */
export function getPhasesForProject(project: { pipelineType?: string }): readonly PhaseDefinition[] {
  if (project.pipelineType === 'security') return SECURITY_PIPELINE_PHASES;
  if (project.pipelineType === 'feature') return FEATURE_PIPELINE_PHASES;
  if (project.pipelineType === 'architecture-review') return ARCHITECTURE_REVIEW_PIPELINE_PHASES;
  if (project.pipelineType === 'development-v2') return DEVELOPMENT_V2_PIPELINE_PHASES;
  return PIPELINE_PHASES;
}

/** Returns the auto-advance phase set for the given project. */
export function getAutoPhases(project: { pipelineType?: string }): Set<number> {
  return autoPhasesOf(project.pipelineType);
}

/** Returns the loop phase set for the given project. */
export function getLoopPhases(project: { pipelineType?: string }): Set<number> {
  return loopPhasesOf(project.pipelineType);
}

/**
 * Returns the resetable phase set for the given project.
 * For development-v2, the resetable set depends on whether the Design Lock has
 * been applied (config.openDesign.locked === true). resetablePhasesOf ignores
 * the lock flag for the other four types.
 */
export function getResetablePhases(
  project: { pipelineType?: string; config?: { openDesign?: { locked?: boolean } } },
): Set<number> {
  return resetablePhasesOf(project.pipelineType, project.config?.openDesign?.locked === true);
}

/** Returns the human-readable name for a phase in the context of the given project. */
export function getPhaseName(phaseNumber: number, project: { pipelineType?: string } | undefined): string | undefined {
  if (!project) return PHASE_NAMES[phaseNumber];
  if (project.pipelineType === 'security') return SECURITY_PHASE_NAMES[phaseNumber];
  if (project.pipelineType === 'feature') return FEATURE_PHASE_NAMES[phaseNumber];
  if (project.pipelineType === 'architecture-review') return ARCHITECTURE_PHASE_NAMES[phaseNumber];
  if (project.pipelineType === 'development-v2') return DEV_V2_PHASE_NAMES[phaseNumber];
  return PHASE_NAMES[phaseNumber];
}

/**
 * Resolve a phase number by agentId for the project's pipeline type.
 * Returns undefined if no phase uses that agent.
 *
 * Use this instead of hardcoding phase numbers like `pipelineType === 'security' ? 8 : 11`.
 * Single source of truth: the *_PIPELINE_PHASES arrays in src/types/pipeline.ts.
 */
export function getPhaseNumberForAgent(
  project: { pipelineType?: string },
  agentId: string,
): number | undefined {
  // T-1 / INV-17: the engine's re-exported symbol keeps its OBJECT-FIRST
  // signature (13+ asserts + 11 call-sites depend on it). It is now a thin
  // adapter over the single canonical string-first implementation in
  // pipeline.ts — one implementation, two argument shapes.
  return getPhaseNumberForAgentByType(project.pipelineType, agentId);
}

/** Returns the agent ID for a phase in the context of the given project. */
export function getPhaseAgentId(phaseNumber: number, project: { pipelineType?: string }): string | undefined {
  if (project.pipelineType === 'security') return SECURITY_PHASE_AGENT_IDS[phaseNumber];
  if (project.pipelineType === 'feature') return FEATURE_PHASE_AGENT_IDS[phaseNumber];
  if (project.pipelineType === 'architecture-review') return ARCHITECTURE_PHASE_AGENT_IDS[phaseNumber];
  if (project.pipelineType === 'development-v2') return DEV_V2_PHASE_AGENT_IDS[phaseNumber];
  return PHASE_AGENT_IDS[phaseNumber];
}

/** Returns the artifact map entry for a phase in the context of the given project. */
export function getPhaseArtifactMap(
  phaseNumber: number,
  project: { pipelineType?: string },
): PhaseArtifactMapEntry | undefined {
  if (project.pipelineType === 'security') return SECURITY_PHASE_ARTIFACT_MAP[phaseNumber];
  if (project.pipelineType === 'feature') return FEATURE_PHASE_ARTIFACT_MAP[phaseNumber];
  if (project.pipelineType === 'architecture-review') return ARCHITECTURE_PHASE_ARTIFACT_MAP[phaseNumber];
  if (project.pipelineType === 'development-v2') return DEV_V2_PHASE_ARTIFACT_MAP[phaseNumber];
  return PHASE_ARTIFACT_MAP[phaseNumber];
}

/** Returns the maximum phase number for the given project type (INV-11, dynamic). */
export function getMaxPhase(project: { pipelineType?: string }): number {
  return maxPhaseOf(project.pipelineType);
}
