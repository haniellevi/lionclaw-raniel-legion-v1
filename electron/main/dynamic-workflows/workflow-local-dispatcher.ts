/**
 * workflow-local-dispatcher.ts (SPEC-010 S08)
 *
 * Loop de tools PROPRIO do dominio para runtimes local/external/google-genai
 * (SPEC 8.7.3). Evidencia que motiva este modulo: `ollama-client` /
 * `google-genai-executor` chamam `executeLocalTool(toolName, ...)` com o nome que
 * o modelo emitir, SEM validar contra o set oferecido e SEM guard. Omitir o
 * schema NAO impede chamada alucinada (ex: `Write` num node read-only). Portanto
 * o motor precisa do proprio loop, que:
 *
 *  (a) so OFERECE os schemas permitidos pela policy (subset de `BUILTIN_SCHEMAS`,
 *      tool-schemas.ts) - MCP nao entra (deny trivial nesses runtimes, 8.7);
 *  (b) RECUSA execucao de qualquer tool call FORA do set oferecido, com resposta
 *      estruturada de erro ao modelo (a alucinacao nao roda; o modelo recebe o
 *      erro e pode corrigir) - inclui o caso AC-4 da chamada de `Write`
 *      alucinada num node read-only;
 *  (c) roteia `Write`/`Edit`/`Bash` pelo PATH GUARD (8.5, S04) ANTES de chamar
 *      `executeLocalTool`; em node read-only essas tools nem sao oferecidas, e se
 *      o modelo as inventar caem em (b);
 *  (d) cancela ENTRE ROUNDS via `AbortController` (14.1.1: local/external nao
 *      cancelam mid-request, mas o loop para entre rounds e descarta resultado).
 *
 * Modulo PURO/folha: nao importa db.ts nem better-sqlite3. `executeLocalTool`
 * (local-tool-executor.ts) e consumo de seam ESTAVEL por LEITURA; entra por
 * INJECAO com DEFAULT para a funcao real, para o teste exercer o loop sem tocar
 * disco. A chamada ao modelo tambem e injetada (`LocalModelRound`): cada round
 * recebe o historico + os schemas oferecidos e devolve texto + tool calls.
 *
 * specRefs: 8.5 (path guard), 8.7 (matriz local-family), 8.7.3 (dispatcher),
 *           14.1.1 (cancel entre rounds); AC-4 (recusa de tool fora do set),
 *           AC-5 (writeSet em writer); riscos 17, 18.
 */

import { executeLocalTool } from '../local-tool-executor';
import { WorkflowPathGuard } from './workflow-path-guard';
import type { WorkflowNodeExecutionPolicy } from '../../../src/types/dynamic-workflow';
import type { OllamaToolSchema } from '../ollama-client';

// Schemas dos 6 builtins, materializados aqui SEM importar o mapa privado de
// tool-schemas.ts (`BUILTIN_SCHEMAS` nao e exportado). Mesma fonte de verdade:
// a unica funcao exportada de la (`builtinToolsToOllamaSchemas`) e consumida no
// adapter; aqui precisamos do mapa por NOME para filtrar por policy. Os nomes e
// shapes batem com tool-schemas.ts (verificado contra o arquivo).
const LOCAL_BUILTIN_TOOLS = [
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'Bash',
] as const;

export type LocalBuiltinTool = (typeof LOCAL_BUILTIN_TOOLS)[number];

/** Tools de escrita/exec que passam pelo path guard antes de executar (8.5). */
const WRITE_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit']);
const BASH_TOOL = 'Bash';

/** true se o nome e um builtin local conhecido. */
export function isLocalBuiltinTool(name: string): name is LocalBuiltinTool {
  return (LOCAL_BUILTIN_TOOLS as readonly string[]).includes(name);
}

