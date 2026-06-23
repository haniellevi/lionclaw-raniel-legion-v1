/**
 * Local IPC server entry point.
 *
 * SPEC-001 §11.6: cross-platform Unix-domain-socket / Windows-named-pipe
 * server that helper MCPs and Codex MCP wrappers connect to over a small
 * newline-delimited JSON-RPC 2.0 surface.
 *
 * Public API:
 *   - registerWindowProvider(provider)
 *   - startLocalIpcServer()
 *   - stopLocalIpcServer()
 *   - getCurrentEndpoint()
 */

import type { BrowserWindow } from 'electron';
import net from 'net';
import fs from 'fs';
import path from 'path';
import { createLogger } from '../logger';
// (F8 - SPEC estrada-fixes, Trilho A) sonda de integridade da linha JSON-RPC
// escrita pelo main (costura 4 da investigacao da pendingQuestion corrompida).
import { textProbe } from '../pipeline-shared/text-probe';
import { dispatch, type JsonRpcContext, type JsonRpcRequest } from './jsonrpc-methods';
import {
  listenUnix,
  cleanupUnix,
  ensureRuntimeDir as ensureRuntimeDirUnix,
  getRuntimeDir as getRuntimeDirUnix,
  type UnixListenResult,
} from './platform-unix';
import {
  listenWindows,
  cleanupWindows,
  ensureRuntimeDir as ensureRuntimeDirWindows,
  getRuntimeDir as getRuntimeDirWindows,
  type WindowsListenResult,
} from './platform-windows';

const logger = createLogger('local-ipc');

type ListenResult = UnixListenResult | WindowsListenResult;

interface ServerState {
  server: net.Server;
  address: string;
  transport: 'unix' | 'pipe';
  endpointFile: string;
}

let state: ServerState | null = null;
let windowProvider: (() => BrowserWindow | null) | null = null;

/**
 * Registers the BrowserWindow accessor used by `ask_user_question`.
 * Safe to call before or after `startLocalIpcServer`.
 */
export function registerWindowProvider(provider: () => BrowserWindow | null): void {
  windowProvider = provider;
}

function getContext(): JsonRpcContext {
  return {
    getWindow: () => (windowProvider ? windowProvider() : null),
  };
}

function getRuntimeDir(): string {
  return process.platform === 'win32' ? getRuntimeDirWindows() : getRuntimeDirUnix();
}

function getEndpointFilePath(): string {
  return path.join(getRuntimeDir(), 'ipc-endpoint.json');
}

async function writeEndpointFile(transport: 'unix' | 'pipe', address: string): Promise<string> {
  const file = getEndpointFilePath();
  const payload = JSON.stringify({ transport, address });
  await fs.promises.writeFile(file, payload, { encoding: 'utf8' });
  if (process.platform !== 'win32') {
    try {
      await fs.promises.chmod(file, 0o600);
    } catch (err) {
      logger.warn({ err }, 'chmod failed for ipc-endpoint.json (best-effort)');
    }
  }
  return file;
}

async function removeEndpointFile(file: string): Promise<void> {
  try {
    await fs.promises.unlink(file);
  } catch {
    // already gone - fine
  }
}

// ---- Connection handler ----

function handleConnection(socket: net.Socket): void {
  let buffer = '';
  socket.setEncoding('utf8');

  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let newlineIdx = buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (line.length > 0) {
        void handleLine(socket, line);
      }
      newlineIdx = buffer.indexOf('\n');
    }
  });

  socket.on('error', (err) => {
    logger.warn({ err: err.message }, 'client socket error');
  });
}

async function handleLine(socket: net.Socket, line: string): Promise<void> {
  let req: JsonRpcRequest;
  try {
    req = JSON.parse(line) as JsonRpcRequest;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const response = {
      jsonrpc: '2.0' as const,
      id: null,
      error: { code: -32700, message: `Parse error: ${message}` },
    };
    writeResponse(socket, response);
    return;
  }
  if (!req || typeof req.method !== 'string') {
    writeResponse(socket, {
      jsonrpc: '2.0',
      id: req && req.id != null ? req.id : null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    return;
  }
  try {
    const response = await dispatch(getContext(), req);
    writeResponse(socket, response);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeResponse(socket, {
      jsonrpc: '2.0',
      id: req.id ?? null,
      error: { code: -32603, message: `Internal error: ${message}` },
    });
  }
}

function writeResponse(socket: net.Socket, response: unknown): void {
  try {
    const line = JSON.stringify(response);
    // (F8 Trilho A, costura 4) Sonda da linha JSON-RPC escrita pelo main
    // (sha256 + byte-length, DEBUG-only). Comparavel com a costura 5 (linha
    // lida pelo subprocess, local-ipc-client handleLine sob
    // LIONCLAW_IPC_HASH_DEBUG=1): hashes divergentes = corrupcao no transporte.
    const id = (response as { id?: number | string | null } | null)?.id ?? null;
    logger.debug({ id, probe: textProbe(line) }, '(F8) jsonrpc linha escrita');
    socket.write(line + '\n');
  } catch (err) {
    logger.warn({ err }, 'failed to write response');
  }
}

// ---- Lifecycle ----

export async function startLocalIpcServer(): Promise<void> {
  if (state) {
    logger.warn('startLocalIpcServer called while already running - ignoring');
    return;
  }

  // Make sure the runtime directory exists with the right permissions.
  if (process.platform === 'win32') {
    await ensureRuntimeDirWindows();
  } else {
    await ensureRuntimeDirUnix();
  }

  const listenResult: ListenResult =
    process.platform === 'win32'
      ? await listenWindows(handleConnection)
      : await listenUnix(handleConnection);

  const endpointFile = await writeEndpointFile(listenResult.transport, listenResult.address);

  state = {
    server: listenResult.server,
    address: listenResult.address,
    transport: listenResult.transport,
    endpointFile,
  };

  logger.info(
    { transport: listenResult.transport, address: listenResult.address, endpointFile },
    'local-ipc server started',
  );
}

export async function stopLocalIpcServer(): Promise<void> {
  if (!state) return;
  const { server, address, transport, endpointFile } = state;
  state = null;

  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    // Give in-flight clients a moment, but don't block shutdown forever.
    setTimeout(() => resolve(), 2000).unref();
  });

  if (transport === 'unix') {
    await cleanupUnix(address);
  } else {
    await cleanupWindows(address);
  }

  await removeEndpointFile(endpointFile);

  logger.info({ transport, address }, 'local-ipc server stopped');
}

export function getCurrentEndpoint():
  | { transport: 'unix' | 'pipe'; address: string; endpointFile: string }
  | null {
  if (!state) return null;
  return {
    transport: state.transport,
    address: state.address,
    endpointFile: state.endpointFile,
  };
}
