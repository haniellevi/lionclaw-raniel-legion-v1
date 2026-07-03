import { ipcMain } from 'electron';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { IpcContext } from './context';
import { getSetting, setSetting } from '../db';
import { getApiKey } from '../secrets-vault';
import {
  getClaudeCodeExecutablePath,
  ensureNodeInPath,
} from '../pipeline-shared/sdk-bootstrap';

/**
 * registerClaudeCliHandlers - cobre claude-cli:* (4 canais de diagnostico/config
 * do runtime NATIVO Claude Code).
 *
 * O LionClaw nasceu Anthropic-default: o runtime cloud usa o cli.js EMPACOTADO do
 * @anthropic-ai/claude-agent-sdk (resolvido por getClaudeCodeExecutablePath()) e a
 * auth e opaca (OAuth de `claude login` em ~/.claude OU ANTHROPIC_API_KEY no env/Vault).
 * Por isso nunca teve menu de config como Codex/Kimi tem. Estes handlers expoem o
 * MESMO diagnostico/config que Codex e Kimi: status, versao, auth, testar conexao e
 * path customizado do binario (caso o cli.js empacotado nao resolva, ex: node_modules
 * em outro HD/SSD).
 *
 * Espelha o shape de ipc/codex.ts e ipc/kimi.ts. NENHUMA mudanca de regra de runtime:
 * o path customizado e opt-in e so e honrado por getClaudeCodeExecutablePath() quando
 * preenchido E existe em disco (campo vazio = resolucao automatica byte-identica).
 *
 * NOTA: nenhum em-dash neste arquivo (CLAUDE.md). Hifens e dois-pontos so.
 */

type ClaudeAuthMode = 'oauth' | 'api-key' | 'none';

/**
 * Detecta o modo de auth EXATAMENTE como ensureAuthForSDK() decide em runtime, de
 * forma read-only (NAO injeta nada no env). Mantem o diagnostico fiel ao que o SDK
 * realmente faz: API key no env tem prioridade, senao ~/.claude (OAuth de assinatura),
 * senao API key no Vault.
 */
async function detectClaudeAuthMode(): Promise<ClaudeAuthMode> {
  if (process.env.ANTHROPIC_API_KEY) return 'api-key';
  const claudeDir = path.join(os.homedir(), '.claude');
  if (fs.existsSync(claudeDir)) return 'oauth';
  try {
    const apiKey = await getApiKey();
    if (apiKey) return 'api-key';
  } catch {
    // getApiKey pode falhar se o keytar nao estiver disponivel; trata como sem auth.
  }
  return 'none';
}

/**
 * Le a versao do pacote a partir do package.json adjacente ao cli.js resolvido.
 * Best-effort: se o path for customizado e nao tiver package.json ao lado, retorna null.
 */
function readClaudeCliVersion(cliPath: string): string | null {
  try {
    const pkgPath = path.join(path.dirname(cliPath), 'package.json');
    if (!fs.existsSync(pkgPath)) return null;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { version?: string };
    return pkg.version ?? null;
  } catch {
    return null;
  }
}

function isJsEntry(p: string): boolean {
  const lower = p.toLowerCase();
  return lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs');
}

function authLabel(mode: ClaudeAuthMode): string {
  if (mode === 'oauth') return 'OAuth (assinatura Claude)';
  if (mode === 'api-key') return 'ANTHROPIC_API_KEY';
  return 'sem auth';
}

