import { useEffect, useRef, useState } from 'react';
import { Zap } from 'lucide-react';

interface TokenCounterProps {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  isStreaming: boolean;
  isCompacting?: boolean;
  /** Label do modelo que compacta (so origem LionClaw). Dispara o badge. */
  compactionModelLabel?: string;
  /** Origem da compactacao: 'lionclaw' mostra badge, 'sdk' nao (SPEC-008 §8). */
  compactionSource?: 'lionclaw' | 'sdk' | null;
  isDreaming?: boolean;
  contextTokens?: number;
  contextWindowTokens?: number;
  compactionThresholdPercent?: number;
  contextSource?: 'estimate' | 'provider';
  /** Custo calculado no main process via pricing:calculate IPC.
   *  0       -> "Local · $0"
   *  null    -> omite linha de custo (custom sem pricing)
   *  undefined -> omite linha de custo (ainda nao calculado)
   *  > 0     -> formato USD (<$0.001, ~$0.001-0.01, ~$.XXX)
   */
  costUsd?: number | null;
}

function useAnimatedCounter(target: number, duration = 200): number {
  const [display, setDisplay] = useState(0);
  const startRef = useRef(0);
  const startTimeRef = useRef(0);
  const rafRef = useRef<number>(0);

  useEffect(() => {
    startRef.current = display;
    startTimeRef.current = performance.now();

    const animate = (now: number) => {
      const elapsed = now - startTimeRef.current;
      const progress = Math.min(elapsed / duration, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      const value = Math.round(startRef.current + (target - startRef.current) * eased);
      setDisplay(value);
      if (progress < 1) {
        rafRef.current = requestAnimationFrame(animate);
      }
    };

    rafRef.current = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(rafRef.current);
  }, [target, duration]);

  return display;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 10_000) return `${(tokens / 1_000).toFixed(1)}K`;
  if (tokens >= 1_000) return tokens.toLocaleString();
  return String(tokens);
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function contextTone(percent: number, threshold: number): {
  text: string;
  fill: string;
  border: string;
} {
  if (percent >= threshold) {
    return {
      text: 'text-red-300',
      fill: 'bg-red-500',
      border: 'border-red-500/40',
    };
  }
  if (percent >= Math.max(55, threshold - 15)) {
    return {
      text: 'text-amber-300',
      fill: 'bg-amber-500',
      border: 'border-amber-500/40',
    };
  }
  return {
    text: 'text-emerald-300',
    fill: 'bg-emerald-500',
    border: 'border-emerald-500/40',
  };
}

function formatCostDisplay(costUsd: number): string {
  if (costUsd < 0.001) return '<$0.001';
  if (costUsd < 0.01) return `~$${costUsd.toFixed(4)}`;
  return `~$${costUsd.toFixed(3)}`;
}

/**
 * Gate do badge de compactacao (SPEC-008 §8 / §13.5). Exibe o badge APENAS
 * quando a compactacao e do proprio LionClaw E ja temos um label de modelo.
 * Compactacao nativa do SDK (source:'sdk') nunca exibe badge — preserva o
 * indicador "compactando" cru.
 */
export function shouldShowCompactionBadge(
  compactionSource: 'lionclaw' | 'sdk' | null | undefined,
  compactionModelLabel: string | undefined,
): boolean {
  return compactionSource === 'lionclaw' && Boolean(compactionModelLabel);
}

export function TokenCounter({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheCreationTokens,
  isStreaming,
  isCompacting,
  compactionModelLabel,
  compactionSource,
  isDreaming,
  contextTokens,
  contextWindowTokens,
  compactionThresholdPercent,
  contextSource,
  costUsd,
}: TokenCounterProps) {
  const animatedInput = useAnimatedCounter(inputTokens);
  const animatedOutput = useAnimatedCounter(outputTokens);
  const animatedCacheRead = useAnimatedCounter(cacheReadTokens || 0);
  const animatedCacheCreation = useAnimatedCounter(cacheCreationTokens || 0);
  const animatedContext = useAnimatedCounter(contextTokens || 0);

  const showTokenCounts = inputTokens > 0 || outputTokens > 0;
  const showContextBar = Boolean(contextWindowTokens && contextWindowTokens > 0 && contextTokens !== undefined);
  const showCompactionOnly = Boolean(isCompacting && !showTokenCounts && !showContextBar);
  // Badge so na compactacao do proprio LionClaw com label (nao depende de
  // showCompactionOnly: numa compactacao manual pode haver token counts).
  const showCompactionBadge = shouldShowCompactionBadge(compactionSource, compactionModelLabel);

  if (!showTokenCounts && !showContextBar && !showCompactionOnly && !isDreaming) return null;

  const hasCacheInfo = (cacheReadTokens || 0) > 0 || (cacheCreationTokens || 0) > 0;

  // Determinar display de custo
  let costDisplay: string | null = null;
  if (costUsd === 0) {
    costDisplay = 'Local · $0';
  } else if (typeof costUsd === 'number' && costUsd > 0) {
    costDisplay = formatCostDisplay(costUsd);
  }
  // costUsd === null ou undefined -> omite (costDisplay permanece null)

  const threshold = Math.min(95, Math.max(50, compactionThresholdPercent ?? 70));
  const contextPercent = showContextBar
    ? clampPercent((animatedContext / (contextWindowTokens || 1)) * 100)
    : 0;
  const tone = contextTone(contextPercent, threshold);
  const markerLeft = clampPercent(threshold);

  return (
    <div
      className={`min-w-[280px] max-w-full px-3 py-2 rounded-lg bg-zinc-900/80 border ${
        showContextBar ? tone.border : 'border-zinc-800/50'
      }`}
    >
      <div className="flex items-center gap-3">
        <Zap size={12} className={`text-amber-500 ${isStreaming || isCompacting ? 'animate-pulse' : ''}`} />
        {showTokenCounts && (
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-zinc-500">
            <span>
              <span className="text-zinc-600">in:</span>{' '}
              <span className="text-zinc-400">{formatTokenCount(animatedInput)}</span>
              {hasCacheInfo && (
                <span className="text-zinc-600">
                  {' '}
                  (cache: {formatTokenCount(animatedCacheRead + animatedCacheCreation)})
                </span>
              )}
            </span>
            <span className="text-zinc-700">|</span>
            <span>
              <span className="text-zinc-600">out:</span>{' '}
              <span className="text-zinc-400">{formatTokenCount(animatedOutput)}</span>
            </span>
            {costDisplay !== null && (
              <>
                <span className="text-zinc-700">|</span>
                <span className="text-zinc-500">{costDisplay}</span>
              </>
            )}
          </div>
        )}
        {showCompactionBadge && (
          <span className="bg-amber-500/15 text-amber-400 rounded-full px-2 py-0.5 text-xs flex items-center gap-1.5 font-mono">
            {`⟦ ${compactionModelLabel} ⟧`}
          </span>
        )}
        {showCompactionOnly && (
          <div className="text-[11px] font-mono text-amber-300 animate-pulse">
            compactando
          </div>
        )}
        {isDreaming && (
          <span className="bg-amber-500/15 text-amber-400 rounded-full px-2 py-0.5 text-xs flex items-center gap-1.5">
            Dreaming
            <span className="w-3 h-1 rounded-sm bg-amber-400 animate-pulse" />
          </span>
        )}
      </div>
      {showContextBar && (
        <div className="mt-2 space-y-1">
          <div className="flex items-center justify-between gap-3 text-[10px] font-mono">
            <span className="text-zinc-600">
              ctx:{' '}
              <span className={tone.text}>{formatTokenCount(animatedContext)}</span>
              <span className="text-zinc-700"> / </span>
              <span className="text-zinc-500">{formatTokenCount(contextWindowTokens || 0)}</span>
              {contextSource === 'estimate' && <span className="text-zinc-700"> est</span>}
            </span>
            <span className={isCompacting ? 'text-amber-300 animate-pulse' : 'text-zinc-600'}>
              {isCompacting ? 'compactando' : `${contextPercent.toFixed(0)}%`}
            </span>
          </div>
          <div className="relative h-1.5 rounded-full bg-zinc-800 overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-300 ${tone.fill} ${isCompacting ? 'animate-pulse' : ''}`}
              style={{ width: `${contextPercent}%` }}
            />
            <div
              className="absolute top-0 h-full w-px bg-zinc-200/70"
              style={{ left: `${markerLeft}%` }}
            />
          </div>
        </div>
      )}
      {showCompactionOnly && (
        <div className="mt-2 h-1.5 rounded-full bg-zinc-800 overflow-hidden">
          <div className="h-full w-full rounded-full bg-amber-500 animate-pulse" />
        </div>
      )}
    </div>
  );
}
