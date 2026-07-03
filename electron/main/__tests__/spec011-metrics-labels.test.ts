/**
 * spec011-metrics-labels.test.ts
 *
 * SPEC-011 S10 - low-cardinality metric-label guard, in DOCUMENTED-SKIP form.
 *
 * SCOPE CEILING (read first): SPEC-011 §11 implements the Kimi/Codex rollout
 * FULL in the worktree with golden tests and NO separate spike/canary phase -
 * it SUPERSEDES the SPEC-009 §12 canary-metrics rollout. There is NO
 * codex-runtime/ metrics module in the v1 scope, and the merged tree ships none
 * (verified: electron/main/codex-runtime/ has no metric-emission API). So the
 * EXPECTED state of this file is the documented `it.skip` form for the
 * metrics-module cases, plus ONE active guard.
 *
 * This test MUST NOT assert the EXISTENCE of a metrics module SPEC-011 never
 * scoped, and MUST NOT grow into requiring one. It is a guard, not a
 * requirement (the canary-metrics table lives in the SPEC-009 phase that
 * SPEC-011 §0.1+§11 supersede - thin grounding, kept strictly as the skip
 * guard).
 *
 * Implements: SPEC-009 §12 (labels de baixa cardinalidade); SPEC-011 §11
 * (rollout full, sem canary), §12.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const MAIN = join(__dirname, '..');
const CODEX_RUNTIME = join(MAIN, 'codex-runtime');

// Low-cardinality axes that ARE permitted as metric labels (SPEC-009 §12).
const LOW_CARDINALITY_AXES = [
  'surface',
  'implementation',
  'mcpProfile',
  'os',
  'model',
  'pipelineType',
] as const;

// High-cardinality identifiers that must NEVER be emitted as a metric label
// (they belong in logs/audit only - SPEC-009 §12).
const HIGH_CARDINALITY_IDS = [
  'projectId',
  'phaseNumber',
  'agentId',
  'runId',
  'threadId',
  'turnId',
] as const;

// Recognized metric-emission call signatures. If a metrics module ever ships,
// these are what a label-bearing emit would look like.
const METRIC_EMIT_PATTERNS = [
  /recordMetric\s*\(/,
  /emitMetric\s*\(/,
  /incrementCounter\s*\(/,
  /observeHistogram\s*\(/,
  /metrics?\.(counter|gauge|histogram|increment|observe)\s*\(/,
];

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) {
      if (e === '__tests__' || e === '__fixtures__') continue;
      out.push(...walk(p));
    } else if (p.endsWith('.ts')) {
      out.push(p);
    }
  }
  return out;
}

function codexRuntimeSources(): string[] {
  return walk(CODEX_RUNTIME).map((f) => readFileSync(f, 'utf8'));
}

function hasMetricEmission(): boolean {
  return codexRuntimeSources().some((src) =>
    METRIC_EMIT_PATTERNS.some((re) => re.test(src)),
  );
}

describe('SPEC-011 §11 / SPEC-009 §12: metric-label cardinality guard', () => {
  // ONE active guard: high-cardinality identifiers are confined to logs/audit
  // and never emitted as a metric label. In v1 (no metrics module) the proof is
  // that the codex-runtime tree emits NO metrics at all, so no high-cardinality
  // id can leak into a metric label. If a metrics module is ever added, the
  // it.skip cases below promote to active subset checks.
  it('high-cardinality ids are never emitted as a metric label (no metrics module in v1)', () => {
    const sources = codexRuntimeSources();
    // The merged tree must not contain any metric-emission API in codex-runtime
    // (SPEC-011 §11 ships no metrics module). This is what keeps the
    // high-cardinality ids in logs/audit only.
    const emittingMetrics = hasMetricEmission();
    expect(
      emittingMetrics,
      'codex-runtime ships a metrics-emission API but SPEC-011 §11 scoped none; ' +
        'promote the it.skip cases to active label-subset checks if this is intentional',
    ).toBe(false);

    // Sanity: the high-cardinality identifiers, where they appear at all, live
    // in non-metric contexts. With no metric emit API present this holds
    // vacuously; the guard documents the invariant for future readers.
    expect(sources.length).toBeGreaterThan(0);
    expect(HIGH_CARDINALITY_IDS.length).toBeGreaterThan(0);
  });

  // The following are the metrics-module label-subset cases. They are
  // DOCUMENTED-SKIP because SPEC-011 §11 ships the rollout FULL with no canary
  // phase and scopes NO metrics module into v1 (it supersedes the SPEC-009 §12
  // canary-metrics rollout). They MUST NOT be promoted to a requirement that a
  // metrics module exists.
  it.skip('[skip: SPEC-011 §11 supersedes SPEC-009 §12 canary; no metrics module in v1] metric label keys are a subset of the low-cardinality axes', () => {
    // If S8 had shipped a Codex-canary metrics module, this would assert its
    // emitted label keys are a subset of LOW_CARDINALITY_AXES.
    expect(LOW_CARDINALITY_AXES).toContain('surface');
  });

  it.skip('[skip: SPEC-011 §11 supersedes SPEC-009 §12 canary; no metrics module in v1] no high-cardinality id is used as a metric label key', () => {
    // If a metrics module existed, this would assert none of HIGH_CARDINALITY_IDS
    // appears as a label key on any emitted metric.
    expect(HIGH_CARDINALITY_IDS).toContain('projectId');
  });
});
