import fs from 'fs';
import path from 'path';
import { createLogger } from './logger';
import { getLionClawHome } from './paths';

const logger = createLogger('blotato-auth');

export const BLOTATO_MCP_URL = 'https://mcp.blotato.com/mcp';
export const BLOTATO_API_KEY_SECRET = 'BLOTATO_API_KEY';

function getBlotatoRuntimeRoot(): string {
  return path.join(getLionClawHome(), 'runtime', 'blotato');
}

export function getBlotatoMcpWrapperPath(): string {
  return path.join(getBlotatoRuntimeRoot(), 'blotato-mcp-wrapper.js');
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

function wrapperSource(): string {
  return `#!/usr/bin/env node
'use strict';

const { spawn } = require('node:child_process');

const MCP_URL = ${JSON.stringify(BLOTATO_MCP_URL)};
const API_KEY_VAR = ${JSON.stringify(BLOTATO_API_KEY_SECRET)};

const apiKey = process.env[API_KEY_VAR];
if (!apiKey || !apiKey.trim()) {
  process.stderr.write('[lionclaw-blotato] BLOTATO_API_KEY ausente. Cadastre em LionClaw > Vault > Blotato.\\n');
  process.exit(2);
}

const command = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const args = [
  '-y', 'mcp-remote@latest',
  MCP_URL,
  '--header', 'blotato-api-key: ' + apiKey.trim(),
  '--silent',
];

const child = spawn(command, args, {
  stdio: 'inherit',
  env: process.env,
});

const forward = (signal) => {
  try { child.kill(signal); } catch (_err) { /* ignore */ }
};
process.on('SIGTERM', () => forward('SIGTERM'));
process.on('SIGINT', () => forward('SIGINT'));

child.on('error', (err) => {
  process.stderr.write('[lionclaw-blotato] falha ao iniciar mcp-remote: ' + err.message + '\\n');
  process.exit(4);
});

child.on('exit', (code, signal) => {
  if (code !== null) process.exit(code);
  if (signal) process.exit(128 + 15);
  process.exit(0);
});
`;
}

export function ensureBlotatoMcpWrapperSync(): string {
  const root = getBlotatoRuntimeRoot();
  const wrapperPath = getBlotatoMcpWrapperPath();
  ensurePrivateDirSync(root);
  fs.writeFileSync(wrapperPath, wrapperSource(), { encoding: 'utf8', mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(wrapperPath, 0o700);
    } catch {
      // best effort: parent dir mode still limits access to this user.
    }
  }
  logger.info({ wrapperPath }, 'Blotato MCP wrapper ensured');
  return wrapperPath;
}