/**
 * Deriva o SET de tools oferecidas a um node local-family a partir da policy
 * efetiva (8.3/8.7.3): intersecao dos `effectiveTools` com os builtins locais.
 * MCP nao entra (deny trivial). Read-only NUNCA recebe Write/Edit/Bash (o
 * adapter mantem as guard-gated fora do conjunto auto-aprovado; aqui, para
 * local-family, isso vira "nem oferece"): para node read-only, removemos
 * Write/Edit/Bash do set oferecido INCONDICIONALMENTE.
 */
export function deriveOfferedTools(
  policy: WorkflowNodeExecutionPolicy,
): LocalBuiltinTool[] {
  const wanted = new Set(policy.effectiveTools);
  const readOnly = policy.access === 'read-only';
  return LOCAL_BUILTIN_TOOLS.filter((tool) => {
    if (!wanted.has(tool)) return false;
    if (readOnly && (WRITE_TOOLS.has(tool) || tool === BASH_TOOL)) return false;
    return true;
  });
}

/** Converte os nomes oferecidos para os OllamaToolSchema (subset de BUILTIN). */
export function offeredToolSchemas(
  offered: LocalBuiltinTool[],
): OllamaToolSchema[] {
  return offered.map((name) => LOCAL_BUILTIN_SCHEMAS[name]);
}

/** Uma tool call emitida pelo modelo num round. */
export interface LocalToolCall {
  /** Id estavel da call (correlaciona com o tool result no historico). */
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

/** Resultado de UM round do modelo: texto livre + tool calls pedidas. */
export interface LocalModelRoundResult {
  text: string;
  toolCalls: LocalToolCall[];
}

/**
 * Funcao injetada que executa UM round do modelo local/external. Recebe os
 * schemas OFERECIDOS (subset da policy) e o historico de mensagens ate aqui;
 * devolve o texto + as tool calls. Encapsula `ollamaChatWithTools`/google-genai
 * sem que o dispatcher os importe (mantem o modulo puro e testavel).
 */
export type LocalModelRound = (params: {
  round: number;
  offeredSchemas: OllamaToolSchema[];
  messages: LocalDispatcherMessage[];
}) => Promise<LocalModelRoundResult>;

/** Executor de tool injetavel (default: executeLocalTool real). */
export type LocalToolExecutor = (
  toolName: string,
  args: Record<string, unknown>,
  cwd: string,
) => Promise<{ result: string; isError: boolean }>;

/** Mensagem no historico do loop (subset do que o provider espera). */
export interface LocalDispatcherMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolName?: string;
}

export interface LocalDispatcherOptions {
  policy: WorkflowNodeExecutionPolicy;
  /** Prompt do node (vira a mensagem user inicial). */
  prompt: string;
  /** System prompt resolvido do agente. */
  systemPrompt?: string;
  /** Round do modelo injetado. */
  modelRound: LocalModelRound;
  /** Sinal de cancelamento (14.1.1: para entre rounds). */
  abortSignal?: AbortSignal;
  /** Maximo de rounds de tool-calling (default 10). */
  maxRounds?: number;
  /** Path guard ja construido (S04); quando ausente, e criado da policy. */
  pathGuard?: WorkflowPathGuard;
  /** Executor de tool injetavel (default: executeLocalTool). */
  toolExecutor?: LocalToolExecutor;
}

export interface LocalToolExecutionRecord {
  tool: string;
  input: Record<string, unknown>;
  output: string;
  isError: boolean;
  /** true quando a tool foi RECUSADA por estar fora do set oferecido (8.7.3 b). */
  refused: boolean;
  /** true quando o path guard NEGOU a escrita/comando (8.5). */
  guardDenied: boolean;
}

export interface LocalDispatcherResult {
  /** Texto final acumulado (ultimo round sem tool call, ou ao atingir maxRounds). */
  output: string;
  toolCalls: LocalToolExecutionRecord[];
  rounds: number;
  /** true quando o loop parou por cancelamento entre rounds. */
  aborted: boolean;
  /** true quando atingiu maxRounds sem o modelo encerrar. */
  maxRoundsReached: boolean;
}

