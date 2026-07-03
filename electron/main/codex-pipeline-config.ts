/**
 * codex-pipeline-config.ts
 *
 * Seam de spawn-extras do codex bridge (SPEC PARTE B, item B6).
 *
 * Onda 2 (B6) - IMPLEMENTADO. Frota minima de MCP nas sessoes de pipeline:
 * sessoes codex com ownerKind 'pipeline' sobem SEM os mcp_servers do
 * ~/.codex/config.toml; sessoes de chat/orquestrador ficam INALTERADAS.
 *
 * MECANISMO PRIMARIO (decidido pelo gate de fixture 17.1.5, codex-cli 0.128.0):
 * override `-c mcp_servers.<name>.enabled=false` por server configurado.
 * NOTA do gate: a forma `-c mcp_servers={}` da spec e ACEITA pela CLI mas NAO
 * zera a tabela (semantica de MERGE de tabela TOML: inline table vazia mescla
 * com a existente e nada muda) - verificado por ps/children no fixture. A
 * propria spec preve o plano B "profile/projeto de config equivalente via -c":
 * desligar server-a-server via `enabled=false` E o equivalente, e o fixture
 * confirma que com ele NENHUM server sobe e a sessao configura E autentica.
 *
 * FALLBACK (implementado e validado no fixture, NAO wired pois o primario
 * passou no gate): CODEX_HOME dedicado em ~/.lionclaw/runtime/
 * codex-pipeline-home com config.toml minimo gerado + SYMLINK de
 * ~/.codex/auth.json (NUNCA copia nem toca o auth real).
 *
 * O bridge consome este seam na linha do spawn e usa o fingerprint dos extras
 * para afinidade de slot (FINDING-2): com extras de pipeline divergindo dos de
 * chat, reuso de child vivo NUNCA cruza ownerKind.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createLogger } from './logger';

const logger = createLogger('codex-pipeline-config');

export interface CodexSpawnExtras {
  /** Args prefixados ANTES de 'mcp-server' no spawn do codex. */
  args: string[];
  /** Env do child; quando ausente o bridge usa process.env (comportamento atual). */
  env?: NodeJS.ProcessEnv;
}

/** Home do codex (config + auth reais). Respeita CODEX_HOME quando setado. */
function resolveCodexHome(): string {
  return process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
}

/** Diretorio do fallback: CODEX_HOME dedicado das sessoes de pipeline. */
export function getPipelineCodexHomeDir(): string {
  return path.join(os.homedir(), '.lionclaw', 'runtime', 'codex-pipeline-home');
}

/**
 * Nomes dos [mcp_servers.<name>] declarados no config.toml do codex.
 *
 * Parse minimo por header de tabela (a forma que o codex e o nosso
 * mcp-config-sync escrevem): aceita chave bare ([mcp_servers.foo]) e quoted
 * ([mcp_servers."foo bar"]); sub-tabelas ([mcp_servers.foo.env]) colapsam no
 * nome do server. Qualquer erro de leitura = lista vazia (sem servers = nada
 * a desligar; fingerprint degenera no de chat, comportamento atual).
 */
export function listConfiguredCodexMcpServerNames(): string[] {
  const configPath = path.join(resolveCodexHome(), 'config.toml');
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf-8');
  } catch (e) {
    logger.debug({ err: e, configPath }, 'config.toml do codex ilegivel/ausente; sem overrides de mcp_servers');
    return [];
  }

  const names = new Set<string>();
  for (const line of raw.split('\n')) {
    const header = /^\s*\[mcp_servers\.(.+?)\]\s*(?:#.*)?$/.exec(line);
    if (!header) continue;
    const rest = header[1];
    // Primeiro segmento do path: quoted ("foo bar") ou bare (foo-bar_2)
    const quoted = /^"([^"]+)"/.exec(rest);
    const bare = /^([A-Za-z0-9_-]+)/.exec(rest);
    const name = quoted ? quoted[1] : bare ? bare[1] : null;
    if (name) names.add(name);
  }
  return Array.from(names).sort();
}

