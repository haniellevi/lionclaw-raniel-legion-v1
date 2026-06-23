import { spawn, type ChildProcess } from 'child_process';
import { createLogger } from './logger';

const logger = createLogger('process-tree');

/**
 * Spawn option que coloca o filho no proprio process group (so POSIX). Necessario
 * para o group-kill funcionar em killProcessTree. No Windows fica `false` (sem
 * janela de console nova) — la o taskkill /t ja anda a arvore sozinho.
 */
export const DETACH_FOR_TREE_KILL = process.platform !== 'win32';

/**
 * Mata um processo filho E todos os seus descendentes.
 *
 * MCPs remotos sobem como `node wrapper -> npx -> sh -c -> node mcp-remote`. Um
 * `child.kill()` simples sinaliza so o filho direto; o neto `node mcp-remote`
 * sobrevive, vira orfao do init e continua segurando a porta de callback OAuth
 * (determinista por URL), o que trava toda autenticacao seguinte com EADDRINUSE.
 *
 * Spawne o processo com `detached: DETACH_FOR_TREE_KILL` para que ele seja lider
 * do proprio grupo; aqui sinalizamos o grupo inteiro via PID negativo.
 */
export function killProcessTree(proc: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  const pid = proc.pid;
  if (pid === undefined) return;

  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore' });
    } catch (error) {
      logger.warn({ pid, error }, 'taskkill falhou; usando proc.kill como fallback');
      try { proc.kill(); } catch { /* ja morreu */ }
    }
    return;
  }

  try {
    // PID negativo = process group inteiro (npx + sh + node mcp-remote).
    process.kill(-pid, signal);
  } catch {
    // Grupo inexistente (filho nao virou lider ou ja saiu): sinaliza o filho direto.
    try { proc.kill(signal); } catch { /* ja morreu */ }
  }
}
