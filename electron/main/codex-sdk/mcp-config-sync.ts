// SPEC-001 §11.3 (SP-9.4): Codex MCP config sync.
//
// Algorithm:
//   1. Read active MCP servers from the LionClaw DB.
//   2. For each with non-empty envKeys, generate / overwrite a per-server
//      wrapper Node script under `<lionclawHome>/mcp-wrappers/<id>.js`.
//      Wrapper sources never contain secret values - they fetch from the
//      LionClaw local IPC at spawn time.
//   3. For each MCP without envKeys, the LIONCLAW_MANAGED block points
//      Codex directly at `command` + `args`.
//   4. Read existing `~/.codex/config.toml`. Preserve sections OUTSIDE
//      the LIONCLAW_MANAGED markers verbatim.
//   5. Replace ONLY the LIONCLAW_MANAGED block atomically via temp-file +
//      rename.
//   6. Delete orphan wrappers whose backing server is no longer active.
//
// Cross-platform: paths are composed via `os.homedir()` + `path.join`. The
// wrapper itself spawns Node, which is the only runtime LionClaw assumes
// on macOS, Linux and Windows.
//
// Cross-sprint reviewer guarantee: this function is the SOLE writer of the
// LIONCLAW_MANAGED block in `~/.codex/config.toml`. Secrets never appear
// in the TOML; verified by `mcp-wrapper-no-plaintext-secret.test.ts`.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createLogger } from '../logger';
import { getAllMCPServers } from '../db';
import type { MCPServerConfig } from '../../../src/types';
import {
  deleteWrapper,
  generateWrapper,
  listWrappers,
  writeWrapper,
} from './mcp-wrapper-generator';

const logger = createLogger('codex-mcp-config-sync');

const BEGIN_MARKER = '# >>> LIONCLAW_MANAGED (do not edit manually)';
const END_MARKER = '# <<< LIONCLAW_MANAGED';

function getLionClawHome(): string {
  return path.join(os.homedir(), '.lionclaw');
}

function getCodexConfigDir(): string {
  return path.join(os.homedir(), '.codex');
}

function getCodexConfigFile(): string {
  return path.join(getCodexConfigDir(), 'config.toml');
}

/**
 * Escapes a string for use inside a TOML basic string ("...").
 *
 * Per the TOML spec, basic strings can contain any Unicode character
 * except the unescaped " and \, plus the control characters U+0000..
 * U+001F. We escape the minimum set required for filesystem paths and
 * shell command tokens: \, ", and \n/\r/\t for safety.
 */
