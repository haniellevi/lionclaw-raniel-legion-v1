/**
 * Suite minima (SPEC sec 9, D4) do seam central de wrapper de MCP remoto.
 *
 * Categorias de teste:
 *  - Geracao do source (string pura): assert in-process dos invariantes.
 *  - Filesystem (mkdir/writeFile/chmod): tmpdir real, mode 0700, idempotencia,
 *    full-tree scan anti-plaintext (espelho de SP-13.6 do test do codex).
 *  - Subprocess real do preflight via process.execPath (CR/LF e credencial
 *    ausente -> exit 2), sem rede: o preflight falha ANTES do spawn de `npx`.
 *
 * Forma espelhada de
 * electron/main/codex-sdk/__tests__/mcp-wrapper-no-plaintext-secret.test.ts:
 * mock de os.homedir para sandbox + mock do logger + scan de arvore.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

let SANDBOX = '';

beforeEach(() => {
  SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'lionclaw-remote-mcp-'));
  vi.spyOn(os, 'homedir').mockReturnValue(SANDBOX);
});

afterEach(() => {
  vi.restoreAllMocks();
  try {
    fs.rmSync(SANDBOX, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
  vi.resetModules();
});

vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// getLionClawHome usa os.homedir() (mockado para SANDBOX) -> tudo cai sob a
// sandbox. Sem mock dedicado do module de paths.

const BLOTATO_KEY_VAR = 'BLOTATO_API_KEY';
// Valor sinteticamente "obviamente segredo": o teste falha se esta string
// exata aparecer em qualquer lugar sob SANDBOX ou no source gerado.
const SECRET_VALUE = 'blt-SECRET_VALUE_XYZ.abcdef.NEVER_TO_DISK';

import {
  generateRemoteMcpWrapperSource,
  ensureRemoteMcpWrapperSync,
  resolveRemoteMcpWrapperPath,
  type RemoteMcpDescriptor,
} from '../remote-mcp-wrapper';

function blotatoDescriptor(): RemoteMcpDescriptor {
  return {
    providerId: 'blotato',
    mcpUrl: 'https://mcp.blotato.com/mcp',
    runtimeSubdir: 'blotato',
    wrapperFileName: 'blotato-mcp-wrapper.js',
    auth: { mode: 'header', headerName: 'blotato-api-key', secretEnvVar: BLOTATO_KEY_VAR },
  };
}

function higgsfieldDescriptor(): RemoteMcpDescriptor {
  return {
    providerId: 'higgsfield',
    mcpUrl: 'https://mcp.higgsfield.ai/mcp',
    runtimeSubdir: 'higgsfield',
    wrapperFileName: 'higgsfield-mcp-wrapper.js',
    auth: { mode: 'session-dir', configDir: path.join(SANDBOX, '.lionclaw', 'runtime', 'higgsfield', 'mcp-auth') },
  };
}

function walk(dir: string, acc: string[]): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, acc);
    } else if (entry.isFile()) {
      acc.push(full);
    }
  }
  return acc;
}

describe('remote-mcp-wrapper :: modo header (Blotato)', () => {
  it('source referencia process.env e o NOME da env var (metadata, nao segredo)', () => {
    const src = generateRemoteMcpWrapperSource(blotatoDescriptor());
    expect(src).toContain('process.env[API_KEY_VAR]');
    expect(src).toContain(BLOTATO_KEY_VAR);
  });

  it('anti-plaintext (NAO-tautologico): valor do segredo nunca aparece no source nem em disco', () => {
    // Setar a env ANTES de gerar/escrever: sem isso o scan seria tautologico.
    const prev = process.env[BLOTATO_KEY_VAR];
    process.env[BLOTATO_KEY_VAR] = SECRET_VALUE;
    try {
      const src = generateRemoteMcpWrapperSource(blotatoDescriptor());
      expect(src).not.toContain(SECRET_VALUE);

      ensureRemoteMcpWrapperSync(blotatoDescriptor());

      const files = walk(SANDBOX, []);
      expect(files.length).toBeGreaterThan(0);
      const hits: string[] = [];
      for (const file of files) {
        let content: string;
        try {
          content = fs.readFileSync(file, 'utf8');
        } catch {
          continue;
        }
        if (content.includes(SECRET_VALUE)) hits.push(file);
      }
      expect(hits).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env[BLOTATO_KEY_VAR];
      else process.env[BLOTATO_KEY_VAR] = prev;
    }
  });

  it('source contem preflight CR/LF (/[\\r\\n]/ + exit 2)', () => {
    const src = generateRemoteMcpWrapperSource(blotatoDescriptor());
    expect(src).toContain('/[\\r\\n]/.test(apiKey)');
    expect(src).toContain('process.exit(2)');
  });

  it('source monta --header como HEADER_NAME + \': \' + ...', () => {
    const src = generateRemoteMcpWrapperSource(blotatoDescriptor());
    expect(src).toContain("'--header'");
    expect(src).toContain("HEADER_NAME + ': ' + apiKey.trim()");
    expect(src).toContain('"blotato-api-key"');
  });

  it('source do modo header herda process.env direto no spawn (sem clonar)', () => {
    const src = generateRemoteMcpWrapperSource(blotatoDescriptor());
    expect(src).toContain('const env = process.env;');
    // Garantir que o header NAO usa Object.assign / MCP_REMOTE_CONFIG_DIR.
    expect(src).not.toContain('Object.assign');
    expect(src).not.toContain('MCP_REMOTE_CONFIG_DIR');
  });

  it('generateRemoteMcpWrapperSource LANCA quando headerName viola a regex', () => {
    const invalids = ['x: y', 'a\nb', 'has space', 'under_score', ''];
    for (const headerName of invalids) {
      const d: RemoteMcpDescriptor = {
        ...blotatoDescriptor(),
        auth: { mode: 'header', headerName, secretEnvVar: BLOTATO_KEY_VAR },
      };
      expect(() => generateRemoteMcpWrapperSource(d)).toThrow(/headerName invalido/);
    }
  });

  it('aceita headerName valido (/^[A-Za-z0-9-]+$/)', () => {
    const d: RemoteMcpDescriptor = {
      ...blotatoDescriptor(),
      auth: { mode: 'header', headerName: 'X-Api-Key-2', secretEnvVar: BLOTATO_KEY_VAR },
    };
    expect(() => generateRemoteMcpWrapperSource(d)).not.toThrow();
  });
});

describe('remote-mcp-wrapper :: paridade de runtime (comum aos dois modos)', () => {
  it('mapeia exit por sinal como 128 + 15 literal; code propagado; default exit(0)', () => {
    for (const d of [blotatoDescriptor(), higgsfieldDescriptor()]) {
      const src = generateRemoteMcpWrapperSource(d);
      expect(src).toContain('if (code !== null) process.exit(code);');
      expect(src).toContain('if (signal) process.exit(128 + 15);');
      expect(src).toContain('process.exit(0);');
      // Nao "corrigir" para 128 + signal.
      expect(src).not.toContain('128 + signal');
    }
  });

  it('trata child.on(error) com exit 4', () => {
    for (const d of [blotatoDescriptor(), higgsfieldDescriptor()]) {
      const src = generateRemoteMcpWrapperSource(d);
      expect(src).toContain("child.on('error'");
      expect(src).toContain('process.exit(4)');
    }
  });

  it('usa regra Windows npx.cmd vs npx', () => {
    for (const d of [blotatoDescriptor(), higgsfieldDescriptor()]) {
      const src = generateRemoteMcpWrapperSource(d);
      expect(src).toContain("process.platform === 'win32' ? 'npx.cmd' : 'npx'");
    }
  });

  it('forward de SIGTERM/SIGINT via child.kill(signal)', () => {
    for (const d of [blotatoDescriptor(), higgsfieldDescriptor()]) {
      const src = generateRemoteMcpWrapperSource(d);
      expect(src).toContain("process.on('SIGTERM'");
      expect(src).toContain("process.on('SIGINT'");
      expect(src).toContain('child.kill(signal)');
    }
  });

  it('args base sempre -y mcp-remote@latest <url> --silent', () => {
    for (const d of [blotatoDescriptor(), higgsfieldDescriptor()]) {
      const src = generateRemoteMcpWrapperSource(d);
      expect(src).toContain("'-y', 'mcp-remote@latest'");
      expect(src).toContain("'--silent'");
    }
  });
});

describe('remote-mcp-wrapper :: subprocess real do preflight (header, offline)', () => {
  it('CR/LF na credencial -> exit 2 via process.execPath', () => {
    const wrapperPath = ensureRemoteMcpWrapperSync(blotatoDescriptor());
    const res = spawnSync(process.execPath, [wrapperPath], {
      env: { ...process.env, [BLOTATO_KEY_VAR]: 'abc\nx' },
      encoding: 'utf8',
    });
    expect(res.status).toBe(2);
  });

  it('credencial ausente -> exit 2 via process.execPath', () => {
    const wrapperPath = ensureRemoteMcpWrapperSync(blotatoDescriptor());
    const env = { ...process.env };
    delete env[BLOTATO_KEY_VAR];
    const res = spawnSync(process.execPath, [wrapperPath], {
      env,
      encoding: 'utf8',
    });
    expect(res.status).toBe(2);
  });
});

describe('remote-mcp-wrapper :: modo session-dir (Higgsfield)', () => {
  it('source usa MCP_REMOTE_CONFIG_DIR clonando via Object.assign', () => {
    const src = generateRemoteMcpWrapperSource(higgsfieldDescriptor());
    expect(src).toContain('MCP_REMOTE_CONFIG_DIR: AUTH_DIR');
    expect(src).toContain('Object.assign({}, process.env');
  });

  it('source mantem preflight hasTokenFile (*_tokens.json) com exit 2, sem embutir token', () => {
    const src = generateRemoteMcpWrapperSource(higgsfieldDescriptor());
    expect(src).toContain('function hasTokenFile(dir)');
    expect(src).toContain("entry.name.endsWith('_tokens.json')");
    expect(src).toContain('if (!hasTokenFile(AUTH_DIR))');
    expect(src).toContain('process.exit(2)');
  });

  it('source contem mkdirSync(... mode: 0o700) APOS o preflight', () => {
    const src = generateRemoteMcpWrapperSource(higgsfieldDescriptor());
    expect(src).toContain('fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 })');
    // Ordem: preflight (exit 2) deve aparecer antes do mkdirSync.
    const preflightIdx = src.indexOf('if (!hasTokenFile(AUTH_DIR))');
    const mkdirIdx = src.indexOf('fs.mkdirSync(AUTH_DIR');
    expect(preflightIdx).toBeGreaterThan(-1);
    expect(mkdirIdx).toBeGreaterThan(preflightIdx);
  });
});

describe('remote-mcp-wrapper :: filesystem (ensureRemoteMcpWrapperSync)', () => {
  it('escreve o wrapper em runtime/<subdir>/<file>', () => {
    const wrapperPath = ensureRemoteMcpWrapperSync(blotatoDescriptor());
    const expected = resolveRemoteMcpWrapperPath(blotatoDescriptor());
    expect(wrapperPath).toBe(expected);
    expect(wrapperPath).toBe(
      path.join(SANDBOX, '.lionclaw', 'runtime', 'blotato', 'blotato-mcp-wrapper.js'),
    );
    expect(fs.existsSync(wrapperPath)).toBe(true);
  });

  it('aplica mode 0700 no wrapper e no dir (non-win32)', () => {
    if (process.platform === 'win32') return;
    const wrapperPath = ensureRemoteMcpWrapperSync(blotatoDescriptor());
    const fileMode = fs.statSync(wrapperPath).mode & 0o777;
    expect(fileMode).toBe(0o700);
    const dirMode = fs.statSync(path.dirname(wrapperPath)).mode & 0o777;
    expect(dirMode).toBe(0o700);
  });

  it('session-dir garante DOIS dirs 0700 (runtime root + configDir)', () => {
    const d = higgsfieldDescriptor();
    ensureRemoteMcpWrapperSync(d);
    const root = path.join(SANDBOX, '.lionclaw', 'runtime', 'higgsfield');
    expect(fs.existsSync(root)).toBe(true);
    expect(fs.existsSync((d.auth as { mode: 'session-dir'; configDir: string }).configDir)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(root).mode & 0o777).toBe(0o700);
      expect(
        fs.statSync((d.auth as { mode: 'session-dir'; configDir: string }).configDir).mode & 0o777,
      ).toBe(0o700);
    }
  });

  it('idempotente: segunda chamada reescreve sem erro com conteudo identico', () => {
    const wrapperPath = ensureRemoteMcpWrapperSync(blotatoDescriptor());
    const first = fs.readFileSync(wrapperPath, 'utf8');
    const wrapperPath2 = ensureRemoteMcpWrapperSync(blotatoDescriptor());
    const second = fs.readFileSync(wrapperPath2, 'utf8');
    expect(wrapperPath2).toBe(wrapperPath);
    expect(second).toBe(first);
  });

  it('full-tree scan: secret fake nao aparece em nenhum arquivo sob a sandbox', () => {
    const prev = process.env[BLOTATO_KEY_VAR];
    process.env[BLOTATO_KEY_VAR] = SECRET_VALUE;
    try {
      ensureRemoteMcpWrapperSync(blotatoDescriptor());
      ensureRemoteMcpWrapperSync(higgsfieldDescriptor());
      const files = walk(SANDBOX, []);
      expect(files.length).toBeGreaterThan(0);
      const hits: string[] = [];
      for (const file of files) {
        let content: string;
        try {
          content = fs.readFileSync(file, 'utf8');
        } catch {
          continue;
        }
        if (content.includes(SECRET_VALUE)) hits.push(file);
      }
      expect(hits).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env[BLOTATO_KEY_VAR];
      else process.env[BLOTATO_KEY_VAR] = prev;
    }
  });
});
