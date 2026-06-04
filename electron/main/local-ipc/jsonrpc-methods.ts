/**
 * Local IPC JSON-RPC method handlers.
 *
 * SPEC-001 §11.6 - JSON-RPC surface:
 *   list_agents()
 *   call_agent({ agent_id, task, context?, expected_output? })
 *   list_skills()
 *   load_skill({ skill_name })
 *   ask_user_question({ questions })
 *   get_mcp_env({ server_id, caller_pid? })
 *
 * `get_mcp_env` has narrow scope: it returns ONLY the env-key bundle declared
 * by THIS server's `envKeys` list, never a free-form vault lookup. An audit
 * row is recorded with server_id + key NAMES (never values) + caller_pid.
 */

import type { BrowserWindow } from 'electron';
import { getAllAgents, insertAuditEntry } from '../db';
import { getAllMCPServers } from '../mcp-manager';
import { getSecret } from '../secrets-vault';
import { listSkills, getSkill } from '../skills';
import { sendAskQuestion } from '../ask-question';
import { createLogger } from '../logger';
import type { AskQuestionRequest, AskQuestionResponse } from '../../../src/types';

const logger = createLogger('local-ipc:jsonrpc');

// ---- Squad filter (exclude pipeline-internal squads) ----

const HIDDEN_SQUADS = new Set(['harness', 'pipeline', 'security', 'feature', 'enrich']);

export interface ListAgentsEntry {
  id: string;
  name: string;
  runtime: string;
  model: string;
  description: string;
  tools: string[];
  skills: string[];
}

export interface JsonRpcContext {
  /**
   * Provider for the renderer BrowserWindow. ask_user_question forwards
   * the question through this window's `chat:ask-question` channel and
   * blocks until `chat:ask-response` is received.
   */
  getWindow: () => BrowserWindow | null;
}

// ---- list_agents ----

export function handleListAgents(): ListAgentsEntry[] {
  const agents = getAllAgents();
  return agents
    .filter((a) => a.isActive)
    .filter((a) => !a.squad || !HIDDEN_SQUADS.has(a.squad))
    .map((a) => ({
      id: a.id,
      name: a.name,
      runtime: a.runtime || 'cloud',
      model: a.model,
      description: a.description,
      tools: Array.isArray(a.allowedTools) ? a.allowedTools : [],
      skills: Array.isArray(a.skills) ? a.skills : [],
    }));
}

// ---- call_agent ----

export interface CallAgentParams {
  agent_id: string;
  task: string;
  context?: Record<string, unknown>;
  expected_output?: string;
}

export async function handleCallAgent(params: CallAgentParams): Promise<unknown> {
  logger.info(
    {
      agent_id: params.agent_id,
      hasContext: !!params.context,
      hasExpectedOutput: !!params.expected_output,
    },
    'call_agent invoked',
  );
  const { lionAgentDispatch } = await import('../lion-sdk/tools/agent');
  return lionAgentDispatch(params);
}

// ---- list_skills ----

export interface ListSkillsEntry {
  name: string;
  description: string;
  category?: string;
}

export function handleListSkills(): ListSkillsEntry[] {
  const skills = listSkills();
  return skills.map((s) => ({
    name: s.name,
    description: s.description,
    category: s.category,
  }));
}

// ---- load_skill ----

export interface LoadSkillParams {
  skill_name: string;
}

export interface LoadSkillResult {
  body: string;
  frontmatter: Record<string, unknown>;
}

export function handleLoadSkill(params: LoadSkillParams): LoadSkillResult {
  if (!params || typeof params.skill_name !== 'string' || !params.skill_name.trim()) {
    throw new Error('skill_name is required');
  }
  const skill = getSkill(params.skill_name);
  if (!skill) {
    throw new Error(`Skill not found: ${params.skill_name}`);
  }
  const frontmatter: Record<string, unknown> = {
    name: skill.name,
    description: skill.description,
  };
  if (skill.category) frontmatter['category'] = skill.category;
  if (skill.allowedTools) frontmatter['allowed-tools'] = skill.allowedTools;
  if (skill.model) frontmatter['model'] = skill.model;
  if (skill.disableModelInvocation) frontmatter['disable-model-invocation'] = true;
  if (skill.userInvocable === false) frontmatter['user-invocable'] = false;
  if (skill.argumentHint) frontmatter['argument-hint'] = skill.argumentHint;
  if (skill.context) frontmatter['context'] = skill.context;
  if (skill.agent) frontmatter['agent'] = skill.agent;
  return { body: skill.content, frontmatter };
}

