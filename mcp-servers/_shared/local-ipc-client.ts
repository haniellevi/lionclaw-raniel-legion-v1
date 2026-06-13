/**
 * Shared local IPC client for LionClaw helper MCP servers.
 *
 * SPEC-001 §11.6 / SP-7.1.
 *
 * Reads `<lionclawHome>/runtime/ipc-endpoint.json` at startup, connects via
 * `net.createConnection(address)` (works for both AF_UNIX sockets and Windows
 * named pipes), and exposes a `callMethod(name, params)` helper that performs
 * newline-delimited JSON-RPC 2.0 request/response.
 *
 * The client tracks request ids, matches responses, and reconnects with
 * exponential backoff on socket close. In-flight calls are retried once
 * after a successful reconnect.
 *
 * Hard rules:
 *   - Cross-platform paths via `os.homedir()` + `path.join()`.
 *   - No native addons. Plain Node `net` only.
 *   - No emojis, no em-dashes.
 */

import net from 'net';
import fs from 'fs';
import path from 'path';
import os from 'os';

// ---- Types ----

export type IpcTransport = 'unix' | 'pipe';

export interface IpcEndpoint {
  transport: IpcTransport;
  address: string;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface LocalIpcClientOptions {
  /**
   * Absolute path of the LionClaw home directory.
   * Defaults to `<os.homedir()>/.lionclaw`. The endpoint config file is read
   * from `<lionclawHome>/runtime/ipc-endpoint.json`.
   */
  lionclawHome?: string;

  /**
   * Maximum number of reconnect attempts before failing an in-flight call.
   * Default 5.
   */
  maxRetries?: number;

  /**
   * Base backoff in milliseconds for the first reconnect attempt.
   * Default 200ms. Exponential: 200, 400, 800, 1600, 3200, capped at maxBackoffMs.
   */
  baseBackoffMs?: number;

  /**
   * Hard cap on reconnect backoff in milliseconds. Default 30000ms.
   */
  maxBackoffMs?: number;

  /**
   * Per-call timeout in milliseconds. Default 60000ms (60s).
   */
  callTimeoutMs?: number;
}

// ---- Internal pending-call tracking ----

interface PendingCall {
  id: number;
  method: string;
  params: unknown;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  retried: boolean;
}

// ---- Helpers ----

function defaultLionclawHome(): string {
  return path.join(os.homedir(), '.lionclaw');
}

function endpointFilePath(lionclawHome: string): string {
  return path.join(lionclawHome, 'runtime', 'ipc-endpoint.json');
}

export function readEndpoint(lionclawHome: string = defaultLionclawHome()): IpcEndpoint {
  const file = endpointFilePath(lionclawHome);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read IPC endpoint config at ${file}: ${message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in IPC endpoint config at ${file}: ${message}`);
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof (parsed as { transport?: unknown }).transport !== 'string' ||
    typeof (parsed as { address?: unknown }).address !== 'string'
  ) {
    throw new Error(`Malformed IPC endpoint config at ${file}: expected { transport, address }`);
  }
  const transport = (parsed as { transport: string }).transport;
  if (transport !== 'unix' && transport !== 'pipe') {
    throw new Error(`Unknown IPC transport "${transport}" in ${file}`);
  }
  return {
    transport,
    address: (parsed as { address: string }).address,
  };
}

export function endpointFileExists(lionclawHome: string = defaultLionclawHome()): boolean {
  return fs.existsSync(endpointFilePath(lionclawHome));
}

// ---- Client ----

export class LocalIpcClient {
  private readonly lionclawHome: string;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly callTimeoutMs: number;

  private socket: net.Socket | null = null;
  private connecting: Promise<net.Socket> | null = null;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private closed = false;

  constructor(opts: LocalIpcClientOptions = {}) {
    this.lionclawHome = opts.lionclawHome ?? defaultLionclawHome();
    this.maxRetries = opts.maxRetries ?? 5;
    this.baseBackoffMs = opts.baseBackoffMs ?? 200;
    this.maxBackoffMs = opts.maxBackoffMs ?? 30_000;
    this.callTimeoutMs = opts.callTimeoutMs ?? 60_000;
  }

  /**
   * Best-effort close: rejects any pending calls and tears down the socket.
   */
  close(): void {
    this.closed = true;
    for (const pc of this.pending.values()) {
      clearTimeout(pc.timer);
      pc.reject(new Error('LocalIpcClient closed'));
    }
    this.pending.clear();
    if (this.socket) {
      try {
        this.socket.end();
      } catch {
        // ignore
      }
      this.socket = null;
    }
  }

  async callMethod(method: string, params: unknown = {}): Promise<unknown> {
    if (this.closed) {
      throw new Error('LocalIpcClient is closed');
    }
    return await this.dispatchCall(method, params, false);
  }

  private async dispatchCall(
    method: string,
    params: unknown,
    isRetry: boolean,
  ): Promise<unknown> {
    const socket = await this.ensureConnected();
    const id = this.nextId++;
    const request: JsonRpcRequest = { jsonrpc: '2.0', id, method, params };

    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC call ${method} (id=${id}) timed out after ${this.callTimeoutMs}ms`));
      }, this.callTimeoutMs);

      const pc: PendingCall = {
        id,
        method,
        params,
        resolve,
        reject,
        timer,
        retried: isRetry,
      };
      this.pending.set(id, pc);

      try {
        socket.write(JSON.stringify(request) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        const message = err instanceof Error ? err.message : String(err);
        reject(new Error(`Failed to write RPC request: ${message}`));
      }
    });
  }

  private async ensureConnected(): Promise<net.Socket> {
    if (this.socket && !this.socket.destroyed) {
      return this.socket;
    }
    if (this.connecting) {
      return await this.connecting;
    }
    this.connecting = this.connectWithBackoff();
    try {
      const sock = await this.connecting;
      return sock;
    } finally {
      this.connecting = null;
    }
  }

  private async connectWithBackoff(): Promise<net.Socket> {
    let attempt = 0;
    let lastErr: unknown = null;
    while (attempt <= this.maxRetries) {
      try {
        const endpoint = readEndpoint(this.lionclawHome);
        const socket = await this.openSocket(endpoint.address);
        this.attachSocketHandlers(socket);
        this.socket = socket;
        this.buffer = '';
        return socket;
      } catch (err) {
        lastErr = err;
        attempt++;
        if (attempt > this.maxRetries) break;
        const backoff = Math.min(
          this.baseBackoffMs * Math.pow(2, attempt - 1),
          this.maxBackoffMs,
        );
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
    const message = lastErr instanceof Error ? lastErr.message : String(lastErr);
    throw new Error(`Failed to connect to local IPC after ${this.maxRetries} retries: ${message}`);
  }

  private openSocket(address: string): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(address);
      const onError = (err: Error) => {
        sock.removeListener('connect', onConnect);
        reject(err);
      };
      const onConnect = () => {
        sock.removeListener('error', onError);
        sock.setEncoding('utf8');
        resolve(sock);
      };
      sock.once('error', onError);
      sock.once('connect', onConnect);
    });
  }

  private attachSocketHandlers(socket: net.Socket): void {
    socket.on('data', (chunk: string | Buffer) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.buffer += text;
      let nl = this.buffer.indexOf('\n');
      while (nl !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line.length > 0) {
          this.handleLine(line);
        }
        nl = this.buffer.indexOf('\n');
      }
    });

    socket.on('error', () => {
      // Surfaced via 'close' below.
    });

    socket.on('close', () => {
      this.handleSocketClosed();
    });
  }

  private handleLine(line: string): void {
    let response: JsonRpcResponse;
    try {
      response = JSON.parse(line) as JsonRpcResponse;
    } catch {
      // Discard malformed line; we cannot route it.
      return;
    }
    const id = typeof response.id === 'number' ? response.id : null;
    if (id == null) return;
    const pc = this.pending.get(id);
    if (!pc) return;
    this.pending.delete(id);
    clearTimeout(pc.timer);
    if (response.error) {
      pc.reject(new Error(`RPC error ${response.error.code}: ${response.error.message}`));
    } else {
      pc.resolve(response.result);
    }
  }

  private handleSocketClosed(): void {
    const wasSocket = this.socket;
    this.socket = null;
    this.buffer = '';
    if (this.closed) {
      return;
    }
    if (!wasSocket) return;

    // Collect pending calls that have NOT been retried yet.
    const toRetry: PendingCall[] = [];
    const toFail: PendingCall[] = [];
    for (const pc of this.pending.values()) {
      if (pc.retried) {
        toFail.push(pc);
      } else {
        toRetry.push(pc);
      }
    }
    this.pending.clear();

    for (const pc of toFail) {
      clearTimeout(pc.timer);
      pc.reject(new Error(`RPC call ${pc.method} (id=${pc.id}) failed after retry: socket closed`));
    }

    // Retry the in-flight calls ONCE on a fresh connection.
    for (const pc of toRetry) {
      clearTimeout(pc.timer);
      void this.retryPendingCall(pc);
    }
  }

  private async retryPendingCall(pc: PendingCall): Promise<void> {
    try {
      const result = await this.dispatchCall(pc.method, pc.params, true);
      pc.resolve(result);
    } catch (err) {
      pc.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }
}