/** Chave TOML no path dotted do -c: bare quando possivel, quoted senao. */
function tomlKeyForConfigPath(name: string): string | null {
  if (/^[A-Za-z0-9_-]+$/.test(name)) return name;
  if (!name.includes('"')) return `"${name}"`;
  // Nome patologico (contem aspas): pula com warn em vez de gerar arg quebrado
  logger.warn({ name }, 'nome de mcp_server com aspas nao suportado no override -c; server ignorado');
  return null;
}

/**
 * Extras de spawn por ownerKind do slot.
 *
 * - ownerKind 'pipeline': um par `-c mcp_servers.<name>.enabled=false` por
 *   server do config.toml (ordenado: fingerprint estavel). Child de fase sobe
 *   sem NENHUM dos servers (frota minima, B6-AC1).
 * - ownerKind 'chat' ou ausente: extras vazios - chat/orquestrador codex
 *   INALTERADOS byte-identico (inclusive sem pagar o parse do config).
 *
 * NUNCA lanca: erro de leitura do config degrada para lista vazia (logado).
 */
export function getPipelineCodexSpawnExtras(ownerKind?: 'chat' | 'pipeline'): CodexSpawnExtras {
  if (ownerKind !== 'pipeline') {
    return { args: [] };
  }

  const args: string[] = [];
  for (const name of listConfiguredCodexMcpServerNames()) {
    const key = tomlKeyForConfigPath(name);
    if (!key) continue;
    args.push('-c', `mcp_servers.${key}.enabled=false`);
  }
  return { args };
}

/** Conteudo do config.toml minimo do CODEX_HOME dedicado (fallback). */
const FALLBACK_CONFIG_TOML = [
  '# CODEX_HOME dedicado das sessoes de pipeline do LionClaw (B6, fallback).',
  '# Gerado por codex-pipeline-config.ts - NAO editar a mao.',
  '# Sem nenhum [mcp_servers.*]: frota MCP zero para agentes de fase.',
  '# auth.json deste home e um SYMLINK para o auth real do codex.',
  '',
].join('\n');

/**
 * FALLBACK (nao wired; primario passou no gate 17.1.5): monta o CODEX_HOME
 * dedicado e devolve extras que apontam o child pra ele via env.
 *
 * - cria ~/.lionclaw/runtime/codex-pipeline-home (recursive, idempotente);
 * - gera config.toml minimo (regrava so quando o conteudo divergir);
 * - garante SYMLINK auth.json -> <codexHome real>/auth.json. O auth real
 *   NUNCA e copiado nem modificado; symlink dangling apenas espelha o estado
 *   "nao logado" do home real.
 *
 * Pode lancar em erro de fs (caller decide); por isso so deve ser chamado se
 * este fallback for promovido a mecanismo ativo.
 */
export function getPipelineCodexHomeFallbackExtras(): CodexSpawnExtras {
  const home = getPipelineCodexHomeDir();
  fs.mkdirSync(home, { recursive: true });

  const configPath = path.join(home, 'config.toml');
  let currentConfig: string | null = null;
  try {
    currentConfig = fs.readFileSync(configPath, 'utf-8');
  } catch {
    currentConfig = null; // ausente: sera gerado abaixo
  }
  if (currentConfig !== FALLBACK_CONFIG_TOML) {
    fs.writeFileSync(configPath, FALLBACK_CONFIG_TOML, 'utf-8');
  }

  const realAuthPath = path.join(resolveCodexHome(), 'auth.json');
  const linkPath = path.join(home, 'auth.json');
  let needsLink = true;
  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink() && fs.readlinkSync(linkPath) === realAuthPath) {
      needsLink = false; // symlink ja correto: nao recria
    } else {
      // Symlink errado OU arquivo regular orfao (ex: rename atomico de um
      // refresh de token que substituiu o link): volta a ser SYMLINK - o
      // invariante do B6 e "auth referenciado apenas por symlink".
      logger.warn({ linkPath }, 'auth.json do home dedicado nao e symlink para o auth real; recriando symlink');
      fs.unlinkSync(linkPath);
    }
  } catch {
    // lstat falhou = link ausente: cria abaixo
  }
  if (needsLink) {
    fs.symlinkSync(realAuthPath, linkPath);
  }

  return { args: [], env: { ...process.env, CODEX_HOME: home } };
}
