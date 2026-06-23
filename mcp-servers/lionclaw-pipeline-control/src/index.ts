/**
 * lionclaw-pipeline-control MCP server.
 *
 * SPEC orchestrator-pipeline-control S5 (secao 4.2 R4 - Codex).
 *
 * SEAM UNICO de pipeline-control (I6, cleanup "um MCP so"): expoe as tools
 * `pipeline_*` do drive do orquestrador a TODOS os runtimes (Claude, Compat,
 * Codex e Lion). Cada tool proxia para o LionClaw main process via o local IPC
 * server (os MESMOS metodos JSON-RPC `pipeline_*` registrados em
 * `local-ipc/jsonrpc-methods.ts`, que chamam o modulo compartilhado
 * `pipeline-control-core.ts`).
 *
 * Registrado com `visibleTo: 'all'`. O anuncio canonico ao modelo vem de
 * `buildPipelineControlSection()` (prompt-builder.ts), incluido no prompt de
 * chat de todos os runtimes. Escopo orquestrador-only e garantido pelo gate de
 * CALLER no `dispatch` do bridge (jsonrpc-methods.ts), que recusa subagentes; o
 * gate de permissao das WRITE actions vive no mesmo dispatch.
 *
 * Sem acesso direto a DB ou filesystem deste processo.
 *
 * NOTE: `pipeline_reply` resolve so quando o agente da fase TERMINA o turno
 * (correlacao forte A6/AC-3, ate ~10min). Por isso usamos um client dedicado com
 * timeout longo (15min), maior que o REPLY_TIMEOUT_MS do core, para nao cortar a
 * espera no transporte.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  LocalIpcClient,
  assertEndpointPresentOrExit,
  type CallOptions,
} from '../../_shared/local-ipc-client.js';
import { normalizeApproveMetadata } from '../../_shared/approve-metadata.js';

assertEndpointPresentOrExit();

// Client dedicado com timeout longo: pipeline_reply pode levar minutos.
const client = new LocalIpcClient({ callTimeoutMs: 15 * 60 * 1000 });

const PIPELINE_TYPES = [
  'development',
  'development-v2',
  'security',
  'feature',
  'architecture-review',
] as const;

const server = new McpServer({ name: 'lionclaw-pipeline-control', version: '1.0.0' });

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

/**
 * (F1 - SPEC estrada-fixes) `options` por chamada: writes NAO-idempotentes
 * (pipeline_create / pipeline_reply / pipeline_approve) passam
 * `{ idempotent: false }` — apos queda de socket o client NAO retenta (a
 * operacao pode ter completado server-side; retry duplicaria a escrita).
 * Reads (pipeline_list/pipeline_inspect) e writes idempotentes por design
 * (pipeline_drive/pipeline_abort/pipeline_pause) seguem retentaveis (default).
 */
async function proxy(
  method: string,
  params: Record<string, unknown>,
  options: CallOptions = {},
): Promise<ToolResult> {
  try {
    const result = await client.callMethod(method, params, options);
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text' as const, text: JSON.stringify({ error: msg }) }],
      isError: true,
    };
  }
}

server.tool(
  'pipeline_list',
  'List all pipeline projects (id, name, type, current phase, status). Use before creating or driving.',
  {},
  async () => proxy('pipeline_list', {}),
);

server.tool(
  'pipeline_inspect',
  'Inspect a pipeline: current phase, status, and the pending question (when the phase is conversational and awaiting an answer). Use before pipeline_reply / pipeline_approve.',
  {
    id: z.string().describe('Pipeline project id.'),
  },
  async ({ id }) => proxy('pipeline_inspect', { id }),
);

server.tool(
  'pipeline_create',
  'Create a new pipeline and start it. ALWAYS confirm path/type/brief with the human in chat first. pipelineType: development | development-v2 | security | feature | architecture-review. Pass drive:"semi"|"full" to take over driving the pipeline right away (create and drive in one step).',
  {
    projectPath: z.string().describe('Absolute path of the target project directory.'),
    pipelineType: z.enum(PIPELINE_TYPES).describe('Pipeline type.'),
    name: z.string().describe('Pipeline project name.'),
    brief: z.string().describe('Initial briefing of what to build (confirmed with the human).'),
    drive: z
      .enum(['semi', 'full'])
      .optional()
      .describe(
        'Optional: take over driving right after creation (semi = pauses at gates; full = autonomous on low-risk gates).',
      ),
  },
  // (F1) Write NAO-idempotente + timeout proprio de 5min: o create responde com
  // early-ack rapido, mas a janela cobre folga de boot/lock sem herdar os 15min
  // do client (reservados ao pipeline_reply, que aguarda resposta de fase).
  async ({ projectPath, pipelineType, name, brief, drive }) =>
    proxy(
      'pipeline_create',
      { projectPath, pipelineType, name, brief, drive },
      { idempotent: false, timeoutMs: 5 * 60_000 },
    ),
);

