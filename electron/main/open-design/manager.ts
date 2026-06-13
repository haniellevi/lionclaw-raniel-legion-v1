import { ChildProcess, spawnSync } from 'child_process';
import net from 'net';
import path from 'path';
import fs from 'fs';
import { createLogger } from '../logger';
import { getOpenDesignConfig, setOpenDesignConfig, resolveRunDir } from './config';
import { resolveOpenDesignGlobalDataDir, resolveOpenDesignRoot } from './paths';
import { ensurePnpm, ensurePnpmShimDir, getCachedPnpm, spawnPnpm } from './pnpm-runner';
import { destroyODView } from './webview';

const logger = createLogger('open-design-manager');

/**
 * Manager do sidecar Open Design.
 *
 * Mudancas Sprint 1 (SPEC L286-380):
 *  - cwd do spawn = resolveOpenDesignRoot() (sem env var, sem cfg.openDesignRoot).
 *  - ensurePnpm() defensivo antes de qualquer spawn (cache hit = no-op).
 *  - spawnPnpm(['tools-dev', 'run', 'web', ...]) ao inves de spawn('pnpm', [...]).
 *  - Health do daemon usa /api/health (nao /health).
 *  - Apos daemon OK, waitForWebReady(webUrl) checa Next.js (2xx/3xx).
 *  - Env do spawn filtrada via buildSidecarRuntimeEnv().
 */

interface ProcessHandle {
  projectId: string;
  runId: string;
  daemonPort: number;
  webPort: number;
  daemonUrl: string;
  webUrl: string;
  process: ChildProcess;
  logStream: fs.WriteStream | null;
}

let active: ProcessHandle | null = null;

const FORBIDDEN_PREFIXES = ['OD_', 'OPEN_DESIGN_', 'NEXT_'] as const;

/** Base: process.env limpo dos prefixos proibidos. Mantem PATH/HOME/USER/LANG/etc. */
export function buildSidecarBaseEnv(): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (FORBIDDEN_PREFIXES.some((p) => key.startsWith(p))) continue;
    filtered[key] = value;
  }
  return filtered;
}

/**
 * Prepende o diretorio do shim `pnpm` no PATH herdado. O vendor `tools-dev`
 * faz `pnpm exec ...` em sub-shell — se o sistema nao tem `pnpm` no PATH
 * (cascata caiu em corepack/npx), o sub-shell falha com `sh: 1: pnpm: not found`.
 * O shim eh um executavel que delega pra invocacao escolhida pelo `ensurePnpm()`.
 *
 * Falha do shim eh nao-fatal (loga warn); spawn segue com PATH original — pode
 * funcionar se o sistema ja tiver `pnpm` real instalado.
 */
function withPnpmShimPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  try {
    const binDir = ensurePnpmShimDir();
    const sep = process.platform === 'win32' ? ';' : ':';
    const currentPath = env.PATH ?? env.Path ?? process.env.PATH ?? '';
    return { ...env, PATH: `${binDir}${sep}${currentPath}` };
  } catch (err) {
    logger.warn({ err }, 'pnpm-runner: failed to set up shim — falling back to host PATH');
    return env;
  }
}

/**
 * Runtime: base + OD_DATA_DIR=<global> + OD_EMBED_HOST=lionclaw.
 * Onboarding/OAuth/sqlite/projects todos la.
 *
 * Sprint 3 (SPEC L905-973, L951): injecao controlada de `OD_EMBED_HOST=lionclaw`
 * apos o filtro de prefixos proibidos (`OD_*` eh denied no filter, mas esta eh
 * reinjecao explicita — mesmo pattern de `OD_DATA_DIR`). Sinaliza ao sidecar
 * (daemon + web) que o OD esta rodando dentro do LionClaw, fazendo:
 *  - daemon retornar 403 em qualquer rota com `/finalize/` no path;
 *  - web (cinta primaria do bundle; cinta secundaria via `?host=lionclaw` na URL)
 *    esconder botoes `Finalize design package` e `Continue in CLI`.
 */
export function buildSidecarRuntimeEnv(): NodeJS.ProcessEnv {
  return withPnpmShimPath({
    ...buildSidecarBaseEnv(),
    OD_DATA_DIR: resolveOpenDesignGlobalDataDir(),
    OD_EMBED_HOST: 'lionclaw',
  });
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        return reject(new Error('Failed to get port'));
      }
      const port = addr.port;
      server.close((err) => {
        if (err) return reject(err);
        resolve(port);
      });
    });
    server.on('error', reject);
  });
}

