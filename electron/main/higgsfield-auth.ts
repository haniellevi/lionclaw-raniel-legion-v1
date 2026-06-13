import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { createLogger } from './logger';
import { getLionClawHome } from './paths';
import { deleteSecret, getSecret, setSecret } from './secrets-vault';

const logger = createLogger('higgsfield-auth');

export const HIGGSFIELD_MCP_URL = 'https://mcp.higgsfield.ai/mcp';
export const HIGGSFIELD_SESSION_SECRET_KEY = 'HIGGSFIELD_MCP_SESSION';
const LEGACY_HIGGSFIELD_CREDENTIALS_KEY = 'HIGGSFIELD_CREDENTIALS';

const SNAPSHOT_VERSION = 1;
const MAX_SESSION_FILE_BYTES = 1024 * 1024;
const MAX_SESSION_TOTAL_BYTES = 4 * 1024 * 1024;
const AUTH_CONNECT_TIMEOUT_MS = 5 * 60 * 1000;

interface SessionFileSnapshot {
  path: string;
  contentBase64: string;
}

interface HiggsfieldSessionSnapshot {
  version: typeof SNAPSHOT_VERSION;
  capturedAt: string;
  files: SessionFileSnapshot[];
}

export interface HiggsfieldAuthStatus {
  configured: boolean;
  localSession: boolean;
  authDir: string;
  wrapperPath: string;
  lastCapturedAt?: string;
}

export type HiggsfieldConnectResult = {
  ok: true;
  status: HiggsfieldAuthStatus;
} | {
  ok: false;
  error: string;
  status: HiggsfieldAuthStatus;
};

function getHiggsfieldRuntimeRoot(): string {
  return path.join(getLionClawHome(), 'runtime', 'higgsfield');
}

export function getHiggsfieldAuthDir(): string {
  return path.join(getHiggsfieldRuntimeRoot(), 'mcp-auth');
}

export function getHiggsfieldMcpWrapperPath(): string {
  return path.join(getHiggsfieldRuntimeRoot(), 'higgsfield-mcp-wrapper.js');
}

function ensurePrivateDirSync(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // best effort: home-directory ACL still limits access to this user.
    }
  }
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true });
  if (process.platform !== 'win32') {
    try {
      await fs.promises.chmod(dir, 0o700);
    } catch {
      // best effort: home-directory ACL still limits access to this user.
    }
  }
}