// ---- ask_user_question ----

export interface AskUserQuestionParams {
  questions: AskQuestionRequest['questions'];
}

export async function handleAskUserQuestion(
  ctx: JsonRpcContext,
  params: AskUserQuestionParams,
): Promise<AskQuestionResponse> {
  if (!params || !Array.isArray(params.questions) || params.questions.length === 0) {
    throw new Error('questions array is required and must be non-empty');
  }
  return sendAskQuestion(ctx.getWindow, params.questions);
}

// ---- get_mcp_env ----

export interface GetMcpEnvParams {
  server_id: string;
  caller_pid?: number;
}

export interface GetMcpEnvResult {
  env: Record<string, string>;
}

export async function handleGetMcpEnv(params: GetMcpEnvParams): Promise<GetMcpEnvResult> {
  if (!params || typeof params.server_id !== 'string' || !params.server_id.trim()) {
    throw new Error('server_id is required');
  }
  const serverId = params.server_id;
  const callerPid = typeof params.caller_pid === 'number' ? params.caller_pid : undefined;

  // mcp-manager does not export getMCPServer, so we use getAllMCPServers
  // (read-only, no caller-visible state change) and locate the row here.
  const all = getAllMCPServers();
  const server = all.find((s) => s.id === serverId);

  if (!server) {
    throw new Error(`Unknown MCP server_id: ${serverId}`);
  }
  if (!server.isActive) {
    throw new Error(`MCP server is not active: ${serverId}`);
  }

  const envKeys: string[] = Array.isArray(server.envKeys) ? server.envKeys : [];
  const env: Record<string, string> = {};
  for (const key of envKeys) {
    const value = await getSecret(key);
    if (value !== null && value !== undefined) {
      env[key] = value;
    }
  }

  // SP-6.4: audit row records server_id, env key NAMES (not values), caller_pid,
  // timestamp (created_at default). NEVER record the value.
  insertAuditEntry({
    eventType: 'tool_call',
    toolName: 'get_mcp_env',
    input: JSON.stringify({
      server_id: serverId,
      env_key_names: envKeys,
      caller_pid: callerPid,
    }),
  });

  return { env };
}

// ---- Dispatcher ----

export interface JsonRpcRequest {
  jsonrpc?: '2.0';
  id?: number | string | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export async function dispatch(
  ctx: JsonRpcContext,
  req: JsonRpcRequest,
): Promise<JsonRpcResponse> {
  const id = req.id ?? null;
  try {
    const params = (req.params ?? {}) as Record<string, unknown>;
    switch (req.method) {
      case 'list_agents': {
        return { jsonrpc: '2.0', id, result: handleListAgents() };
      }
      case 'call_agent': {
        const result = await handleCallAgent(params as unknown as CallAgentParams);
        return { jsonrpc: '2.0', id, result };
      }
      case 'list_skills': {
        return { jsonrpc: '2.0', id, result: handleListSkills() };
      }
      case 'load_skill': {
        return {
          jsonrpc: '2.0',
          id,
          result: handleLoadSkill(params as unknown as LoadSkillParams),
        };
      }
      case 'ask_user_question': {
        const result = await handleAskUserQuestion(
          ctx,
          params as unknown as AskUserQuestionParams,
        );
        return { jsonrpc: '2.0', id, result };
      }
      case 'get_mcp_env': {
        const result = await handleGetMcpEnv(params as unknown as GetMcpEnvParams);
        return { jsonrpc: '2.0', id, result };
      }
      default: {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { jsonrpc: '2.0', id, error: { code: -32000, message } };
  }
}
