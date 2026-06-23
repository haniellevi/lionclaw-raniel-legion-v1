/**
 * kimi-availability.ts
 *
 * Binary resolution + auth-mode detection for the native Kimi runtime.
 *
 * The @moonshot-ai/kimi-agent-sdk bundles NO `kimi` binary; it spawns an
 * externally-installed `kimi` CLI (GROUND-TRUTH §1.1). So availability means BOTH
 * "is the `kimi` binary resolvable" AND "is the user authenticated" (subscription
 * via `/login`). Kimi is FULL SUBSCRIPTION: there is no api-key fallback.
 *
 * Mirrors the proven `resolveCodexBinary` / `isCodexAvailable` shape in
 * codex-bridge.ts (the legacy bridge is FROZEN; this is a NEW isolated module).
 *
 * SPEC-011 §6.7, §7; GROUND-TRUTH §1.1, §6.
 */

import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import which from 'which';
import { createLogger } from '../logger';
import { getSetting } from '../db';

const logger = createLogger('kimi-availability');

export type KimiAuthMode = 'subscription' | 'none';

export interface KimiAvailability {
  installed: boolean;
  version: string | null;
  authenticated: boolean;
  authMode: KimiAuthMode;
}

/**
 * Raised when the Kimi runtime cannot service a request (binary missing, not
 * logged in, or unsupported platform). Parallel to `CodexUnavailableError` in
 * codex-bridge.ts.
 */
export class KimiUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KimiUnavailableError';
  }
}

/**
 * Resolve the `kimi` CLI binary path. MIRRORS resolveCodexBinary (codex-bridge.ts):
 *  (a) explicit setting `kimi_binary_path` if it exists on disk;
 *  (b) `which('kimi')`;
 *  (c) Windows npm-global fallbacks (`.cmd` / `.exe` / bare) under %APPDATA%\npm
 *      and %USERPROFILE%\AppData\Roaming\npm.
 *
 * A returned `.cmd` path implies `shell: true` for any spawn (Windows). Returns
 * null when nothing is resolvable.
 */
export async function resolveKimiBinary(): Promise<string | null> {
  try {
    const settingPath = getSetting('kimi_binary_path');
    if (settingPath && fs.existsSync(settingPath)) {
      return settingPath;
    }
  } catch {
    // db may not be initialized in tests
  }
  try {
    return await which('kimi');
  } catch {
    // Fallback: probe common Windows npm global bin locations
    if (process.platform === 'win32') {
      const candidates: string[] = [];
      const appData = process.env['APPDATA'];
      const userProfile = process.env['USERPROFILE'] ?? os.homedir();
      if (appData) {
        candidates.push(
          path.join(appData, 'npm', 'kimi.cmd'),
          path.join(appData, 'npm', 'kimi.exe'),
          path.join(appData, 'npm', 'kimi'),
        );
      }
      candidates.push(
        path.join(userProfile, 'AppData', 'Roaming', 'npm', 'kimi.cmd'),
        path.join(userProfile, 'AppData', 'Roaming', 'npm', 'kimi.exe'),
        path.join(userProfile, 'AppData', 'Roaming', 'npm', 'kimi'),
      );
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
    }
    return null;
  }
}

/**
 * Best-effort `kimi --version`, honoring the `.cmd` -> shell:true rule with a 5s
 * timeout. Returns null on any failure (non-fatal).
 */
async function resolveKimiVersion(binary: string): Promise<string | null> {
  try {
    return await new Promise<string | null>((resolve) => {
      const useShellForVersion = process.platform === 'win32' && binary.toLowerCase().endsWith('.cmd');
      const proc = spawn(binary, ['--version'], {
        shell: useShellForVersion,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let out = '';
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
        resolve(null);
      }, 5000);

      proc.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString();
      });

      proc.on('close', () => {
        clearTimeout(timer);
        const trimmed = out.trim();
        resolve(trimmed || null);
      });

      proc.on('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
    });
  } catch {
    return null;
  }
}

/**
 * Resolve the Kimi CLI home (the SDK's `shareDir`). The `kimi-code` CLI (>= 0.15)
 * stores its config + OAuth credentials under `~/.kimi-code`; the SDK default and
 * older CLIs used `~/.kimi`. The SDK's `isLoggedIn(shareDir)` reads
 * `<home>/config.toml` for `providers["managed:kimi-code"]`, so it MUST point at
 * the real populated home or it reports "not authenticated" against an empty dir.
 * Precedence: explicit `kimi_share_dir` setting -> `~/.kimi-code` (if it has a
 * config.toml) -> `~/.kimi` (if it has one) -> undefined (SDK uses its own
 * default). We use this ONLY for the read-only auth probe; we deliberately do NOT
 * pass it as `createSession({ shareDir })` - relocating the home would pull the
 * user's `~/.kimi-code/mcp.json` servers into the lean pipeline/agent-scoped
 * profiles and break the per-session gate (SPEC-011 §6.8). The spawned `kimi` CLI
 * already defaults to its own home (`~/.kimi-code`) at runtime, so auth still
 * resolves for real sessions without relocation.
 */
export function resolveKimiHome(): string | undefined {
  try {
    const setting = getSetting('kimi_share_dir');
    if (setting && fs.existsSync(setting)) return setting;
  } catch {
    // db may not be initialized in tests
  }
  const kimiCodeHome = path.join(os.homedir(), '.kimi-code');
  if (fs.existsSync(path.join(kimiCodeHome, 'config.toml'))) return kimiCodeHome;
  const kimiHome = path.join(os.homedir(), '.kimi');
  if (fs.existsSync(path.join(kimiHome, 'config.toml'))) return kimiHome;
  return undefined;
}

