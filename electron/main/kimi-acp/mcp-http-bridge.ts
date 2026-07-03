/**
 * mcp-http-bridge.ts - the dependency-free localhost MCP-over-HTTP server (SPEC-BRIDGE section 3.1).
 *
 * ONE bridge per tool-bearing Kimi run. It exposes LionClaw's in-process Lion tools to `kimi acp`
 * as a REAL MCP server over loopback HTTP, so the Kimi orchestrator can CALL them and synthesize
 * the result. This SHIPPED bridge SUPERSEDES the historical D4-FALLBACK (the earlier cut where every
 * Kimi profile shipped `mcpServers: []`); tool-bearing chat / agent-scoped runs now carry this entry.
 *
 * It implements the full PROVEN MCP Streamable HTTP protocol (`protocolVersion '2025-11-25'`:
 * initialize / notifications-initialized / GET-SSE / tools/list / tools/call / unknown-method),
 * the `Mcp-Session-Id` mint/echo, the 127.0.0.1:0 bind, the per-server bearer token gate (DB6), the
 * idle SSE stream, `stop()` (socket-destroy, idempotent), and the `mcpServerEntry` builder. The tool
 * surface is LIVE: `tools/list` advertises every materialized Lion tool and `tools/call` routes to
 * the EXISTING in-process handler through the pure adapter (`mcp-bridge-tools.ts`, DB3 / DB4).
 *
 * Hand-rolled on Node's built-in `http` + `crypto` (DB1): NO express, NO @modelcontextprotocol/sdk,
 * NO new npm dependency. The Open Design HTTP sidecar (`open-design/adapter-http.ts`) is the
 * documented in-tree precedent for a loopback-HTTP seam, so the CLAUDE.md "no web server" rule is
 * satisfied (this is a localhost MCP endpoint for ONE managed child process, not a web app server).
 *
 * NEW isolated module (additive). Touches no frozen path; never imports from codex-runtime/ or
 * pipeline-engine/. Relative imports only.
 *
 * Header re-probe (B1, anti-invention, GROUND-TRUTH-BRIDGE section 7): a live probe against
 * `kimi acp` (kimi-code 0.15.0) confirmed (a) the `mcpServers` entry header element shape is
 * `{name, value}` (a `{key, value}` entry is REJECTED with `-32602 Invalid params` on the missing
 * `name` field), and (b) kimi forwards every configured `{name, value}` header VERBATIM as a real
 * HTTP request header on initialize / notifications-initialized / GET-SSE / tools/list / tools/call
 * (`Authorization` arrives as the lowercase `authorization`). So the server reads `authorization`
 * primary, with the custom `x-lionclaw-bridge-token` in a defensive union.
 */

import http from 'http';
import crypto from 'crypto';
import type { AddressInfo } from 'net';
import type { Socket } from 'net';
import type { KimiExternalTool } from '../agent-runtime/kimi-external-tools';
import type { KimiAcpMcpServerEntry } from './types';
import { callTool, toListItem } from './mcp-bridge-tools';
import { getKimiBridgeRegistry } from './mcp-bridge-registry';
import { createLogger } from '../logger';

const logger = createLogger('kimi-acp:mcp-http-bridge');

/**
 * Strict reject-on-mismatch is the SHIPPED default (DB6). The B1 header re-probe confirmed kimi
 * forwards the token header verbatim, so there is no reason to start permissive. This flag exists
 * ONLY as the documented escape the probe used; it stays `false`.
 */
const BRIDGE_TOKEN_PROBE_PENDING = false;

/** The MCP protocol version kimi-code (0.15.0) sends; echoed back when present (DB2 fidelity note). */
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';

/** The bridge serves exactly this path; anything else is a 404. */
const BRIDGE_PATH = '/mcp';

/** Wait at most this long for `server.close()` before resolving `stop()` (sockets are destroyed). */
const STOP_FALLBACK_MS = 2000;

