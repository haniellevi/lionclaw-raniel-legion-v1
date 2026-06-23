/**
 * kimi-acp/acp-transport.ts
 *
 * The NDJSON stdio JSON-RPC 2.0 seam to a spawned `kimi acp` child. This is the ONE
 * place in the Kimi ACP module that touches a child process; the driver (S4) and the
 * lifecycle registry (S5) inject it, and every later test runs native-free against the
 * scripted `FakeAcpTransport` (kimi-acp/__tests__/fake-acp-transport.ts).
 *
 * MIRRORS `StdioJsonRpcTransport` in the Codex official driver
 * (electron/main/codex-runtime/official-app-server-driver.ts), adapted to ACP. The ONE
 * structural ACP difference (SPEC section 3.1): the transport does NOT auto-reply to
 * server-initiated requests. It EXPOSES them via `onServerRequest(id, method, params)`
 * and offers a public `respond(id, result)` so the permission auto-reply policy lives in
 * the DRIVER (S4: ACP's `session/request_permission` -> `approve_always`), not buried in
 * the transport. ACP also drives the stream with `session/update` NOTIFICATIONS (not the
 * app-server `thread/*` requests).
 *
 * Protocol facts (binary `acp` subcommand, NDJSON over stdio, client REPLIES to
 * `session/request_permission`) are grounded in live wire probes of `kimi acp`
 * (Kimi Code CLI 0.15.0); see docs/kimi-acp-build/GROUND-TRUTH.md section 2. Nothing here
 * is invented beyond what was observed.
 *
 * Relative imports only, TypeScript strict, no `any`. Does NOT import from codex-runtime/.
 */

import { spawn } from 'child_process';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { KimiUnavailableError } from '../agent-runtime/kimi-availability';
import { createLogger } from '../logger';
import type { AcpNotification } from './types';

const logger = createLogger('kimi-acp:transport');

// ---- JSON-RPC transport seam (injectable for tests) ----

/**
 * The seam every consumer (driver) and test depends on. A scripted fake (no real binary,
 * no native deps) implements the SAME interface so S4/S7 run native-free.
 */
export interface AcpTransport {
  /** Send a JSON-RPC request and await its result (rejects on a JSON-RPC error). */
  request(method: string, params?: unknown): Promise<unknown>;
  /** Send a JSON-RPC notification (no response expected). */
  notify(method: string, params?: unknown): void;
  /** Subscribe to inbound notifications (`session/update`, `error`, ...). Returns an unsubscribe fn. */
  onNotification(handler: (n: AcpNotification) => void): () => void;
  /**
   * Subscribe to server-initiated requests (e.g. `session/request_permission`). The driver
   * owns the reply policy and calls `respond(id, result)`. Returns an unsubscribe fn.
   */
  onServerRequest(
    handler: (id: unknown, method: string, params: Record<string, unknown>) => void,
  ): () => void;
  /** Reply to a server-initiated request (we are the responder). Best-effort, no-op if closed. */
  respond(id: unknown, result: unknown): void;
  /** Subscribe to a fatal transport/process error (exit, spawn error). Returns an unsubscribe fn. */
  onError(handler: (err: Error) => void): () => void;
  /** Best-effort synchronous kill of the underlying process. */
  kill(reason: string): void;
  /** Await the underlying process exit (resolves true if it exited within timeoutMs). */
  waitClosed(timeoutMs: number): Promise<boolean>;
}

export interface AcpSpawnConfig {
  binary: string;
  cwd: string;
  /** Extra env merged over process.env for the spawned `kimi acp` child. */
  env?: Record<string, string>;
}

export type AcpTransportFactory = (config: AcpSpawnConfig) => Promise<AcpTransport>;

/** Tolerant object cast for inbound params (never throws on a malformed `params`). */
function asRec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

// ---- Real stdio JSON-RPC transport over a spawned `kimi acp` ----

