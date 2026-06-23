/**
 * Seam unico de geracao/escrita/execucao de wrapper de MCP remoto autenticado.
 *
 * Concentra todo o comportamento (spawn de `mcp-remote`, montagem de args/env,
 * preflight de auth, permissoes 0700, forward de sinal, mapeamento de exit code,
 * regra Windows `npx.cmd`) que antes vivia duplicado byte-a-byte em
 * `blotato-auth.ts` e `higgsfield-auth.ts`. Cada provider passa a fornecer apenas
 * um descriptor declarativo (dados, nunca comportamento).
 *
 * Invariants de seguranca (D4):
 *  - Anti-plaintext-secret: o source NUNCA embute o valor do segredo, so o NOME
 *    da env var (`process.env[secretEnvVar]`).
 *  - Sanitizacao de header value: rejeitar CR/LF no valor do segredo (exit 2).
 *  - `headerName` validado por regex em tempo de geracao (lanca se invalido).
 *
 * NAO importa `secrets-vault` (D2): o lifecycle de sessao (snapshot/restore/
 * capture/delete/status) fica nos providers, fora deste seam.
 */
import fs from 'fs';
import path from 'path';
import { createLogger } from './logger';
import { getLionClawHome } from './paths';

const logger = createLogger('remote-mcp-wrapper');

/** Validacao do nome de header (D4.3): apenas alfanumericos e hifen. */
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;

/**
 * Variante de auth do MCP remoto. Discriminated union FECHADO (D1): o provider
 * fornece SO dados, nunca comportamento. Um terceiro modo = nova variante aqui
 * + teste proprio.
 */
export type RemoteMcpAuth =
  | {
      mode: 'header';
      /** Validado por /^[A-Za-z0-9-]+$/ na geracao (D4.3). Ex.: 'blotato-api-key'. */
      headerName: string;
      /** NOME da env var que carrega o segredo em runtime. Nunca o valor. Ex.: 'BLOTATO_API_KEY'. */
      secretEnvVar: string;
    }
  | {
      mode: 'session-dir';
      /** Diretorio de config do mcp-remote (MCP_REMOTE_CONFIG_DIR). Resolver vive no provider (D3). */
      configDir: string;
    };

export interface RemoteMcpDescriptor {
  /** Identidade do provider; usada em logs e mensagens de preflight. Ex.: 'blotato'. */
  providerId: string;
  /** URL do endpoint MCP remoto. Ex.: 'https://mcp.blotato.com/mcp'. */
  mcpUrl: string;
  /** Subdiretorio sob <lionclawHome>/runtime/. Ex.: 'blotato'. */
  runtimeSubdir: string;
  /** Nome do arquivo do wrapper. Ex.: 'blotato-mcp-wrapper.js'. */
  wrapperFileName: string;
  /** Variante de auth (union fechado). */
  auth: RemoteMcpAuth;
}

/**
 * Caminho absoluto do wrapper: <lionclawHome>/runtime/<runtimeSubdir>/<wrapperFileName>.
 * Sem efeito colateral.
 */
export function resolveRemoteMcpWrapperPath(descriptor: RemoteMcpDescriptor): string {
  return path.join(getLionClawHome(), 'runtime', descriptor.runtimeSubdir, descriptor.wrapperFileName);
}

/**
 * Funcao PURA: retorna o source do wrapper Node como string.
 * Valida headerName via regex (lanca Error se invalido - D4.3).
 * NUNCA embute valor de segredo (D4.1): no modo 'header' usa apenas
 * process.env[secretEnvVar]. No modo 'header' emite preflight que rejeita
 * CR/LF no valor (exit 2 - D4.2).
 *
 * Nao toca o filesystem nem le credenciais: tudo o que envolve disco/segredo
 * roda em SPAWN-TIME do wrapper, nao em generation-time.
 */
