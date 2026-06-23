import { useEffect, useMemo } from 'react';
import { Loader2, Pause } from 'lucide-react';
import { useDriveStore } from '@/stores/drive-store';
import { usePipelineStore } from '@/stores/pipeline-store';
import { useAppStore } from '@/stores/app-store';
import { useStreamTimer } from '@/components/chat/useStreamTimer';
import type { DriveState } from '@/types';

/**
 * BackgroundPipeIndicator (B3, SPEC chat-repo-codegraph Parte B).
 *
 * Chip compacto na linha do input do ChatPage, visivel quando EXISTE drive com
 * driver='orchestrator' e status driving/awaiting-human. Mostra
 * "<nome do projeto> - Fase N" (+ "aguardando voce" em awaiting-human), com
 * Loader2 girando (driving) ou icone de pausa (awaiting-human) e o reloginho
 * de elapsed DERIVADO de DriveState.startedAt (padrao I4 via useStreamTimer:
 * tick 1s, sobrevive a navegacao/remount). Clique navega pro pipeline
 * (setActiveProject + setPage), mesmo destino do card "Pipelines ativos" do
 * painel de Atividade (que este chip COMPLEMENTA; o painel pode estar fechado).
 *
 * Dados: drive-store (hidratado + drive:state-changed global) e pipeline-store
 * (fase atual). O renderer e READ-ONLY sobre startedAt (so deriva o elapsed).
 * Multiplos drives ativos: mostra o mais recente + badge "+N".
 * Sem drive: retorna null (chat identico ao atual, zero render extra).
 */

export interface ActiveDriveEntry {
  projectId: string;
  drive: DriveState;
}

/** Epoch ms de um startedAt ISO, ou null se ausente/invalido (graceful). */
export function parseStartedAt(startedAt: string | undefined): number | null {
  if (!startedAt) return null;
  const ms = Date.parse(startedAt);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Filtra os drives DIRIGIDOS pelo orquestrador (driving/awaiting-human) e
 * ordena do mais recente pro mais antigo (startedAt desc; drives legados sem
 * startedAt vao pro fim). Exportado puro para teste.
 */
export function selectActiveDrives(
  drives: Map<string, DriveState | null>,
): ActiveDriveEntry[] {
  const entries: ActiveDriveEntry[] = [];
  for (const [projectId, drive] of drives) {
    if (
      drive &&
      drive.driver === 'orchestrator' &&
      (drive.status === 'driving' || drive.status === 'awaiting-human')
    ) {
      entries.push({ projectId, drive });
    }
  }
  entries.sort(
    (a, b) =>
      (parseStartedAt(b.drive.startedAt) ?? 0) -
      (parseStartedAt(a.drive.startedAt) ?? 0),
  );
  return entries;
}

export function BackgroundPipeIndicator() {
  const drives = useDriveStore((s) => s.drives);
  const loadDrive = useDriveStore((s) => s.loadDrive);
  const projects = usePipelineStore((s) => s.projects);
  const projectStates = usePipelineStore((s) => s.projectStates);
  const setActiveProject = usePipelineStore((s) => s.setActiveProject);
  const setPage = useAppStore((s) => s.setPage);

  // Hidratacao best-effort: o card do painel de Atividade pode estar fechado e
  // o mapa do drive-store comeca vazio apos reload. Consulta (read-only, via
  // drive:get-state) so os projetos nao-terminais ainda ausentes do mapa, pra
  // drives persistidos (ex.: recovery awaiting-human pos-boot) aparecerem.
  const candidateIdsKey = useMemo(
    () =>
      projects
        .filter((p) => p.status === 'running' || p.status === 'paused')
        .map((p) => p.id)
        .join(','),
    [projects],
  );
  useEffect(() => {
    if (!candidateIdsKey) return;
    const known = useDriveStore.getState().drives;
    for (const id of candidateIdsKey.split(',')) {
      if (!known.has(id)) void loadDrive(id);
    }
  }, [candidateIdsKey, loadDrive]);

  const activeDrives = useMemo(() => selectActiveDrives(drives), [drives]);
  const top: ActiveDriveEntry | null = activeDrives[0] ?? null;

  // Reloginho I4: elapsed DERIVADO do startedAt persistido (nao captura o agora
  // no mount), entao navegar e voltar nao zera. Drive sem startedAt (legado):
  // active=false -> label '' -> chip sem relogio (graceful).
  const startedAtMs = top ? parseStartedAt(top.drive.startedAt) : null;
  const elapsed = useStreamTimer(top !== null && startedAtMs !== null, startedAtMs);

  // Sem drive dirigido: chip some; chat identico ao atual (B3-AC2).
  if (!top) return null;

  const project = projects.find((p) => p.id === top.projectId);
  const name = project?.name ?? top.projectId;
  const phase =
    projectStates.get(top.projectId)?.currentPhase ?? project?.currentPhase ?? null;
  const awaiting = top.drive.status === 'awaiting-human';
  const label = phase !== null ? `${name} - Fase ${phase}` : name;
  const extraCount = activeDrives.length - 1;

  return (
    <button
      type="button"
      data-testid="background-pipe-indicator"
      onClick={() => {
        setActiveProject(top.projectId);
        setPage('pipeline');
      }}
      title={
        awaiting
          ? `O orquestrador aguarda voce em "${name}". Clique para abrir o pipeline.`
          : `O orquestrador esta dirigindo "${name}". Clique para abrir o pipeline.`
      }
      className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-400 hover:bg-amber-500/20 transition-colors min-w-0"
    >
      {awaiting ? (
        <Pause size={10} className="shrink-0" aria-hidden="true" />
      ) : (
        <Loader2 size={10} className="animate-spin shrink-0" aria-hidden="true" />
      )}
      <span className="truncate max-w-[200px]">
        {label}
        {awaiting ? ' - aguardando voce' : ''}
      </span>
      {elapsed ? (
        <span className="font-mono tabular-nums shrink-0">{elapsed}</span>
      ) : null}
      {extraCount > 0 ? (
        <span
          className="shrink-0 rounded-full bg-amber-500/20 px-1 leading-none"
          title={`Mais ${extraCount} drive(s) ativo(s)`}
        >
          +{extraCount}
        </span>
      ) : null}
    </button>
  );
}
