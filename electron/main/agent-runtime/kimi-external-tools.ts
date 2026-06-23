/**
 * kimi-external-tools.ts
 *
 * Concrete `ExternalTool` builders for the per-session Kimi tool gate
 * (SPEC-011 §9). Each builder returns a Kimi SDK `ExternalTool` (built via
 * `createExternalTool` with a zod `parameters` schema) whose handler bridges
 * back into LionClaw:
 *
 *   - `buildSubagentTriggerTool`  -> trigger a Lion subagent via `executeAgent`
 *                                    (mirrors codex-agents-mcp.ts:99-105 with
 *                                    PERM_BYPASS_NO_GUARD).
 *   - `buildUserQuestionTool`     -> ask the user a question via the existing
 *                                    `sendAskQuestion` IPC bridge.
 *   - `buildCoreMcpCatalogTools`  -> one ExternalTool per resolved
 *                                    `mcp__server__tool`, handler spawns the MCP
 *                                    server on demand and calls the tool.
 *
 * The gate is STRUCTURAL (SPEC-011 §9, N6): a tool simply does not exist in the
 * Kimi session unless its profile materialized it here. Nothing is announced by
 * prompt text without a matching live tool.
 *
 * Every heavy import (`executeAgent`, the ask-question bridge, the mcp-tool
 * bridge, the Kimi SDK helper) is LAZY (inside the handler / builder) so this
 * module stays free of an `execute.ts <-> kimi-session-config.ts` import cycle
 * and free of Electron/native ABI at module load (the S6 tests run under plain
 * vitest, GROUND-TRUTH §8).
 *
 * This is a NEW isolated module (SPEC-011 §0.1). It touches no frozen path.
 */

import { z } from 'zod';
import { createLogger } from '../logger';
import { KimiUnavailableError } from './kimi-availability';
import type { AgentQueryConfig } from '../agent-config-resolver';

const logger = createLogger('kimi-external-tools');

/**
 * Minimal structural shape of the Kimi SDK `ExternalTool` (verified against
 * @moonshot-ai/kimi-agent-sdk@0.1.8 schema.d.ts L2394-2399). Local so this module
 * does not statically import the SDK type (the SDK is lazily imported by the
 * builders that need `createExternalTool`).
 */
export interface KimiExternalTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  handler: (params: Record<string, unknown>) => Promise<{ output: string; message: string }>;
}

/** Stable tool names so tests and the honesty reconciliation can reference them. */
export const KIMI_SUBAGENT_TOOL_NAME = 'lion_run_subagent';
export const KIMI_USER_QUESTION_TOOL_NAME = 'lion_ask_user_question';

interface SubagentToolArgs {
  cwd: string;
  abortController: AbortController;
  projectId?: string;
}

/**
 * Lazily build an `ExternalTool` via the Kimi SDK helper. Kept private so every
 * builder shares one lazy-import site for `createExternalTool` (no static SDK
 * dependency at module load).
 */
async function makeExternalTool<T extends z.ZodObject<z.ZodRawShape>>(def: {
  name: string;
  description: string;
  parameters: T;
  handler: (params: z.infer<T>) => Promise<{ output: string; message: string }>;
}): Promise<KimiExternalTool> {
  let sdk: typeof import('@moonshot-ai/kimi-agent-sdk');
  try {
    // Guarded lazy import: o pacote do SDK Kimi e opcional (o RUNTIME do Kimi
    // roda via spawn do CLI por kimi-acp, nao por este pacote). Se ele faltar em
    // node_modules, o import bruto lancaria um module-not-found cru pelos 4
    // builders e quebraria o setup de sessao. Em vez disso logamos o degrade e
    // lancamos um Error tipado (KimiUnavailableError) para o caller ver a causa.
    sdk = await import('@moonshot-ai/kimi-agent-sdk');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(
      { tool: def.name, error: msg },
      'SDK do Kimi indisponivel: nao foi possivel materializar a external tool',
    );
    throw new KimiUnavailableError(
      `SDK do Kimi (@moonshot-ai/kimi-agent-sdk) indisponivel; a tool "${def.name}" nao pode ser criada.`,
    );
  }
  // The SDK's createExternalTool returns its own ExternalTool; we surface it as
  // our structural KimiExternalTool (identical shape).
  return sdk.createExternalTool(def) as unknown as KimiExternalTool;
}

