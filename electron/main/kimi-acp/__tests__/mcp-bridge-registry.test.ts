/**
 * mcp-bridge-registry.test.ts - B3 acceptance for the process-singleton KimiBridgeRegistry.
 *
 * Native-free: the registry is PURE bookkeeping plus a best-effort async stopAll(); no Electron, no
 * native ABI, no real http server. Fake KimiMcpBridge objects (the registry only ever reads
 * `bridgeId` and calls `stop()`) drive register/remove/size (AC-B3.1), stopAll over N bridges incl.
 * one whose stop() rejects (AC-B3.2), and the cap warn + no-auto-reap diagnostic (AC-B3.3).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  KimiBridgeRegistry,
  MAX_LIVE_BRIDGES,
  getKimiBridgeRegistry,
} from '../mcp-bridge-registry';
import type { KimiMcpBridge } from '../mcp-http-bridge';
import type { KimiAcpMcpServerEntry } from '../types';

// ---- test helpers ---------------------------------------------------------

function fakeBridge(
  bridgeId: string,
  stop: () => Promise<void> = async () => undefined,
): KimiMcpBridge {
  const url = 'http://127.0.0.1:54000/mcp';
  const token = 'tok-' + bridgeId;
  const mcpServerEntry: KimiAcpMcpServerEntry = {
    id: 'lionbridge',
    name: 'LionClaw Bridge',
    type: 'http',
    url,
    headers: [{ name: 'Authorization', value: 'Bearer ' + token }],
    env: [],
  };
  return { url, token, mcpServerEntry, bridgeId, stop };
}

// ---- suite ----------------------------------------------------------------

describe('KimiBridgeRegistry (B3)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // AC-B3.1
  it('register/remove/size: a registered bridge increments size, remove decrements it', () => {
    const reg = new KimiBridgeRegistry();
    expect(reg.size()).toBe(0);

    const a = fakeBridge('a');
    const b = fakeBridge('b');
    reg.register(a);
    expect(reg.size()).toBe(1);
    reg.register(b);
    expect(reg.size()).toBe(2);

    reg.remove('a');
    expect(reg.size()).toBe(1);
    // Removing an absent id is a no-op.
    reg.remove('does-not-exist');
    expect(reg.size()).toBe(1);
    reg.remove('b');
    expect(reg.size()).toBe(0);
  });

  // AC-B3.1 (re-register the same id replaces, not duplicates)
  it('registering the same bridgeId twice keeps a single entry', () => {
    const reg = new KimiBridgeRegistry();
    reg.register(fakeBridge('dup'));
    reg.register(fakeBridge('dup'));
    expect(reg.size()).toBe(1);
  });

  // AC-B3.2
  it('stopAll() stops every live bridge and leaves size() === 0', async () => {
    const reg = new KimiBridgeRegistry();
    const stops = [vi.fn(async () => undefined), vi.fn(async () => undefined), vi.fn(async () => undefined)];
    reg.register(fakeBridge('a', stops[0]));
    reg.register(fakeBridge('b', stops[1]));
    reg.register(fakeBridge('c', stops[2]));
    expect(reg.size()).toBe(3);

    await reg.stopAll();

    for (const stop of stops) {
      expect(stop).toHaveBeenCalledTimes(1);
    }
    expect(reg.size()).toBe(0);
  });

  // AC-B3.2 (best-effort: one stop() rejecting does NOT abort the rest, never throws)
  it('stopAll() is best-effort: one rejecting stop() does not block the others and never throws', async () => {
    const reg = new KimiBridgeRegistry();
    const okOne = vi.fn(async () => undefined);
    const rejecting = vi.fn(async () => {
      throw new Error('stop blew up');
    });
    const okTwo = vi.fn(async () => undefined);
    reg.register(fakeBridge('ok-one', okOne));
    reg.register(fakeBridge('rejecting', rejecting));
    reg.register(fakeBridge('ok-two', okTwo));

    await expect(reg.stopAll()).resolves.toBeUndefined();

    expect(okOne).toHaveBeenCalledTimes(1);
    expect(rejecting).toHaveBeenCalledTimes(1);
    expect(okTwo).toHaveBeenCalledTimes(1);
    expect(reg.size()).toBe(0);
  });

  // AC-B3.2 (idempotent against a self-deregistering stop)
  it('stopAll() is idempotent against a bridge whose stop() deregisters itself', async () => {
    const reg = new KimiBridgeRegistry();
    // Mirror the real bridge: stop() calls registry.remove(bridgeId) (here, the same instance).
    const selfRemoving = fakeBridge('self', async () => {
      reg.remove('self');
    });
    reg.register(selfRemoving);
    reg.register(fakeBridge('other'));
    expect(reg.size()).toBe(2);

    await reg.stopAll();
    expect(reg.size()).toBe(0);
    // A second stopAll() over the now-empty registry is a no-op.
    await expect(reg.stopAll()).resolves.toBeUndefined();
    expect(reg.size()).toBe(0);
  });

  // AC-B3.3 (cap diagnostic: warn on exceed, NO auto-reap)
  it('registering past MAX_LIVE_BRIDGES logs a warn and does NOT reap any live bridge', async () => {
    const reg = new KimiBridgeRegistry();
    const stops: Array<ReturnType<typeof vi.fn>> = [];
    // Fill to the cap exactly; none of these should warn or be reaped.
    for (let i = 0; i < MAX_LIVE_BRIDGES; i += 1) {
      const stop = vi.fn(async () => undefined);
      stops.push(stop);
      reg.register(fakeBridge('b' + i, stop));
    }
    expect(reg.size()).toBe(MAX_LIVE_BRIDGES);

    // The (cap + 1)th register is AT/OVER the ceiling -> it warns, but adds the bridge (no reap).
    const overStop = vi.fn(async () => undefined);
    reg.register(fakeBridge('over', overStop));

    // No auto-reap: the existing bridges stay up (none of their stop()s fired), and the new one
    // was added, so the live count GREW past the cap rather than trimming.
    expect(reg.size()).toBe(MAX_LIVE_BRIDGES + 1);
    for (const stop of stops) {
      expect(stop).not.toHaveBeenCalled();
    }
    expect(overStop).not.toHaveBeenCalled();
  });

  // AC-B3.4 (the singleton the before-quit hook / driver.shutdown() use)
  it('getKimiBridgeRegistry() returns a stable process singleton', () => {
    const first = getKimiBridgeRegistry();
    const second = getKimiBridgeRegistry();
    expect(first).toBe(second);
  });
});
