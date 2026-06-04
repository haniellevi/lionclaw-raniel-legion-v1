/**
 * boot-order-snapshot.test.ts
 *
 * SPEC-001 Sprint 13 (SP-13.7) - boot order preservation guardrail.
 *
 * Asserts that `electron/main/index.ts` follows the SPEC §15 boot order:
 *
 *   initDatabase
 *   ensureAllSeedAgents
 *   startKnowledgeBridge
 *   new HarnessEngine
 *   new PipelineEngine
 *   registerIPCHandlers
 *   ensureBuiltinMCPServers
 *   startLocalIpcServer          <- INSERTED by SPEC-001 (SP-8.x)
 *   startActiveMCPServers
 *   syncCodexMcpConfig           <- INSERTED by SPEC-001 (SP-9.x / SP-8.x)
 *   discoverSDKMcpServers
 *   startScheduler
 *   startTelegramBot
 *   createWindow
 *
 * Per SPEC §16 #47, the only allowed deltas vs the pre-SPEC file are
 *  (a) the EXTENSION of `ensureBuiltinMCPServers()` to insert the three
 *      lionclaw-* helper MCPs;
 *  (b) one NEW `startLocalIpcServer()` call inserted between
 *      `ensureBuiltinMCPServers()` and `startActiveMCPServers()`;
 *  (c) one NEW `syncCodexMcpConfig()` call inserted between
 *      `startActiveMCPServers()` and `discoverSDKMcpServers()`.
 *
 * Any reorder of the pre-existing calls is a PR rejection condition.
 */

import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const INDEX_SRC = path.join(__dirname, '..', 'index.ts');

const EXPECTED_BOOT_ORDER: ReadonlyArray<string | RegExp> = [
  // Pre-SPEC anchors.
  'initDatabase()',
  'ensureAllSeedAgents()',
  'startKnowledgeBridge()',
  /new HarnessEngine\s*\(/,
  /new PipelineEngine\s*\(/,
  'registerIPCHandlers(',
  'ensureBuiltinMCPServers()',
  // SPEC-001 insertion #1.
  'startLocalIpcServer()',
  'startActiveMCPServers()',
  // SPEC-001 insertion #2.
  'syncCodexMcpConfig()',
  'discoverSDKMcpServers()',
  'startScheduler(',
  'startTelegramBot(',
  'createWindow()',
];

describe('SPEC-001 §15/§16 #47: index.ts boot order snapshot', () => {
  const src = fs.readFileSync(INDEX_SRC, 'utf8');

  it('declares all of the expected boot calls', () => {
    for (const needle of EXPECTED_BOOT_ORDER) {
      if (typeof needle === 'string') {
        expect(src).toContain(needle);
      } else {
        expect(src).toMatch(needle);
      }
    }
  });

  it('the boot calls appear in the documented order', () => {
    // Locate the boot function body and restrict the search to it, so
    // function declarations earlier in the file (eg. `function
    // ensureBuiltinMCPServers(): void` at the top level) do not pollute
    // the offset comparison.
    const bootStartAnchor = 'initDatabase();';
    const bootStart = src.indexOf(bootStartAnchor);
    expect(bootStart, 'boot section anchor initDatabase() not found').toBeGreaterThan(-1);
    const bootBody = src.slice(bootStart);

    const offsets: { needle: string; offset: number }[] = [];
    for (const needle of EXPECTED_BOOT_ORDER) {
      let offset: number;
      if (typeof needle === 'string') {
        offset = bootBody.indexOf(needle);
      } else {
        const match = needle.exec(bootBody);
        offset = match ? match.index : -1;
      }
      expect(offset, `boot anchor not found in boot body: ${String(needle)}`).toBeGreaterThan(-1);
      offsets.push({ needle: String(needle), offset });
    }

    // The offsets must be strictly increasing.
    for (let i = 1; i < offsets.length; i++) {
      const prev = offsets[i - 1]!;
      const cur = offsets[i]!;
      expect(
        cur.offset > prev.offset,
        `${cur.needle} appears BEFORE ${prev.needle} (expected after)`,
      ).toBe(true);
    }
  });

  it('contains exactly ONE invocation of the SPEC-001 inserted calls', () => {
    // startLocalIpcServer() and syncCodexMcpConfig() must each appear
    // exactly once in the boot path. Import lines do not count because
    // they end with a semicolon and a different token.
    const localIpcCalls = src.match(/\bstartLocalIpcServer\s*\(\s*\)/g) ?? [];
    expect(localIpcCalls.length).toBe(1);

    const syncCalls = src.match(/\bsyncCodexMcpConfig\s*\(\s*\)/g) ?? [];
    expect(syncCalls.length).toBe(1);
  });

  it('places startLocalIpcServer between ensureBuiltinMCPServers and startActiveMCPServers (SPEC #47b)', () => {
    // Restrict to the boot body so the top-level function declaration of
    // ensureBuiltinMCPServers does not skew the offsets.
    const bootBody = src.slice(src.indexOf('initDatabase();'));
    const ensure = bootBody.indexOf('ensureBuiltinMCPServers()');
    const local = bootBody.indexOf('startLocalIpcServer()');
    const active = bootBody.indexOf('startActiveMCPServers()');
    expect(ensure).toBeGreaterThan(-1);
    expect(local).toBeGreaterThan(ensure);
    expect(active).toBeGreaterThan(local);
  });

  it('places syncCodexMcpConfig between startActiveMCPServers and discoverSDKMcpServers (SPEC #47c)', () => {
    const bootBody = src.slice(src.indexOf('initDatabase();'));
    const active = bootBody.indexOf('startActiveMCPServers()');
    const sync = bootBody.indexOf('syncCodexMcpConfig()');
    const discover = bootBody.indexOf('discoverSDKMcpServers()');
    expect(active).toBeGreaterThan(-1);
    expect(sync).toBeGreaterThan(active);
    expect(discover).toBeGreaterThan(sync);
  });

  it('stopLocalIpcServer is called AFTER stopAllMCPServers on shutdown (SPEC §15 shutdown clause)', () => {
    // The shutdown hook order matters because helpers must drain pending
    // calls before the IPC server vanishes.
    const stopAll = src.indexOf('stopAllMCPServers');
    const stopLocal = src.indexOf('stopLocalIpcServer');
    expect(stopAll).toBeGreaterThan(-1);
    expect(stopLocal).toBeGreaterThan(stopAll);
  });
});
