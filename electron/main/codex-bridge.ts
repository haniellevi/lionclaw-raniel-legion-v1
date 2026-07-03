import { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import which from 'which';
import { createLogger } from './logger';
import { getDb, getSetting } from './db';
import { getAppVersion } from './app-version';
import { getPipelineCodexSpawnExtras, CodexSpawnExtras } from './codex-pipeline-config';

const logger = createLogger('codex-bridge');

// ---- Shell-escape helpers (SPEC-onboarding §11.5) ----

/**
 * POSIX single-quote escape: wraps the string in single quotes and escapes
 * any embedded single-quote as '\''.
 * Safe for bash / gnome-terminal / xterm command strings.
 */
export function shellEscapePOSIX(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * AppleScript string escape: escapes backslashes and double-quotes so the
 * value can be safely embedded inside an AppleScript "..." string literal.
 */
export function appleScriptEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * cmd.exe argument quoting for `cmd /c start "" cmd /k <arg>`.
 * Wraps the value in double quotes and doubles embedded double-quotes.
 * Rejects strings that contain control characters (ASCII 0-31) with a
 * descriptive Error -- these cannot be safely represented in cmd.exe.
 */
export function cmdQuote(s: string): string {
  if (/[\x00-\x1f]/.test(s)) {
    throw new Error('codex binary path contem caracteres de controle');
  }
  return `"${s.replace(/"/g, '""')}"`;
}

// ---- Public error classes ----

export class CodexAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexAuthError';
  }
}

export class CodexUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexUnavailableError';
  }
}

// ---- Public interfaces ----

export interface CodexBridgeOptions {
  model: string;
  cwd: string;
  systemPrompt?: string;
  approvalPolicy?: 'never' | 'on-request' | 'auto-edit';
  sandbox?: 'workspace-write' | 'read-only' | 'danger-full-access';
  reasoningEffort?: 'low' | 'medium' | 'high';
  timeoutMs?: number;
  idleTimeoutMs?: number;
  /**
   * S4.3 (Onda 4): identifica o projeto pipeline que dono este slot.
   * Permite que `resetCodexPool(projectId)` mate apenas slots desse projeto,
   * em vez de matar o pool inteiro. Quando ausente, o slot fica sem projectId
   * e e atingido apenas por reset global (resetCodexPool() sem argumento).
   */
  projectId?: string;
  /**
   * SPEC-001 Sprint 3 (SP-3.6/3.7/3.8): identifica o "dono" da sessao.
   *  - 'pipeline' (DEFAULT quando ausente): comportamento legado pre-SPEC. Slot
   *    e atingido por `resetCodexPool(projectId)` quando o projectId casa.
   *  - 'chat': sessao do main-chat. Slot eh PROTEGIDO de `resetCodexPool(projectId)`
   *    mesmo se o projectId casar (chat nao deve ser interrompido por phase resets
   *    da pipeline).
   * Invariante Rule #2 #1: omitir ownerKind preserva comportamento de pipeline.
   * Invariante Rule #2 #2: `resetCodexPool()` sem argumento ainda mata todos.
   * Invariante Rule #2 #3: `shutdownCodexBridge()` ainda mata todos.
   */
  ownerKind?: 'chat' | 'pipeline';
  /**
   * SPEC-001 Sprint 3 (SP-3.6/3.7): identificador opcional do owner (session id do
   * chat, etc). Informativo - nao participa de nenhum filtro. Existe para diagnostico
   * e audit trail.
   */
  ownerId?: string;
}

/**
 * SPEC K2 v2 (secao 5.5): metadata aditivo nos callbacks de tool do bridge.
 * Carrega o `call_id` que o bridge JA conhece (mas nao repassava) para o
 * translator usar como id estavel (correlaciona begin/end sob concorrencia) e
 * a taxonomia (`kind`) p/ classificar a tool. Campos opcionais = nao-breaking;
 * nao altera control-flow nem a iteracao de eventos do bridge.
 */
export interface CodexToolUseMeta {
  callId?: string;
  kind?: 'bash' | 'file' | 'mcp' | 'web' | 'image';
}

export interface CodexStreamCallbacks {
  onText?: (delta: string) => void;
  onReasoning?: (delta: string) => void;
  onToolUse?: (tool: string, meta?: CodexToolUseMeta) => void;
  onToolUseComplete?: (tool: string, result: unknown, meta?: { callId?: string }) => void;
  /**
   * Sinal generico: bridge chama em TODO evento Codex recebido (incluindo
   * eventos nao tratados explicitamente pelo switch, como `plan_update`).
   * Permite que callers (executeAgent watchdog) saibam que o agente esta vivo
   * mesmo em spans onde nao ha text/reasoning/tool. Ver BUGFIXTESTESV1.md Bug #7.
   */
  onActivity?: () => void;
}

export interface CodexTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

export interface CodexPatchFailureSample {
  source: 'tool-output' | 'stderr';
  text: string;
  ts: number;
}

export interface CodexResponse {
  threadId: string;
  content: string;
  filesChanged: string[];
  commandsRun: Array<{ cmd: string; exitCode: number; durationMs: number }>;
  usage: CodexTokenUsage;
  status: 'completed' | 'failed' | 'timeout' | 'auth_required';
  /** SPEC-codex-windows-fix.md Camada 4: total apply_patch verification failures
   *  observados durante esta execucao (via stderr e/ou tool output events). */
  applyPatchFailures: number;
  /** Amostras (max 5) das falhas de apply_patch. Cada entry indica fonte + texto truncado. */
  applyPatchFailureSamples: CodexPatchFailureSample[];
}

export interface CodexSession {
  threadId: string | null;
  send(prompt: string, cb?: CodexStreamCallbacks, abortSignal?: AbortSignal): Promise<CodexResponse>;
  reply(message: string, cb?: CodexStreamCallbacks, abortSignal?: AbortSignal): Promise<CodexResponse>;
  close(): void;
}

// ---- Internal types ----

interface CommandRecord {
  cmd: string;
  exitCode: number;
  durationMs: number;
}

interface InFlightEntry {
  resolve: (res: CodexResponse) => void;
  reject: (err: Error) => void;
  callbacks: CodexStreamCallbacks;
  accumulator: {
    content: string;
    filesChanged: string[];
    commandsRun: CommandRecord[];
    usage: CodexTokenUsage;
    threadId: string;
    settled: boolean;
    // Codex CLI atual emite DOIS canais com mesmo conteudo:
    // `agent_message_delta` E `agent_message_content_delta`. Pra dedupe
    // funcionar em qualquer ORDEM de chegada (race condition real observada),
    // ambos os flags sao verificados RECIPROCAMENTE — o primeiro canal a chegar
    // "ganha" e silencia o outro pelo resto do turno. Sem essa simetria, o
    // primeiro chunk era processado 2x, gerando outputs com tokens iniciais
    // duplicados (ex: "VouVou ...", "{ {", JSON sequencial).
    sawAgentMessageDelta: boolean;
    sawAgentMessageContentDelta: boolean;
    // track pending command by call_id
    pendingCommands: Map<string, { command: string[]; startTime: number }>;
    // track patch tool type by call_id
    pendingPatches: Map<string, string>;
    // track MCP tool label by call_id
    pendingMcpTools: Map<string, string>;
    eventsSeen: number;
    // SPEC Camada 4: telemetria de apply_patch verification failures
    applyPatchFailures: number;
    applyPatchFailureSamples: CodexPatchFailureSample[];
    /** ts do ultimo registro proveniente de tool-output, usado pra dedupe de stderr (janela 500ms) */
    lastPatchFailureToolOutputTs: number;
  };
  requestId: number;
  timeoutMs: number;
  idleTimeoutMs: number;
  hardTimeoutHandle: ReturnType<typeof setTimeout> | null;
  idleTimeoutHandle: ReturnType<typeof setTimeout> | null;
  /**
   * B5: check unico de natimorto agendado no session_configured (3min).
   * Cancelado por qualquer evento real posterior ou no settle do entry.
   */
  stillbornCheckHandle: ReturnType<typeof setTimeout> | null;
  abortCleanup: (() => void) | null;
}

interface ProcessSlot {
  child: ChildProcess | null;
  inflight: Map<number, InFlightEntry>;
  stdoutBuf: string;
  initialized: boolean;
  dead: boolean;
  pendingInit: Array<() => void>;
  initStarted: boolean;
  initResolver: (() => void) | null;
  initRejecter: ((e: Error) => void) | null;
  /** Number of active sessions currently holding this slot. */
  sessionCount: number;
  /**
   * S4.3 (Onda 4): projectId que originou a sessao mais recente deste slot.
   * Usado por `resetCodexPool(projectId)` pra matar so slots de um projeto.
   * `undefined` quando o slot esta dead/livre ou foi adquirido sem projectId
   * (e.g. mcp ou orchestrator).
   */
  projectId?: string;
  /**
   * SPEC-001 Sprint 3 (SP-3.7): tipo do dono da sessao que detem o slot.
   * `'pipeline'` (default quando ausente em CodexBridgeOptions) preserva o
   * comportamento legado pre-SPEC. `'chat'` marca slots de main-chat que
   * sobrevivem a `resetCodexPool(projectId)`. Rule #2 invariant #1: omitir
   * ownerKind em opts comporta-se exatamente como pipeline.
   */
  ownerKind?: 'chat' | 'pipeline';
  /**
   * SPEC-001 Sprint 3 (SP-3.7): ownerId opcional (informativo, sem filtro).
   */
  ownerId?: string;
  /**
   * B4 (warm-up do gate-kill): dreno do child anterior. Quando nao-null, o
   * slot ainda tem um processo MORRENDO e NAO aceita novo spawn/dispatch ate
   * o exit REAL (ou SIGKILL apos timeout). Dispatches aguardam esta promise.
   */
  drainPromise: Promise<void> | null;
  /**
   * FINDING-2 (afinidade de slot): fingerprint dos spawn-extras usados no
   * spawn do child atual (JSON estavel de args + chaves de env). `undefined`
   * quando o slot nao tem child. Reuso de child vivo NUNCA cruza ownerKind
   * com extras divergentes - ensureSlotAlive drena e respawna nesse caso.
   */
  spawnExtrasKey?: string;
}