class StdioAcpTransport implements AcpTransport {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private readonly notificationHandlers = new Set<(n: AcpNotification) => void>();
  private readonly serverRequestHandlers = new Set<
    (id: unknown, method: string, params: Record<string, unknown>) => void
  >();
  private readonly errorHandlers = new Set<(err: Error) => void>();
  private buffer = '';
  private closed = false;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    child.stderr.on('data', () => {
      /* stderr is diagnostic; kimi acp speaks JSON-RPC on stdout */
    });
    child.on('exit', (code) => {
      this.fail(new KimiUnavailableError(`kimi acp exited (code=${String(code)})`));
    });
    child.on('error', (err) => {
      this.fail(new KimiUnavailableError(`kimi acp process error: ${err.message}`));
    });
  }

  /** Mark closed, reject every pending request, and fire onError once. */
  private fail(err: Error): void {
    this.closed = true;
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
    for (const h of this.errorHandlers) h(err);
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    // Newline-delimited JSON (one JSON-RPC message per line).
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        // Unparseable line: log + audit, NEVER crash. Mirrors the Codex transport's onData.
        logger.warn({ line: line.slice(0, 200) }, 'unparseable kimi acp line ignored');
        continue;
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: Record<string, unknown>): void {
    const id = msg['id'];
    // 1. A response to one of OUR pending requests (id matches).
    if (typeof id === 'number' && this.pending.has(id)) {
      const entry = this.pending.get(id)!;
      this.pending.delete(id);
      if (msg['error']) {
        const errObj = msg['error'] as { message?: string };
        entry.reject(new Error(errObj.message ?? 'kimi acp JSON-RPC error'));
      } else {
        entry.resolve(msg['result']);
      }
      return;
    }
    const method = typeof msg['method'] === 'string' ? (msg['method'] as string) : '';
    if (!method) return;
    // 2. Server-initiated REQUEST: carries `method` + `id`, is NOT a response to one of ours
    //    (no result/error). ACP difference vs Codex: we surface it, we do NOT auto-reply here.
    //    The DRIVER (S4) owns the permission reply policy via `respond`.
    if (msg['id'] !== undefined && msg['result'] === undefined && msg['error'] === undefined) {
      for (const h of this.serverRequestHandlers) h(msg['id'], method, asRec(msg['params']));
      return;
    }
    // 3. Otherwise a NOTIFICATION (`session/update`, `error`, ...).
    const notification: AcpNotification = {
      method,
      params: asRec(msg['params']),
    };
    for (const h of this.notificationHandlers) h(notification);
  }

  request(method: string, params?: unknown): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new KimiUnavailableError('kimi acp transport closed'));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        this.pending.delete(id);
        reject(new KimiUnavailableError(`kimi acp write failed: ${(err as Error).message}`));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    try {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch {
      /* best-effort notification */
    }
  }

  respond(id: unknown, result: unknown): void {
    if (this.closed) return;
    try {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
    } catch {
      /* best-effort response */
    }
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
    if (this.closed) return;
    logger.info({ reason }, 'killing kimi acp process');
    try {
      this.child.kill('SIGKILL');
    } catch {
      /* best-effort */
    }
  }

  waitClosed(timeoutMs: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}

/**
 * Default transport factory: spawns `<binary> acp` over stdio, honoring `.cmd => shell:true`
 * on Windows and passing cwd structurally (no string concat) so paths with spaces survive.
 * The subcommand is `acp`, mirroring the Codex factory's `app-server`.
 */
export const defaultAcpTransportFactory: AcpTransportFactory = async (config) => {
  const useShell =
    process.platform === 'win32' && config.binary.toLowerCase().endsWith('.cmd');
  const child = spawn(config.binary, ['acp'], {
    cwd: config.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: useShell,
    env: { ...process.env, ...(config.env ?? {}) },
  }) as ChildProcessWithoutNullStreams;
  return new StdioAcpTransport(child);
};