export function generateRemoteMcpWrapperSource(descriptor: RemoteMcpDescriptor): string {
  const { auth, mcpUrl, providerId } = descriptor;

  // Bloco comum de runtime (forward de sinal, exit code, spawn) — identico
  // entre os dois modos por paridade byte-comportamental.
  const runtimeTail = (
    command: string,
    args: string,
    env: string,
  ): string => `const command = ${command};
const args = ${args};
const env = ${env};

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
  process.stderr.write('[lionclaw-${providerId}] falha ao iniciar mcp-remote: ' + err.message + '\\n');
  process.exit(4);
});

child.on('exit', (code, signal) => {
  if (code !== null) process.exit(code);
  if (signal) process.exit(128 + 15);
  process.exit(0);
});
`;

  if (auth.mode === 'header') {
    // D4.3: validar headerName em generation-time. Lanca ANTES de retornar a string.
    if (!HEADER_NAME_RE.test(auth.headerName)) {
      throw new Error('headerName invalido: ' + auth.headerName);
    }

    return `#!/usr/bin/env node
'use strict';

const { spawn } = require('node:child_process');

const MCP_URL = ${JSON.stringify(mcpUrl)};
const API_KEY_VAR = ${JSON.stringify(auth.secretEnvVar)};
const HEADER_NAME = ${JSON.stringify(auth.headerName)};

const apiKey = process.env[API_KEY_VAR];
if (!apiKey || !apiKey.trim()) {
  process.stderr.write('[lionclaw-${providerId}] ' + API_KEY_VAR + ' ausente. Cadastre em LionClaw > Vault > ${providerId}.\\n');
  process.exit(2);
}

// D4.2: rejeitar CR/LF no valor da credencial (defesa contra header injection).
if (/[\\r\\n]/.test(apiKey)) {
  process.stderr.write('[lionclaw-${providerId}] valor de credencial invalido (CR/LF nao permitido).\\n');
  process.exit(2);
}

${runtimeTail(
  `process.platform === 'win32' ? 'npx.cmd' : 'npx'`,
  `[
  '-y', 'mcp-remote@latest',
  MCP_URL,
  '--header', HEADER_NAME + ': ' + apiKey.trim(),
  '--silent',
]`,
  `process.env`,
)}`;
  }

  // Modo session-dir: preflight via scan recursivo de *_tokens.json; mkdirSync
  // SO apos o preflight passar (ordem exigida); injeta MCP_REMOTE_CONFIG_DIR.
  return `#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const AUTH_DIR = ${JSON.stringify(auth.configDir)};
const MCP_URL = ${JSON.stringify(mcpUrl)};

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
  process.stderr.write('[lionclaw-${providerId}] ${providerId} nao autenticado. Conecte em LionClaw > Vault > ${providerId}.\\n');
  process.exit(2);
}

fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
${runtimeTail(
  `process.platform === 'win32' ? 'npx.cmd' : 'npx'`,
  `['-y', 'mcp-remote@latest', MCP_URL, '--silent']`,
  `Object.assign({}, process.env, {
  MCP_REMOTE_CONFIG_DIR: AUTH_DIR,
})`,
)}`;
}

/** Garante dir privado 0700 (mkdir recursive + chmod best-effort, non-win32). */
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

/**
 * Garante dir privado 0700, escreve o wrapper 0700 (chmod best-effort).
 * Idempotente. No modo session-dir garante DOIS dirs 0700 (runtime root +
 * configDir). Retorna o caminho absoluto escrito.
 */
export function ensureRemoteMcpWrapperSync(descriptor: RemoteMcpDescriptor): string {
  const root = path.join(getLionClawHome(), 'runtime', descriptor.runtimeSubdir);
  ensurePrivateDirSync(root);
  if (descriptor.auth.mode === 'session-dir') {
    ensurePrivateDirSync(descriptor.auth.configDir);
  }

  const wrapperPath = resolveRemoteMcpWrapperPath(descriptor);
  fs.writeFileSync(wrapperPath, generateRemoteMcpWrapperSource(descriptor), {
    encoding: 'utf8',
    mode: 0o700,
  });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(wrapperPath, 0o700);
    } catch {
      // best effort: parent dir mode still limits access to this user.
    }
  }

  logger.info({ providerId: descriptor.providerId, wrapperPath }, 'Remote MCP wrapper ensured');
  return wrapperPath;
}