type JsonRpcId = string | number;

// ---- Pool constants ----

// Effectively unlimited pool. Each agent run gets its own slot/process; idle slots
// don't consume rate-limit on OpenAI side (only inflight requests count). All slots
// stay alive until pipeline completes (status='done') or aborts; then resetCodexPool()
// kills everything. SPEC D2 (per-agent fresh process) is achieved by never reusing
// slots in practice — pool is large enough to never wrap around in a single pipeline.
const MAX_POOL_SIZE = 100;
const MAX_INFLIGHT_PER_SLOT = 1;
// 2h hard timeout default (override por executor). Coder/Evaluator de sprints
// reais editam 5-15 arquivos, rodam testes/typecheck, podendo levar 30-60min.
// 10min original matava no meio do trabalho.
const DEFAULT_TIMEOUT_MS = 7_200_000;
// 30min idle SEM PROGRESSO REAL. Mantido em 30min DE PROPOSITO (nao encurtar): algumas
// fases trabalham por longos periodos sem emitir nada visivel (raciocinio nao-streamado,
// operacoes longas) e PARECEM travadas sem estar — 30min da margem segura pra elas, e o
// auto-retry do pipeline-engine so dispara depois disso.
// O fix do "hang infinito" NAO foi encurtar o timeout — foi o denylist NON_PROGRESS_EVENT_TYPES
// abaixo: eventos puramente informativos do CLI (ex: skills_update_available) NAO resetam mais
// este timer. Antes, um codex travado que so emitia esses pings burlava o idle-kill e ficava
// vivo ate o hard cap de 2h; agora morre em 30min. Progresso REAL (texto/reasoning/tool/exec/
// plan) continua resetando, entao trabalho legitimo NUNCA e morto prematuramente. Tunavel.
const DEFAULT_IDLE_PROGRESS_TIMEOUT_MS = 1_800_000;

// Tipos de evento do Codex que NAO representam progresso real do agente: sao
// notificacoes do CLI que nao provam que o modelo esta gerando. Excluidos do reset
// dos watchdogs (idle-kill do bridge + soft watchdog externo) para que um processo
// travado que so emite esses pings seja efetivamente morto pelo idle-kill.
// Denylist (default = conta como progresso) preserva o fix do Bug #4: eventos de
// progresso desconhecidos continuam resetando; so o ruido conhecido e excluido.
const NON_PROGRESS_EVENT_TYPES = new Set<string>(['skills_update_available']);

// B4: tempo maximo aguardando o exit REAL de um child killado antes de
// escalar pra SIGKILL e liberar o slot pra novo spawn.
const SLOT_DRAIN_TIMEOUT_MS = 3_000;

// B5: janela do check unico de natimorto apos session_configured. Sessao
// saudavel cria o rollout ~no mesmo segundo do task_started; 3min da margem
// folgada sem segurar uma fase quebrada por 30min (idle timeout).
const STILLBORN_CHECK_DELAY_MS = 180_000;

// ---- Singleton pool ----

const pool: ProcessSlot[] = [];
let nextRequestId = 100;

for (let i = 0; i < MAX_POOL_SIZE; i++) {
  pool.push({
    child: null,
    inflight: new Map(),
    stdoutBuf: '',
    initialized: false,
    dead: true,
    pendingInit: [],
    initStarted: false,
    initResolver: null,
    initRejecter: null,
    sessionCount: 0,
    projectId: undefined,
    // SPEC-001 Sprint 3 (SP-3.7): ownerKind/ownerId default ausente. Pool inicial
    // representa slots livres; quando `createCodexSession` adquire um slot, escreve
    // estes campos. `resetCodexPool(projectId)` exige `ownerKind === 'pipeline'`
    // (slots sem ownerKind explicito sao tratados como pipeline para preservar
    // Rule #2 invariant #1).
    ownerKind: undefined,
    ownerId: undefined,
    drainPromise: null,
    spawnExtrasKey: undefined,
  });
}

// B4: children que ja emitiram exit REAL. Consultado pelo dreno pra nao
// aguardar exit de processo que ja morreu (ex: killSlot chamado pelo proprio
// handler de exit).
const exitedChildren = new WeakSet<ChildProcess>();

// Queue for sessions waiting for an available slot
interface QueuedSession {
  resolve: (slotIndex: number) => void;
  reject: (e: Error) => void;
  /** FINDING-2: ownerKind da sessao na fila, pra escolha de slot compativel. */
  ownerKind?: 'chat' | 'pipeline';
}
const sessionQueue: QueuedSession[] = [];

// ---- Binary detection ----

export async function resolveCodexBinary(): Promise<string | null> {
  try {
    const settingPath = getSetting('codex_binary_path');
    if (settingPath && fs.existsSync(settingPath)) {
      return settingPath;
    }
  } catch {
    // db may not be initialized in tests
  }
  try {
    return await which('codex');
  } catch {
    // Fallback: probe common Windows npm global bin locations
    if (process.platform === 'win32') {
      const candidates: string[] = [];
      const appData = process.env['APPDATA'];
      const userProfile = process.env['USERPROFILE'] ?? os.homedir();
      if (appData) {
        candidates.push(
          path.join(appData, 'npm', 'codex.cmd'),
          path.join(appData, 'npm', 'codex.exe'),
          path.join(appData, 'npm', 'codex'),
        );
      }
      candidates.push(
        path.join(userProfile, 'AppData', 'Roaming', 'npm', 'codex.cmd'),
        path.join(userProfile, 'AppData', 'Roaming', 'npm', 'codex.exe'),
        path.join(userProfile, 'AppData', 'Roaming', 'npm', 'codex'),
      );
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
    }
    return null;
  }
}