async function waitForHealth(url: string, attempts = 10, delayMs = 500): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 400);
      const res = await fetch(`${url}/api/health`, { signal: controller.signal });
      clearTimeout(timeout);
      if (res.ok) return true;
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

async function waitForWebReady(webUrl: string, attempts = 20, delayMs = 500): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 400);
      const res = await fetch(`${webUrl}/`, { signal: controller.signal });
      clearTimeout(timeout);
      // Next.js dev/prod nao tem /api/health; raiz responde 2xx ou 3xx (redirect).
      if (res.status >= 200 && res.status < 400) return true;
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

/**
 * Envia `signal` para todo o process group quando possivel (Linux/macOS) ou
 * para o processo individual (Windows / pid invalido). Usa `process.kill`
 * (nao `proc.kill`) com pid negativo, sinalizando o GRUPO inteiro — caso
 * contrario daemons filhos viram zumbis na porta 33113.
 */
function killProcessTree(pid: number | undefined, signal: NodeJS.Signals): boolean {
  if (typeof pid !== 'number' || pid <= 0) return false;
  if (process.platform === 'win32') {
    // `process.kill(pid)` so atinge o processo direto. O sidecar
    // `pnpm tools-dev` spawna daemon+web como NETOS; sem matar a arvore eles
    // sobrevivem segurando o namespace `default` (named pipe global) e travam
    // o proximo `tools-dev run web` com "daemon is already running".
    // `taskkill /T` mata a arvore inteira (processo + filhos); `/F` forca,
    // usado quando o sinal pedido eh SIGKILL (mantem o padrao SIGTERM-graceful
    // -> SIGKILL-forcado do caminho POSIX abaixo).
    try {
      const args = signal === 'SIGKILL'
        ? ['/PID', String(pid), '/T', '/F']
        : ['/PID', String(pid), '/T'];
      const res = spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true });
      return res.status === 0;
    } catch {
      return false;
    }
  }
  // Linux/macOS: -pid -> grupo inteiro (PGID == PID do leader).
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    // Fallback: pid sem grupo (caso `detached:true` nao tenha sido aplicado).
    try { process.kill(pid, signal); return true; } catch { return false; }
  }
}

/**
 * Limpa estado orfao do Open Design (daemon + web Next) deixado por crash ou
 * shutdown sujo de uma execucao anterior. Sem isso, o `tools-dev run web`
 * recusa subir com erros como:
 *   - "daemon is already running in namespace default at http://127.0.0.1:<porta>"
 *   - "web has active stamped processes but no reachable IPC status"
 *
 * Estrategia em camadas (Linux/macOS; no-op em Windows):
 *  1. Roda `tools-dev stop` do proprio vendor — best-effort. Ele sabe matar
 *     daemon+web+stamps de forma limpa.
 *  2. Como fallback (se o `tools-dev stop` falhar / nao matar tudo): lsof
 *     procura pids segurando `/tmp/open-design/...` e mata o process group.
 *  3. Remove IPC sockets stale em `/tmp/open-design/ipc/default/` e stamps em
 *     `<vendorRoot>/.tmp/tools-dev/default/` (NAO toca em `logs/` pra preservar
 *     historico de debug).
 *
 * Falha eh nao-fatal: loga warn e segue. Se ainda restar estado, o sidecar
 * log do proximo spawn revela o que sobrou.
 */
/**
 * Windows-only: recupera de daemon orfao que ficou segurando o namespace
 * `default` (named pipe global `\\.\pipe\open-design-default-daemon`) apos um
 * fechamento sujo OU apos um stop que (em versoes antigas / corrida) so matou o
 * processo pai. Esse orfao trava QUALQUER `tools-dev run web` seguinte com
 * "daemon is already running in namespace default" (exit 1) — em qualquer
 * checkout, porque o namespace eh global por maquina.
 *
 * Estrategia: `tools-dev stop` do proprio vendor. Validado empiricamente — mata
 * daemon+web (arvore inteira) via IPC + process-scan e reconcilia stamps stale.
 * Equivalente Windows do passo 1 do caminho POSIX (que usa `lsof` +
 * `process.kill(-pid)`, indisponiveis no Windows).
 *
 * Gate: so roda se ja existe o diretorio de stamps do tools-dev — mesma
 * condicao do `hasStamps` do caminho POSIX. Sem stamps, nunca houve sidecar,
 * logo nao ha orfao (e em testes, onde o vendor root eh fake, vira no-op).
 * Best-effort: timeout + erros sao nao-fatais.
 */
