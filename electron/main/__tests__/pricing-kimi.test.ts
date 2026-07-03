/**
 * pricing-kimi.test.ts
 *
 * SPEC-011 §6.4 / §13: the two native-Kimi model ids must have a real entry in
 * the top-level `MODEL_PRICING` table.
 *
 * WHY `> 0` IS THE DIRECT PROOF (NOT redundant with hasKnownPricing): neither
 * 'kimi-for-coding' nor 'kimi-k2.7-code' contains the substrings
 * opus/haiku/sonnet/claude, so WITHOUT a MODEL_PRICING entry `calculateCost`
 * falls through to the zero-fallback (pricing.ts) and returns 0. A strictly
 * positive cost is therefore the load-bearing assertion that the entry landed.
 */

import { describe, it, expect } from 'vitest';
import { calculateCost, hasKnownPricing } from '../pricing';

describe('pricing - Kimi native runtime entries (SPEC-011 §6.4)', () => {
  it('calculateCost(kimi-for-coding, ...) is strictly positive', () => {
    expect(calculateCost('kimi-for-coding', 1_000_000, 1_000_000)).toBeGreaterThan(0);
  });

  it('calculateCost(kimi-k2.7-code, ...) is strictly positive', () => {
    expect(calculateCost('kimi-k2.7-code', 1_000_000, 1_000_000)).toBeGreaterThan(0);
  });

  it('hasKnownPricing(kimi-for-coding) is true', () => {
    expect(hasKnownPricing('kimi-for-coding')).toBe(true);
  });

  it('hasKnownPricing(kimi-k2.7-code) is true', () => {
    expect(hasKnownPricing('kimi-k2.7-code')).toBe(true);
  });

  it('lookup is case-insensitive (lowercase normalization)', () => {
    // calculateCost / hasKnownPricing lowercase the model before lookup; an
    // uppercased id must resolve to the same entry (non-zero, known).
    expect(hasKnownPricing('Kimi-For-Coding')).toBe(true);
    expect(calculateCost('Kimi-For-Coding', 1_000_000, 1_000_000)).toBeGreaterThan(0);
    expect(hasKnownPricing('KIMI-K2.7-CODE')).toBe(true);
    expect(calculateCost('KIMI-K2.7-CODE', 1_000_000, 1_000_000)).toBeGreaterThan(0);
  });
});
