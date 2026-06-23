import { ipcMain } from 'electron';
import type { IpcContext } from './context';
import { getSetting, setSetting } from '../db';

/**
 * registerCodexHandlers - cobre codex:* (7 canais).
 * Os `await import('../codex-bridge')` e `await import('../codex-windows-prep')`
 * continuam DINAMICOS (INV-7): nunca convertidos para require; specifier relativo
 * re-rootado +1 nivel (de ipc/codex.ts para electron/main/).
 */
export function registerCodexHandlers(_ctx: IpcContext): void {
  // ---- Codex CLI ----
  ipcMain.handle('codex:status', async () => {
    const { isCodexAvailable } = await import('../codex-bridge');
    return isCodexAvailable();
  });

  ipcMain.handle('codex:test', async () => {
    const { spawn } = await import('child_process');
    const { resolveCodexBinary } = await import('../codex-bridge');
    const resolvedPath = await resolveCodexBinary();
    const customPath =
      resolvedPath || getSetting('codex_binary_path') || 'codex';
    const useShell =
      process.platform === 'win32' && customPath.toLowerCase().endsWith('.cmd');

    return new Promise<{ ok: boolean; message: string }>((resolve) => {
      const child = spawn(customPath, ['login', 'status'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: useShell,
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString();
      });
      child.stderr.on('data', (d: Buffer) => {
        err += d.toString();
      });
      const timeout = setTimeout(() => {
        child.kill();
        resolve({ ok: false, message: 'Timeout — codex nao respondeu' });
      }, 10_000);
      child.on('close', (code: number | null) => {
        clearTimeout(timeout);
        if (code === 0)
          resolve({ ok: true, message: out.trim() || 'Logged in' });
        else
          resolve({
            ok: false,
            message: (err || out).trim() || `codex login status exited ${code}`,
          });
      });
      child.on('error', (e: Error) => {
        clearTimeout(timeout);
        resolve({ ok: false, message: `Erro ao executar codex: ${e.message}` });
      });
    });
  });

  ipcMain.handle('codex:open-login', async () => {
    // SPEC-onboarding §11.5 — respect codex_binary_path and escape per platform.
    const { spawn } = await import('child_process');
    const {
      resolveCodexBinary,
      shellEscapePOSIX,
      appleScriptEscape,
      cmdQuote,
    } = await import('../codex-bridge');

    const resolvedPath = await resolveCodexBinary();
    const binaryPath = resolvedPath || getSetting('codex_binary_path') || 'codex';
    const platform = process.platform;

    if (platform === 'darwin') {
      // Two-layer escape: POSIX (for the shell inside Terminal) then AppleScript
      // (for the osascript "..." string literal).
      const shellCmd = `${shellEscapePOSIX(binaryPath)} login`;
      const asExpr = `tell application "Terminal" to do script "${appleScriptEscape(shellCmd)}"`;
      spawn('osascript', ['-e', asExpr]);
    } else if (platform === 'win32') {
      // `start ""` uses an empty title so cmd.exe does not misinterpret the
      // next quoted argument as the window title.
      // shell: false always — we spawn cmd.exe directly with explicit argv;
      // setting shell: true would wrap the whole call in another `cmd /c`,
      // double-interpreting the cmdQuote(binaryPath) escaping. The `.cmd`
      // distinction in codex:test exists because there Node spawns the binary
      // itself (which may BE a .cmd, requiring shell resolution); here the
      // program is always cmd.exe and the .cmd is just an argument.
      spawn(
        'cmd',
        ['/c', 'start', '""', 'cmd', '/k', `${cmdQuote(binaryPath)} login`],
        { detached: true, shell: false },
      );
    } else {
      // Linux: POSIX-escape for bash; fallback to xterm if gnome-terminal absent.
      const shellCmd = `${shellEscapePOSIX(binaryPath)} login; exec bash`;
      const term = spawn('gnome-terminal', ['--', 'bash', '-c', shellCmd], {
        detached: true,
      });
      term.on('error', () => {
        spawn('xterm', ['-e', 'bash', '-c', shellCmd], { detached: true });
      });
    }
    return { ok: true };
  });

  ipcMain.handle('codex:set-binary-path', async (_event, path: string) => {
    setSetting('codex_binary_path', path);
    return { ok: true };
  });

  // SPEC-codex-windows-fix.md Camada 2: handlers do fluxo de consent + prep.
  ipcMain.handle(
    'codex:check-prep-needed',
    async (_event, projectPath: string) => {
      const { checkProjectNeedsPrep } = await import('../codex-windows-prep');
      return checkProjectNeedsPrep(projectPath);
    },
  );

  ipcMain.handle('codex:apply-prep', async (_event, repoRoot: string) => {
    const { applyPrepWithConsent } = await import('../codex-windows-prep');
    return applyPrepWithConsent(repoRoot);
  });

  ipcMain.handle(
    'codex:grant-consent',
    async (_event, payload: { repoRoot: string; action: 'skip' }) => {
      const { grantSkipConsent } = await import('../codex-windows-prep');
      if (payload.action === 'skip') {
        grantSkipConsent(payload.repoRoot);
        return { ok: true };
      }
      return { ok: false, error: 'Unsupported action' };
    },
  );
}