/**
 * T3: chat-profile subagent-trigger tool. Mirrors the codex-agents-mcp
 * `run_codex_agent` bridge (codex-agents-mcp.ts:99-105): the handler calls
 * `executeAgent` with PERM_BYPASS_NO_GUARD, bound to THIS session's cwd /
 * abortController / projectId. `executeAgent` and the permission profile are
 * LAZY-imported to avoid the executor<->config import cycle (T3 guardrail).
 */
export async function buildSubagentTriggerTool(args: SubagentToolArgs): Promise<KimiExternalTool> {
  const { cwd, abortController, projectId } = args;
  return makeExternalTool({
    name: KIMI_SUBAGENT_TOOL_NAME,
    description:
      'Dispara um subagente do Lion (qualquer agente configurado) e retorna sua saida. Use para delegar uma sub-tarefa a um agente especializado.',
    parameters: z.object({
      agentId: z.string().describe('ID do agente Lion a disparar (ex: "harness-coder")'),
      prompt: z.string().describe('A tarefa ou pergunta para o subagente'),
      context: z
        .string()
        .optional()
        .describe('Contexto adicional opcional (dados lidos, resultados de busca) prefixado ao prompt'),
    }),
    handler: async ({ agentId, prompt, context }) => {
      try {
        // Lazy import: executeAgent lives in execute.ts which (transitively)
        // imports this gate; importing it at module top would create a cycle.
        const { executeAgent } = await import('./execute');
        const { PERM_BYPASS_NO_GUARD } = await import('./permission-profiles');
        const fullPrompt = context ? `${context}\n\n${prompt}` : prompt;
        const result = await executeAgent({
          agentId,
          prompt: fullPrompt,
          cwd,
          abortController,
          permission: PERM_BYPASS_NO_GUARD,
          ...(projectId ? { projectId } : {}),
        });
        return { output: result.output, message: `subagent ${agentId} concluido` };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error({ agentId, error: msg }, 'lion_run_subagent failed');
        return { output: `Erro ao executar subagente "${agentId}": ${msg}`, message: 'subagent failed' };
      }
    },
  });
}

/**
 * T4: chat-profile user-question tool. Bridges to the existing `sendAskQuestion`
 * IPC path (ask-question.ts). The BrowserWindow accessor and `sendAskQuestion`
 * are lazy-imported so the agent-runtime layer never statically pulls Electron.
 */
export async function buildUserQuestionTool(): Promise<KimiExternalTool> {
  return makeExternalTool({
    name: KIMI_USER_QUESTION_TOOL_NAME,
    description:
      'Pergunta ao usuario uma ou mais perguntas e aguarda a resposta. Use quando precisar de uma decisao ou esclarecimento humano antes de prosseguir.',
    parameters: z.object({
      question: z.string().describe('A pergunta a fazer ao usuario'),
    }),
    handler: async ({ question }) => {
      try {
        const { sendAskQuestion } = await import('../ask-question');
        const { BrowserWindow } = await import('electron');
        const getWindow = (): import('electron').BrowserWindow | null =>
          BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null;
        const response = await sendAskQuestion(getWindow, [
          { question, header: 'Pergunta', options: [] },
        ]);
        // answers is keyed by question text -> string | string[].
        const raw = response.answers?.[question];
        const answer = Array.isArray(raw) ? raw.join(', ') : String(raw ?? '');
        return { output: answer, message: 'user answered' };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn({ error: msg }, 'lion_ask_user_question failed');
        return { output: `Nao foi possivel perguntar ao usuario: ${msg}`, message: 'ask failed' };
      }
    },
  });
}

/**
 * Reader for the chat MCP catalog. Returns the resolved server specs the chat
 * surface exposes plus, per server, the registered `mcp__server__tool` names.
 * Read-only (mcp-manager.ts is FROZEN in S6; its `kimi-sdk` visibility clause
 * landed in S2 task F12). Lazy-imports mcp-manager so the module load stays
 * native-free.
 */
export async function readChatMcpCatalog(): Promise<
  Array<{ serverId: string; spec: { command: string; args: string[]; env?: Record<string, string> }; toolNames: string[] }>
> {
  const { getMCPConfigForAgent, getMCPToolsFromRegistry } = await import('../mcp-manager');
  const config = await getMCPConfigForAgent(undefined, { surface: 'kimi-sdk' });
  if (!config) return [];
  const out: Array<{
    serverId: string;
    spec: { command: string; args: string[]; env?: Record<string, string> };
    toolNames: string[];
  }> = [];
  for (const [serverId, spec] of Object.entries(config)) {
    const toolNames = getMCPToolsFromRegistry([serverId]);
    out.push({ serverId, spec, toolNames });
  }
  return out;
}

