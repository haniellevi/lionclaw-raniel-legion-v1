/**
 * SPEC-011 S9 - official-config tests.
 *
 * Asserts the centralized read of the 5 codexOfficial* settings + the single per-surface selection
 * predicate. `getSetting` is MOCKED so NO native better-sqlite3/node-pty loads (GROUND-TRUTH §8 ABI
 * note). Each case sets the mock map, re-reads, and asserts defaults / CSV parsing / isSurfaceOfficial.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- Mock logger + db (getSetting) so NO native dep loads ----
const settingsMap = new Map<string, string>();
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../db', () => ({
  getSetting: (key: string): string | undefined => settingsMap.get(key),
}));

import {
  readCodexOfficialConfig,
  isSurfaceOfficial,
  toFactorySettings,
} from '../official-config';

beforeEach(() => {
  settingsMap.clear();
});

describe('readCodexOfficialConfig defaults', () => {
  it('(a) absent keys => disabled, official-app-server, empty surfaces, fallback true, canary 0', () => {
    const cfg = readCodexOfficialConfig();
    expect(cfg.enabled).toBe(false);
    expect(cfg.driver).toBe('official-app-server');
    expect(cfg.surfaces.size).toBe(0);
    expect(cfg.fallbackToBridge).toBe(true);
    expect(cfg.canaryPercent).toBe(0);
  });

  it('(d) codex_official_fallback_to_bridge="false" => fallbackToBridge false', () => {
    settingsMap.set('codex_official_fallback_to_bridge', 'false');
    expect(readCodexOfficialConfig().fallbackToBridge).toBe(false);
  });

  it('any value other than "false" keeps fallbackToBridge true (default-on semantics)', () => {
    settingsMap.set('codex_official_fallback_to_bridge', 'true');
    expect(readCodexOfficialConfig().fallbackToBridge).toBe(true);
    settingsMap.set('codex_official_fallback_to_bridge', 'whatever');
    expect(readCodexOfficialConfig().fallbackToBridge).toBe(true);
  });

  it('(e) canaryPercent parses an int', () => {
    settingsMap.set('codex_official_canary_percent', '37');
    expect(readCodexOfficialConfig().canaryPercent).toBe(37);
  });

  it('honors an explicit driver string', () => {
    settingsMap.set('codex_official_driver', 'official-sdk-ts');
    expect(readCodexOfficialConfig().driver).toBe('official-sdk-ts');
  });
});

describe('isSurfaceOfficial', () => {
  it('(b) enabled=true + surfaces="chat,one-shot" => chat true, pipeline false', () => {
    settingsMap.set('codex_official_enabled', 'true');
    settingsMap.set('codex_official_surfaces', 'chat,one-shot');
    const cfg = readCodexOfficialConfig();
    expect(isSurfaceOfficial('chat', cfg)).toBe(true);
    expect(isSurfaceOfficial('one-shot', cfg)).toBe(true);
    expect(isSurfaceOfficial('pipeline', cfg)).toBe(false);
    expect(isSurfaceOfficial('codex-agents-mcp', cfg)).toBe(false);
  });

  it('(c) enabled=true + empty surfaces CSV => every surface is official (empty = all)', () => {
    settingsMap.set('codex_official_enabled', 'true');
    const cfg = readCodexOfficialConfig();
    expect(isSurfaceOfficial('chat', cfg)).toBe(true);
    expect(isSurfaceOfficial('pipeline', cfg)).toBe(true);
    expect(isSurfaceOfficial('one-shot', cfg)).toBe(true);
    expect(isSurfaceOfficial('agent-scoped', cfg)).toBe(true);
    expect(isSurfaceOfficial('codex-agents-mcp', cfg)).toBe(true);
  });

  it('enabled=false => every surface is legacy regardless of CSV', () => {
    settingsMap.set('codex_official_enabled', 'false');
    settingsMap.set('codex_official_surfaces', 'chat,pipeline');
    const cfg = readCodexOfficialConfig();
    expect(isSurfaceOfficial('chat', cfg)).toBe(false);
    expect(isSurfaceOfficial('pipeline', cfg)).toBe(false);
  });

  it('ignores unknown CSV tokens and trims whitespace', () => {
    settingsMap.set('codex_official_enabled', 'true');
    settingsMap.set('codex_official_surfaces', ' chat , bogus , pipeline ');
    const cfg = readCodexOfficialConfig();
    expect(isSurfaceOfficial('chat', cfg)).toBe(true);
    expect(isSurfaceOfficial('pipeline', cfg)).toBe(true);
    // a non-empty set with only valid tokens does NOT mean "all": one-shot stays legacy.
    expect(isSurfaceOfficial('one-shot', cfg)).toBe(false);
    expect(cfg.surfaces.has('chat')).toBe(true);
    expect(cfg.surfaces.has('pipeline')).toBe(true);
    expect(cfg.surfaces.size).toBe(2);
  });

  it('defaults its cfg arg from the live settings when omitted', () => {
    settingsMap.set('codex_official_enabled', 'true');
    settingsMap.set('codex_official_surfaces', 'chat');
    expect(isSurfaceOfficial('chat')).toBe(true);
    expect(isSurfaceOfficial('pipeline')).toBe(false);
  });
});

describe('toFactorySettings', () => {
  it('projects config onto the typed settings shape the S7 factory consumes', () => {
    settingsMap.set('codex_official_enabled', 'true');
    settingsMap.set('codex_official_driver', 'official-sdk-ts');
    expect(toFactorySettings()).toEqual({
      codexOfficialEnabled: true,
      codexOfficialDriver: 'official-sdk-ts',
    });
  });

  it('disabled config => codexOfficialEnabled false (factory resolves legacy)', () => {
    expect(toFactorySettings()).toEqual({
      codexOfficialEnabled: false,
      codexOfficialDriver: 'official-app-server',
    });
  });
});
