/**
 * provider-codegraph.ts
 *
 * Provider CodeGraph via CLI subprocess (SPEC spec-chat-repo-codegraph.md, secao 3.3).
 *
 * DECISAO TECNICA: a lib TypeScript embutida exige Node 22.5+ (node:sqlite) e o
 * Electron 33 roda Node 20.x — a lib NAO roda in-process no main. A CLI traz
 * runtime self-contained por plataforma (zero ABI). O provider SPAWNA a CLI
 * pinada (D-1: dependency `@colbymchenry/codegraph` com versao exata; binario
 * resolvido em node_modules/.bin/codegraph).
 *
 * Regras de execucao (3.3):
 *  - spawn com `cwd` = canonical root do repo, SEM argumento posicional de path
 *    (a semantica do [path] nao e garantida pela doc; o cwd resolve);
 *  - timeout: build 10min, queries 30s; kill no abort;
 *  - saida `--json` parseada com guard (saida nao-JSON -> erro);
 *  - saidas TEXTO (status/init/index/sync) interpretadas por exit code + parse
 *    best-effort, NUNCA assumindo JSON;
 *  - `detect()` checa fs.existsSync do BINARIO antes de qualquer comando, com
 *    erro instrutivo (D-1);
 *  - NAO usar `codegraph serve --mcp` nem watcher (D-3).
 *
 * DRIFT da versao pinada 0.9.9 (capturado pelo gate de fixture 17.1.1):
 *  - `impact` NAO tem flag --limit (so --depth) — o provider NAO passa --limit;
 *  - `init --index` e deprecated mas ACEITO (indexing roda por default) — mantido
 *    conforme a spec (flag longa documentada).
 *
 * `node` NAO existe na CLI: wrapper de `query <nome> --json` com match EXATO de nome.
 */

import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { createLogger } from '../logger';
import { composeMinimalContext } from './minimal-context';
import type {
  RepoGraphProviderStats,
  RepoGraphProviderStatus,
  RepoGraphReader,
  RepoGraphWriter,
  RepoGraphSearchInput,
  RepoGraphSearchResult,
  RepoGraphSymbol,
  RepoGraphNodeInput,
  RepoGraphNodeResult,
  RepoGraphCallInput,
  RepoGraphCallResult,
  RepoGraphImpactInput,
  RepoGraphImpactResult,
  RepoGraphFilesInput,
  RepoGraphFilesResult,
  RepoGraphFileEntry,
  RepoGraphContextInput,
  RepoGraphContext,
  RepoGraphBuildInput,
  RepoGraphRunResult,
} from './types';

const logger = createLogger('repo-graph-provider');

/** Timeout default do build/update (10min, secao 3.3). */
export const BUILD_TIMEOUT_MS = 10 * 60_000;
/** Timeout default das queries (30s, secao 3.3). */
export const QUERY_TIMEOUT_MS = 30_000;

// (A3) Caps + render do minimalContext MOVIDOS para minimal-context.ts (a
// composicao e compartilhada com o prefetch dos runtimes sem MCP, 11.2).
// Re-export para compatibilidade com consumidores/testes existentes da A1.
export {
  MINIMAL_CONTEXT_MAX_FILES,
  MINIMAL_CONTEXT_MAX_SYMBOLS,
  MINIMAL_CONTEXT_MAX_MARKDOWN_BYTES,
  renderContextMarkdown,
} from './minimal-context';

/**
 * Resolve o binario pinado `node_modules/.bin/codegraph` (D-1) subindo a arvore
 * a partir de __dirname (funciona no main buildado e nos testes vitest).
 * Retorna null quando nao encontrado — o caller monta o erro instrutivo.
 */