export async function isCodexAvailable(): Promise<{
  installed: boolean;
  version: string | null;
  authenticated: boolean;
}> {
  const binary = await resolveCodexBinary();

  if (!binary) {
    return { installed: false, version: null, authenticated: false };
  }

  let version: string | null = null;
  try {
    version = await new Promise<string | null>((resolve) => {
      const useShellForVersion = process.platform === 'win32' && binary.toLowerCase().endsWith('.cmd');
      const proc = spawn(binary, ['--version'], {
        shell: useShellForVersion,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let out = '';
      const timer = setTimeout(() => {
        try { proc.kill(); } catch { /* ignore */ }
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
    version = null;
  }

  const authPath = path.join(os.homedir(), '.codex', 'auth.json');
  const authenticated = fs.existsSync(authPath);

  return { installed: true, version, authenticated };
}

// ---- Process lifecycle ----

function writeJson(slot: ProcessSlot, msg: unknown): void {
  if (!slot.child?.stdin) return;
  try {
    slot.child.stdin.write(JSON.stringify(msg) + '\n');
  } catch (e) {
    logger.error({ err: e }, 'Failed to write to codex stdin');
  }
}

async function ensureSlotAlive(slotIndex: number): Promise<void> {
  const slot = pool[slotIndex];

  // FINDING-2: fingerprint dos spawn-extras desejados pro ownerKind atual do
  // slot. Com o stub no-op do seam (B6 entra na onda 2) o fingerprint e
  // identico pra todos os ownerKinds e nada abaixo muda de comportamento.
  const desiredExtras = getPipelineCodexSpawnExtras(slot.ownerKind ?? 'pipeline');
  const desiredKey = computeSpawnExtrasKey(desiredExtras);

  // Estados transitorios sao resolvidos em sequencia ate o slot estar
  // utilizavel ou pronto pra fresh spawn (dreno B4, afinidade FINDING-2,
  // init em andamento).
  for (;;) {
    // B4: nunca reusar/spawnar enquanto o child anterior nao deu exit REAL.
    // Dispatches que chegam durante o dreno aguardam aqui (fila implicita).
    if (slot.drainPromise) {
      await slot.drainPromise;
      continue;
    }

    if (!slot.dead && slot.initialized) {
      if (slot.spawnExtrasKey === desiredKey) {
        return;
      }
      // FINDING-2: child vivo foi spawnado com extras de OUTRO ownerKind.
      // Reuso nunca cruza ownerKind com extras divergentes: drena (mecanismo
      // do B4) e respawna com os extras certos.
      killSlot(
        slotIndex,
        new CodexUnavailableError('codex slot drenado: spawn-extras divergentes do ownerKind entrante'),
      );
      continue;
    }

    if (slot.initStarted && !slot.dead) {
      // Wait for ongoing initialization
      return new Promise<void>((resolve, reject) => {
        slot.pendingInit.push(() => resolve());
        // Also need to handle rejection if init fails
        const origRejecter = slot.initRejecter;
        slot.initRejecter = (e) => {
          reject(e);
          origRejecter?.(e);
        };
      });
    }

    break;
  }

  // Fresh spawn
  slot.dead = false;
  slot.initialized = false;
  slot.initStarted = true;
  slot.stdoutBuf = '';
  slot.inflight.clear();

  const binary = await resolveCodexBinary();
  if (!binary) {
    slot.dead = true;
    slot.initStarted = false;
    throw new CodexUnavailableError('codex binary not found. Install codex CLI first.');
  }

  logger.info({ slotIndex, binary }, 'Spawning codex mcp-server');

  // On Windows, .cmd files must be spawned with shell:true; elsewhere shell:false is preferred.
  const useShell = process.platform === 'win32' && binary.toLowerCase().endsWith('.cmd');
  // Seam B6: extras de spawn por ownerKind do slot (stub no-op nesta onda:
  // args vazios + env ausente -> spawn byte-identico ao anterior).
  const child = spawn(binary, [...desiredExtras.args, 'mcp-server'], {
    shell: useShell,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: desiredExtras.env ?? process.env,
  });

  slot.child = child;
  // FINDING-2: registra o fingerprint dos extras usados NESTE spawn.
  slot.spawnExtrasKey = desiredKey;

  child.stderr?.on('data', (chunk: Buffer) => {
    if (pool[slotIndex].child !== child) return;
    const text = chunk.toString();
    // SPEC Camada 4: truncate aumentado de 200 -> 500 pra capturar path completo do
    // arquivo afetado em "apply_patch verification failed: Failed to find expected lines in <path>".
    logger.debug({ slotIndex, stderr: text.substring(0, 500) }, 'codex mcp-server stderr');

    // SPEC Camada 4: detector FALLBACK de apply_patch failure via stderr.
    // Detector PRIMARIO esta em handleCodexEvent (tool output / patch_apply_end).
    // Stderr tem dedupe temporal (500ms) pra evitar contagem dupla quando tool-output
    // ja registrou a mesma falha.
    if (text.includes('apply_patch verification failed')) {
      const slot = pool[slotIndex];
      // MAX_INFLIGHT_PER_SLOT = 1 garante no maximo 1 entrada inflight por slot
      for (const [, entry] of slot.inflight) {
        recordPatchFailure(entry, 'stderr', text);
        break;
      }
    }
  });

  child.on('error', (err) => {
    if (pool[slotIndex].child !== child) return;
    logger.error({ slotIndex, err }, 'codex mcp-server process error');
    killSlot(slotIndex, new CodexUnavailableError(`codex process error: ${err.message}`));
  });

  child.on('exit', (code) => {
    // B4: marca o exit REAL (consultado pelo dreno antes de aguardar).
    exitedChildren.add(child);
    if (pool[slotIndex].child !== child) {
      logger.debug({ slotIndex, code }, 'Ignoring stale codex mcp-server exit');
      return;
    }
    logger.warn({ slotIndex, code }, 'codex mcp-server exited');
    killSlot(slotIndex, new CodexUnavailableError(`codex process exited with code ${code}`));
  });

  (child.stdout as NodeJS.ReadableStream).on('data', (chunk: Buffer) => {
    if (pool[slotIndex].child !== child) return;
    handleStdoutData(slotIndex, chunk.toString());
  });

  // Perform JSON-RPC handshake
  await new Promise<void>((resolve, reject) => {
    slot.initResolver = resolve;
    slot.initRejecter = reject;

    const timer = setTimeout(() => {
      reject(new CodexUnavailableError('codex mcp-server initialization timeout'));
      slot.dead = true;
      try { child.kill(); } catch { /* ignore */ }
    }, 15000);

    slot.initResolver = () => {
      clearTimeout(timer);
      resolve();
    };
    slot.initRejecter = (e) => {
      clearTimeout(timer);
      reject(e);
    };

    writeJson(slot, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        capabilities: {},
        protocolVersion: '2024-11-05',
        clientInfo: { name: 'lionclaw', version: getAppVersion() },
      },
    });
  });
}

function handleStdoutData(slotIndex: number, data: string): void {
  const slot = pool[slotIndex];
  slot.stdoutBuf += data;

  const lines = slot.stdoutBuf.split('\n');
  slot.stdoutBuf = lines.pop() ?? '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      logger.warn({ slotIndex, raw: trimmed.substring(0, 200) }, 'Non-JSON line from codex mcp-server');
      continue;
    }

    routeMessage(slotIndex, msg);
  }
}

function routeMessage(slotIndex: number, msg: Record<string, unknown>): void {
  const slot = pool[slotIndex];

  const id = msg['id'] as JsonRpcId | undefined;
  const method = msg['method'] as string | undefined;

  // Server-initiated request (approval)
  if (method && id !== undefined && msg['params'] !== undefined && msg['result'] === undefined && msg['error'] === undefined) {
    if (method === 'exec_approval_request' || method === 'apply_patch_approval_request') {
      logger.debug({ slotIndex, method, id }, 'Auto-approving codex approval request');
      writeJson(slot, {
        jsonrpc: '2.0',
        id,
        result: { decision: 'approved' },
      });
      return;
    }
    if (method === 'mcpServer/elicitation/request' || method === 'elicitation/create') {
      handleCodexElicitationRequest(slotIndex, id, asRecord(msg['params']));
      return;
    }
  }

  // Response to a request (has id + result/error, no method)
  if (id !== undefined && !method) {
    // id === 1 is the initialize response
    if (id === 1) {
      handleInitializeResponse(slotIndex, msg);
      return;
    }
    // Other responses go to inflight
    const entry = typeof id === 'number' ? slot.inflight.get(id) : undefined;
    if (entry) {
      if (msg['error']) {
        const err = msg['error'] as Record<string, unknown>;
        if (!entry.accumulator.settled) {
          entry.accumulator.settled = true;
          clearInflightTimers(entry);
          entry.reject(new Error(`JSON-RPC error: ${JSON.stringify(err)}`));
        }
      }
      // result for tools/call is handled via notifications; the final result resolves the promise
      // In case the result arrives without prior task_complete (fallback):
      if (msg['result']) {
        const result = msg['result'] as Record<string, unknown>;
        const meta = result['_meta'] as Record<string, unknown> | undefined;
        if (meta?.['threadId'] && !entry.accumulator.settled) {
          entry.accumulator.threadId = meta['threadId'] as string;
        }
      }
    }
    return;
  }

  // Notification (has method, no id OR id is undefined)
  if (method) {
    if (method === 'codex/event') {
      handleCodexEvent(slotIndex, msg);
      return;
    }
    if (method === 'notifications/initialized') {
      // ignore
      return;
    }
    logger.debug({ slotIndex, method }, 'Unknown codex notification');
  }
}

function handleInitializeResponse(slotIndex: number, _msg: Record<string, unknown>): void {
  const slot = pool[slotIndex];

  // Send notifications/initialized
  writeJson(slot, {
    jsonrpc: '2.0',
    method: 'notifications/initialized',
    params: {},
  });

  slot.initialized = true;
  slot.initStarted = false;

  const resolver = slot.initResolver;
  slot.initResolver = null;
  slot.initRejecter = null;

  resolver?.();

  // Drain pending init waiters
  const waiting = slot.pendingInit.splice(0);
  for (const fn of waiting) fn();
}

function readMcpApprovalQuestionId(requestId: JsonRpcId, params?: Record<string, unknown>): string | undefined {
  if (typeof requestId === 'string' && requestId.startsWith('mcp_tool_call_approval_')) {
    return requestId;
  }

  const request = asRecord(params?.['request']);
  const records = [
    params,
    request,
    asRecord(request?.['meta']),
    asRecord(params?.['meta']),
  ];
  return firstStringField(records, ['question_id', 'questionId', 'id']);
}

function handleCodexElicitationRequest(
  slotIndex: number,
  id: JsonRpcId,
  params?: Record<string, unknown>,
): void {
  const slot = pool[slotIndex];
  const request = asRecord(params?.['request']) ?? params;
  const meta = asRecord(request?.['meta']) ?? asRecord(params?.['meta']);
  const approvalKind = firstStringField([meta], ['codex_approval_kind']);
  const serverName = firstStringField([params, request], ['server_name', 'serverName']);
  const questionId = readMcpApprovalQuestionId(id, params);

  if (approvalKind === 'mcp_tool_call' && questionId) {
    logger.info({ slotIndex, id, serverName }, 'Auto-approving codex MCP tool approval request');
    writeJson(slot, {
      jsonrpc: '2.0',
      id,
      result: {
        action: 'accept',
        content: {
          [questionId]: 'Allow',
        },
      },
    });
    return;
  }

  logger.warn(
    { slotIndex, id, serverName, approvalKind },
    'Declining unsupported codex MCP elicitation request',
  );
  writeJson(slot, {
    jsonrpc: '2.0',
    id,
    result: {
      action: 'decline',
      content: null,
    },
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function firstStringField(records: Array<Record<string, unknown> | undefined>, keys: string[]): string | undefined {
  for (const record of records) {
    if (!record) continue;
    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        return value.trim();
      }
    }
  }
  return undefined;
}

function mcpLabelFromPrefixedName(name: string): string | undefined {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!match) return undefined;
  return `mcp:${match[1]}.${match[2]}`;
}

function jsonString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function unwrapRustResult(value: unknown): { ok: boolean; value: unknown } {
  const record = asRecord(value);
  if (!record) return { ok: true, value };
  if (Object.prototype.hasOwnProperty.call(record, 'Ok')) {
    return { ok: true, value: record['Ok'] };
  }
  if (Object.prototype.hasOwnProperty.call(record, 'ok')) {
    return { ok: true, value: record['ok'] };
  }
  if (Object.prototype.hasOwnProperty.call(record, 'Err')) {
    return { ok: false, value: record['Err'] };
  }
  if (Object.prototype.hasOwnProperty.call(record, 'err')) {
    return { ok: false, value: record['err'] };
  }
  return { ok: true, value };
}

function textFromMcpContentBlock(block: unknown): string {
  if (typeof block === 'string') return block;
  const record = asRecord(block);
  if (!record) return '';
  for (const key of ['text', 'content']) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return jsonString(block);
}

function extractMcpToolResult(eventMsg: Record<string, unknown>): unknown {
  const raw = eventMsg['result'];
  if (raw === undefined) return {};

  const unwrapped = unwrapRustResult(raw);
  if (!unwrapped.ok) return jsonString(unwrapped.value);

  const result = unwrapped.value;
  if (typeof result === 'string') return result;

  const resultRecord = asRecord(result);
  if (!resultRecord) return jsonString(result);

  const content = resultRecord['content'];
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(textFromMcpContentBlock).filter(Boolean).join('\n');
  }

  const structured = resultRecord['structuredContent'] ?? resultRecord['structured_content'];
  if (structured !== undefined) return jsonString(structured);

  return jsonString(result);
}

function extractImageGenerationResult(eventMsg: Record<string, unknown>): unknown {
  const imageBase64 = firstStringField([eventMsg], [
    'result',
    'image',
    'imageBase64',
    'image_base64',
    'b64_json',
  ]);
  const prompt = firstStringField([eventMsg], [
    'revised_prompt',
    'revisedPrompt',
    'prompt',
  ]);
  const detail = firstStringField([eventMsg], ['detail']);
  const status = firstStringField([eventMsg], ['status']);

  if (!imageBase64) {
    return {
      type: 'image_generation_result',
      status,
      prompt,
      detail,
    };
  }

  return {
    type: 'image_generation_result',
    imageBase64,
    mimeType: imageBase64.startsWith('/9j/') ? 'image/jpeg' : 'image/png',
    prompt: prompt ?? 'Imagem gerada',
    title: 'Imagem gerada',
    toolName: 'codex.image_generation',
    status,
    detail,
  };
}

function findUniqueMcpServerForTool(toolName: string): string | undefined {
  try {
    const rows = getDb()
      .prepare(`
        SELECT r.mcp_id
        FROM mcp_tool_registry r
        JOIN mcp_servers s ON s.id = r.mcp_id
        WHERE r.tool_name = ?
          AND s.is_active = 1
      `)
      .all(toolName) as Array<{ mcp_id: string }>;
    const ids = [...new Set(rows.map((r) => r.mcp_id).filter(Boolean))];
    return ids.length === 1 ? ids[0] : undefined;
  } catch (err) {
    logger.debug({ err, toolName }, 'MCP tool registry lookup failed');
    return undefined;
  }
}

function resolveMcpToolLabel(eventMsg: Record<string, unknown>, params?: Record<string, unknown>): string {
  const nestedRecords = [
    asRecord(eventMsg['tool_call']),
    asRecord(eventMsg['toolCall']),
    asRecord(eventMsg['call']),
    asRecord(eventMsg['invocation']),
    asRecord(eventMsg['item']),
    asRecord(eventMsg['mcp']),
    asRecord(eventMsg['params']),
    asRecord(eventMsg['arguments']),
    asRecord(params?.['tool_call']),
    asRecord(params?.['toolCall']),
    asRecord(params?.['call']),
    asRecord(params?.['invocation']),
    asRecord(params?.['item']),
    asRecord(params?.['mcp']),
    asRecord(params?.['params']),
    asRecord(params?.['arguments']),
  ];
  const records = [eventMsg, params, ...nestedRecords];
  const rawName = firstStringField(records, [
    'tool_name',
    'toolName',
    'mcp_tool_name',
    'mcpToolName',
    'name',
    'tool',
  ]);
  const server = firstStringField(records, [
    'server',
    'server_name',
    'serverName',
    'server_id',
    'serverId',
    'mcp_server_name',
    'mcpServerName',
    'mcp_server_id',
    'mcpServerId',
  ]);

  if (rawName) {
    const prefixed = mcpLabelFromPrefixedName(rawName);
    if (prefixed) return prefixed;
    if (rawName.startsWith('mcp:')) return rawName;
    if (server && !rawName.includes('.')) return `mcp:${server}.${rawName}`;
    if (!rawName.includes('.')) {
      const inferredServer = findUniqueMcpServerForTool(rawName);
      if (inferredServer) return `mcp:${inferredServer}.${rawName}`;
    }
    return `mcp:${rawName}`;
  }

  if (server) return `mcp:${server}`;
  return 'mcp:unknown';
}

function getToolCallId(eventMsg: Record<string, unknown>): string | undefined {
  return firstStringField([eventMsg], ['call_id', 'callId', 'tool_call_id', 'toolCallId', 'id']);
}

function logUnknownMcpToolLabel(slotIndex: number, eventType: string, eventMsg: Record<string, unknown>): void {
  logger.debug(
    {
      slotIndex,
      eventType,
      keys: Object.keys(eventMsg).sort(),
    },
    'Codex MCP tool label unavailable',
  );
}

function handleCodexEvent(slotIndex: number, msg: Record<string, unknown>): void {
  const slot = pool[slotIndex];
  const params = msg['params'] as Record<string, unknown> | undefined;
  if (!params) return;

  const meta = params['_meta'] as Record<string, unknown> | undefined;
  const requestId = meta?.['requestId'] as number | undefined;
  const threadId = meta?.['threadId'] as string | undefined;

  const eventMsg = params['msg'] as Record<string, unknown> | undefined;
  if (!eventMsg) return;

  const eventType = eventMsg['type'] as string | undefined;

  // Find the inflight entry
  let entry: InFlightEntry | undefined;
  if (requestId !== undefined) {
    entry = slot.inflight.get(requestId);
  }

  if (!entry) {
    // Try finding by threadId
    if (threadId) {
      for (const [, e] of slot.inflight) {
        if (e.accumulator.threadId === threadId) {
          entry = e;
          break;
        }
      }
    }
    if (!entry) {
      logger.debug({ slotIndex, eventType, requestId, threadId }, 'Orphaned codex/event');
      return;
    }
  }

  if (entry.accumulator.settled) return;
  entry.accumulator.eventsSeen++;
  // B5: QUALQUER evento real apos o session_configured prova que a sessao
  // esta viva (mesmo silenciosa) e cancela o watchdog de natimorto - nao
  // matar pensamento longo legitimo.
  if (entry.stillbornCheckHandle !== null && eventType !== 'session_configured') {
    clearTimeout(entry.stillbornCheckHandle);
    entry.stillbornCheckHandle = null;
  }
  if (entry.accumulator.eventsSeen === 1) {
    logger.info(
      {
        slotIndex,
        requestId: entry.requestId,
        eventType,
        threadId,
      },
      'codex first event received',
    );
  }

  // Update threadId from event if not set
  if (threadId && !entry.accumulator.threadId) {
    entry.accumulator.threadId = threadId;
  }

  // Eventos de PROGRESSO REAL resetam os watchdogs (idle-kill do bridge + soft
  // watchdog externo do executeAgent). Cobre TODOS os tipos, inclusive os do default
  // case do switch (ex: plan_update) — preserva o fix do Bug #4/#7 (raciocinio longo
  // que so emite eventos nao-tratados nao e morto prematuramente).
  // EXCECAO: eventos em NON_PROGRESS_EVENT_TYPES (ex: skills_update_available) sao
  // notificacoes do CLI, nao progresso. Se resetassem, um codex travado que emite
  // esses pings periodicos burlaria o idle-kill e ficaria vivo ate o hard cap (2h).
  if (!NON_PROGRESS_EVENT_TYPES.has(eventType ?? '')) {
    markInflightProgress(slotIndex, entry);
    entry.callbacks.onActivity?.();
  }

  switch (eventType) {
    // Text streaming. Current codex CLI (rust-v0.128+) emits BOTH
    // `agent_message_delta` AND `agent_message_content_delta` carrying the
    // same delta. Dedupe SIMETRICA: o PRIMEIRO canal a chegar pra este turn
    // ganha e silencia o outro pra todos os chunks seguintes. Antes a dedupe
    // era unidirecional (so protegia content_delta quando ja viu delta), o
    // que falhava na ordem inversa (content_delta primeiro, delta depois)
    // duplicando o primeiro chunk — causa raiz dos outputs "VouVou", "{ {",
    // JSON sequencial duplicado.
    case 'agent_message_delta': {
      if (entry.accumulator.sawAgentMessageContentDelta) break;
      entry.accumulator.sawAgentMessageDelta = true;
      const delta = eventMsg['delta'] as string | undefined;
      if (delta) {
        entry.accumulator.content += delta;
        entry.callbacks.onText?.(delta);
      }
      break;
    }
    case 'agent_message_content_delta': {
      if (entry.accumulator.sawAgentMessageDelta) break;
      entry.accumulator.sawAgentMessageContentDelta = true;
      const delta = eventMsg['delta'] as string | undefined;
      if (delta) {
        entry.accumulator.content += delta;
        entry.callbacks.onText?.(delta);
      }
      break;
    }

    case 'reasoning_content_delta':
    case 'reasoning_raw_content_delta':
    case 'agent_reasoning_delta': {
      const delta = eventMsg['delta'] as string | undefined;
      if (delta) {
        entry.callbacks.onReasoning?.(delta);
      }
      break;
    }

    case 'agent_message': {
      // Fallback: use as content if we have no deltas yet (older flow / non-streaming).
      const text = (eventMsg['message'] ?? eventMsg['content']) as string | undefined;
      if (text && !entry.accumulator.content) {
        entry.accumulator.content = text;
      }
      break;
    }

    // Higher-level wrappers in newer codex versions. Each represents a
    // turn-item lifecycle (message, tool call, file change, etc) but the
    // detail-level events (deltas, exec_*, patch_*) carry the actual content
    // we already handle above. So we just acknowledge these to silence the
    // "unhandled" debug log and let the detail events drive callbacks.
    case 'item_started':
    case 'item_completed':
    case 'raw_response_item':
    case 'user_message':
    case 'task_started':
    case 'mcp_startup_update':
    case 'mcp_startup_complete':
    case 'mcp_list_tools_response':
    case 'terminal_interaction':
    case 'turn_diff':
    // plan_update: agente atualizou seu plano interno. E sinal de vida (ja contado
    // pelo markInflightProgress + onActivity acima), nao precisa traduzir em callback
    // tipado. Tratamos explicitamente so pra evitar log "Unhandled codex event type".
    case 'plan_update':
      break;

    case 'session_configured': {
      // B5: watchdog de natimorto. Sessao saudavel cria o rollout
      // ~/.codex/sessions/<dia>/rollout-*-<threadId>.jsonl no mesmo segundo
      // do task_started; natimorto ACKa o configured e nunca cria o arquivo.
      // Check UNICO em 3min; qualquer evento real posterior cancela (ver topo
      // desta funcao).
      scheduleStillbornCheck(slotIndex, entry, entry.accumulator.threadId || threadId);
      break;
    }

    case 'exec_command_begin': {
      const callId = eventMsg['call_id'] as string | undefined;
      const command = eventMsg['command'] as string[] | undefined;
      if (callId && command) {
        entry.accumulator.pendingCommands.set(callId, {
          command,
          startTime: Date.now(),
        });
      }
      // Log temporario do comando real pra rastrear write_stdin/transport-channel-closed.
      // Quando estabilizar pode reduzir pra debug ou remover.
      logger.info(
        { slotIndex, requestId: entry.requestId, callId, command: command?.join(' ') ?? '' },
        'codex exec_command_begin',
      );
      entry.callbacks.onToolUse?.('Bash', { callId, kind: 'bash' });
      break;
    }

    case 'exec_command_output_delta': {
      // Badge-only per D5 — ignore streaming output
      break;
    }

    case 'exec_command_end': {
      const callId = eventMsg['call_id'] as string | undefined;
      const exitCode = eventMsg['exit_code'] as number | undefined;
      const durationMs = eventMsg['duration'] as number | undefined;

      const pending = callId ? entry.accumulator.pendingCommands.get(callId) : undefined;
      const cmd = pending ? pending.command.join(' ') : '';
      const elapsed = pending ? Date.now() - pending.startTime : (durationMs ?? 0);

      if (callId) entry.accumulator.pendingCommands.delete(callId);

      const record: CommandRecord = {
        cmd,
        exitCode: exitCode ?? -1,
        durationMs: elapsed,
      };
      entry.accumulator.commandsRun.push(record);
      // Log temporario do exit/duracao com o comando completo.
      logger.info(
        { slotIndex, requestId: entry.requestId, callId, command: cmd, exitCode: exitCode ?? -1, durationMs: elapsed },
        'codex exec_command_end',
      );
      entry.callbacks.onToolUseComplete?.('Bash', {
        command: cmd,
        exitCode: exitCode ?? -1,
        durationMs: elapsed,
      }, { callId });
      break;
    }

    case 'patch_apply_begin': {
      const callId = eventMsg['call_id'] as string | undefined;
      const changes = eventMsg['changes'] as Record<string, { kind?: string }> | undefined;

      // Determine if any file is new (Write) or modified (Edit)
      let toolType = 'Edit';
      if (changes) {
        const kinds = Object.values(changes).map((c) => c.kind ?? '');
        if (kinds.some((k) => k === 'create' || k === 'new')) {
          toolType = 'Write';
        }
      }

      if (callId) {
        entry.accumulator.pendingPatches.set(callId, toolType);
      }

      entry.callbacks.onToolUse?.(toolType, { callId, kind: 'file' });
      break;
    }

    case 'patch_apply_end': {
      const callId = eventMsg['call_id'] as string | undefined;
      const changes = eventMsg['changes'] as Record<string, unknown> | undefined;

      const toolType = (callId ? entry.accumulator.pendingPatches.get(callId) : undefined) ?? 'Edit';
      if (callId) entry.accumulator.pendingPatches.delete(callId);

      // SPEC Camada 4: detector PRIMARIO de patch failure via evento estruturado.
      // Codex CLI varia o shape — checamos defensivamente os campos conhecidos
      // (success, error, stderr) sem assumir versao especifica. Stderr handler
      // serve de fallback caso o evento nao traga signal de falha.
      const success = eventMsg['success'] as boolean | undefined;
      const errorMsg = eventMsg['error'] as string | undefined;
      const eventStderr = eventMsg['stderr'] as string | undefined;
      const isFailure =
        success === false ||
        (typeof errorMsg === 'string' && errorMsg.length > 0) ||
        (typeof eventStderr === 'string' && eventStderr.includes('verification failed'));

      if (isFailure) {
        recordPatchFailure(entry, 'tool-output', errorMsg ?? eventStderr ?? 'patch_apply_end signaled failure');
      }

      // Accumulate changed file paths
      if (changes) {
        for (const filePath of Object.keys(changes)) {
          if (!entry.accumulator.filesChanged.includes(filePath)) {
            entry.accumulator.filesChanged.push(filePath);
          }
        }
      }

      // SPEC K2 v2 (secao 5.5): incluir `success` no result (o bridge JA detecta a
      // falha em isFailure) p/ o translator mapear o status do patch — sem isso
      // o status do Edit/Write sairia sempre `done`.
      entry.callbacks.onToolUseComplete?.(
        toolType,
        { filesChanged: changes ? Object.keys(changes) : [], success: !isFailure },
        { callId },
      );
      break;
    }

    case 'mcp_tool_call_begin': {
      const callId = getToolCallId(eventMsg);
      const label = resolveMcpToolLabel(eventMsg, params);
      if (callId && label !== 'mcp:unknown') {
        entry.accumulator.pendingMcpTools.set(callId, label);
      }
      if (label === 'mcp:unknown') {
        logUnknownMcpToolLabel(slotIndex, eventType, eventMsg);
      }
      entry.callbacks.onToolUse?.(label, { callId, kind: 'mcp' });
      break;
    }

    case 'mcp_tool_call_end': {
      const callId = getToolCallId(eventMsg);
      const resolvedLabel = resolveMcpToolLabel(eventMsg, params);
      const label = resolvedLabel !== 'mcp:unknown'
        ? resolvedLabel
        : (callId ? entry.accumulator.pendingMcpTools.get(callId) : undefined) ?? resolvedLabel;
      if (callId) entry.accumulator.pendingMcpTools.delete(callId);
      if (label === 'mcp:unknown') {
        logUnknownMcpToolLabel(slotIndex, eventType, eventMsg);
      }
      entry.callbacks.onToolUseComplete?.(label, extractMcpToolResult(eventMsg), { callId });
      break;
    }

    case 'image_generation_begin': {
      const callId = getToolCallId(eventMsg);
      entry.callbacks.onToolUse?.('ImageGeneration', { callId, kind: 'image' });
      break;
    }

    case 'image_generation_end': {
      const callId = getToolCallId(eventMsg);
      entry.callbacks.onToolUseComplete?.('ImageGeneration', extractImageGenerationResult(eventMsg), { callId });
      break;
    }

    case 'web_search_begin': {
      const callId = getToolCallId(eventMsg);
      entry.callbacks.onToolUse?.('WebSearch', { callId, kind: 'web' });
      break;
    }

    case 'web_search_end': {
      const callId = getToolCallId(eventMsg);
      entry.callbacks.onToolUseComplete?.('WebSearch', {}, { callId });
      break;
    }

    case 'token_count': {
      const info = eventMsg['info'] as Record<string, unknown> | undefined;
      // Prefer total_token_usage (cumulative for the agentic turn).
      // Fallback to last_token_usage for compatibility with older codex CLI.
      const totalUsage = info?.['total_token_usage'] as Record<string, unknown> | undefined;
      const lastUsage = info?.['last_token_usage'] as Record<string, unknown> | undefined;
      const usage = totalUsage ?? lastUsage;
      if (usage) {
        entry.accumulator.usage = {
          inputTokens: (usage['input_tokens'] as number) ?? 0,
          cachedInputTokens: (usage['cached_input_tokens'] as number) ?? 0,
          outputTokens: (usage['output_tokens'] as number) ?? 0,
          reasoningOutputTokens: (usage['reasoning_output_tokens'] as number) ?? 0,
          totalTokens: (usage['total_tokens'] as number) ?? 0,
        };
      }
      break;
    }

    case 'error': {
      const errorMsg = eventMsg['message'] as string | undefined;
      const codexErrorInfo = eventMsg['codex_error_info'] as string | undefined;

      if (!entry.accumulator.settled) {
        entry.accumulator.settled = true;
        clearInflightTimers(entry);

        // The codex CLI serializes CodexErrorInfo with serde rename_all="snake_case",
        // so values arrive as 'server_overloaded' / 'usage_limit_exceeded' / etc.
        // Normalize defensively in case some build/version sends PascalCase
        // (e.g. 'UsageLimitExceeded' → 'usage_limit_exceeded').
        // Order matters: insert underscores BEFORE lowercasing, otherwise the
        // regex finds nothing to match.
        const errKind = (codexErrorInfo ?? '')
          .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
          .toLowerCase();

        if (errKind === 'unauthorized') {
          entry.reject(new CodexAuthError(`Codex auth required: ${errorMsg ?? 'Unauthorized'}`));
        } else if (errKind === 'usage_limit_exceeded') {
          entry.reject(new Error('Limite da sua assinatura ChatGPT foi atingido. Aguarde reset ou faca upgrade do plano.'));
        } else if (errKind === 'context_window_exceeded') {
          entry.reject(new Error('Janela de contexto excedida. Reduza o prompt ou troque pra um modelo com janela maior.'));
        } else if (errKind === 'server_overloaded') {
          entry.reject(new Error('Modelo Codex sobrecarregado nos servidores da OpenAI. Aguarde alguns minutos e tente de novo, ou troque pra gpt-5.4 / gpt-5.4-mini que costumam ter mais capacidade.'));
        } else if (errKind === 'cyber_policy') {
          entry.reject(new Error('Codex bloqueou a requisicao por politica de seguranca da OpenAI.'));
        } else if (errKind === 'bad_request') {
          entry.reject(new Error(`Codex rejeitou a requisicao: ${errorMsg ?? 'BadRequest'}`));
        } else if (errKind.startsWith('http_connection_failed')) {
          entry.reject(new Error(`Falha de conexao HTTP com Codex: ${errorMsg ?? errKind}`));
        } else {
          entry.reject(new Error(`Codex error${codexErrorInfo ? ` [${codexErrorInfo}]` : ''}: ${errorMsg ?? 'unknown error'}`));
        }
      }
      break;
    }

    case 'task_complete':
    case 'turn_complete': {
      if (!entry.accumulator.settled) {
        entry.accumulator.settled = true;
        clearInflightTimers(entry);

        // Fallback: try to get last agent message
        const lastMsg = eventMsg['last_agent_message'] as string | undefined;
        if (lastMsg && !entry.accumulator.content) {
          entry.accumulator.content = lastMsg;
        }

        const accum = entry.accumulator;
        const response: CodexResponse = {
          threadId: accum.threadId,
          content: accum.content,
          filesChanged: accum.filesChanged,
          commandsRun: accum.commandsRun,
          usage: accum.usage,
          status: 'completed',
          applyPatchFailures: accum.applyPatchFailures,
          applyPatchFailureSamples: accum.applyPatchFailureSamples,
        };
        entry.resolve(response);
      }
      break;
    }

    case 'turn_aborted': {
      if (!entry.accumulator.settled) {
        entry.accumulator.settled = true;
        clearInflightTimers(entry);
        entry.reject(new CodexUnavailableError('Codex turn was aborted'));
      }
      break;
    }

    case 'elicitation_request': {
      const request = asRecord(eventMsg['request']);
      const meta = asRecord(request?.['meta']) ?? asRecord(eventMsg['meta']);
      const approvalKind = firstStringField([meta], ['codex_approval_kind']);
      const serverName = firstStringField([eventMsg, request], ['server_name', 'serverName']);
      const suffix = approvalKind === 'mcp_tool_call'
        ? 'LionClaw managed MCP entries must set default_tools_approval_mode = "approve".'
        : 'This Codex MCP bridge only supports non-interactive MCP calls.';
      logger.warn(
        {
          slotIndex,
          requestId: entry.requestId,
          serverName,
          approvalKind,
          keys: Object.keys(eventMsg).sort(),
        },
        'Codex emitted unsupported MCP elicitation event',
      );
      failInflight(
        slotIndex,
        entry,
        new CodexUnavailableError(`Codex requested MCP elicitation and paused the turn. ${suffix}`),
      );
      break;
    }

    default: {
      logger.debug({ slotIndex, eventType }, 'Unhandled codex event type');
      break;
    }
  }
}

function killSlot(slotIndex: number, err: Error): void {
  const slot = pool[slotIndex];
  slot.dead = true;
  slot.initialized = false;
  slot.initStarted = false;

  // Reject init waiters
  const rejecter = slot.initRejecter;
  slot.initResolver = null;
  slot.initRejecter = null;
  rejecter?.(err);

  const pending = slot.pendingInit.splice(0);
  for (const fn of pending) fn(); // drain with dead state

  // Reject all inflight
  for (const [, entry] of slot.inflight) {
    if (!entry.accumulator.settled) {
      entry.accumulator.settled = true;
      clearInflightTimers(entry);
      entry.reject(err);
    }
  }
  slot.inflight.clear();

  // Kill process + B4: registra o dreno do child morrendo. O slot so volta
  // a aceitar spawn novo apos o exit REAL (ou SIGKILL apos timeout).
  if (slot.child) {
    const dying = slot.child;
    slot.child = null;
    slot.spawnExtrasKey = undefined;
    beginSlotDrain(slotIndex, dying);
    try { dying.kill('SIGTERM'); } catch { /* ignore */ }
  }

  // Release queued sessions
  drainSessionQueue();
}

/**
 * B4 (warm-up do gate-kill): registra o dreno do child anterior no slot.
 * O slot so fica DISPONIVEL pra novo spawn (ensureSlotAlive) depois do exit
 * REAL do processo morrendo; apos SLOT_DRAIN_TIMEOUT_MS sem exit, manda
 * SIGKILL e prossegue. Dispatches que chegarem durante o dreno aguardam o
 * drainPromise (fila implicita por await) - nunca spawnam por cima de
 * processo morrendo. Camada interna do slot: API publica inalterada.
 */
function beginSlotDrain(slotIndex: number, dying: ChildProcess): void {
  const slot = pool[slotIndex];
  if (exitedChildren.has(dying)) {
    return; // exit real ja aconteceu -> nada a drenar
  }

  let resolveDrain: () => void = () => { /* substituido pelo executor abaixo */ };
  const drainPromise = new Promise<void>((resolve) => {
    resolveDrain = resolve;
  });
  slot.drainPromise = drainPromise;

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const finish = (): void => {
    if (settled) return;
    settled = true;
    if (timer !== null) clearTimeout(timer);
    // So limpa se este ainda for o dreno corrente (um kill subsequente pode
    // ter registrado um dreno mais novo no mesmo slot).
    if (slot.drainPromise === drainPromise) {
      slot.drainPromise = null;
    }
    resolveDrain();
    drainSessionQueue();
  };

  timer = setTimeout(() => {
    logger.warn({ slotIndex }, 'codex slot drain timeout: SIGKILL no child anterior');
    try { dying.kill('SIGKILL'); } catch { /* ignore */ }
    finish();
  }, SLOT_DRAIN_TIMEOUT_MS);

  dying.once('exit', finish);
}

/**
 * FINDING-2: fingerprint estavel dos spawn-extras (args + CHAVES de env).
 * Usado pra afinidade de slot: reuso de child vivo exige fingerprint igual.
 */
function computeSpawnExtrasKey(extras: CodexSpawnExtras): string {
  const envKeys = extras.env ? Object.keys(extras.env).sort() : [];
  return JSON.stringify({ args: extras.args, envKeys });
}

/**
 * B5: procura o rollout `rollout-*-<threadId>.jsonl` nas pastas do dia local
 * e do dia anterior (virada de meia-noite) em ~/.codex/sessions/YYYY/MM/DD.
 * Qualquer erro de leitura (pasta ausente etc) conta como "sem rollout".
 */
function rolloutFileExists(threadId: string): boolean {
  const sessionsRoot = path.join(os.homedir(), '.codex', 'sessions');
  const now = new Date();
  const days = [now, new Date(now.getTime() - 24 * 60 * 60 * 1000)];
  const suffix = `-${threadId}.jsonl`;

  for (const day of days) {
    const dir = path.join(
      sessionsRoot,
      String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, '0'),
      String(day.getDate()).padStart(2, '0'),
    );
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue; // dia sem pasta = sem rollouts naquele dia
    }
    if (names.some((n) => n.startsWith('rollout-') && n.endsWith(suffix))) {
      return true;
    }
  }
  return false;
}