function tomlEscape(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

function tomlString(s: string): string {
  return `"${tomlEscape(s)}"`;
}

function tomlStringArray(values: string[]): string {
  if (values.length === 0) return '[]';
  return `[${values.map((v) => tomlString(v)).join(', ')}]`;
}

interface ResolvedServer {
  id: string;
  command: string;
  args: string[];
  envKeys: string[];
  /** Path to the wrapper file when envKeys.length > 0; otherwise undefined. */
  wrapperPath?: string;
}

/**
 * Builds the LIONCLAW_MANAGED block. Each MCP becomes one TOML section
 * `[mcp_servers.<id>]`. Section ordering is stable (sorted by id) so the
 * config.toml diff is deterministic across runs.
 */
function buildManagedBlock(servers: ResolvedServer[]): string {
  const lines: string[] = [];
  lines.push(BEGIN_MARKER);

  const sorted = [...servers].sort((a, b) => a.id.localeCompare(b.id));
  for (const server of sorted) {
    lines.push('');
    lines.push(`[mcp_servers.${server.id}]`);
    // Codex 0.128 emits MCP tool approval elicitations by default, but
    // `codex mcp-server` does not yet expose a reply path for them. These
    // MCPs are already selected and gated by LionClaw, so mark managed tools
    // approved to avoid a dead turn inside Codex.
    lines.push('default_tools_approval_mode = "approve"');
    if (server.wrapperPath) {
      // MCP with secrets - point Codex at the wrapper. Secrets are fetched
      // by the wrapper at spawn time via local IPC.
      lines.push(`command = "node"`);
      lines.push(`args    = ${tomlStringArray([server.wrapperPath])}`);
    } else {
      // MCP without secrets - direct command + args. No wrapper needed.
      lines.push(`command = ${tomlString(server.command)}`);
      lines.push(`args    = ${tomlStringArray(server.args)}`);
    }
  }

  lines.push('');
  lines.push(END_MARKER);
  return lines.join('\n');
}

/**
 * Splits an existing `config.toml` body into pre-block, managed block, and
 * post-block segments. When markers are absent, the entire file is
 * considered pre-block (the new managed block is appended at the end).
 */
function splitExisting(content: string): { pre: string; post: string } {
  const beginIdx = content.indexOf(BEGIN_MARKER);
  if (beginIdx === -1) {
    return { pre: content, post: '' };
  }
  // End marker MUST come after the begin marker; if the file is corrupted
  // and missing it, treat everything from BEGIN onwards as managed (so
  // the next write restores a clean shape).
  const endIdx = content.indexOf(END_MARKER, beginIdx);
  const endLineEnd = endIdx === -1 ? content.length : endIdx + END_MARKER.length;
  return {
    pre: content.slice(0, beginIdx),
    post: content.slice(endLineEnd),
  };
}

function ensureTrailingNewline(s: string): string {
  if (s.length === 0) return '';
  return s.endsWith('\n') ? s : `${s}\n`;
}

function ensureLeadingNewline(s: string): string {
  if (s.length === 0) return '';
  return s.startsWith('\n') ? s : `\n${s}`;
}

async function readExistingConfig(file: string): Promise<string> {
  try {
    return await fs.promises.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

async function atomicWrite(file: string, content: string): Promise<void> {
  const dir = path.dirname(file);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.config.toml.tmp-${process.pid}-${Date.now()}`);
  await fs.promises.writeFile(tmp, content, { encoding: 'utf8' });
  await fs.promises.rename(tmp, file);
}

/**
 * Sync LionClaw MCP server config into `~/.codex/config.toml`.
 *
 * Idempotent. Safe to call on every boot AND on every MCP/vault change.
 * Preserves any user-managed TOML sections outside the LIONCLAW_MANAGED
 * markers verbatim.
 */
export async function syncCodexMcpConfig(): Promise<void> {
  const lionclawHome = getLionClawHome();
  const configFile = getCodexConfigFile();

  let active: MCPServerConfig[];
  try {
    active = getAllMCPServers().filter((s) => s.isActive);
  } catch (err) {
    // DB not initialized (e.g. very early boot or test harness): nothing to
    // sync. We still proceed to orphan cleanup so a fresh DB does not leave
    // stale wrapper files around.
    logger.warn({ err }, 'getAllMCPServers failed; treating as empty');
    active = [];
  }

  const resolved: ResolvedServer[] = [];
  for (const server of active) {
    const envKeys = Array.isArray(server.envKeys) ? server.envKeys : [];
    if (envKeys.length > 0) {
      const source = generateWrapper(server.id, server.command, server.args, envKeys, lionclawHome);
      const wrapperPath = await writeWrapper(server.id, source, lionclawHome);
      resolved.push({
        id: server.id,
        command: server.command,
        args: server.args,
        envKeys,
        wrapperPath,
      });
    } else {
      resolved.push({
        id: server.id,
        command: server.command,
        args: server.args,
        envKeys: [],
      });
    }
  }

  // ----- Orphan wrapper cleanup -----
  const expectedWrappers = new Set(
    resolved
      .filter((r) => r.wrapperPath)
      .map((r) => path.basename(r.wrapperPath!)),
  );
  const existingWrappers = await listWrappers(lionclawHome);
  for (const file of existingWrappers) {
    const basename = path.basename(file);
    if (!expectedWrappers.has(basename)) {
      await deleteWrapper(file);
      logger.info({ file }, 'Deleted orphan MCP wrapper');
    }
  }

  // ----- Build LIONCLAW_MANAGED block -----
  const managed = buildManagedBlock(resolved);

  // ----- Splice managed block into config.toml -----
  const existing = await readExistingConfig(configFile);
  const { pre, post } = splitExisting(existing);

  const preNorm = pre.length > 0 ? ensureTrailingNewline(pre) : '';
  const postNorm = post.length > 0 ? ensureLeadingNewline(post) : '';
  const next = `${preNorm}${managed}\n${postNorm}`.replace(/\n{3,}/g, '\n\n');

  if (next === existing) {
    logger.debug({ configFile, count: resolved.length }, 'codex config.toml already in sync');
    return;
  }

  await atomicWrite(configFile, next);
  logger.info({ configFile, count: resolved.length }, 'codex config.toml synced');
}

// Internal helpers exposed for tests only.
export const __internal = {
  buildManagedBlock,
  splitExisting,
  BEGIN_MARKER,
  END_MARKER,
};
