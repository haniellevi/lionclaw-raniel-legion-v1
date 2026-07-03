import type { PhaseDefinition } from '@/types/pipeline';

export function isActiveSidebarEntry(ps: {
  isStreaming: boolean;
  phaseStatus: string;
}): boolean {
  return ps.isStreaming || ps.phaseStatus === 'running';
}

// Deriva o label "Fase N - nome" (hifen, sem em-dash) a partir do numero da fase
// e da lista de fases do tipo do pipeline (I3). Sem fase corrente, cai no status
// ou em 'Aguardando'. Fase fora da lista (ou lista vazia) cai em "Fase N".
export function getPhaseLabel(
  currentPhase: number | null,
  phaseStatus: string,
  phases: readonly PhaseDefinition[],
): string {
  if (currentPhase === null) return phaseStatus || 'Aguardando';
  const def = phases.find((p) => p.number === currentPhase);
  return def ? `Fase ${currentPhase} - ${def.name}` : `Fase ${currentPhase}`;
}