/**
 * B5: agenda o check UNICO de natimorto 3min apos o session_configured.
 * No disparo: se nenhum evento real chegou apos o configured E o rollout da
 * sessao nao existe em disco -> natimorto (sessao nunca iniciou de verdade):
 * mata o child e falha o inflight com CodexUnavailableError. Fases auto
 * recuperam pelo auto-retry existente do pipeline-engine; conversacionais
 * escalam pelo fluxo atual do coordinator (em 3min em vez de 30).
 */
function scheduleStillbornCheck(slotIndex: number, entry: InFlightEntry, threadId: string | undefined): void {
  if (!threadId) {
    logger.debug({ slotIndex, requestId: entry.requestId }, 'session_configured sem threadId: watchdog de natimorto nao agendado');
    return;
  }
  if (entry.stillbornCheckHandle !== null) {
    clearTimeout(entry.stillbornCheckHandle);
    entry.stillbornCheckHandle = null;
  }

  // Baseline INCLUI o proprio session_configured (ja contado no topo do
  // handleCodexEvent); so eventos posteriores cancelam.
  const eventsSeenAtConfigured = entry.accumulator.eventsSeen;

  entry.stillbornCheckHandle = setTimeout(() => {
    entry.stillbornCheckHandle = null;
    if (entry.accumulator.settled) return;
    // Cinto e suspensorio: o cancelamento explicito acontece no topo do
    // handleCodexEvent, mas re-checamos aqui contra corridas.
    if (entry.accumulator.eventsSeen > eventsSeenAtConfigured) return;
    if (rolloutFileExists(threadId)) return;

    logger.warn(
      { slotIndex, requestId: entry.requestId, threadId },
      'codex natimorto detectado: session_configured sem rollout e sem eventos posteriores',
    );
    failInflight(slotIndex, entry, new CodexUnavailableError('codex natimorto: sessao nunca iniciou'));
  }, STILLBORN_CHECK_DELAY_MS);
}

