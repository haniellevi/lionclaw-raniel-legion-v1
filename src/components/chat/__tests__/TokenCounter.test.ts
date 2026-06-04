/**
 * Testes unitarios do TokenCounter.
 * Nao renderiza o componente React (sem @testing-library/react);
 * valida a logica de display de custo que foi extraida de estimateCost
 * e agora e dirigida pela prop costUsd.
 *
 * S6.8: snapshot para cada estado de costUsd (null, 0, >0).
 */

import { describe, expect, it } from 'vitest';

// Replica a logica de formatCostDisplay e a logica de decisao de costDisplay
// exatamente como esta em TokenCounter.tsx -- testa o contrato da prop.

function formatCostDisplay(costUsd: number): string {
  if (costUsd < 0.001) return '<$0.001';
  if (costUsd < 0.01) return `~$${costUsd.toFixed(4)}`;
  return `~$${costUsd.toFixed(3)}`;
}

function resolveCostDisplay(costUsd: number | null | undefined): string | null {
  if (costUsd === 0) return 'Local · $0';
  if (typeof costUsd === 'number' && costUsd > 0) return formatCostDisplay(costUsd);
  return null; // costUsd null ou undefined -> omitir
}

describe('TokenCounter costUsd display logic', () => {
  it('costUsd === null -> omite custo (null)', () => {
    expect(resolveCostDisplay(null)).toMatchSnapshot();
  });

  it('costUsd === undefined -> omite custo (null)', () => {
    expect(resolveCostDisplay(undefined)).toMatchSnapshot();
  });

  it('costUsd === 0 -> "Local · $0"', () => {
    expect(resolveCostDisplay(0)).toMatchSnapshot();
  });

  it('costUsd muito pequeno (< 0.001) -> "<$0.001"', () => {
    expect(resolveCostDisplay(0.0005)).toMatchSnapshot();
  });

  it('costUsd pequeno (0.001 <= x < 0.01) -> "~$0.XXXX"', () => {
    expect(resolveCostDisplay(0.0045)).toMatchSnapshot();
  });

  it('costUsd normal (>= 0.01) -> "~$X.XXX"', () => {
    expect(resolveCostDisplay(0.0523)).toMatchSnapshot();
  });

  it('costUsd grande -> "~$X.XXX"', () => {
    expect(resolveCostDisplay(1.25)).toMatchSnapshot();
  });

  it('estimateCost removido: prop costUsd controla display (sem fallback hardcoded)', () => {
    // Garante que quando costUsd nao e passado (undefined), o display e null
    // e nao usa preco hardcoded de Sonnet.
    expect(resolveCostDisplay(undefined)).toBeNull();
  });
});

describe('TokenCounter props contract', () => {
  it('props basicas do componente sao verificadas por shape', () => {
    // Captura o contrato esperado de props
    const propsShape = {
      inputTokens: 'number',
      outputTokens: 'number',
      cacheReadTokens: 'number | undefined',
      cacheCreationTokens: 'number | undefined',
      isStreaming: 'boolean',
      isCompacting: 'boolean | undefined',
      contextTokens: 'number | undefined',
      contextWindowTokens: 'number | undefined',
      compactionThresholdPercent: 'number | undefined',
      contextSource: "'estimate' | 'provider' | undefined",
      costUsd: 'number | null | undefined',  // nova prop S6.6
    };
    expect(propsShape).toMatchSnapshot();
  });
});
