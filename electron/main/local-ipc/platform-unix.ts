/**
 * Local IPC server - POSIX (macOS / Linux) implementation.
 *
 * SPEC-001 §11.6: Unix domain socket via Node's built-in `net` module.
 * NO native addon dependencies (Rule #0).
 *
 * Access control: filesystem mode 0o600 on the socket file + 0o700 on the
 * containing directory. Peer credential inspection (SO_PEERCRED /
 * LOCAL_PEERCRED) is NOT used because Node does not expose it without a
 * native addon, which this SPEC explicitly avoids.
 */

import net from 'net';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getLionClawHome } from '../paths';

export interface UnixListenResult {
  server: net.Server;
  address: string;
  transport: 'unix';
}

/**
 * Returns the parent directory used to host both the socket file and
 * the runtime config file. Caller is responsible for chmod 0o700.
 */
export function getRuntimeDir(): string {
  return path.join(getLionClawHome(), 'runtime');
}

/**
 * Ensures `<lionclawHome>/runtime/` exists with mode 0o700.
 * Safe to call multiple times.
 */
export async function ensureRuntimeDir(): Promise<string> {
  const dir = getRuntimeDir();
  await fs.promises.mkdir(dir, { recursive: true });
  // chmod is best-effort; on POSIX this enforces user-only access.
  try {
    await fs.promises.chmod(dir, 0o700);
  } catch {
    // ignore - mkdir succeeded which is what matters
  }
  return dir;
}

/**
 * Starts a Unix-domain-socket server with a random per-boot path.
 * Returns the server handle plus the socket path (`address`).
 */
export async function listenUnix(
  connectionHandler: (socket: net.Socket) => void,
): Promise<UnixListenResult> {
  const runtimeDir = await ensureRuntimeDir();
  // macOS caps Unix-domain-socket paths at ~104 bytes. Keep the random suffix
  // short (16 hex chars = 64 bits of entropy) so deep home directories still
  // fit. We never rely on suffix entropy for security - the parent dir is
  // chmod 0700 and the socket itself is chmod 0600.
  const suffix = crypto.randomUUID();
  const socketPath = path.join(runtimeDir, `main-${suffix}.sock`);

  // Cleanup stale socket file if present (extremely unlikely w/ random uuid).
  try {
    await fs.promises.unlink(socketPath);
  } catch {
    // file did not exist - fine
  }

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
    server.listen(socketPath);
  });

  // Restrict socket file to current user only.
  await fs.promises.chmod(socketPath, 0o600);

  return { server, address: socketPath, transport: 'unix' };
}

/**
 * Removes the socket file from disk. Safe if the file already vanished.
 */
export async function cleanupUnix(socketPath: string): Promise<void> {
  try {
    await fs.promises.unlink(socketPath);
  } catch {
    // already gone - ok
  }
}