/**
 * The HTTP header the server reads for the bearer token, in priority order (DB6). `authorization`
 * is the probe-pinned primary (kimi forwards `Authorization` verbatim, arriving lowercase);
 * `x-lionclaw-bridge-token` is the defensive union member the re-probe also confirmed kimi forwards.
 * Node lowercases incoming header names, so these are matched lowercase.
 */
const TOKEN_HEADER_NAMES = ['authorization', 'x-lionclaw-bridge-token'] as const;

/** The header NAME placed in the `mcpServers` entry (DB4 / DB6; kimi forwards it verbatim). */
const ENTRY_TOKEN_HEADER_NAME = 'Authorization';

export interface KimiMcpBridgeConfig {
  /** The materialized Lion tools to expose (DB3). Empty => caller must NOT start a bridge (throws). */
  tools: KimiExternalTool[];
  /** Display name kimi shows (probe used 'LionClaw Bridge'). Defaults to 'LionClaw Bridge'. */
  serverName?: string;
  /** Stable id for the mcpServers entry (defaults to 'lionbridge'). */
  serverId?: string;
}

export interface KimiMcpBridge {
  /** The OS-assigned URL kimi connects to, e.g. 'http://127.0.0.1:54123/mcp'. Available after start(). */
  readonly url: string;
  /** The per-server random bearer token (DB6). */
  readonly token: string;
  /** The single mcpServers entry to pass to driver.createRun({ mcpServers:[entry] }). */
  readonly mcpServerEntry: KimiAcpMcpServerEntry;
  /** Bridge id used by the registry (DB5). */
  readonly bridgeId: string;
  /** Idempotent. Closes the http server, destroys all sockets + the SSE stream. No port leak. */
  stop(): Promise<void>;
}

/** Per-session state keyed by the minted `Mcp-Session-Id` (DB2). */
interface BridgeSession {
  initialized: boolean;
  sse: http.ServerResponse | null;
}

/**
 * Read the bearer token from the candidate header names (DB6). Returns the raw header value (e.g.
 * `Bearer <hex>`) or `undefined` if no candidate header is present.
 */
