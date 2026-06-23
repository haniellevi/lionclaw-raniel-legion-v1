/**
 * kimi-acp/__tests__/fake-acp-transport.ts
 *
 * Shared scripted `AcpTransport` test harness. NO real process, NO native deps. Mirrors the
 * Codex `FakeTransport` in official-app-server-driver.test.ts, adapted to ACP: it ALSO carries
 * server-request push + a `respond` capture (the ACP difference - the driver, not the transport,
 * owns the permission reply, so tests assert what the driver replied via `respond`).
 *
 * S2 uses it as the structural witness that `AcpTransport` is satisfiable by a native-free fake.
 * S4 (driver) and S7 (integration) reuse it: tests configure `responder` per method, push
 * `onNotification` events + scripted `onServerRequest`s, and assert against the captured
 * `respond` / `notify` calls. `triggerError` simulates a process exit (rejects pending + fires
 * onError); `kill` / `waitClosed` are spied.
 */

import { vi } from 'vitest';
import type { AcpTransport, AcpSpawnConfig } from '../acp-transport';
import type { AcpNotification } from '../types';

export class FakeAcpTransport implements AcpTransport {
  /** Every `request(method, params)` the consumer made, in order. */
  public readonly requests: Array<{ method: string; params?: unknown }> = [];
  /** Every `notify(method, params)` the consumer made, in order (e.g. session/cancel). */
  public readonly notifications: Array<{ method: string; params?: unknown }> = [];
  /** Every `respond(id, result)` the consumer made, in order (e.g. the permission auto-reply). */
  public readonly responses: Array<{ id: unknown; result: unknown }> = [];
  /** Reasons passed to `kill`, in order. */
  public readonly killed: string[] = [];

  private readonly notificationHandlers = new Set<(n: AcpNotification) => void>();
  private readonly serverRequestHandlers = new Set<
    (id: unknown, method: string, params: Record<string, unknown>) => void
  >();
  private readonly errorHandlers = new Set<(err: Error) => void>();
  private closed = false;

  /**
   * Per-method canned response for `request`. Default returns `{}`. Configure to drive
   * `initialize` / `session/new` / `session/prompt` results in driver tests. May return a
   * value or a Promise; a thrown value / rejected Promise becomes a rejected `request`.
   */
  public responder: (method: string, params?: unknown) => unknown = () => ({});

  /** Spy wrappers so tests can assert call shapes directly. */
  public readonly killSpy = vi.fn();
  public readonly waitClosedSpy = vi.fn();

  request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    if (this.closed) {
      return Promise.reject(new Error('fake acp transport closed'));
    }
    try {
      return Promise.resolve(this.responder(method, params));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  notify(method: string, params?: unknown): void {
    this.notifications.push({ method, params });
  }

  respond(id: unknown, result: unknown): void {
    this.responses.push({ id, result });
  }

  onNotification(handler: (n: AcpNotification) => void): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onServerRequest(
    handler: (id: unknown, method: string, params: Record<string, unknown>) => void,
  ): () => void {
    this.serverRequestHandlers.add(handler);
    return () => this.serverRequestHandlers.delete(handler);
  }

  onError(handler: (err: Error) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  kill(reason: string): void {
    this.killed.push(reason);
    this.killSpy(reason);
    this.closed = true;
  }

  waitClosed(timeoutMs: number): Promise<boolean> {
    this.waitClosedSpy(timeoutMs);
    return Promise.resolve(this.closed);
  }

  // ---- test-only push helpers (NOT part of AcpTransport) ----

  /** Push an inbound notification (a `session/update` / `error`) to every subscriber. */
  pushNotification(method: string, params: Record<string, unknown>): void {
    const n: AcpNotification = { method, params };
    for (const h of this.notificationHandlers) h(n);
  }

  /** Push a scripted server-initiated request (e.g. `session/request_permission`). */
  pushServerRequest(id: unknown, method: string, params: Record<string, unknown>): void {
    for (const h of this.serverRequestHandlers) h(id, method, params);
  }

  /** Simulate a fatal transport/process error (exit): mark closed + fire onError. */
  triggerError(err: Error): void {
    this.closed = true;
    for (const h of this.errorHandlers) h(err);
  }

  /** Whether the transport has been closed (kill / triggerError). */
  get isClosed(): boolean {
    return this.closed;
  }
}

/** A factory returning a fresh `FakeAcpTransport`, ready to inject as an `AcpTransportFactory`. */
export function fakeAcpTransportFactory(
  fake: FakeAcpTransport,
): (config: AcpSpawnConfig) => Promise<AcpTransport> {
  return async (_config: AcpSpawnConfig) => fake;
}