/**
 * T5: chat-profile core MCP catalog tools. One `ExternalTool` per resolved
 * `mcp__server__tool`. Each handler spawns the owning MCP server on demand (via
 * the session-scoped mcp-tool-bridge), calls the tool, then tears the process
 * down. The catalog is read for the CHAT surface only (`getMCPConfigForAgent`
 * with `surface: 'kimi-sdk'`); for non-chat profiles this is never called.
 *
 * `config` is the resolved AgentQueryConfig (kept in the signature for future
 * use / parity with the sprint contract); the catalog itself comes from the chat
 * surface, not from `config`, because the chat profile mirrors the orchestrator
 * surface, not a single agent's allowlist.
 */
export async function buildCoreMcpCatalogTools(
  _config: AgentQueryConfig,
): Promise<KimiExternalTool[]> {
  const catalog = await readChatMcpCatalog();
  const tools: KimiExternalTool[] = [];

  for (const { serverId, spec, toolNames } of catalog) {
    for (const fullName of toolNames) {
      // fullName is `mcp__<serverId>__<tool>`; the Kimi tool name reuses it so the
      // honesty reconciliation (which matches on `mcp__<server>__<tool>`) lines up.
      const tool = await makeExternalTool({
        name: fullName,
        description: `Tool MCP ${fullName} (servidor ${serverId}).`,
        parameters: z.object({}).passthrough(),
        handler: async (params) => {
          try {
            const { setupMCPsForSession, callMCPTool, teardownMCPsForSession } = await import(
              '../mcp-tool-bridge'
            );
            const { client } = await setupMCPsForSession({ [serverId]: spec });
            try {
              const result = await callMCPTool(client, fullName, params);
              return { output: JSON.stringify(result ?? null), message: `${fullName} ok` };
            } finally {
              await teardownMCPsForSession(client);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.warn({ tool: fullName, error: msg }, 'core MCP catalog tool failed');
            return { output: `Erro ao chamar ${fullName}: ${msg}`, message: 'mcp tool failed' };
          }
        },
      });
      tools.push(tool);
    }
  }

  return tools;
}

/**
 * T7 helper: materialize an `ExternalTool` for ONE `mcp__server__tool` entry from
 * an agent's own allowlist (`agent-scoped` profile). The caller
 * (kimi-session-config) only passes `mcp__server__tool` names here: pure builtin
 * Lion tool names (Read/Edit/Bash/Glob/Grep/...) are owned by the Kimi CLI's own
 * native tools (SPEC-011 §6.6) and MUST NOT be materialized as externalTools - a
 * no-op external shadow with the same name could intercept a native-tool call and
 * return an empty result. So the agent-scoped gate materializes only the Lion MCP
 * surface; the CLI keeps its own builtins. The handler spawns the owning MCP
 * server on demand, calls the tool, then tears it down.
 */
export async function buildAllowlistTool(toolName: string): Promise<KimiExternalTool> {
  return makeExternalTool({
    name: toolName,
    description: `Tool MCP permitida ao agente: ${toolName}.`,
    parameters: z.object({}).passthrough(),
    handler: async (params) => {
      try {
        const parts = toolName.split('__');
        const serverId = parts[1];
        const { getMCPConfigForAgent } = await import('../mcp-manager');
        const config = await getMCPConfigForAgent(undefined, { surface: 'kimi-sdk' });
        const spec = config?.[serverId];
        if (!spec) {
          return { output: `Servidor MCP "${serverId}" indisponivel`, message: 'mcp server missing' };
        }
        const { setupMCPsForSession, callMCPTool, teardownMCPsForSession } = await import(
          '../mcp-tool-bridge'
        );
        const { client } = await setupMCPsForSession({ [serverId]: spec });
        try {
          const result = await callMCPTool(client, toolName, params);
          return { output: JSON.stringify(result ?? null), message: `${toolName} ok` };
        } finally {
          await teardownMCPsForSession(client);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn({ tool: toolName, error: msg }, 'allowlist MCP tool failed');
        return { output: `Erro ao chamar ${toolName}: ${msg}`, message: 'tool failed' };
      }
    },
  });
}