function readTokenHeader(req: http.IncomingMessage): string | undefined {
  for (const name of TOKEN_HEADER_NAMES) {
    const raw = req.headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * The token gate (DB6): the request is authorized iff a candidate header carries the exact token
 * (with or without a `Bearer ` prefix). When `BRIDGE_TOKEN_PROBE_PENDING` is set, a tokenless
 * loopback request is allowed (the probe escape); the shipped default is strict reject-on-mismatch.
 */
function isAuthorized(req: http.IncomingMessage, token: string): boolean {
  const header = readTokenHeader(req);
  if (header === undefined) {
    return BRIDGE_TOKEN_PROBE_PENDING;
  }
  const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : header;
  return presented === token;
}

/** Write a single `application/json` JSON-RPC envelope (DB2; POST replies are NOT SSE-framed). */
function writeJsonRpc(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', ...(extraHeaders ?? {}) });
  res.end(payload);
}

/**
 * Start a bridge: create the http.Server, listen on 127.0.0.1:0, mint the token, build the
 * mcpServers entry. Resolves once `listen` fires and `url`/`token`/`mcpServerEntry` are populated.
 * Throws if `config.tools` is empty (an empty tool set is a no-bridge profile, DB5).
 */
export async function startKimiMcpBridge(config: KimiMcpBridgeConfig): Promise<KimiMcpBridge> {
  if (config.tools.length === 0) {
    throw new Error('startKimiMcpBridge: refusing to start a bridge for an empty tool set (no-bridge profile)');
  }

  const serverName = config.serverName ?? 'LionClaw Bridge';
  const serverId = config.serverId ?? 'lionbridge';
  const token = crypto.randomBytes(32).toString('hex');
  const bridgeId = crypto.randomUUID();

  // The tool surface (DB3 / DB4). Keyed by `tool.name` (the materialized name passes through unchanged:
  // the `lion_*` names + the catalog's `mcp__server__tool` names). tools/list maps over the values;
  // tools/call looks up params.name and routes to the EXISTING handler via the pure adapter.
  const tools = new Map<string, KimiExternalTool>();
  for (const tool of config.tools) {
    tools.set(tool.name, tool);
  }

  // Per-session state keyed by Mcp-Session-Id. A single bridge serves ONE kimi session per run, so
  // this map is a defensive guard, not a multiplexer (GROUND-TRUTH-BRIDGE section 1).
  const sessions = new Map<string, BridgeSession>();
  // Track every open socket so stop() can destroy a kept-alive idle SSE keep-alive connection
  // (server.close() alone would wait on it). Mirrors the KI-2 reaper leak concern (section 6).
  const sockets = new Set<Socket>();
  let stopped = false;

  function onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    // (a) TOKEN GATE (DB6). Loopback bind blocks remote callers; the token defends against another
    // local process guessing the ephemeral port.
    if (!isAuthorized(req, token)) {
      writeJsonRpc(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } });
      return;
    }

    // (b) PATH GATE. Only the configured /mcp path is served.
    const reqPath = (req.url ?? '').split('?')[0];
    if (reqPath !== BRIDGE_PATH) {
      writeJsonRpc(res, 404, { jsonrpc: '2.0', id: null, error: { code: -32601, message: 'not found' } });
      return;
    }

    // (c) GET => open the server->client SSE stream, write the open frame, keep it idle. kimi opens
    // this as part of the handshake; no tool needs the server->client push (probe-proven), so the
    // stream stays idle until stop() (DB2, non-goal section 0.3).
    if (req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': open\n\n');
      const sessionId = headerString(req.headers['mcp-session-id']);
      if (sessionId) {
        const session = sessions.get(sessionId);
        if (session) {
          session.sse = res;
        } else {
          // The GET may arrive before initialize; create a lazy record so the stream is tracked.
          sessions.set(sessionId, { initialized: false, sse: res });
        }
      }
      // Do NOT end the response; it is closed only on stop().
      return;
    }

    // (d) POST => read the full body, parse, route by method.
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let msg: { id?: unknown; method?: unknown; params?: Record<string, unknown> };
        try {
          msg = JSON.parse(raw) as typeof msg;
        } catch {
          writeJsonRpc(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
          return;
        }
        routePost(req, res, msg);
      });
      req.on('error', () => {
        // A torn request body: reply once, never throw out of the handler.
        if (!res.headersSent) {
          writeJsonRpc(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
        }
      });
      return;
    }

    // Any other HTTP method.
    writeJsonRpc(res, 405, { jsonrpc: '2.0', id: null, error: { code: -32601, message: 'method not allowed' } });
  }

  function routePost(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    msg: { id?: unknown; method?: unknown; params?: Record<string, unknown> },
  ): void {
    const method = typeof msg.method === 'string' ? msg.method : '';
    const id = msg.id ?? null;

    if (method === 'initialize') {
      const sessionId = crypto.randomUUID();
      sessions.set(sessionId, { initialized: false, sse: null });
      const params = msg.params ?? {};
      const clientVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
      writeJsonRpc(
        res,
        200,
        {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientVersion ?? DEFAULT_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: serverName, version: '1.0.0' },
          },
        },
        { 'Mcp-Session-Id': sessionId },
      );
      return;
    }

    if (method === 'notifications/initialized') {
      // A NOTIFICATION (no id) -> 202, empty body. Mark the session initialized if we know it.
      const sessionId = headerString(req.headers['mcp-session-id']);
      if (sessionId) {
        const session = sessions.get(sessionId);
        if (session) {
          session.initialized = true;
        }
      }
      res.writeHead(202);
      res.end();
      return;
    }

    if (method === 'tools/list') {
      // tools/list: each tool's {name, description, inputSchema} via the pure adapter (DB3 / DB4).
      writeJsonRpc(res, 200, {
        jsonrpc: '2.0',
        id,
        result: { tools: [...tools.values()].map(toListItem) },
      });
      return;
    }

    if (method === 'tools/call') {
      // tools/call: look up params.name; unknown -> -32602. Else route to the EXISTING in-process
      // handler via callTool (which never throws, DB3) and reply {result}. callTool is async, so the
      // reply lands on the next tick; the request handler never throws out (a routing failure becomes a
      // -32603 envelope, never a 500 or a hang).
      const params = msg.params ?? {};
      const name = typeof params.name === 'string' ? params.name : '';
      const tool = tools.get(name);
      if (!tool) {
        writeJsonRpc(res, 200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'unknown tool: ' + name },
        });
        return;
      }
      const rawArgs = params.arguments;
      const args: Record<string, unknown> =
        rawArgs !== null && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : {};
      callTool(tool, args).then(
        (result) => {
          writeJsonRpc(res, 200, { jsonrpc: '2.0', id, result });
        },
        (err: unknown) => {
          // callTool never rejects (it catches a throw-past-own-catch and returns isError); this is a
          // belt-and-suspenders guard so a routing failure is a JSON-RPC error, never a 500 / a hang.
          const errMsg = err instanceof Error ? err.message : String(err);
          if (!res.headersSent) {
            writeJsonRpc(res, 200, {
              jsonrpc: '2.0',
              id,
              error: { code: -32603, message: 'bridge tool error: ' + errMsg },
            });
          }
        },
      );
      return;
    }

    // Unknown method -> JSON-RPC -32601 in a 200 envelope (never a crash, DB2).
    writeJsonRpc(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'method not found: ' + method },
    });
  }

  const server = http.createServer(onRequest);
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const url = await new Promise<string>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const address = server.address() as AddressInfo | null;
      if (!address || typeof address === 'string') {
        reject(new Error('startKimiMcpBridge: server.address() did not return an AddressInfo'));
        return;
      }
      resolve('http://127.0.0.1:' + address.port + BRIDGE_PATH);
    });
  });

  const mcpServerEntry: KimiAcpMcpServerEntry = {
    id: serverId,
    name: serverName,
    type: 'http',
    url,
    headers: [{ name: ENTRY_TOKEN_HEADER_NAME, value: 'Bearer ' + token }],
    env: [],
  };

  async function stop(): Promise<void> {
    if (stopped) {
      return;
    }
    stopped = true;
    // Deregister from the process-singleton registry so a normal stop drops the live count and
    // stopAll() is idempotent against this bridge (DB5, section 3.2). Done once, inside the guard.
    getKimiBridgeRegistry().remove(bridgeId);
    // End every idle SSE response so the socket can close.
    for (const session of sessions.values()) {
      if (session.sse && !session.sse.writableEnded) {
        try {
          session.sse.end();
        } catch {
          // best-effort
        }
      }
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve();
      };
      const timer = setTimeout(finish, STOP_FALLBACK_MS);
      timer.unref?.();
      server.close(() => {
        clearTimeout(timer);
        finish();
      });
      // Destroy every tracked socket so a kept-alive idle SSE connection cannot keep the server open.
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // best-effort
        }
      }
      sockets.clear();
    });
    const address = server.address() as AddressInfo | null;
    logger.debug({ bridgeId, port: address && typeof address !== 'string' ? address.port : null }, 'kimi mcp bridge stopped');
  }

  const bridge: KimiMcpBridge = {
    url,
    token,
    mcpServerEntry,
    bridgeId,
    stop,
  };

  // Register into the process-singleton registry AFTER listen resolved (DB5, section 3.2). The
  // bridge's own stop() deregisters; stopAll() is the app-quit forced-reap backstop.
  getKimiBridgeRegistry().register(bridge);

  logger.debug({ bridgeId, url, toolCount: config.tools.length }, 'kimi mcp bridge started');

  return bridge;
}

/** Normalize a possibly-array header value to a single string (or undefined). */
function headerString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}
