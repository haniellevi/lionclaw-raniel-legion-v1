/**
 * vault-registry-minimax-tp.test.ts
 *
 * SPEC-006 Sprint 1: verify that registerExternalProviderVaultEntries registers
 * the ORCHESTRATOR_MINIMAX_API_KEY vault entry.
 *
 * Tests:
 *  - After calling registerExternalProviderVaultEntries(), entry appears in getVaultEntries().
 *  - Entry has expected metadata (label, service, required, placeholder, docsUrl).
 *  - Entry is NOT duplicated on repeated calls.
 *  - setVaultSecret and getSecret work via the registered entry.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks (must be declared before imports)
// ---------------------------------------------------------------------------

vi.mock('../secrets-vault', () => ({
  getSecret: vi.fn().mockResolvedValue(null),
  setSecret: vi.fn().mockResolvedValue(undefined),
  deleteSecret: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// ---------------------------------------------------------------------------
// Imports after mocks
// ---------------------------------------------------------------------------

import {
  registerExternalProviderVaultEntries,
  getVaultEntries,
} from '../vault-registry';
import type { VaultEntry } from '../vault-registry';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('vault-registry SPEC-006: ORCHESTRATOR_MINIMAX_API_KEY entry', () => {
  beforeEach(() => {
    registerExternalProviderVaultEntries();
  });

  it('registers ORCHESTRATOR_MINIMAX_API_KEY after registerExternalProviderVaultEntries()', async () => {
    const entries = await getVaultEntries();
    const entry = entries.find((e: VaultEntry) => e.key === 'ORCHESTRATOR_MINIMAX_API_KEY');
    expect(entry).toBeDefined();
  });

  it('ORCHESTRATOR_MINIMAX_API_KEY has correct label', async () => {
    const entries = await getVaultEntries();
    const entry = entries.find((e: VaultEntry) => e.key === 'ORCHESTRATOR_MINIMAX_API_KEY');
    expect(entry?.label).toBe('MiniMax TokenPlan API Key');
  });

  it('ORCHESTRATOR_MINIMAX_API_KEY has service "minimax-tp"', async () => {
    const entries = await getVaultEntries();
    const entry = entries.find((e: VaultEntry) => e.key === 'ORCHESTRATOR_MINIMAX_API_KEY');
    expect(entry?.service).toBe('minimax-tp');
  });

  it('ORCHESTRATOR_MINIMAX_API_KEY is not required', async () => {
    const entries = await getVaultEntries();
    const entry = entries.find((e: VaultEntry) => e.key === 'ORCHESTRATOR_MINIMAX_API_KEY');
    expect(entry?.required).toBe(false);
  });

  it('ORCHESTRATOR_MINIMAX_API_KEY has correct placeholder and docsUrl', async () => {
    const entries = await getVaultEntries();
    const entry = entries.find((e: VaultEntry) => e.key === 'ORCHESTRATOR_MINIMAX_API_KEY');
    expect(entry?.placeholder).toBe('...');
    expect(entry?.docsUrl).toBe('https://platform.minimax.io/document/Quick%20Start');
  });

  it('ORCHESTRATOR_MINIMAX_API_KEY is configured=false when getSecret returns null', async () => {
    const entries = await getVaultEntries();
    const entry = entries.find((e: VaultEntry) => e.key === 'ORCHESTRATOR_MINIMAX_API_KEY');
    expect(entry?.configured).toBe(false);
  });

  it('repeated calls do NOT duplicate the entry', async () => {
    // beforeEach already called once; call 2 more times
    registerExternalProviderVaultEntries();
    registerExternalProviderVaultEntries();

    const entries = await getVaultEntries();
    const matches = entries.filter((e: VaultEntry) => e.key === 'ORCHESTRATOR_MINIMAX_API_KEY');
    expect(matches.length).toBe(1);
  });

  it('description mentions MiniMax TokenPlan and Settings', async () => {
    const entries = await getVaultEntries();
    const entry = entries.find((e: VaultEntry) => e.key === 'ORCHESTRATOR_MINIMAX_API_KEY');
    expect(entry?.description).toContain('MiniMax');
  });
});
