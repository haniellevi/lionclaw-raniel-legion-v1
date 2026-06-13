/**
 * Local IPC server - Windows implementation.
 *
 * SPEC-001 §11.6: Windows named pipe via Node's built-in `net` module.
 * NO native addon dependencies (Rule #0).
 *
 * Access control: uses the Windows default named-pipe security descriptor
 * (user-restricted by default). The implementation MUST NOT loosen it.
 * No custom DACL is set (that would require ffi or a native addon).
 *
 * Defense in depth: the random pipe-name suffix means processes that did
 * not read `ipc-endpoint.json` cannot guess the pipe name even if they
 * run as the same user.
 */

import net from 'net';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getLionClawHome } from '../paths';

export interface WindowsListenResult {
  server: net.Server;
  address: string;
  transport: 'pipe';
}

/**
 * Returns the parent directory used to host the runtime config file.
 * The named pipe itself lives in the Windows namespace (`\\.\pipe\...`),
 * not on disk - but the endpoint JSON does live here.
 */
export function getRuntimeDir(): string {
  return path.join(getLionClawHome(), 'runtime');
}

/**
 * Ensures `<lionclawHome>/runtime/` exists.
 * On Windows the folder ACL inherited from the user profile already
 * restricts access; we don't try to override it.
 */
export async function ensureRuntimeDir(): Promise<string> {
  const dir = getRuntimeDir();
  await fs.promises.mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Builds a random per-boot pipe path of the form
 *   \\.\pipe\lionclaw-main-<uuid>
 *
 * Note on backslash escaping: each pair `\\` in this string literal is
 * one literal backslash. So the produced string starts with two literal
 * backslashes ("\\.\pipe\..." as the OS sees it), as required by the
 * Windows named-pipe namespace.
 */
export function buildPipePath(): string {
  return `\\\\.\\pipe\\lionclaw-main-${crypto.randomUUID()}`;
}

/**
 * Starts a named-pipe server with a random per-boot pipe name.
 */
export async function listenWindows(
  connectionHandler: (socket: net.Socket) => void,
): Promise<WindowsListenResult> {
  await ensureRuntimeDir();
  const pipePath = buildPipePath();

  const server = net.createServer(connectionHandler);

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(pipePath);
  });

  return { server, address: pipePath, transport: 'pipe' };
}

/**
 * Windows named pipes are released when the server closes; there's no
 * file to unlink. Provided for parity with the POSIX module.
 */
export async function cleanupWindows(_pipePath: string): Promise<void> {
  // no-op; pipe is destroyed when server.close() returns.
}
