/**
 * src/components/dynamic-workflow/DynamicWorkflowBuildCard.tsx
 *
 * SM-12: card "criando workflow..." da lista (gerar-e-iniciar NAO-bloqueante). O
 * modal de criacao FECHA na hora; o build segue em background e a lista mostra
 * este card com cronometro ANDANDO ate o pacote ficar pronto (ai o run real
 * aparece e o card some) OU ate falhar (vira estado de erro com motivo + refazer/
 * descartar). Fidelidade visual ao DynamicWorkflowRunCard (zinc-900/borda
 * zinc-700, acento amber; mono so para numero/path).
 *
 * REGRA MAXIMA: o card representa uma OPERACAO em voo, nao um workflow - nao ha
 * plano/sprints/codigo a perder (o run so existe quando o build conclui). Descartar
 * um build FALHO nao apaga nenhum dado de run.
 */
import { useEffect, useState } from 'react';
import { Loader2, AlertCircle, X, RotateCcw } from 'lucide-react';
import type { DynamicWorkflowPendingBuild } from '@/stores/dynamic-workflow-store';

/** Cronometro M:SS / H:MM:SS desde startedAt, atualizado a cada 1s. */
function useElapsedLabel(startedAt: number, active: boolean): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active, startedAt]);
  const total = Math.max(0, Math.floor((now - startedAt) / 1000));
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export interface DynamicWorkflowBuildCardProps {
  build: DynamicWorkflowPendingBuild;
  /** Descarta o card (so para builds 'failed'). */
  onDismiss: (buildId: string) => void;
  /** Refaz o build a partir do card falho (reabre o fluxo de criacao). */
  onRetry: (build: DynamicWorkflowPendingBuild) => void;
}

export function DynamicWorkflowBuildCard({
  build,
  onDismiss,
  onRetry,
}: DynamicWorkflowBuildCardProps) {
  const isBuilding = build.status === 'building';
  const elapsed = useElapsedLabel(build.startedAt, isBuilding);

  return (
    <div
      className={`w-full rounded-xl border px-4 py-3 ${
        isBuilding
          ? 'border-amber-500/30 bg-amber-500/5'
          : 'border-red-500/30 bg-red-500/5'
      }`}
      data-testid={`dwf-build-card-${build.id}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {isBuilding ? (
              <Loader2 size={13} className="shrink-0 animate-spin text-amber-400" />
            ) : (
              <AlertCircle size={13} className="shrink-0 text-red-400" />
            )}
            <span className="truncate text-sm font-semibold text-zinc-100">
              {isBuilding ? 'Criando workflow...' : 'Falha ao criar workflow'}
            </span>
            {isBuilding && (
              <span
                className="ml-1 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 font-mono text-[10px] tabular-nums text-amber-300"
                data-testid={`dwf-build-clock-${build.id}`}
              >
                {elapsed}
              </span>
            )}
          </div>

          <p className="mt-0.5 truncate text-[11px] text-zinc-400">{build.name}</p>
          <p className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">
            {build.projectPath}
          </p>

          {isBuilding ? (
            <p className="mt-1.5 text-[10px] text-zinc-600">
              O builder esta gerando o pacote. O run aparece aqui assim que ficar pronto.
            </p>
          ) : (
            build.error && (
              <p className="mt-1.5 break-words text-[11px] text-red-300/90">
                {build.error}
              </p>
            )
          )}
        </div>

        {/* Build falho: refazer (reabre o fluxo) ou descartar o card. Em voo nao
            ha acao (o build conclui ou falha sozinho; abortar build nao existe -
            o run ainda nao foi criado). */}
        {!isBuilding && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => onRetry(build)}
              title="Refazer"
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 px-2 py-1 text-[11px] text-zinc-300 transition-colors hover:bg-zinc-800"
            >
              <RotateCcw size={12} />
              Refazer
            </button>
            <button
              type="button"
              onClick={() => onDismiss(build.id)}
              title="Descartar"
              className="rounded-lg p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-300"
            >
              <X size={14} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