// ---- Convenience: shared singleton ----

let sharedClient: LocalIpcClient | null = null;

/**
 * Returns a process-wide shared `LocalIpcClient`. Helpers can call
 * `getSharedClient().callMethod(...)` without managing instance lifecycle.
 */
export function getSharedClient(opts: LocalIpcClientOptions = {}): LocalIpcClient {
  if (!sharedClient) {
    sharedClient = new LocalIpcClient(opts);
  }
  return sharedClient;
}

/**
 * Convenience wrapper. Reads endpoint at first use; reuses connection.
 */
export async function callMethod(name: string, params: unknown = {}): Promise<unknown> {
  return await getSharedClient().callMethod(name, params);
}

/**
 * Asserts the endpoint file exists; throws otherwise. Used by helper MCPs at
 * startup to fail-fast (exit code 1) when the LionClaw main process has not
 * yet written the endpoint file (S8 fixes ordering).
 */
export function assertEndpointPresentOrExit(
  lionclawHome: string = defaultLionclawHome(),
  logger: (line: string) => void = (line) => {
    // eslint-disable-next-line no-console
    console.error(line);
  },
): void {
  const file = endpointFilePath(lionclawHome);
  if (!fs.existsSync(file)) {
    logger(
      `[lionclaw-mcp] IPC endpoint config not found at ${file}. ` +
        `Start LionClaw main process first.`,
    );
    process.exit(1);
  }
}