function hasTokenFileSync(dir: string): boolean {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && hasTokenFileSync(full)) return true;
      if (entry.isFile() && entry.name.endsWith('_tokens.json')) return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function hasTokenFile(dir: string): Promise<boolean> {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && (await hasTokenFile(full))) return true;
      if (entry.isFile() && entry.name.endsWith('_tokens.json')) return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function listSessionFiles(root: string, current = root): Promise<string[]> {
  const entries = await fs.promises.readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listSessionFiles(root, full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function toSnapshotPath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/');
}

function resolveSnapshotPath(root: string, relativePath: string): string {
  if (!relativePath || path.isAbsolute(relativePath)) {
    throw new Error('Snapshot de sessao Higgsfield invalido.');
  }
  const parts = relativePath.split('/');
  if (parts.some((part) => part === '..' || part === '' || part.includes('\\'))) {
    throw new Error('Snapshot de sessao Higgsfield contem caminho invalido.');
  }
  const target = path.join(root, ...parts);
  const normalizedRoot = path.resolve(root);
  const normalizedTarget = path.resolve(target);
  if (normalizedTarget !== normalizedRoot && !normalizedTarget.startsWith(`${normalizedRoot}${path.sep}`)) {
    throw new Error('Snapshot de sessao Higgsfield escapa do diretorio de auth.');
  }
  return normalizedTarget;
}

async function readSnapshotFromAuthDir(authDir: string): Promise<HiggsfieldSessionSnapshot | null> {
  if (!(await hasTokenFile(authDir))) return null;

  const files = await listSessionFiles(authDir);
  let totalBytes = 0;
  const snapshotFiles: SessionFileSnapshot[] = [];

  for (const file of files) {
    const stat = await fs.promises.stat(file);
    if (stat.size > MAX_SESSION_FILE_BYTES) {
      logger.warn({ file, size: stat.size }, 'Skipping oversized Higgsfield auth file');
      continue;
    }
    totalBytes += stat.size;
    if (totalBytes > MAX_SESSION_TOTAL_BYTES) {
      throw new Error('Sessao Higgsfield excede o tamanho maximo permitido para o Vault.');
    }
    const content = await fs.promises.readFile(file);
    snapshotFiles.push({
      path: toSnapshotPath(authDir, file),
      contentBase64: content.toString('base64'),
    });
  }

  if (snapshotFiles.length === 0) return null;
  return {
    version: SNAPSHOT_VERSION,
    capturedAt: new Date().toISOString(),
    files: snapshotFiles,
  };
}

async function writeSnapshotToAuthDir(snapshot: HiggsfieldSessionSnapshot, authDir: string): Promise<void> {
  if (snapshot.version !== SNAPSHOT_VERSION || !Array.isArray(snapshot.files)) {
    throw new Error('Snapshot de sessao Higgsfield nao suportado.');
  }

  await fs.promises.rm(authDir, { recursive: true, force: true });
  await ensurePrivateDir(authDir);

  for (const file of snapshot.files) {
    const target = resolveSnapshotPath(authDir, file.path);
    await ensurePrivateDir(path.dirname(target));
    const content = Buffer.from(file.contentBase64, 'base64');
    await fs.promises.writeFile(target, content, { mode: 0o600 });
    if (process.platform !== 'win32') {
      try {
        await fs.promises.chmod(target, 0o600);
      } catch {
        // best effort: parent dir mode still limits access to this user.
      }
    }
  }
}

async function readSnapshotFromVault(): Promise<HiggsfieldSessionSnapshot | null> {
  const raw = await getSecret(HIGGSFIELD_SESSION_SECRET_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as HiggsfieldSessionSnapshot;
  } catch (error) {
    logger.warn({ error }, 'Invalid Higgsfield session snapshot in Vault');
    return null;
  }
}

export async function restoreHiggsfieldSessionFromVault(): Promise<boolean> {
  const snapshot = await readSnapshotFromVault();
  if (!snapshot) return false;
  await writeSnapshotToAuthDir(snapshot, getHiggsfieldAuthDir());
  logger.info('Higgsfield MCP session restored from Vault');
  return true;
}

export async function captureHiggsfieldSessionToVault(): Promise<boolean> {
  const authDir = getHiggsfieldAuthDir();
  const snapshot = await readSnapshotFromAuthDir(authDir);
  if (!snapshot) return false;
  await setSecret(HIGGSFIELD_SESSION_SECRET_KEY, JSON.stringify(snapshot));
  logger.info({ files: snapshot.files.length }, 'Higgsfield MCP session saved to Vault');
  return true;
}

export async function deleteHiggsfieldSession(): Promise<void> {
  await deleteSecret(HIGGSFIELD_SESSION_SECRET_KEY);
  await deleteSecret(LEGACY_HIGGSFIELD_CREDENTIALS_KEY);
  await fs.promises.rm(getHiggsfieldAuthDir(), { recursive: true, force: true });
  logger.info('Higgsfield MCP session removed');
}

export async function getHiggsfieldAuthStatus(): Promise<HiggsfieldAuthStatus> {
  const snapshot = await readSnapshotFromVault();
  return {
    configured: snapshot !== null,
    localSession: await hasTokenFile(getHiggsfieldAuthDir()),
    authDir: getHiggsfieldAuthDir(),
    wrapperPath: getHiggsfieldMcpWrapperPath(),
    lastCapturedAt: snapshot?.capturedAt,
  };
}

function wrapperSource(authDir: string): string {
  return `#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const AUTH_DIR = ${JSON.stringify(authDir)};
const MCP_URL = ${JSON.stringify(HIGGSFIELD_MCP_URL)};

function hasTokenFile(dir) {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && hasTokenFile(full)) return true;
      if (entry.isFile() && entry.name.endsWith('_tokens.json')) return true;
    }
  } catch (_err) {
    return false;
  }
  return false;
}

if (!hasTokenFile(AUTH_DIR)) {
  process.stderr.write('[lionclaw-higgsfield] Higgsfield nao autenticado. Conecte em LionClaw > Vault > Higgsfield.\\n');
  process.exit(2);
}

fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
const command = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const args = ['-y', 'mcp-remote@latest', MCP_URL, '--silent'];
const env = Object.assign({}, process.env, {
  MCP_REMOTE_CONFIG_DIR: AUTH_DIR,
});

const child = spawn(command, args, {
  stdio: 'inherit',
  env,
});

const forward = (signal) => {
  try { child.kill(signal); } catch (_err) { /* ignore */ }
};
process.on('SIGTERM', () => forward('SIGTERM'));
process.on('SIGINT', () => forward('SIGINT'));

child.on('error', (err) => {
  process.stderr.write('[lionclaw-higgsfield] falha ao iniciar mcp-remote: ' + err.message + '\\n');
  process.exit(4);
});

child.on('exit', (code, signal) => {
  if (code !== null) process.exit(code);
  if (signal) process.exit(128 + 15);
  process.exit(0);
});
`;
}

export function ensureHiggsfieldMcpWrapperSync(): string {
  const root = getHiggsfieldRuntimeRoot();
  const authDir = getHiggsfieldAuthDir();
  const wrapperPath = getHiggsfieldMcpWrapperPath();
  ensurePrivateDirSync(root);
  ensurePrivateDirSync(authDir);
  fs.writeFileSync(wrapperPath, wrapperSource(authDir), { encoding: 'utf8', mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(wrapperPath, 0o700);
    } catch {
      // best effort: parent dir mode still limits access to this user.
    }
  }
  return wrapperPath;
}

function truncateOutput(text: string): string {
  return text.length > 1200 ? `${text.slice(-1200)}` : text;
}

export async function connectHiggsfield(options?: { force?: boolean }): Promise<HiggsfieldConnectResult> {
  const force = options?.force === true;
  const authDir = getHiggsfieldAuthDir();
  ensureHiggsfieldMcpWrapperSync();

  if (force) {
    await fs.promises.rm(authDir, { recursive: true, force: true });
  } else {
    await restoreHiggsfieldSessionFromVault();
  }
  await ensurePrivateDir(authDir);

  const command = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const args = ['-y', '-p', 'mcp-remote@latest', 'mcp-remote-client', HIGGSFIELD_MCP_URL];
  const env = {
    ...process.env,
    MCP_REMOTE_CONFIG_DIR: authDir,
    NO_COLOR: '1',
  };

  const result = await new Promise<{ code: number | null; error?: string }>((resolve) => {
    const child = spawn(command, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let stdout = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      resolve({ code: null, error: 'Tempo limite ao autenticar Higgsfield. Tente conectar novamente.' });
    }, AUTH_CONNECT_TIMEOUT_MS);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = truncateOutput(stdout + chunk.toString());
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = truncateOutput(stderr + chunk.toString());
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, error: error.message });
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const output = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n');
      resolve({ code, error: code === 0 ? undefined : output || `Processo saiu com codigo ${code}` });
    });
  });

  if (result.code !== 0) {
    logger.warn({ error: result.error }, 'Higgsfield auth command failed');
    return {
      ok: false,
      error: result.error ?? 'Nao foi possivel autenticar Higgsfield.',
      status: await getHiggsfieldAuthStatus(),
    };
  }

  const saved = await captureHiggsfieldSessionToVault();
  if (!saved) {
    return {
      ok: false,
      error: 'Login finalizou, mas nenhum token Higgsfield foi encontrado para salvar no Vault.',
      status: await getHiggsfieldAuthStatus(),
    };
  }

  return {
    ok: true,
    status: await getHiggsfieldAuthStatus(),
  };
}