// FX1 bootstrap seam do drive: com o cleanup "um MCP so" (I6) este subprocess
// virou a UNICA porta de pipeline-control dos runtimes, entao pipeline_drive
// (e o param drive do pipeline_create acima) precisam existir AQUI. O metodo
// JSON-RPC ja existe no bridge (jsonrpc-methods.ts) com gate de caller +
// permissao; aqui e so proxy, como as demais pipeline_*.
server.tool(
  'pipeline_drive',
  'Take over driving an EXISTING pipeline (created via pipeline_create or by the human). Hooks the drive coordinator into the ACTIVE chat session. mode: "semi" (pauses and asks the human OK at each gate) or "full" (autonomous on low-risk gates; escalates the high-risk ones). Use this OR pipeline_create with drive for the orchestrator to drive.',
  {
    id: z.string().describe('Pipeline project id to drive.'),
    mode: z
      .enum(['semi', 'full'])
      .describe('Autonomy: semi (gated) or full (auto on low-risk gates).'),
  },
  async ({ id, mode }) => proxy('pipeline_drive', { id, mode }),
);

server.tool(
  'pipeline_reply',
  'Reply to the question of the current conversational phase agent. RESOLVES when the phase agent FINISHES its turn (via event), not at dispatch. Only works in a conversational phase.',
  {
    id: z.string().describe('Pipeline project id.'),
    message: z.string().describe('Message/answer for the phase agent.'),
  },
  // (F1) Write NAO-idempotente: retry apos queda de socket re-enviaria a mesma
  // resposta ao agente da fase.
  async ({ id, message }) => proxy('pipeline_reply', { id, message }, { idempotent: false }),
);

server.tool(
  'pipeline_approve',
  'Approve the current phase gate and advance the pipeline. On high-risk gates (create app, PRD, SPEC, Design Lock, before the code loop) escalate to the human instead of self-approving. metadata: arch-review phase2 { selectedCandidateId }, dev-v2 phase5 { action:"lock-and-continue" }.',
  {
    id: z.string().describe('Pipeline project id.'),
    // (F2 - SPEC estrada-fixes) Alguns clientes MCP entregam o objeto aninhado
    // serializado como STRING JSON; aceitar a union e normalizar server-side
    // destrava o Design Lock (anomalia #10) para todos os runtimes.
    metadata: z
      .union([z.record(z.string(), z.unknown()), z.string()])
      .optional()
      .describe(
        'Gate metadata as a JSON object (e.g. { selectedCandidateId } or { action:"lock-and-continue" }). A JSON string of the same object is also accepted.',
      ),
  },
  async ({ id, metadata }) => {
    const normalized = normalizeApproveMetadata(metadata);
    if (!normalized.ok) {
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ error: normalized.error }) }],
        isError: true,
      };
    }
    // (F1) Write NAO-idempotente: retry apos queda de socket poderia aprovar o
    // gate seguinte (o primeiro approve pode ter completado server-side).
    return proxy(
      'pipeline_approve',
      { id, metadata: normalized.metadata },
      { idempotent: false },
    );
  },
);

server.tool(
  'pipeline_escalate',
  'Escalate the pipeline to the human: posts your message in the chat and PAUSES the drive (awaiting-human) until the human replies. Use it on a control gate in semi mode, or when you disagree with a control gate in full mode. Writing in the chat alone does NOT pause the drive; only pipeline_escalate does.',
  {
    id: z.string().describe('Pipeline project id.'),
    message: z
      .string()
      .describe('Message for the human (summary + what you need an OK on, or why you disagree).'),
  },
  // (C-02) Write NAO-idempotente: o retry apos queda de socket re-postaria a
  // mensagem e re-setaria awaiting-human.
  async ({ id, message }) => proxy('pipeline_escalate', { id, message }, { idempotent: false }),
);