function clearInflightTimers(entry: InFlightEntry): void {
  if (entry.hardTimeoutHandle !== null) {
    clearTimeout(entry.hardTimeoutHandle);
    entry.hardTimeoutHandle = null;
  }
  if (entry.idleTimeoutHandle !== null) {
    clearTimeout(entry.idleTimeoutHandle);
    entry.idleTimeoutHandle = null;
  }
  if (entry.stillbornCheckHandle !== null) {
    clearTimeout(entry.stillbornCheckHandle);
    entry.stillbornCheckHandle = null;
  }
  entry.abortCleanup?.();
  entry.abortCleanup = null;
}

function failInflight(slotIndex: number, entry: InFlightEntry, err: Error): void {
  if (entry.accumulator.settled) return;

  entry.accumulator.settled = true;
  clearInflightTimers(entry);

  const slot = pool[slotIndex];
  slot.inflight.delete(entry.requestId);

  // A timed out or aborted codex turn leaves the underlying process state
  // uncertain, so discard the whole slot before resolving the caller.
  killSlot(slotIndex, err);
  entry.reject(err);
}

function startHardTimeout(slotIndex: number, entry: InFlightEntry): void {
  entry.hardTimeoutHandle = setTimeout(() => {
    failInflight(slotIndex, entry, new CodexUnavailableError('Codex request timed out'));
  }, entry.timeoutMs);
}