async function cleanupOrphanDaemonWindows(): Promise<void> {
  const vendorRoot = resolveOpenDesignRoot();
  const stampsDir = path.join(vendorRoot, '.tmp', 'tools-dev', 'default');
  if (!fs.existsSync(stampsDir)) return;

  const invocation = getCachedPnpm();
  if (!invocation) return; // start() ja chamou ensurePnpm; checagem defensiva.

  await new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    try {
      const proc = spawnPnpm(['tools-dev', 'stop'], {
        cwd: vendorRoot,
        stdio: 'ignore',
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        logger.warn('cleanupOrphanDaemon (win32): tools-dev stop timed out, continuing');
        try { proc.kill(); } catch { /* ignore */ }
        done();
      }, 8000);
      proc.once('exit', () => {
        clearTimeout(timer);
        done();
      });
      proc.once('error', (err) => {
        clearTimeout(timer);
        logger.warn({ err }, 'cleanupOrphanDaemon (win32): tools-dev stop failed, continuing');
        done();
      });
    } catch (err) {
      logger.warn({ err }, 'cleanupOrphanDaemon (win32): could not spawn tools-dev stop, continuing');
      done();
    }
  });
  logger.info({ vendorRoot }, 'cleanupOrphanDaemon (win32): tools-dev stop done (best-effort)');
}