export function registerClaudeCliHandlers(_ctx: IpcContext): void {
  // ---- Status: o cli.js resolvido existe? versao? auth? ----
  ipcMain.handle('claude-cli:status', async () => {
    const resolvedPath = getClaudeCodeExecutablePath();
    const installed = fs.existsSync(resolvedPath);
    const version = installed ? readClaudeCliVersion(resolvedPath) : null;
    const authMode = await detectClaudeAuthMode();
    return {
      installed,
      version,
      authenticated: authMode !== 'none',
      authMode,
      resolvedPath,
    };
  });

  // ---- Testar conexao: PROVA que o binario roda (pega o caso "path em outro HD" /
  // ENOENT direto) e reporta o modo de auth detectado. ----
  ipcMain.handle('claude-cli:test', async () => {
    const { spawn } = await import('child_process');
    const cliPath = getClaudeCodeExecutablePath();

    if (!fs.existsSync(cliPath)) {
      return {
        ok: false,
        message: `Binario do Claude Code CLI nao encontrado em: ${cliPath}`,
      };
    }

    ensureNodeInPath();
    const runViaNode = isJsEntry(cliPath);
    const cmd = runViaNode ? 'node' : cliPath;
    const argv = runViaNode ? [cliPath, '--version'] : ['--version'];
    const useShell =
      process.platform === 'win32' && cmd.toLowerCase().endsWith('.cmd');
    const authMode = await detectClaudeAuthMode();

    return new Promise<{ ok: boolean; message: string }>((resolve) => {
      const child = spawn(cmd, argv, {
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
        resolve({ ok: false, message: 'Timeout - o Claude Code CLI nao respondeu' });
      }, 10_000);
      child.on('close', (code: number | null) => {
        clearTimeout(timeout);
        if (code === 0) {
          const ver = out.trim() || 'ok';
          resolve({ ok: true, message: `${ver} | auth: ${authLabel(authMode)}` });
        } else {
          resolve({
            ok: false,
            message:
              (err || out).trim() || `Claude Code CLI saiu com codigo ${code}`,
          });
        }
      });
      child.on('error', (e: Error) => {
        clearTimeout(timeout);
        resolve({ ok: false, message: `Erro ao executar o Claude Code CLI: ${e.message}` });
      });
    });
  });

  ipcMain.handle('claude-cli:set-binary-path', async (_event, p: string) => {
    setSetting('claude_cli_binary_path', p);
    return { ok: true };
  });

  // ---- Conectar: abre um terminal externo com `claude login` (OAuth de assinatura).
  // Espelha codex:open-login, reusando os escapers por plataforma do codex-bridge. ----
  ipcMain.handle('claude-cli:open-login', async () => {
    const { spawn } = await import('child_process');
    const { shellEscapePOSIX, appleScriptEscape, cmdQuote } = await import(
      '../codex-bridge'
    );

    // Resolve o comando de login: path customizado se configurado, senao o `claude`
    // do PATH (o Claude Code que o usuario instalou). Se o path for um cli.js, roda
    // via node.
    const custom = (getSetting('claude_cli_binary_path') || '').trim();
    const loginBin = custom || 'claude';
    const viaNode = custom ? isJsEntry(custom) : false;
    const platform = process.platform;

    if (platform === 'darwin') {
      const shellCmd = viaNode
        ? `node ${shellEscapePOSIX(loginBin)} login`
        : `${shellEscapePOSIX(loginBin)} login`;
      const asExpr = `tell application "Terminal" to do script "${appleScriptEscape(shellCmd)}"`;
      spawn('osascript', ['-e', asExpr]);
    } else if (platform === 'win32') {
      const inner = viaNode
        ? `node ${cmdQuote(loginBin)} login`
        : `${cmdQuote(loginBin)} login`;
      spawn('cmd', ['/c', 'start', '""', 'cmd', '/k', inner], {
        detached: true,
        shell: false,
      });
    } else {
      const shellCmd = viaNode
        ? `node ${shellEscapePOSIX(loginBin)} login; exec bash`
        : `${shellEscapePOSIX(loginBin)} login; exec bash`;
      const term = spawn('gnome-terminal', ['--', 'bash', '-c', shellCmd], {
        detached: true,
      });
      term.on('error', () => {
        spawn('xterm', ['-e', 'bash', '-c', shellCmd], { detached: true });
      });
    }
    return { ok: true };
  });
}