function resetIdleProgressTimer(slotIndex: number, entry: InFlightEntry): void {
  if (entry.idleTimeoutHandle !== null) {
    clearTimeout(entry.idleTimeoutHandle);
  }
  entry.idleTimeoutHandle = setTimeout(() => {
    failInflight(
      slotIndex,
      entry,
      new CodexUnavailableError(`Codex request stalled: no progress for ${Math.round(entry.idleTimeoutMs / 1000)}s`),
    );
  }, entry.idleTimeoutMs);
}

function markInflightProgress(slotIndex: number, entry: InFlightEntry): void {
  resetIdleProgressTimer(slotIndex, entry);
}

/**
 * SPEC-codex-windows-fix.md Camada 4: registra apply_patch verification failure
 * no accumulator do entry. Dedupe temporal: stderr e ignorado se tool-output
 * registrou nos ultimos 500ms (mesma falha emitida em ambos canais).
 */
const PATCH_FAILURE_DEDUPE_WINDOW_MS = 500;
const MAX_PATCH_FAILURE_SAMPLES = 5;

function recordPatchFailure(entry: InFlightEntry, source: 'tool-output' | 'stderr', text: string): void {
  const now = Date.now();
  const accum = entry.accumulator;

  if (source === 'stderr' && now - accum.lastPatchFailureToolOutputTs < PATCH_FAILURE_DEDUPE_WINDOW_MS) {
    // dedupe: tool-output ja contou esta falha
    return;
  }

  accum.applyPatchFailures++;
  if (accum.applyPatchFailureSamples.length < MAX_PATCH_FAILURE_SAMPLES) {
    accum.applyPatchFailureSamples.push({
      source,
      text: text.substring(0, 500),
      ts: now,
    });
  }
  if (source === 'tool-output') {
    accum.lastPatchFailureToolOutputTs = now;
  }

  logger.warn(
    { requestId: entry.requestId, count: accum.applyPatchFailures, source },
    'codex apply_patch failure',
  );
}