export function resolveCodegraphBinary(startDir: string = __dirname): string | null {
  let dir = startDir;
  for (let i = 0; i < 12; i++) {
    const candidate = path.join(dir, 'node_modules', '.bin', 'codegraph');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Resolve o ALVO de spawn da CLI por plataforma (fix cross-platform do Windows).
 *
 * Mac/Linux: o shim `node_modules/.bin/codegraph` E executavel (`#!/bin/sh`),
 * entao roda direto. IDENTICO ao comportamento historico (nao-win32 retorna o
 * proprio binario + args, sem run-as-node e sem windowsHide). NADA abaixo toca
 * este caminho.
 *
 * Windows: dois problemas, ambos resolvidos aqui.
 *  1) O shim sem extensao NAO e executavel -> `spawn` falha com ENOENT.
 *  2) O `npm-shim.js` do pacote spawna o `node.exe` empacotado com `stdio:'inherit'`
 *     e SEM windowsHide; como o nosso processo (Electron/GUI) nao tem console pra
 *     herdar, o Windows abre uma janela de console por ~2s a cada comando.
 *
 * Caminho feliz: spawnar DIRETO o `node.exe` empacotado do pacote por-plataforma
 * (`@colbymchenry/codegraph-<plat>-<arch>/node.exe`) contra
 * `lib/dist/bin/codegraph.js` com `--liftoff-only` -- exatamente o que o npm-shim faz
 * internamente (ver npm-shim.js `resolveInstalledBundle`), mas com `windowsHide:true`.
 * Como spawnamos o node.exe (console) DIRETO com CREATE_NO_WINDOW, ele ganha um
 * console SEM janela -> sem flash. Bonus: pula o npm-shim e um processo inteiro.
 *
 * Fallback (bundle por-plataforma ausente, ex.: registry que nao espelhou o optional
 * dep -> npm-shim faz self-heal/download): roda o `npm-shim.js` sob o Node do Electron
 * (`process.execPath` + `ELECTRON_RUN_AS_NODE=1`). Funciona (e dispara o self-heal),
 * mas pode piscar a janela do node.exe empacotado nesse caso raro.
 *
 * `arch`/`fileExists` injetaveis para teste; em producao usam process.arch/fs.existsSync.
 */
export function resolveCodegraphSpawn(
  binaryPath: string,
  cliArgs: string[],
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
  arch: string = process.arch,
  fileExists: (p: string) => boolean = fs.existsSync,
): { file: string; args: string[]; runAsNode: boolean; windowsHide: boolean } {
  if (platform !== 'win32') {
    return { file: binaryPath, args: cliArgs, runAsNode: false, windowsHide: false };
  }
  // `<...>/node_modules/.bin/codegraph` -> `<...>/node_modules/@colbymchenry`
  const scopeDir = path.join(path.dirname(binaryPath), '..', '@colbymchenry');
  const bundleDir = path.join(scopeDir, `codegraph-${platform}-${arch}`);
  const bundledNode = path.join(bundleDir, 'node.exe');
  const entry = path.join(bundleDir, 'lib', 'dist', 'bin', 'codegraph.js');
  if (fileExists(bundledNode) && fileExists(entry)) {
    // --liftoff-only: mesmo flag que o npm-shim passa (evita OOM do tree-sitter no Node>=22).
    return {
      file: bundledNode,
      args: ['--liftoff-only', entry, ...cliArgs],
      runAsNode: false,
      windowsHide: true,
    };
  }
  // Fallback: bundle ausente -> npm-shim sob o Node do Electron (faz o self-heal/download).
  const shimJs = path.join(scopeDir, 'codegraph', 'npm-shim.js');
  return { file: execPath, args: [shimJs, ...cliArgs], runAsNode: true, windowsHide: false };
}

/** Erro instrutivo quando o binario pinado nao esta instalado (D-1). */
export const CODEGRAPH_BINARY_MISSING_ERROR =
  'binario do codegraph nao encontrado em node_modules/.bin/codegraph. ' +
  'Instale a dependency pinada com `npm install` (pacote @colbymchenry/codegraph).';

