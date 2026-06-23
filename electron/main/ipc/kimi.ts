import { ipcMain } from 'electron';
import type { IpcContext } from './context';
import { setSetting } from '../db';

/**
 * registerKimiHandlers - cobre kimi:* (4 canais nativos do runtime Kimi).
 *
 * Espelha ipc/codex.ts (template congelado, lido nunca editado): status via
 * availability, test via spawn do binario, open-login via SDK login({onUrl})
 * com fallback de terminal, set-binary-path via setting. Os
 * `await import(...)` continuam DINAMICOS (mesmo padrao de ipc/codex.ts):
 * nunca convertidos para require; specifier relativo +1 nivel (de ipc/kimi.ts
 * para electron/main/).
 *
 * SPEC-011 §6.7, §7, §10; GROUND-TRUTH §1.1, §6. ADITIVO e isolado: nenhum
 * caminho existente muda de comportamento.
 */
export function registerKimiHandlers(_ctx: IpcContext): void {
  // ---- Kimi nativo (CLI por assinatura) ----

  // kimi:status => snapshot de disponibilidade (installed/version/authenticated/authMode).
  // Espelha codex:status (ipc/codex.ts:13-16). SPEC-011 §10.
  ipcMain.handle('kimi:status', async () => {
    const { isKimiAvailable } = await import('../agent-runtime/kimi-availability');
    return isKimiAvailable();
  });

  // kimi:test => probe de que o binario kimi roda. Espelha a forma de codex:test
  // (spawn + timeout 10s + `.cmd` => shell:true no win32), MAS usa o subcomando
  // VERIFICADO `--version` (o mesmo que resolveKimiVersion ja prova em
  // kimi-availability.ts) em vez de `login status`. SPEC-011 linha 331 diz que
  // `kimi auth login` NAO existe e a linha 238 nomeia isLoggedIn() como unica
  // fonte de verdade do login (a auth real e checada por kimi:status =>
  // isKimiAvailable()); `kimi login status` e subcomando NAO confirmado contra a
  // CLI real e poderia sair non-zero sempre. Este probe so confirma que o binario
  // existe e executa; o estado de auth/login fica a cargo de kimi:status.
  // SPEC-011 §6.7 + §10; GROUND-TRUTH §1.1.
  ipcMain.handle('kimi:test', async () => {
    const { spawn } = await import('child_process');
    const { resolveKimiBinary } = await import('../agent-runtime/kimi-availability');
    const { getSetting } = await import('../db');
    const resolvedPath = await resolveKimiBinary();
    const customPath = resolvedPath || getSetting('kimi_binary_path') || 'kimi';
    const useShell =
      process.platform === 'win32' && customPath.toLowerCase().endsWith('.cmd');

    return new Promise<{ ok: boolean; message: string }>((resolve) => {
      const child = spawn(customPath, ['--version'], {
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
        resolve({ ok: false, message: 'Timeout: kimi nao respondeu' });
      }, 10_000);
      child.on('close', (code: number | null) => {
        clearTimeout(timeout);
        if (code === 0)
          resolve({ ok: true, message: out.trim() || 'kimi CLI disponivel' });
        else
          resolve({
            ok: false,
            message: (err || out).trim() || `kimi --version exited ${code}`,
          });
      });
      child.on('error', (e: Error) => {
        clearTimeout(timeout);
        resolve({ ok: false, message: `Erro ao executar kimi: ${e.message}` });
      });
    });
  });

  // kimi:open-login => login por assinatura. Caminho preferido: SDK login({onUrl})
  // captura a URL de device-auth e a devolve ao renderer. Identidade HONESTA: o
  // SDK login() nao spoofa cliente (LoginOptions = { executable?, env?, onUrl? },
  // sem clientInfo); nunca fingimos kimi-cli / Claude Code (SPEC-011 §7 + dec 9b).
  // Fallback de terminal (espelha codex:open-login) se o SDK falhar/nao retornar URL.
  ipcMain.handle('kimi:open-login', async () => {
    // Logger hoistado para o topo do handler: o `await import('@moonshot-ai/...')`
    // pode lancar quando o pacote do SDK estiver ausente (degrade gracioso), e o
    // catch abaixo precisa logar o degrade para login via terminal externo.
    const { createLogger } = await import('../logger');
    const logger = createLogger('ipc-kimi');

    let capturedUrl: string | undefined;
    try {
      const sdk = await import('@moonshot-ai/kimi-agent-sdk');
      const result = await sdk.login({
        onUrl: (url: string) => {
          capturedUrl = url;
        },
      });
      if (result.success) {
        return capturedUrl ? { ok: true, url: capturedUrl } : { ok: true };
      }
      // login() resolveu sem sucesso: cai para o terminal externo abaixo.
    } catch (err) {
      // SDK indisponivel (pacote ausente) ou erro de device-auth: loga o degrade
      // e cai para o fallback de login via terminal externo.
      logger.warn(
        { err },
        'kimi open-login: device-auth do SDK indisponivel; degradando para login via terminal externo',
      );
    }

    // Fallback: abre um terminal externo com `kimi login`, espelhando o escape
    // por plataforma de codex:open-login.
    const { spawn } = await import('child_process');
    const { resolveKimiBinary } = await import('../agent-runtime/kimi-availability');
    const { getSetting } = await import('../db');
    const {
      shellEscapePOSIX,
      appleScriptEscape,
      cmdQuote,
    } = await import('../codex-bridge');

    const resolvedPath = await resolveKimiBinary();
    const binaryPath = resolvedPath || getSetting('kimi_binary_path') || 'kimi';
    const platform = process.platform;

    if (platform === 'darwin') {
      const shellCmd = `${shellEscapePOSIX(binaryPath)} login`;
      const asExpr = `tell application "Terminal" to do script "${appleScriptEscape(shellCmd)}"`;
      const t = spawn('osascript', ['-e', asExpr]);
      t.on('error', (err) => logger.warn({ err }, 'kimi open-login: falha ao abrir Terminal via osascript'));
      t.unref();
    } else if (platform === 'win32') {
      const t = spawn(
        'cmd',
        ['/c', 'start', '""', 'cmd', '/k', `${cmdQuote(binaryPath)} login`],
        { detached: true, shell: false },
      );
      t.on('error', (err) => logger.warn({ err }, 'kimi open-login: falha ao abrir cmd'));
      t.unref();
    } else {
      // Linux: tenta varios emuladores de terminal em ordem. CADA spawn tem
      // handler de erro pra NUNCA derrubar o main process se o terminal nao
      // existir (ex.: maquina so com x-terminal-emulator, sem gnome-terminal nem
      // xterm). Se nenhum abrir, o renderer ainda tem a URL de device-auth
      // capturada acima (capturedUrl) como fallback.
      const shellCmd = `${shellEscapePOSIX(binaryPath)} login; exec bash`;
      const launchers: Array<[string, string[]]> = [
        ['x-terminal-emulator', ['-e', 'bash', '-c', shellCmd]],
        ['gnome-terminal', ['--', 'bash', '-c', shellCmd]],
        ['konsole', ['-e', 'bash', '-c', shellCmd]],
        ['xterm', ['-e', 'bash', '-c', shellCmd]],
      ];
      const tryLaunch = (i: number): void => {
        if (i >= launchers.length) {
          logger.warn('kimi open-login: nenhum emulador de terminal encontrado; usar a URL de device-auth retornada');
          return;
        }
        const [cmd, args] = launchers[i];
        const t = spawn(cmd, args, { detached: true });
        t.on('error', () => tryLaunch(i + 1));
        t.unref();
      };
      tryLaunch(0);
    }
    return capturedUrl ? { ok: true, url: capturedUrl } : { ok: true };
  });

  // kimi:set-binary-path => grava o path custom do binario em settings (sem env var).
  // Espelha codex:set-binary-path (ipc/codex.ts:108-111). SPEC-011 §6.7.
  ipcMain.handle('kimi:set-binary-path', async (_event, path: string) => {
    setSetting('kimi_binary_path', path);
    return { ok: true };
  });
}