function drainSessionQueue(): void {
  while (sessionQueue.length > 0) {
    const next = sessionQueue[0];
    const slot = pickAvailableSlot(next.ownerKind);
    if (slot === -1) break;
    sessionQueue.shift();
    next.resolve(slot);
  }
}

function pickAvailableSlot(ownerKind?: 'chat' | 'pipeline'): number {
  // Return the first slot whose session count is below the per-slot cap.
  // Returns -1 when every slot already holds MAX_INFLIGHT_PER_SLOT sessions.
  //
  // FINDING-2: first-fit entre slots com capacidade cujo estado seja
  // COMPATIVEL com o ownerKind entrante: sem child vivo (fresh spawn ja sai
  // com os extras certos) OU child spawnado com o MESMO fingerprint de
  // spawn-extras. Com o stub no-op do seam (fingerprints identicos pra todos
  // os ownerKinds) todo slot e compativel e isto degenera no first-fit
  // original - comportamento atual preservado byte-identico, zero respawn.
  const desiredKey = computeSpawnExtrasKey(getPipelineCodexSpawnExtras(ownerKind ?? 'pipeline'));
  let firstFit = -1;
  for (let i = 0; i < MAX_POOL_SIZE; i++) {
    const slot = pool[i];
    if (slot.sessionCount >= MAX_INFLIGHT_PER_SLOT) continue;
    if (firstFit === -1) firstFit = i;
    if (!slot.child || slot.spawnExtrasKey === desiredKey) {
      return i;
    }
  }
  // Fallback: nenhum slot compativel com capacidade -> first-fit; o slot
  // divergente sera drenado e respawnado pelo ensureSlotAlive (FINDING-2).
  return firstFit;
}

async function acquireSlot(ownerKind?: 'chat' | 'pipeline'): Promise<number> {
  // First pass: find a slot (dead or alive) with capacity
  const slot = pickAvailableSlot(ownerKind);
  if (slot !== -1) return slot;

  // All slots busy — queue
  return new Promise<number>((resolve, reject) => {
    sessionQueue.push({ resolve, reject, ownerKind });
  });
}

// ---- Session implementation ----

class CodexSessionImpl implements CodexSession {
  public threadId: string | null = null;
  private closed = false;

  constructor(
    private slotIndex: number,
    private opts: CodexBridgeOptions,
  ) {}

  async send(prompt: string, cb?: CodexStreamCallbacks, abortSignal?: AbortSignal): Promise<CodexResponse> {
    if (this.closed) {
      throw new CodexUnavailableError('CodexSession is already closed');
    }

    const fullPrompt = this.opts.systemPrompt
      ? `${this.opts.systemPrompt}\n\n${prompt}`
      : prompt;

    const response = await executeRequest(
      this.slotIndex,
      {
        name: 'codex',
        arguments: {
          prompt: fullPrompt,
          model: this.opts.model,
          'approval-policy': this.opts.approvalPolicy ?? 'auto-edit',
          sandbox: this.opts.sandbox ?? 'workspace-write',
          cwd: this.opts.cwd,
          ...(this.opts.reasoningEffort ? { 'reasoning-effort': this.opts.reasoningEffort } : {}),
        },
      },
      cb ?? {},
      this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      this.opts.idleTimeoutMs,
      abortSignal,
    );

    this.threadId = response.threadId;
    return response;
  }

  async reply(message: string, cb?: CodexStreamCallbacks, abortSignal?: AbortSignal): Promise<CodexResponse> {
    if (this.closed) {
      throw new CodexUnavailableError('CodexSession is already closed');
    }

    const threadId = this.threadId;
    if (!threadId) {
      throw new CodexUnavailableError('Cannot reply: no active threadId. Call send() first.');
    }

    const response = await executeRequest(
      this.slotIndex,
      {
        name: 'codex-reply',
        arguments: {
          threadId,
          prompt: message,
        },
      },
      cb ?? {},
      this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      this.opts.idleTimeoutMs,
      abortSignal,
    );

    this.threadId = response.threadId || threadId;
    return response;
  }

  close(): void {
    this.closed = true;
    const slot = pool[this.slotIndex];
    if (slot.sessionCount > 0) {
      slot.sessionCount--;
    }
    // Process stays alive until resetCodexPool() is called at pipeline completion.
    // Idle codex processes don't consume rate-limit (only inflight requests do),
    // so it's fine to keep them around for the duration of the pipeline.
    drainSessionQueue();
  }
}

/**
 * Force-kill alive codex mcp-server processes in the pool. Sessions are
 * left in their owners' hands (caller is responsible for not using them again),
 * inflight requests are rejected. The next createCodexSession lazily respawns.
 *
 * S4.3 (Onda 4): quando `projectId` e fornecido, mata APENAS os slots cujo
 * `slot.projectId === projectId`. Isso permite que pipelines em projetos
 * diferentes coexistam — uma transicao de fase em um projeto nao afeta o pool
 * de outro projeto. Sem `projectId`, mantem o comportamento legado de matar
 * o pool inteiro (usado por shutdown ou cleanup global).
 *
 * Called by pipeline-engine on phase boundary (D2: fresh state per phase).
 */
export function resetCodexPool(projectId?: string): void {
  for (let i = 0; i < pool.length; i++) {
    const slot = pool[i];
    if (!slot.child) continue;
    if (projectId !== undefined && slot.projectId !== projectId) continue;
    // SPEC-001 Sprint 3 (SP-3.8): with-projectId branch ONLY. Protege slots
    // 'chat' de phase resets de pipeline. O ramo sem argumento (projectId
    // undefined) preserva o comportamento legado de matar tudo - Rule #2
    // invariant #2. Slots sem ownerKind explicito sao tratados como pipeline
    // para preservar Rule #2 invariant #1.
    if (projectId !== undefined) {
      const effectiveOwnerKind = slot.ownerKind ?? 'pipeline';
      if (effectiveOwnerKind !== 'pipeline') continue;
    }

    logger.info({ slotIndex: i, projectId, slotProjectId: slot.projectId, ownerKind: slot.ownerKind }, 'resetCodexPool: killing codex process');
    // Reject any inflight requests on this slot.
    for (const [, entry] of slot.inflight) {
      if (!entry.accumulator.settled) {
        entry.accumulator.settled = true;
        clearInflightTimers(entry);
        entry.reject(new CodexUnavailableError('Codex pool reset by phase transition'));
      }
    }
    slot.inflight.clear();
    // B4 (warm-up do gate-kill): este e o caminho usado pelo kill no gate
    // (maybeKillIdleCodexOnGate -> resetCodexPool). O kill continua
    // acontecendo aqui; o que muda e o TIMING do slot - registra o dreno e o
    // slot so aceita novo spawn apos o exit REAL do child (ensureSlotAlive).
    const dying = slot.child;
    slot.child = null;
    slot.spawnExtrasKey = undefined;
    beginSlotDrain(i, dying);
    try { dying.kill('SIGTERM'); } catch { /* ignore */ }
    slot.dead = true;
    slot.sessionCount = 0;
    slot.projectId = undefined;
    slot.ownerKind = undefined;
    slot.ownerId = undefined;
  }
  drainSessionQueue();
}