/** Remove sequencias ANSI da saida texto da CLI (status usa cores). */
export function stripAnsi(text: string): string {
  // Regex de escape ANSI padrao (CSI sequences); a CLI usa so cores/negrito.
  // eslint-disable-next-line no-control-regex
  return text.replace(/\[[0-9;]*m/g, '');
}

/**
 * Guard de parse do `--json` (3.3): localiza o inicio do JSON ('[' ou '{') e
 * parseia o restante. Saida nao-JSON -> Error (vira run/query error no caller).
 */
export function parseCodegraphJson(stdout: string): unknown {
  const cleaned = stripAnsi(stdout).trim();
  const firstBrace = cleaned.search(/[[{]/);
  if (firstBrace === -1) {
    throw new Error(`saida da CLI codegraph nao e JSON: "${cleaned.slice(0, 120)}"`);
  }
  const candidate = cleaned.slice(firstBrace);
  try {
    return JSON.parse(candidate);
  } catch {
    throw new Error(`saida da CLI codegraph nao parseou como JSON: "${candidate.slice(0, 120)}"`);
  }
}

/**
 * Parse TEXTO best-effort do `codegraph status` (3.5: usado apenas para
 * stats/contagens no detect, NUNCA como detector de pendencias).
 * Formato observado na 0.9.9: linhas "Files: N" / "Nodes: N" / "Edges: N".
 */
export function parseStatusText(stdout: string): RepoGraphProviderStats {
  const cleaned = stripAnsi(stdout);
  const stats: RepoGraphProviderStats = {};
  const grab = (label: string): number | undefined => {
    const m = cleaned.match(new RegExp(`${label}:\\s*([0-9][0-9,_. \\u00a0]*)`, 'i'));
    if (!m) return undefined;
    // LOCALE-PROOF (bug do smoke do dono): a CLI formata milhar conforme o
    // locale do PROCESSO — terminal en_US imprime "9,957" mas o app Electron
    // (regiao pt-BR) recebe "9.957"; parseInt parava no ponto -> nodes=9.
    // O grupo capturado so tem digitos+separadores: remover TUDO que nao e
    // digito e seguro para contagens inteiras (Files/Nodes/Edges).
    const n = parseInt(m[1].replace(/[^0-9]/g, ''), 10);
    return Number.isFinite(n) ? n : undefined;
  };
  const files = grab('Files');
  const nodes = grab('Nodes');
  const edges = grab('Edges');
  if (files !== undefined) stats.files = files;
  if (nodes !== undefined) stats.nodes = nodes;
  if (edges !== undefined) stats.edges = edges;
  return stats;
}

interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  cancelled: boolean;
  timedOut: boolean;
}

interface CliRunOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onStdout?: (chunkText: string) => void;
}

export class CodegraphCliProvider implements RepoGraphReader, RepoGraphWriter {
  readonly providerName = 'codegraph';
  private readonly binaryPath: string | null;
  private readonly platform: NodeJS.Platform;
  private readonly execPath: string;

  constructor(
    binaryPath?: string,
    opts?: { platform?: NodeJS.Platform; execPath?: string },
  ) {
    this.binaryPath = binaryPath ?? resolveCodegraphBinary();
    this.platform = opts?.platform ?? process.platform;
    this.execPath = opts?.execPath ?? process.execPath;
  }

  // -------------------------------------------------------------------------
  // Infra de spawn
  // -------------------------------------------------------------------------

  /** Checa o binario pinado ANTES de qualquer comando (D-1). */
  private requireBinary(): string {
    if (!this.binaryPath || !fs.existsSync(this.binaryPath)) {
      throw new Error(CODEGRAPH_BINARY_MISSING_ERROR);
    }
    return this.binaryPath;
  }

  /**
   * Spawn da CLI com cwd = canonical root, sem [path] posicional (3.3).
   * Timeout e abort matam o subprocess (SIGTERM; SIGKILL 2s depois se preciso).
   */
  private runCli(args: string[], opts: CliRunOptions): Promise<CliRunResult> {
    const binary = this.requireBinary();
    // Cross-platform: Mac/Linux fazem spawn direto do shim (identico ao
    // historico); Windows roda o JS do pacote sob o Node do Electron (o shim sem
    // extensao da ENOENT no Windows). Ver resolveCodegraphSpawn.
    const { file, args: spawnArgs, runAsNode, windowsHide } = resolveCodegraphSpawn(
      binary,
      args,
      this.platform,
      this.execPath,
    );
    return new Promise<CliRunResult>((resolve, reject) => {
      const child = spawn(file, spawnArgs, {
        cwd: opts.cwd,
        env: runAsNode ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide,
      });

      let stdout = '';
      let stderr = '';
      let settled = false;
      let cancelled = false;
      let timedOut = false;

      const killChild = (): void => {
        try {
          child.kill('SIGTERM');
          setTimeout(() => {
            try {
              if (child.exitCode === null) child.kill('SIGKILL');
            } catch {
              // child ja morreu
            }
          }, 2_000).unref();
        } catch {
          // child ja morreu
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, opts.timeoutMs);
      timer.unref();

      const onAbort = (): void => {
        cancelled = true;
        killChild();
      };
      if (opts.signal) {
        if (opts.signal.aborted) onAbort();
        else opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      child.stdout.on('data', (buf: Buffer) => {
        const text = buf.toString('utf8');
        stdout += text;
        if (opts.onStdout) opts.onStdout(text);
      });
      child.stderr.on('data', (buf: Buffer) => {
        stderr += buf.toString('utf8');
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
        reject(err);
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
        resolve({ exitCode: code ?? -1, stdout, stderr, cancelled, timedOut });
      });
    });
  }

  /** Comando --json: roda, valida exit code e parseia com o guard. */
  private async runJson(args: string[], rootPath: string): Promise<unknown> {
    const result = await this.runCli(args, { cwd: rootPath, timeoutMs: QUERY_TIMEOUT_MS });
    if (result.timedOut) {
      throw new Error(`codegraph ${args[0]}: timeout apos ${QUERY_TIMEOUT_MS}ms`);
    }
    if (result.exitCode !== 0) {
      throw new Error(
        `codegraph ${args[0]} falhou (exit ${result.exitCode}): ${stripAnsi(result.stderr || result.stdout).trim().slice(0, 300)}`,
      );
    }
    return parseCodegraphJson(result.stdout);
  }

  private graphDbPath(rootPath: string): string {
    return path.join(rootPath, '.codegraph', 'codegraph.db');
  }

  // -------------------------------------------------------------------------
  // RepoGraphReader
  // -------------------------------------------------------------------------

  async detect(rootPath: string): Promise<RepoGraphProviderStatus> {
    // (D-1) Binario ausente: erro instrutivo SEM rodar comando nenhum.
    if (!this.binaryPath || !fs.existsSync(this.binaryPath)) {
      return { exists: false, error: CODEGRAPH_BINARY_MISSING_ERROR };
    }
    const exists = fs.existsSync(this.graphDbPath(rootPath));
    if (!exists) return { exists: false };
    try {
      const result = await this.runCli(['status'], {
        cwd: rootPath,
        timeoutMs: QUERY_TIMEOUT_MS,
      });
      if (result.exitCode !== 0) {
        return { exists: true, error: stripAnsi(result.stderr || result.stdout).trim().slice(0, 300) };
      }
      const statusText = stripAnsi(result.stdout).trim();
      return { exists: true, stats: parseStatusText(result.stdout), statusText };
    } catch (err) {
      // status falhou mas o db existe: graph segue consultavel (stale nunca bloqueia)
      logger.warn({ err, rootPath }, 'codegraph status falhou no detect (best-effort)');
      return { exists: true, error: (err as Error).message };
    }
  }

  async search(input: RepoGraphSearchInput): Promise<RepoGraphSearchResult> {
    const args = ['query', input.term];
    if (input.kind) args.push('--kind', input.kind);
    if (input.limit !== undefined) args.push('--limit', String(input.limit));
    args.push('--json');
    const raw = await this.runJson(args, input.rootPath);
    return { symbols: mapQueryResults(raw) };
  }

  /** `node` = wrapper de query --json com match EXATO de nome (3.3). */
  async node(input: RepoGraphNodeInput): Promise<RepoGraphNodeResult> {
    const raw = await this.runJson(['query', input.name, '--json'], input.rootPath);
    const symbols = mapQueryResults(raw);
    const exact = symbols.find((s) => s.name === input.name) ?? null;
    return { node: exact };
  }

  async callers(input: RepoGraphCallInput): Promise<RepoGraphCallResult> {
    return this.callEdge('callers', input);
  }

  async callees(input: RepoGraphCallInput): Promise<RepoGraphCallResult> {
    return this.callEdge('callees', input);
  }

  private async callEdge(
    command: 'callers' | 'callees',
    input: RepoGraphCallInput,
  ): Promise<RepoGraphCallResult> {
    const args = [command, input.symbol];
    if (input.limit !== undefined) args.push('--limit', String(input.limit));
    args.push('--json');
    const raw = await this.runJson(args, input.rootPath);
    const obj = (raw ?? {}) as Record<string, unknown>;
    const list = (obj[command] as unknown[] | undefined) ?? [];
    return {
      symbol: (obj['symbol'] as string) ?? input.symbol,
      related: list.map((entry) => mapSymbol(entry as Record<string, unknown>)),
    };
  }

  async impact(input: RepoGraphImpactInput): Promise<RepoGraphImpactResult> {
    // DRIFT 0.9.9: impact NAO aceita --limit (so --depth). Gate 17.1.1 cobre.
    const args = ['impact', input.symbol];
    if (input.depth !== undefined) args.push('--depth', String(input.depth));
    args.push('--json');
    const raw = await this.runJson(args, input.rootPath);
    const obj = (raw ?? {}) as Record<string, unknown>;
    const affected = ((obj['affected'] as unknown[] | undefined) ?? []).map((entry) =>
      mapSymbol(entry as Record<string, unknown>),
    );
    return {
      symbol: (obj['symbol'] as string) ?? input.symbol,
      depth: (obj['depth'] as number) ?? input.depth ?? 2,
      nodeCount: (obj['nodeCount'] as number) ?? affected.length,
      edgeCount: (obj['edgeCount'] as number) ?? 0,
      affected,
    };
  }

  async files(input: RepoGraphFilesInput): Promise<RepoGraphFilesResult> {
    const args = ['files'];
    if (input.filter) args.push('--filter', input.filter);
    args.push('--json');
    const raw = await this.runJson(args, input.rootPath);
    const list = Array.isArray(raw) ? raw : [];
    const files: RepoGraphFileEntry[] = list.map((entry) => {
      const obj = entry as Record<string, unknown>;
      return {
        path: (obj['path'] as string) ?? '',
        language: obj['language'] as string | undefined,
        nodeCount: obj['nodeCount'] as number | undefined,
        size: obj['size'] as number | undefined,
      };
    });
    return { files };
  }

  /**
   * Contexto compacto para subagents sem MCP (11.2): a composicao com caps e
   * heuristica vive em minimal-context.ts (A3 — compartilhada com o prefetch);
   * o provider entrega as primitivas search/callers/files da CLI.
   */
  async minimalContext(input: RepoGraphContextInput): Promise<RepoGraphContext> {
    return composeMinimalContext(this, input);
  }

  // -------------------------------------------------------------------------
  // RepoGraphWriter (SO alcancavel pelos handlers IPC da UI, 5.2)
  // -------------------------------------------------------------------------

  async build(input: RepoGraphBuildInput): Promise<RepoGraphRunResult> {
    // 1a vez: init --index; rebuild: index --force (3.3)
    const hasGraph = fs.existsSync(this.graphDbPath(input.rootPath));
    const args = hasGraph ? ['index', '--force'] : ['init', '--index'];
    return this.runWrite(args, input);
  }

  async update(input: RepoGraphBuildInput): Promise<RepoGraphRunResult> {
    return this.runWrite(['sync'], input);
  }

  private async runWrite(
    args: string[],
    input: RepoGraphBuildInput,
  ): Promise<RepoGraphRunResult> {
    const startedAt = Date.now();
    let result: CliRunResult;
    try {
      result = await this.runCli(args, {
        cwd: input.rootPath,
        timeoutMs: BUILD_TIMEOUT_MS,
        signal: input.signal,
        onStdout: input.onProgress,
      });
    } catch (err) {
      return {
        status: 'error',
        output: '',
        error: (err as Error).message,
        durationMs: Date.now() - startedAt,
      };
    }
    const durationMs = Date.now() - startedAt;
    const output = stripAnsi(result.stdout);
    if (result.cancelled) {
      return { status: 'cancelled', output, durationMs };
    }
    if (result.timedOut) {
      return {
        status: 'error',
        output,
        error: `codegraph ${args.join(' ')}: timeout apos ${BUILD_TIMEOUT_MS}ms`,
        durationMs,
      };
    }
    if (result.exitCode !== 0) {
      return {
        status: 'error',
        output,
        error: `codegraph ${args.join(' ')} falhou (exit ${result.exitCode}): ${stripAnsi(result.stderr).trim().slice(0, 300)}`,
        durationMs,
      };
    }
    return { status: 'done', output, durationMs };
  }
}

// ---------------------------------------------------------------------------
// Mapeadores puros (exportados para testes de fixture de parse)
// ---------------------------------------------------------------------------

/** `query --json` da 0.9.9 retorna `[{ node: {...}, score }]`. */
export function mapQueryResults(raw: unknown): RepoGraphSymbol[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    const obj = entry as Record<string, unknown>;
    const node = (obj['node'] as Record<string, unknown> | undefined) ?? obj;
    const sym = mapSymbol(node);
    if (typeof obj['score'] === 'number') sym.score = obj['score'] as number;
    return sym;
  });
}

export function mapSymbol(node: Record<string, unknown>): RepoGraphSymbol {
  return {
    name: (node['name'] as string) ?? '',
    kind: (node['kind'] as string) ?? 'unknown',
    filePath: (node['filePath'] as string) ?? (node['file'] as string) ?? '',
    startLine: node['startLine'] as number | undefined,
    endLine: node['endLine'] as number | undefined,
    signature: node['signature'] as string | undefined,
    isExported: node['isExported'] as boolean | undefined,
  };
}

// renderContextMarkdown vive em minimal-context.ts (re-exportado acima).