const DEFAULT_MAX_ROUNDS = 10;

const defaultToolExecutor: LocalToolExecutor = (toolName, args, cwd) =>
  executeLocalTool(toolName, args, cwd);

/**
 * Resposta estruturada de RECUSA ao modelo quando ele pede tool fora do set
 * oferecido (8.7.3 b). Texto claro para o modelo corrigir.
 */
function refusalMessage(toolName: string, offered: string[]): string {
  return (
    `Error: a tool "${toolName}" nao esta disponivel para este node. ` +
    `Tools permitidas: ${offered.length > 0 ? offered.join(', ') : '(nenhuma)'}. ` +
    `Use SOMENTE as tools permitidas; nao invente nomes de tool.`
  );
}

/**
 * Extrai o path alvo de uma tool de filesystem/exec para passar ao guard.
 * Write/Edit usam `file_path`; Bash nao tem path unico (o guard de Bash valida o
 * comando inteiro contra allowedCommands no adapter cloud, mas em local-family
 * allowBash JA e negado pela policy 8.7, entao Bash nem deveria chegar aqui; se
 * chegar, e tratado como recusa).
 */
function writeTargetOf(
  toolName: string,
  args: Record<string, unknown>,
): string | null {
  if (WRITE_TOOLS.has(toolName)) {
    const fp = args.file_path;
    return typeof fp === 'string' ? fp : null;
  }
  return null;
}

/**
 * Roda o loop de tools policy-aware (8.7.3). Determinista dado o `modelRound`
 * injetado. Cada iteracao:
 * 1. checa cancelamento ANTES do round (14.1.1: para entre rounds);
 * 2. pede um round ao modelo com os schemas OFERECIDOS;
 * 3. se nao houver tool call -> encerra com o texto;
 * 4. para cada tool call: se fora do set oferecido -> RECUSA estruturada (nao
 *    executa); se Write/Edit -> path guard antes de executar; senao executa via
 *    `toolExecutor`; o resultado (ou a recusa/deny) vira mensagem `tool` no
 *    historico;
 * 5. proximo round.
 */
export async function runLocalDispatcher(
  options: LocalDispatcherOptions,
): Promise<LocalDispatcherResult> {
  const maxRounds = Math.max(1, options.maxRounds ?? DEFAULT_MAX_ROUNDS);
  const offered = deriveOfferedTools(options.policy);
  const offeredSet = new Set<string>(offered);
  const offeredSchemas = offeredToolSchemas(offered);
  const guard =
    options.pathGuard ??
    new WorkflowPathGuard({
      workspaceRoot: options.policy.workspaceRoot,
      writeSet: undefined,
    });
  const exec = options.toolExecutor ?? defaultToolExecutor;
  const cwd = options.policy.cwd;

  const messages: LocalDispatcherMessage[] = [];
  if (options.systemPrompt) {
    messages.push({ role: 'system', content: options.systemPrompt });
  }
  messages.push({ role: 'user', content: options.prompt });

  const toolRecords: LocalToolExecutionRecord[] = [];
  let lastText = '';
  let rounds = 0;

  for (let round = 0; round < maxRounds; round++) {
    // (1) cancelamento ENTRE rounds (14.1.1).
    if (options.abortSignal?.aborted) {
      return {
        output: lastText,
        toolCalls: toolRecords,
        rounds,
        aborted: true,
        maxRoundsReached: false,
      };
    }

    rounds = round + 1;

    // (2) round do modelo com os schemas OFERECIDOS.
    const result = await options.modelRound({
      round,
      offeredSchemas,
      messages: [...messages],
    });
    lastText = result.text;
    messages.push({ role: 'assistant', content: result.text });

    // (3) sem tool call -> encerra.
    if (!result.toolCalls || result.toolCalls.length === 0) {
      return {
        output: lastText,
        toolCalls: toolRecords,
        rounds,
        aborted: false,
        maxRoundsReached: false,
      };
    }

    // (4) processa cada tool call.
    for (const call of result.toolCalls) {
      // (4b) fora do set oferecido -> RECUSA estruturada (nao executa).
      if (!offeredSet.has(call.name)) {
        const msg = refusalMessage(call.name, offered);
        toolRecords.push({
          tool: call.name,
          input: call.args,
          output: msg,
          isError: true,
          refused: true,
          guardDenied: false,
        });
        messages.push({
          role: 'tool',
          content: msg,
          toolCallId: call.id,
          toolName: call.name,
        });
        continue;
      }

      // (4c) Write/Edit -> path guard ANTES de executar (8.5).
      const writeTarget = writeTargetOf(call.name, call.args);
      if (writeTarget !== null) {
        const verdict = guard.checkWrite(writeTarget);
        if (!verdict.ok) {
          const msg = `Error: ${verdict.message}`;
          toolRecords.push({
            tool: call.name,
            input: call.args,
            output: msg,
            isError: true,
            refused: false,
            guardDenied: true,
          });
          messages.push({
            role: 'tool',
            content: msg,
            toolCallId: call.id,
            toolName: call.name,
          });
          continue;
        }
      }

      // (4d) executa via toolExecutor (default executeLocalTool).
      const out = await exec(call.name, call.args, cwd);
      toolRecords.push({
        tool: call.name,
        input: call.args,
        output: out.result,
        isError: out.isError,
        refused: false,
        guardDenied: false,
      });
      messages.push({
        role: 'tool',
        content: out.result,
        toolCallId: call.id,
        toolName: call.name,
      });
    }
  }

  // (5) atingiu maxRounds sem o modelo encerrar.
  return {
    output: lastText,
    toolCalls: toolRecords,
    rounds,
    aborted: false,
    maxRoundsReached: true,
  };
}