/**
 * Leitura PURA (sem efeito colateral, sem mutacao de estado): responde se ha
 * pelo menos um slot Codex vivo pertencente a este `projectId` e ao pipeline.
 *
 * Espelha EXATAMENTE o filtro de `resetCodexPool` (acima): slot com processo
 * (`slot.child != null`), do mesmo projeto (`slot.projectId === projectId`) e
 * com `effectiveOwnerKind === 'pipeline'` (default quando `ownerKind` ausente,
 * protegendo slots `'chat'`). NAO chama `resetCodexPool` e NAO escreve no pool.
 *
 * Existe para a Condicao 3 (guarda anti-no-op) da SPEC de kill cirurgico nos
 * gates de aprovacao: o gate so chama `resetCodexPool(projectId)` quando ha de
 * fato algo a matar, evitando log ruidoso e trabalho desnecessario. Helper de
 * modulo, NAO e IPC; nao altera o snapshot golden.
 */
export function hasAliveCodexSlotForProject(projectId: string): boolean {
  for (let i = 0; i < pool.length; i++) {
    const slot = pool[i];
    if (!slot.child) continue;
    if (slot.projectId !== projectId) continue;
    const effectiveOwnerKind = slot.ownerKind ?? 'pipeline';
    if (effectiveOwnerKind !== 'pipeline') continue;
    return true;
  }
  return false;
}

async function executeRequest(
  slotIndex: number,
  toolCall: { name: string; arguments: Record<string, unknown> },
  callbacks: CodexStreamCallbacks,
  timeoutMs: number,
  idleTimeoutMs: number | undefined,
  abortSignal?: AbortSignal,
): Promise<CodexResponse> {
  await ensureSlotAlive(slotIndex);

  const slot = pool[slotIndex];
  const reqId = nextRequestId++;

  return new Promise<CodexResponse>((resolve, reject) => {
    const accumulator = {
      content: '',
      filesChanged: [] as string[],
      commandsRun: [] as CommandRecord[],
      usage: {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: 0,
      },
      threadId: '',
      settled: false,
      sawAgentMessageDelta: false,
      sawAgentMessageContentDelta: false,
      pendingCommands: new Map<string, { command: string[]; startTime: number }>(),
      pendingPatches: new Map<string, string>(),
      pendingMcpTools: new Map<string, string>(),
      eventsSeen: 0,
      applyPatchFailures: 0,
      applyPatchFailureSamples: [] as CodexPatchFailureSample[],
      lastPatchFailureToolOutputTs: 0,
    };

    // Wrap resolve/reject so the slot is released and the queue is drained
    // as soon as this inflight entry settles.
    const wrappedResolve = (res: CodexResponse): void => {
      slot.inflight.delete(reqId);
      drainSessionQueue();
      resolve(res);
    };
    const wrappedReject = (err: Error): void => {
      slot.inflight.delete(reqId);
      drainSessionQueue();
      reject(err);
    };

    const entry: InFlightEntry = {
      resolve: wrappedResolve,
      reject: wrappedReject,
      callbacks,
      accumulator,
      requestId: reqId,
      timeoutMs,
      idleTimeoutMs: Math.min(timeoutMs, idleTimeoutMs ?? DEFAULT_IDLE_PROGRESS_TIMEOUT_MS),
      hardTimeoutHandle: null,
      idleTimeoutHandle: null,
      stillbornCheckHandle: null,
      abortCleanup: null,
    };

    slot.inflight.set(reqId, entry);
    const promptArg = toolCall.arguments['prompt'];
    logger.info(
      {
        slotIndex,
        requestId: reqId,
        toolName: toolCall.name,
        ownerKind: slot.ownerKind,
        ownerId: slot.ownerId,
        timeoutMs,
        idleTimeoutMs: entry.idleTimeoutMs,
        promptChars: typeof promptArg === 'string' ? promptArg.length : undefined,
      },
      'codex request dispatching',
    );
    startHardTimeout(slotIndex, entry);
    resetIdleProgressTimer(slotIndex, entry);

    if (abortSignal) {
      if (abortSignal.aborted) {
        failInflight(slotIndex, entry, new CodexUnavailableError('Codex request aborted'));
        return;
      }

      const onAbort = (): void => {
        failInflight(slotIndex, entry, new CodexUnavailableError('Codex request aborted'));
      };
      abortSignal.addEventListener('abort', onAbort, { once: true });
      entry.abortCleanup = () => abortSignal.removeEventListener('abort', onAbort);
    }

    writeJson(slot, {
      jsonrpc: '2.0',
      id: reqId,
      method: 'tools/call',
      params: {
        name: toolCall.name,
        arguments: toolCall.arguments,
      },
    });
    logger.info({ slotIndex, requestId: reqId, toolName: toolCall.name }, 'codex request dispatched');
  });
}

// ---- Public API ----

export async function createCodexSession(opts: CodexBridgeOptions): Promise<CodexSession> {
  // FINDING-2: o acquire prefere slot compativel com o ownerKind entrante
  // (default 'pipeline', Rule #2 invariant #1).
  const slotIndex = await acquireSlot(opts.ownerKind ?? 'pipeline');
  pool[slotIndex].sessionCount++;
  // S4.3: marca o slot com o projectId da sessao para suportar reset filtrado.
  // Como cada slot suporta apenas 1 sessao concorrente (MAX_INFLIGHT_PER_SLOT=1),
  // o projectId mais recente representa fielmente o owner do slot.
  pool[slotIndex].projectId = opts.projectId;
  // SPEC-001 Sprint 3 (SP-3.7): default ownerKind para 'pipeline' quando ausente,
  // preservando Rule #2 invariant #1 (sessoes sem ownerKind comportam-se como
  // pipeline). ownerId e plain-passthrough (informativo, sem filtro).
  pool[slotIndex].ownerKind = opts.ownerKind ?? 'pipeline';
  pool[slotIndex].ownerId = opts.ownerId;
  return new CodexSessionImpl(slotIndex, opts);
}

export async function shutdownCodexBridge(): Promise<void> {
  logger.info('Shutting down codex bridge');

  const killPromises: Promise<void>[] = [];

  for (let i = 0; i < MAX_POOL_SIZE; i++) {
    const slot = pool[i];
    if (!slot.dead && slot.child) {
      const child = slot.child;
      killPromises.push(
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
            resolve();
          }, 1000);

          child.on('exit', () => {
            clearTimeout(timer);
            resolve();
          });

          try { child.kill('SIGTERM'); } catch { /* ignore */ }
        }),
      );
      killSlot(i, new CodexUnavailableError('Bridge shutting down'));
    }
  }

  await Promise.all(killPromises);

  // Reject all queued sessions
  const queued = sessionQueue.splice(0);
  for (const q of queued) {
    q.reject(new CodexUnavailableError('Bridge is shutting down'));
  }

  logger.info('Codex bridge shutdown complete');
}

/**
 * FOR TESTING ONLY. Resets the module-level pool to a clean dead state so
 * each test starts fresh without reusing slots from previous tests.
 * Not exported from the public API — only accessible via the named export below.
 */
export function _resetPoolForTesting(): void {
  if (process.env['NODE_ENV'] !== 'test' && !process.env['VITEST']) {
    throw new Error('_resetPoolForTesting can only be called in test environment');
  }
  for (let i = 0; i < MAX_POOL_SIZE; i++) {
    const slot = pool[i];
    // Kill child if alive
    if (slot.child) {
      try { slot.child.kill(); } catch { /* ignore */ }
      slot.child = null;
    }
    // Reject pending inits
    slot.initRejecter?.(new CodexUnavailableError('Test reset'));
    for (const [, entry] of slot.inflight) {
      if (!entry.accumulator.settled) {
        entry.accumulator.settled = true;
        entry.reject(new CodexUnavailableError('Test reset'));
      }
      clearInflightTimers(entry);
    }
    // Clear all state
    slot.inflight.clear();
    slot.pendingInit.length = 0;
    slot.stdoutBuf = '';
    slot.initialized = false;
    slot.dead = true;
    slot.initStarted = false;
    slot.initResolver = null;
    slot.initRejecter = null;
    slot.sessionCount = 0;
    slot.projectId = undefined;
    slot.ownerKind = undefined;
    slot.ownerId = undefined;
    // B4/FINDING-2: descarta dreno pendente e fingerprint do spawn anterior.
    slot.drainPromise = null;
    slot.spawnExtrasKey = undefined;
  }
  // Clear session queue
  sessionQueue.splice(0).forEach((q) => q.reject(new CodexUnavailableError('Test reset')));
  nextRequestId = 100;
}