async function cleanupOrphanDaemon(): Promise<void> {
  if (process.platform === 'win32') {
    await cleanupOrphanDaemonWindows();
    return;
  }

  const vendorRoot = resolveOpenDesignRoot();
  const stampsDir = path.join(vendorRoot, '.tmp', 'tools-dev', 'default');
  const ipcDir = '/tmp/open-design/ipc/default';

  const hasStamps = fs.existsSync(stampsDir);
  const hasIpc = fs.existsSync(ipcDir) && fs.readdirSync(ipcDir).length > 0;
  if (!hasStamps && !hasIpc) return;

  const { exec } = await import('child_process');
  const run = (cmd: string, timeoutMs: number): Promise<string> =>
    new Promise((resolve) => {
      exec(cmd, { timeout: timeoutMs }, (_err, stdout) => {
        resolve(typeof stdout === 'string' ? stdout : '');
      });
    });

  // 1. Tenta o caminho oficial: `tools-dev stop` (mata daemon+web limpo).
  if (hasStamps) {
    try {
      const invocation = getCachedPnpm();
      if (invocation) {
        const argv = [invocation.bin, ...invocation.prefixArgs, 'tools-dev', 'stop'].map((s) => `'${s.replace(/'/g, `'\\''`)}'`).join(' ');
        logger.info({ vendorRoot }, 'cleanupOrphanDaemon: running `tools-dev stop` (best-effort)');
        await run(`cd ${vendorRoot} && ${argv}`, 5000);
      }
    } catch (err) {
      logger.warn({ err }, 'cleanupOrphanDaemon: tools-dev stop failed (continuing with fallback)');
    }
  }

  // 2. Fallback: lsof em qualquer fd dentro de /tmp/open-design e mata o grupo.
  const lsofOut = await run(`lsof -t /tmp/open-design 2>/dev/null || true`, 1500);
  const pids = Array.from(new Set(lsofOut.split(/\s+/).filter(Boolean)))
    .map((s) => parseInt(s, 10))
    .filter((n) => Number.isFinite(n) && n > 0 && n !== process.pid);

  for (const pid of pids) {
    logger.warn({ pid }, 'cleanupOrphanDaemon: killing orphan process holding /tmp/open-design');
    try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ } }
  }
  if (pids.length > 0) {
    await new Promise((r) => setTimeout(r, 500));
    for (const pid of pids) {
      try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
    }
  }

  // 3. Remove IPC sockets stale (preserva logs).
  if (hasIpc) {
    try {
      for (const entry of fs.readdirSync(ipcDir)) {
        try { fs.unlinkSync(path.join(ipcDir, entry)); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  // 4. Limpa stamps do tools-dev (preserva `logs/` pra triagem futura).
  if (hasStamps) {
    try {
      for (const entry of fs.readdirSync(stampsDir)) {
        if (entry === 'logs') continue;
        const full = path.join(stampsDir, entry);
        fs.rmSync(full, { recursive: true, force: true });
      }
    } catch { /* ignore */ }
  }

  logger.info({ killedPids: pids, stampsCleared: hasStamps, ipcCleared: hasIpc }, 'cleanupOrphanDaemon: done');
}

async function stopHandle(handle: ProcessHandle, reason: string): Promise<void> {
  logger.info({ projectId: handle.projectId, runId: handle.runId, reason }, 'Stopping Open Design sidecar');
  handle.logStream?.end();

  return new Promise((resolve) => {
    const proc = handle.process;
    if (proc.exitCode !== null) {
      resolve();
      return;
    }

    const killTimer = setTimeout(() => {
      logger.warn({ projectId: handle.projectId, pid: proc.pid }, 'Sidecar did not exit on SIGTERM, sending SIGKILL');
      killProcessTree(proc.pid, 'SIGKILL');
      resolve();
    }, 3000);

    proc.once('exit', () => {
      clearTimeout(killTimer);
      resolve();
    });

    killProcessTree(proc.pid, 'SIGTERM');
  });
}

export async function start(
  projectId: string,
): Promise<{ ok: true; daemonUrl: string; webUrl: string } | { error: string }> {
  const cfg = getOpenDesignConfig(projectId);
  if (!cfg) return { error: 'Open Design config not found for project' };

  // Cache do pnpm-runner: cache hit no-op, cache miss popula.
  // Cobre o caso em que start eh chamado sem preflight ter rodado antes.
  try {
    await ensurePnpm();
  } catch (err) {
    logger.error({ err, projectId }, 'open-design start: pnpm-runner cascade failed');
    return { error: `pnpm-runner indisponivel: ${err instanceof Error ? err.message : String(err)}` };
  }

  const vendorRoot = resolveOpenDesignRoot();

  const runDir = resolveRunDir(projectId);
  if (!runDir) return { error: 'runDir not set in project config' };

  const runId = cfg.runId;
  if (!runId) return { error: 'runId not set in project config' };

  // Stop any currently active sidecar (one-at-a-time policy)
  if (active && active.projectId !== projectId) {
    logger.info(
      { stoppedProject: active.projectId, startingProject: projectId },
      'Dor conhecida: alternando entre projetos parou e reiniciou sidecar do projeto anterior',
    );
    await stopHandle(active, 'replaced by new project');
    active = null;
    try {
      destroyODView();
    } catch (err) {
      logger.warn({ err }, 'destroyODView failed while replacing sidecar project (non-fatal)');
    }
  } else if (active && active.projectId === projectId) {
    // Already running for this project — check health
    const alive = await waitForHealth(active.daemonUrl, 2, 200);
    if (alive) {
      logger.info({ projectId }, 'Sidecar already running and healthy, reusing');
      return { ok: true, daemonUrl: active.daemonUrl, webUrl: active.webUrl };
    }
    // Not healthy, restart
    await stopHandle(active, 'unhealthy, restarting');
    active = null;
    try {
      destroyODView();
    } catch (err) {
      logger.warn({ err }, 'destroyODView failed while restarting unhealthy sidecar (non-fatal)');
    }
  }

  // Limpa daemon orfao do namespace `default` SO quando vamos spawnar de fato.
  // Se chegamos aqui sem `active`, ou: (a) primeiro start nesta sessao do app,
  // ou (b) sidecar gerenciado morreu — em ambos os casos pode haver stamps
  // orfaos de cold-start anterior que travariam o `tools-dev run web`.
  //
  // IMPORTANTE: NAO chamar antes do bloco "active vivo, reuse" — `tools-dev stop`
  // mataria o sidecar gerenciado que o manager esta mantendo. Bug do log
  // "cleanupOrphanDaemon" rodando em cima do "Sidecar already running and
  // healthy, reusing" — derrubava a web do Next.js entre cold starts da UI.
  await cleanupOrphanDaemon();

  const daemonPort = await allocateFreePort();
  const webPort = await allocateFreePort();
  const daemonUrl = `http://127.0.0.1:${daemonPort}`;
  const webUrl = `http://127.0.0.1:${webPort}`;
  const logsDir = path.join(runDir, 'open-design', 'runtime', 'logs');

  fs.mkdirSync(logsDir, { recursive: true });

  const logPath = path.join(logsDir, `sidecar-${Date.now()}.log`);
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });

  // `detached: true` no Linux/macOS cria novo process group com PGID == PID
  // do top-level (`pnpm tools-dev`). O `tools-dev` spawna filhos (daemon,
  // web/Next, etc) que herdam o grupo. No shutdown chamamos `process.kill(-pid)`
  // para enviar sinal ao GRUPO INTEIRO — senao SIGTERM so atinge o pai direto
  // e os filhos viram zumbis (caso classico: daemon na porta 33113 sobrevive
  // ao app quit e bloqueia o proximo `tools-dev` com "daemon is already running
  // in namespace default").
  //
  // Windows nao tem process groups POSIX; usamos a flag mesmo assim (no-op)
  // e o stopHandle cai no fallback de matar so o pai (Windows shutdown
  // confiavel exige taskkill /T — fora de escopo, single-user dev).
  const proc = spawnPnpm(
    ['tools-dev', 'run', 'web', '--daemon-port', String(daemonPort), '--web-port', String(webPort)],
    {
      cwd: vendorRoot,
      env: buildSidecarRuntimeEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    },
  );

  proc.stdout?.pipe(logStream);
  proc.stderr?.pipe(logStream);

  proc.on('error', (err) => {
    logger.error({ projectId, err }, 'Open Design sidecar process error');
  });

  proc.on('exit', (code, signal) => {
    logger.info({ projectId, code, signal }, 'Open Design sidecar exited');
    if (active?.process === proc) active = null;
  });

  const handle: ProcessHandle = {
    projectId,
    runId,
    daemonPort,
    webPort,
    daemonUrl,
    webUrl,
    process: proc,
    logStream,
  };

  // Primeira execucao do vendor (cold start de pnpm/Next/Express + linkagem
  // do workspace) demora bem mais que execucoes subsequentes. 60 attempts x
  // 500ms = 30s — janela suficiente pra cold start sem segurar o usuario
  // indefinidamente. Em runs subsequentes o health responde nas primeiras
  // tentativas, entao o custo do bump eh zero.
  const daemonHealthy = await waitForHealth(daemonUrl, 60, 500);
  if (!daemonHealthy) {
    await stopHandle(handle, 'failed daemon health check after start');
    return { error: 'Open Design daemon did not become healthy in time' };
  }

  const webHealthy = await waitForWebReady(webUrl, 60, 500);
  if (!webHealthy) {
    await stopHandle(handle, 'failed web readiness check after start');
    return { error: 'web UI timeout' };
  }

  active = handle;

  // Persist URLs into project config (dataDir global; mantemos campo para
  // compatibilidade enquanto cfg.dataDir existir no schema).
  setOpenDesignConfig(projectId, {
    daemonUrl,
    webUrl,
    dataDir: resolveOpenDesignGlobalDataDir(),
  });

  logger.info({ projectId, daemonUrl, webUrl }, 'Open Design sidecar started');
  return { ok: true, daemonUrl, webUrl };
}

export async function stop(projectId: string): Promise<{ ok: true } | { error: string }> {
  if (!active || active.projectId !== projectId) {
    return { error: 'No active sidecar for this project' };
  }
  await stopHandle(active, 'explicit stop');
  active = null;
  // Findings P3: o WebContentsView segura uma URL apontando para o sidecar
  // que acabamos de matar. Sem destroy aqui, um restart spawnaria nova porta
  // e a view continuaria mostrando a URL morta ate o renderer chamar hideView/
  // showView. Destruir alinha o lifecycle: sidecar morto = view morta.
  try {
    destroyODView();
  } catch (err) {
    logger.warn({ err }, 'destroyODView failed during stop (non-fatal)');
  }
  return { ok: true };
}

export async function restart(
  projectId: string,
): Promise<{ ok: true; daemonUrl: string; webUrl: string } | { error: string }> {
  if (active && active.projectId === projectId) {
    await stopHandle(active, 'restart');
    active = null;
    // Mesma razao do `stop`: novo sidecar aloca novas portas; deixar a view
    // viva apontaria para a URL antiga. Renderer remonta a view (via showView)
    // assim que o `start` retornar com o webUrl novo.
    try {
      destroyODView();
    } catch (err) {
      logger.warn({ err }, 'destroyODView failed during restart (non-fatal)');
    }
  }
  return start(projectId);
}

export function status(projectId: string): {
  running: boolean;
  daemonUrl: string | null;
  webUrl: string | null;
  daemonPort: number | null;
  webPort: number | null;
} {
  if (!active || active.projectId !== projectId) {
    return { running: false, daemonUrl: null, webUrl: null, daemonPort: null, webPort: null };
  }
  return {
    running: true,
    daemonUrl: active.daemonUrl,
    webUrl: active.webUrl,
    daemonPort: active.daemonPort,
    webPort: active.webPort,
  };
}

export async function health(projectId: string): Promise<{ ok: boolean; reason?: string }> {
  if (!active || active.projectId !== projectId) {
    return { ok: false, reason: 'No sidecar running for this project' };
  }
  const alive = await waitForHealth(active.daemonUrl, 2, 200);
  return alive ? { ok: true } : { ok: false, reason: 'Daemon not responding' };
}

export async function stopAll(): Promise<void> {
  if (!active) return;
  const handle = active;
  active = null;
  await stopHandle(handle, 'app quit');
}
