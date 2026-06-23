/**
 * lionclaw-dynamic-workflows MCP server.
 *
 * SPEC-010 secao 14.1 - tools `dynamic_workflow_*` do orquestrador.
 *
 * SEAM UNICO de dynamic-workflow-control: expoe as 8 tools `dynamic_workflow_*`
 * do orquestrador a TODOS os runtimes (Claude, Compat, Codex e Lion), espelhando
 * o padrao de `lionclaw-pipeline-control`. Cada tool proxia para o LionClaw main
 * process via o local IPC server (os MESMOS metodos JSON-RPC `dynamic_workflow_*`
 * registrados em `local-ipc/jsonrpc-methods.ts`, que chamam o modulo compartilhado
 * `workflow-control-core.ts`).
 *
 * Registrado com `visibleTo: 'all'` (helperServers em electron/main/index.ts). O
 * anuncio canonico ao modelo vem de `buildDynamicWorkflowSection()`
 * (prompt-builder.ts), incluido no prompt de chat. Escopo orquestrador-only e
 * garantido pelo gate de CALLER no `dispatch` do bridge (recusa subagentes); o
 * gate de permissao das WRITE actions vive no mesmo dispatch.
 *
 * Sem acesso direto a DB ou filesystem deste processo.
 *
 * NOTE: tools de conducao (reply/intervene) podem aguardar o motor processar uma
 * etapa. Por isso usamos um client dedicado com timeout longo (15min).
 *
 * Tools (14.1): dynamic_workflow_generate, dynamic_workflow_start,
 * dynamic_workflow_generate_and_start, dynamic_workflow_inspect,
 * dynamic_workflow_reply, dynamic_workflow_approve, dynamic_workflow_intervene,
 * dynamic_workflow_abort. NAO existem pause/resume (via intervene - 14.1).
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  LocalIpcClient,
  assertEndpointPresentOrExit,
  type CallOptions,
} from '../../_shared/local-ipc-client.js';

assertEndpointPresentOrExit();

// Client dedicado com timeout longo: conducao pode aguardar uma etapa do motor.
const client = new LocalIpcClient({ callTimeoutMs: 15 * 60 * 1000 });

const server = new McpServer({ name: 'lionclaw-dynamic-workflows', version: '1.0.0' });

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

/**
 * `options` por chamada (mesmo criterio do pipeline-control): writes
 * NAO-idempotentes (generate / generate_and_start / reply / approve / intervene)
 * passam `{ idempotent: false }` - apos queda de socket o client NAO retenta (a
 * operacao pode ter completado server-side; retry duplicaria o efeito). READ
 * (inspect) e writes idempotentes por design (start / abort) seguem retentaveis.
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
  'dynamic_workflow_generate',
  'Generate a dynamic workflow package from a SPEC (builder produces workflow.js + manifest + schemas), creating the definition and run WITHOUT starting it. ALWAYS confirm projectPath/SPEC with the human first. Then show the summary (agents, permissions, nodes that write, budget) and use dynamic_workflow_start to begin. Provide specPath OR specText.',
  {
    projectPath: z.string().describe('Absolute path of the target project directory.'),
    specPath: z.string().optional().describe('Absolute path of the SPEC file.'),
    specText: z.string().optional().describe('SPEC text pasted inline (takes precedence over specPath).'),
    name: z.string().optional().describe('Workflow name.'),
    budgetMaxUsd: z.number().optional().describe('Max budget in USD for the whole run.'),
    defaultGateMode: z
      .enum(['auto', 'orchestrator', 'human'])
      .optional()
      .describe('Default gate mode when the manifest does not specify one.'),
    builderAgentId: z.string().optional().describe('Builder agent id (default: dynamic-workflow-builder).'),
  },
  async ({ projectPath, specPath, specText, name, budgetMaxUsd, defaultGateMode, builderAgentId }) =>
    proxy(
      'dynamic_workflow_generate',
      { projectPath, specPath, specText, name, budgetMaxUsd, defaultGateMode, builderAgentId },
      { idempotent: false, timeoutMs: 10 * 60_000 },
    ),
);

server.tool(
  'dynamic_workflow_generate_and_start',
  'Generate the workflow package from a SPEC AND start the run in one step (use only when the human already approved generating and running). Provide specPath OR specText. Reports back step by step; use dynamic_workflow_inspect before answering and escalate risky gates/permissions/cost to the human.',
  {
    projectPath: z.string().describe('Absolute path of the target project directory.'),
    specPath: z.string().optional().describe('Absolute path of the SPEC file.'),
    specText: z.string().optional().describe('SPEC text pasted inline (takes precedence over specPath).'),
    name: z.string().optional().describe('Workflow name.'),
    budgetMaxUsd: z.number().optional().describe('Max budget in USD for the whole run.'),
    defaultGateMode: z.enum(['auto', 'orchestrator', 'human']).optional().describe('Default gate mode.'),
    builderAgentId: z.string().optional().describe('Builder agent id (default: dynamic-workflow-builder).'),
  },
  async ({ projectPath, specPath, specText, name, budgetMaxUsd, defaultGateMode, builderAgentId }) =>
    proxy(
      'dynamic_workflow_generate_and_start',
      { projectPath, specPath, specText, name, budgetMaxUsd, defaultGateMode, builderAgentId },
      { idempotent: false, timeoutMs: 10 * 60_000 },
    ),
);

server.tool(
  'dynamic_workflow_start',
  'Start a workflow run that was already generated (by dynamic_workflow_generate or via the UI). No-op with a notice if the run is already running. Idempotent and retryable.',
  {
    runId: z.string().describe('Workflow run id.'),
  },
  async ({ runId }) => proxy('dynamic_workflow_start', { runId }),
);

server.tool(
  'dynamic_workflow_inspect',
  'Inspect a workflow run: status, current phase/node, recent events, pending decision (gate/question/error/budget/provider) and cost. Use BEFORE replying/approving/intervening and before reporting to the human.',
  {
    runId: z.string().describe('Workflow run id.'),
  },
  async ({ runId }) => proxy('dynamic_workflow_inspect', { runId }),
);

server.tool(
  'dynamic_workflow_reply',
  'Reply to a conversational node question (or send content to the next node) of a workflow run, on behalf of the human. Only targets a pending/next node; a stale target (the node already changed) is refused with the current snapshot.',
  {
    runId: z.string().describe('Workflow run id.'),
    message: z.string().describe('Message/answer for the node.'),
    targetNodeId: z.string().optional().describe('Optional node id this reply is meant for.'),
  },
  async ({ runId, message, targetNodeId }) =>
    proxy('dynamic_workflow_reply', { runId, message, targetNodeId }, { idempotent: false }),
);

server.tool(
  'dynamic_workflow_approve',
  'Approve (or reject) a low-risk gate of a workflow run, on behalf of the human. NEVER approves the budget gate (money is a human decision) nor high-risk human gates: escalate those to the human instead. EXCEPTION: on a plan-review gate you MAY set replan=true to send the plan back to the planner for one more round with the findings (this is allowed even on human gates, because it asks for more planning rather than approving a delivery).',
  {
    runId: z.string().describe('Workflow run id.'),
    gateId: z.string().describe('Gate id to decide.'),
    decision: z.enum(['approve', 'reject']).describe('Gate decision.'),
    reason: z.string().optional().describe('Optional reason recorded in the audit trail.'),
    replan: z
      .boolean()
      .optional()
      .describe(
        'Plan-review gate only: when true, send the plan back to the planner for one more round with the findings instead of materializing it as-is. Requires decision="approve". Ignored on non plan-review gates.',
      ),
  },
  async ({ runId, gateId, decision, reason, replan }) =>
    proxy(
      'dynamic_workflow_approve',
      {
        runId,
        gateId,
        decision,
        reason,
        ...(replan ? { payload: { action: 'replan' } } : {}),
      },
      { idempotent: false },
    ),
);

server.tool(
  'dynamic_workflow_intervene',
  'Intervene in a workflow run to change course (never edit state out of band). Supported: pause/resume, adjust-next-node (steer the next node, e.g. tell the coordinator to launch MORE adversarial validators on the current sprint), set-autonomy (you may only LOWER to semi; raising to full is human-only), switch-agent (swap the agent of a pending/interrupted node for a different one in the catalog: needs nodeId + newAgentId + reason; if the new agent expands the effective permission the run asks for a human gate and the swap is NOT applied yet), approve-gate, reply. To add MORE validators: on a plan gate use dynamic_workflow_approve with replan=true (sends the plan back for another planner+validators round); on a dev sprint use adjust-next-node to steer the coordinator, or dynamic_workflow_edit_coordinator to rewrite the topology with extra validator rounds. budget-override is NOT available here: when the budget is exceeded, explain the cost to the human and ask them to release the override in the run UI (money is a human gate). When the human tells you to do one of these in the chat, DO IT (call this tool): the human gave the word, you execute. Never reply that they should click a button.',
  {
    runId: z.string().describe('Workflow run id.'),
    intervention: z
      .object({
        type: z
          .enum([
            'pause',
            'resume',
            'adjust-next-node',
            'set-autonomy',
            'switch-agent',
            'approve-gate',
            'reply',
          ])
          .describe('Intervention type (14.1.1).'),
        reason: z.string().optional().describe('Reason (required for some types: switch-agent requires it).'),
        nodeId: z
          .string()
          .optional()
          .describe('Target node id (adjust-next-node OR switch-agent: the pending/interrupted node whose agent is swapped).'),
        instruction: z.string().optional().describe('Steering instruction (adjust-next-node).'),
        newAgentId: z
          .string()
          .optional()
          .describe('New agent id from the catalog (switch-agent only). Must be an active agent.'),
        mode: z.enum(['semi', 'full']).optional().describe('Autonomy mode (set-autonomy; full is human-only).'),
        gateId: z.string().optional().describe('Gate id (approve-gate).'),
        decision: z.enum(['approve', 'reject']).optional().describe('Decision (approve-gate).'),
        message: z.string().optional().describe('Message (reply).'),
        targetNodeId: z.string().optional().describe('Target node (reply).'),
      })
      .describe('Intervention payload (discriminated by type).'),
  },
  async ({ runId, intervention }) =>
    proxy('dynamic_workflow_intervene', { runId, intervention }, { idempotent: false }),
);

server.tool(
  'dynamic_workflow_abort',
  'Abort a workflow run (terminate the current execution). The branch dynworkflow/<runId> stays alive by default for autopsy. Consequential action: confirm with the human if in doubt. No-op if the run already ended.',
  {
    runId: z.string().describe('Workflow run id.'),
  },
  async ({ runId }) => proxy('dynamic_workflow_abort', { runId }),
);

server.tool(
  'dynamic_workflow_edit_coordinator',
  'Rewrite the coordinator workflow.js / topology of a paused run TRANSACTIONALLY (this is the ONLY way to edit a live workflow - never use a generic Write). Requires quiescence: the run must be paused with no writer in flight and no merge in progress (pause it first via dynamic_workflow_intervene { type: "pause" } and let the running attempt finish). The tool writes a temp file in the run dir, recompiles, revalidates (a coder/writer node may NEVER declare a schemaRef), and only on success creates a new auditable revision, re-points the run to it, and lets resume re-run from the divergence point via the journal. On compile/validate failure the run is NOT mutated and the real reason is returned.',
  {
    runId: z.string().describe('Workflow run id (must be paused/quiescent).'),
    workflowJsSource: z.string().describe('The rewritten coordinator workflow.js source (ESM subset).'),
    manifestJson: z
      .string()
      .optional()
      .describe('Optional new manifest JSON. Omit for a JS-only edit (reuses the current manifest as the contract).'),
    reason: z.string().describe('Why the edit is being made (recorded in the audit trail).'),
    resume: z
      .boolean()
      .optional()
      .describe('Resume the run automatically after the edit (default false; otherwise resume via intervene).'),
  },
  async ({ runId, workflowJsSource, manifestJson, reason, resume }) =>
    proxy(
      'dynamic_workflow_edit_coordinator',
      { runId, workflowJsSource, manifestJson, reason, resume },
      { idempotent: false, timeoutMs: 5 * 60_000 },
    ),
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[lionclaw-dynamic-workflows] MCP server running on stdio');
}

main().catch((err) => {
  console.error('[lionclaw-dynamic-workflows] Fatal error:', err);
  process.exit(1);
});