/**
 * Pure/sync fallback for the SDK's `isLoggedIn`, used when the optional
 * `@moonshot-ai/kimi-agent-sdk` package is absent from node_modules (the Kimi
 * RUNTIME spawns the `kimi` CLI via kimi-acp and does NOT need that package, so
 * its absence must not make the auth indicator lie). It replicates the SDK
 * semantics by scanning `<home>/config.toml` with regex/string ops, with NO TOML
 * parser dependency (the transitive `toml@3.0.0` would vanish in the very
 * scenario the package is missing).
 *
 * Semantics mirror `isLoggedIn`: the provider section `[providers."managed:kimi-code"]`
 * must be present AND (it has a non-empty `api_key` OR the `.oauth` subtable
 * exists). The `api_key` lookup is scoped to the provider block (it stops at the
 * first `[` header that is not the `.oauth` subtable, e.g. `[models...]`), so an
 * empty provider `api_key` plus a populated oauth subtable still counts as logged
 * in, while an unrelated `api_key` elsewhere in the file cannot create a false
 * positive.
 *
 * When `home` is undefined we scan `~/.kimi-code/config.toml` then
 * `~/.kimi/config.toml` explicitly (mirroring `resolveKimiHome` precedence) so we
 * never read an empty default. No readable file -> false.
 */
export function detectKimiLoginFromConfig(home?: string): boolean {
  const candidates: string[] =
    home !== undefined
      ? [path.join(home, 'config.toml')]
      : [
          path.join(os.homedir(), '.kimi-code', 'config.toml'),
          path.join(os.homedir(), '.kimi', 'config.toml'),
        ];

  for (const configPath of candidates) {
    if (!fs.existsSync(configPath)) continue;
    let content: string;
    try {
      content = fs.readFileSync(configPath, 'utf-8');
    } catch {
      continue;
    }

    // Provider section header must be present.
    const providerHeader = /^\[providers\."managed:kimi-code"\]\s*$/m;
    const headerMatch = providerHeader.exec(content);
    if (!headerMatch) continue;

    // Oauth subtable can appear anywhere in the file.
    const hasOauth = /^\[providers\."managed:kimi-code"\.oauth\]/m.test(content);

    // Isolate the provider block: from just after the header line, up to the next
    // section header `[...]` that is NOT the `.oauth` subtable (e.g. `[models...]`
    // closes the block). The oauth subtable is part of this provider, so headers
    // for it do not terminate the block.
    const blockStart = headerMatch.index + headerMatch[0].length;
    const rest = content.slice(blockStart);
    const oauthSubtable = '[providers."managed:kimi-code".oauth]';
    let blockEnd = rest.length;
    const sectionHeader = /^\[[^\]\n]*\]/gm;
    let m: RegExpExecArray | null;
    while ((m = sectionHeader.exec(rest)) !== null) {
      if (m[0] === oauthSubtable) continue;
      blockEnd = m.index;
      break;
    }
    const block = rest.slice(0, blockEnd);

    const hasApiKey = /^\s*api_key\s*=\s*"[^"]+"/m.test(block);

    if (hasApiKey || hasOauth) return true;
    // Provider present but no credential evidence: a real "not logged in" config.
    return false;
  }

  return false;
}

/**
 * Detect subscription login via the SDK's SYNCHRONOUS `isLoggedIn(shareDir)`,
 * resolved to the real CLI home (`~/.kimi-code` for the kimi-code CLI). There is
 * NO session.json (SPEC-011 §15 corrections). Isolated behind a helper so tests
 * can mock the SDK module cleanly and the rest of the module stays import-light.
 */
async function detectKimiLogin(): Promise<boolean> {
  try {
    const sdk = await import('@moonshot-ai/kimi-agent-sdk');
    return sdk.isLoggedIn(resolveKimiHome());
  } catch (err) {
    // The optional SDK package is unavailable. Fall back to a pure config.toml
    // scan so a logged-in user is not reported as "installed but not
    // authenticated" just because the SDK package is missing from node_modules.
    logger.warn({ err }, 'kimi isLoggedIn check failed; falling back to config.toml scan');
    return detectKimiLoginFromConfig(resolveKimiHome());
  }
}

/**
 * Full availability snapshot for the native Kimi runtime.
 *  - installed: the `kimi` binary is resolvable.
 *  - authenticated: subscription login present (isLoggedIn).
 *  - authMode: 'subscription' if logged in; else 'none'. Kimi is FULL
 *    SUBSCRIPTION; there is no api-key fallback.
 *  - version: best-effort `kimi --version`, null when unavailable.
 *
 * SPEC-011 §6.7, §7.
 */
export async function isKimiAvailable(): Promise<KimiAvailability> {
  const binary = await resolveKimiBinary();

  if (!binary) {
    // Without a binary, login state is moot for usability; still report the auth
    // signal so the UI can guide the user precisely.
    const loggedIn = await detectKimiLogin();
    return {
      installed: false,
      version: null,
      authenticated: loggedIn,
      authMode: loggedIn ? 'subscription' : 'none',
    };
  }

  const version = await resolveKimiVersion(binary);
  const loggedIn = await detectKimiLogin();

  return {
    installed: true,
    version,
    authenticated: loggedIn,
    authMode: loggedIn ? 'subscription' : 'none',
  };
}