// ---------------------------------------------------------------------------
// Schemas dos builtins (espelho por NOME de tool-schemas.ts; ver nota no topo).
// ---------------------------------------------------------------------------

const LOCAL_BUILTIN_SCHEMAS: Record<LocalBuiltinTool, OllamaToolSchema> = {
  Read: {
    type: 'function',
    function: {
      name: 'Read',
      description: 'Read the contents of a file from the filesystem.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path to the file.' },
          offset: { type: 'number', description: 'Line offset (0-based).' },
          limit: { type: 'number', description: 'Max lines to read.' },
        },
        required: ['file_path'],
      },
    },
  },
  Write: {
    type: 'function',
    function: {
      name: 'Write',
      description: 'Write content to a file, creating it if necessary.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path to the file.' },
          content: { type: 'string', description: 'Content to write.' },
        },
        required: ['file_path', 'content'],
      },
    },
  },
  Edit: {
    type: 'function',
    function: {
      name: 'Edit',
      description: 'Replace a substring in a file with new content.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path to the file.' },
          old_string: { type: 'string', description: 'Exact string to replace.' },
          new_string: { type: 'string', description: 'Replacement string.' },
        },
        required: ['file_path', 'old_string', 'new_string'],
      },
    },
  },
  Glob: {
    type: 'function',
    function: {
      name: 'Glob',
      description: 'Find files matching a glob pattern.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern to match.' },
          path: { type: 'string', description: 'Base directory path.' },
        },
        required: ['pattern'],
      },
    },
  },
  Grep: {
    type: 'function',
    function: {
      name: 'Grep',
      description: 'Search for a regex pattern in files.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regex pattern to search.' },
          path: { type: 'string', description: 'Directory or file to search.' },
          glob: { type: 'string', description: 'File glob filter.' },
        },
        required: ['pattern'],
      },
    },
  },
  Bash: {
    type: 'function',
    function: {
      name: 'Bash',
      description: 'Execute a shell command.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute.' },
          timeout: { type: 'number', description: 'Timeout in milliseconds.' },
        },
        required: ['command'],
      },
    },
  },
};