server.tool(
  'pipeline_abort',
  'Abort the pipeline (terminate the current phase execution). Consequential action: confirm with the human if in doubt.',
  {
    id: z.string().describe('Pipeline project id.'),
  },
  async ({ id }) => proxy('pipeline_abort', { id }),
);

server.tool(
  'pipeline_pause',
  'Pause the pipeline (suspend the current phase; can be resumed later by the human).',
  {
    id: z.string().describe('Pipeline project id.'),
  },
  async ({ id }) => proxy('pipeline_pause', { id }),
);

// (SPEC drive-ux-pack I8) preview visual: repassa via JSON-RPC como as
// pipeline_*. Validacao de seguranca (raizes permitidas via realpath, so
// .html/.htm, so url http(s) de localhost) e gates de caller/permissao vivem
// no main process (preview-open.ts + jsonrpc-methods.ts).
server.tool(
  'preview_open',
  'Open a local HTML file (inside a pipeline project or the LionClaw data dir) or a local http(s)://localhost URL in the user default browser, for visual approval. Only call when the user asked or agreed to see it; never auto-open.',
  {
    target: z
      .string()
      .describe('Absolute path of an .html/.htm file OR an http(s)://localhost[:port] url.'),
  },
  async ({ target }) => proxy('preview_open', { target }),
);

// (F6 - SPEC estrada-fixes) configuracao da sessao do Open Design via tool:
// a selecao de agente/modelo da sessao OD. A selecao E o proprio par
// agentId+model do OpenDesignSessionConfig (nao existe "frontAgentId").
// Validacoes de dominio e gates vivem no main process
// (open-design/session-config-tool.ts + pipeline-control-core.ts +
// jsonrpc-methods.ts).
// (C-03) Sob drive a fase do design e a FAIXA SILENCIOSA, 100% do dono na UI: o
// motorista NAO usa esta tool para dar GO nem para configurar a sessao (sem
// autostart, provider/modelo sao sempre escolha do humano). A tool segue
// registrada para o caminho de config do core, mas o prompt do orquestrador NAO
// a anuncia mais como acao do drive.
server.tool(
  'design_session_config',
  'Configure the Open Design Studio session of a development-v2 pipeline: pick the agent/model (e.g. agentId "claude" + model "opus"), reasoning effort and design system. Merges over the current session config and reboots the OD session.',
  {
    id: z.string().describe('Pipeline project id (development-v2).'),
    agentId: z
      .string()
      .optional()
      .describe('Open Design agent id (e.g. claude | codex | gemini).'),
    model: z
      .string()
      .optional()
      .describe('Model slug or alias accepted by the agent (e.g. opus, sonnet, gemini-2.5-pro).'),
    reasoning: z.enum(['low', 'medium', 'high']).optional().describe('Reasoning effort.'),
    designSystemId: z.string().optional().describe('Design system id to apply to the session.'),
  },
  // (F1) Write NAO-idempotente: retry apos queda de socket re-aplicaria o
  // config e re-rebootaria a sessao do OD.
  async ({ id, agentId, model, reasoning, designSystemId }) =>
    proxy(
      'design_session_config',
      { id, agentId, model, reasoning, designSystemId },
      { idempotent: false },
    ),
);

// (telegram_notify) push proativo: envia uma mensagem para o Telegram do dono.
// So funciona quando o icone do Telegram no chat esta ARMADO; senao retorna um
// resultado de desarmado (sent:false, disarmed:true) que o agente repassa ao
// usuario, pedindo para acender o icone. O gate de ARM, o gate de caller e o
// envio real (sendTelegramNotification) vivem no main process (jsonrpc-methods.ts).
server.tool(
  'telegram_notify',
  'Envia uma mensagem proativa para o Telegram do dono. So funciona quando o icone do Telegram no chat esta ARMADO; senao retorna um resultado de desarmado e o agente deve pedir ao usuario para acender o icone. Use para avisar o dono quando ele estiver longe do PC.',
  {
    message: z.string().describe('Texto da mensagem para o Telegram do dono.'),
  },
  async ({ message }) => proxy('telegram_notify', { message }),
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[lionclaw-pipeline-control] MCP server running on stdio');
}

main().catch((err) => {
  console.error('[lionclaw-pipeline-control] Fatal error:', err);
  process.exit(1);
});
