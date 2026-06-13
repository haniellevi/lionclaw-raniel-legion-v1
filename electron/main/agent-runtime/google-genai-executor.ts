/**
 * google-genai-executor.ts
 *
 * Runs an agent via the Google GenAI SDK (@google/genai) in express mode
 * (vertexai: true, apiKey). This is the backend for the 'google-genai' protocol
 * in external-executor.ts.
 *
 * SPEC-005 Sprint 3.
 *
 * === REGRAS INVIOLAVEIS ===
 * - NAO importar de electron/main/lion-sdk/**
 * - NAO importar de outros executors (cloud/codex/zai/local)
 * - Logica de conversao de messages, tools, finish reasons, errors e propria deste arquivo
 * - Pode reusar local-tool-executor.ts (nao esta na linha intocavel)
 *
 * === VERSAO DA SDK ===
 * Construido contra @google/genai ^1.45.0 (versao em package.json no momento da Sprint 3).
 */

import {
  GoogleGenAI,
  FunctionCallingConfigMode,
  Type,
  type Content,
  type Part,
  type FunctionDeclaration,
  type Tool,
  type ToolConfig,
  type GenerateContentResponse,
} from '@google/genai';
import { createLogger } from '../logger';
import { getAgent, getSetting } from '../db';
import { getSecret } from '../vault-registry';
import { calculateCost } from '../pricing';
import { resolveExternalPricing } from './external-http';
import { warnMcpToolsDroppedOnce, warnOncePerAgent } from './mcp-warning';
import { executeLocalTool } from '../local-tool-executor';
import type { AgentQueryConfig } from '../agent-config-resolver';
import type { OllamaChatMessage } from '../ollama-client';
import type { RuntimeExecutor, AgentExecutionRequest, AgentExecutionResult } from './types';

const logger = createLogger('google-genai-executor');

function resolveGeminiApiKeyRef(apiKeyRef: string): string {
  const trimmed = apiKeyRef.trim();
  if (trimmed === 'orchestrator_vertex_api_key_ref') {
    return getSetting('orchestrator_vertex_api_key_ref') || trimmed;
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// FATAL_FINISH_REASONS — SPEC-005 §8.1
// When the model returns one of these, throw immediately with a clear message.
// Do NOT produce an empty turn or retry up to max turns.
// ---------------------------------------------------------------------------
const FATAL_FINISH_REASONS = new Set<string>([
  'SAFETY',
  'RECITATION',
  'LANGUAGE',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'MALFORMED_FUNCTION_CALL',
  'IMAGE_SAFETY',
  'UNEXPECTED_TOOL_CALL',
]);

// ---------------------------------------------------------------------------
// Builtin tool schemas in Gemini FunctionDeclaration format
// SPEC-005 §8.1: convert only builtin tools (Read, Write, Edit, Glob, Grep, Bash)
// MCP tools (mcp__*) are dropped with a warning (handled by warnMcpToolsDroppedOnce).
// ---------------------------------------------------------------------------

const BUILTIN_GEMINI_SCHEMAS: Record<string, FunctionDeclaration> = {
  Read: {
    name: 'Read',
    description: 'Read the contents of a file at the given path. Returns the file contents as text.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        file_path: {
          type: Type.STRING,
          description: 'Absolute path to the file to read.',
        },
        limit: {
          type: Type.NUMBER,
          description: 'Maximum number of lines to read (optional).',
        },
        offset: {
          type: Type.NUMBER,
          description: 'Line number to start reading from (optional).',
        },
      },
      required: ['file_path'],
    },
  },

  Write: {
    name: 'Write',
    description: 'Write content to a file at the given path, creating or overwriting it.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        file_path: {
          type: Type.STRING,
          description: 'Absolute path to the file to write.',
        },
        content: {
          type: Type.STRING,
          description: 'The content to write to the file.',
        },
      },
      required: ['file_path', 'content'],
    },
  },

  Edit: {
    name: 'Edit',
    description: 'Perform an exact string replacement in a file.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        file_path: {
          type: Type.STRING,
          description: 'Absolute path to the file to edit.',
        },
        old_string: {
          type: Type.STRING,
          description: 'The exact text to replace (must be unique in the file).',
        },
        new_string: {
          type: Type.STRING,
          description: 'The replacement text.',
        },
        replace_all: {
          type: Type.BOOLEAN,
          description: 'If true, replace all occurrences of old_string (default false).',
        },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
  },

  Glob: {
    name: 'Glob',
    description: 'Find files matching a glob pattern within a directory.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        pattern: {
          type: Type.STRING,
          description: 'Glob pattern to match (e.g. "**/*.ts").',
        },
        path: {
          type: Type.STRING,
          description: 'Directory to search within (optional, defaults to cwd).',
        },
      },
      required: ['pattern'],
    },
  },

  Grep: {
    name: 'Grep',
    description: 'Search for a text pattern within files.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        pattern: {
          type: Type.STRING,
          description: 'Text or regex pattern to search for.',
        },
        path: {
          type: Type.STRING,
          description: 'Directory or file to search within (optional).',
        },
        include: {
          type: Type.STRING,
          description: 'File glob to include (e.g. "*.ts") (optional).',
        },
      },
      required: ['pattern'],
    },
  },

  Bash: {
    name: 'Bash',
    description: 'Execute a shell command and return its output.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        command: {
          type: Type.STRING,
          description: 'The shell command to execute.',
        },
        description: {
          type: Type.STRING,
          description: 'A human-readable description of what the command does (optional).',
        },
        timeout: {
          type: Type.NUMBER,
          description: 'Timeout in milliseconds (optional).',
        },
      },
      required: ['command'],
    },
  },
};

// ---------------------------------------------------------------------------
// buildGeminiTools — convert allowedTools to Gemini Tool[] format
// ---------------------------------------------------------------------------

/**
 * Builds Gemini-formatted tool definitions from the agent's allowedTools list.
 *
 * - MCP tools (mcp__*) are silently dropped at this point; the caller must have
 *   already called warnMcpToolsDroppedOnce before invoking this.
 * - Unknown builtin names are dropped (no schema available).
 * - Returns undefined when no tools are available (tells SDK not to add tool config).
 */
export function buildGeminiTools(allowedTools: string[]): Tool[] | undefined {
  const builtinNames = allowedTools.filter((t) => !t.startsWith('mcp__'));
  if (builtinNames.length === 0) return undefined;

  const functionDeclarations = builtinNames
    .map((name) => BUILTIN_GEMINI_SCHEMAS[name])
    .filter((s): s is FunctionDeclaration => s !== undefined);

  if (functionDeclarations.length === 0) return undefined;

  return [{ functionDeclarations }];
}

// ---------------------------------------------------------------------------
// toGeminiContents — convert message history to Gemini Content[] format
// ---------------------------------------------------------------------------

/**
 * Converts the system prompt + user prompt + optional prior messages to
 * Gemini's { systemInstruction, contents } format.
 *
 * - System prompt -> systemInstruction (separate config field in Gemini, not a "system" role in contents).
 * - Prior messages with role 'assistant' -> Gemini role 'model'.
 * - Prior messages with role 'system' -> skipped (incorporated into systemInstruction already).
 * - Prior messages with role 'tool' -> skipped (not used in this executor; tool loop is internal).
 * - The new user prompt is appended as the last user turn.
 *
 * Returns a mutable array so the tool loop can push subsequent turns.
 */
export function toGeminiContents(
  systemPrompt: string | undefined,
  userPrompt: string,
  priorMessages?: OllamaChatMessage[],
): {
  systemInstruction: Content | undefined;
  contents: Content[];
} {
  const systemInstruction: Content | undefined = systemPrompt && systemPrompt.trim().length > 0
    ? { parts: [{ text: systemPrompt }] }
    : undefined;

  const contents: Content[] = [];

  if (priorMessages && priorMessages.length > 0) {
    for (const msg of priorMessages) {
      // Skip system messages (already in systemInstruction) and tool role messages
      if (msg.role === 'system' || msg.role === 'tool') continue;

      const geminiRole: 'user' | 'model' = msg.role === 'assistant' ? 'model' : 'user';
      const text = msg.content ?? '';
      contents.push({
        role: geminiRole,
        parts: [{ text }],
      });
    }
  }

  // Append the new user prompt as the final turn
  contents.push({
    role: 'user',
    parts: [{ text: userPrompt }],
  });

  return { systemInstruction, contents };
}

// ---------------------------------------------------------------------------
// Main executor run function
// ---------------------------------------------------------------------------

async function run(
  req: AgentExecutionRequest,
  config: AgentQueryConfig,
): Promise<AgentExecutionResult> {
  // -------------------------------------------------------------------------
  // 1. Resolve agent config
  // -------------------------------------------------------------------------
  const agent = getAgent(req.agentId);
  if (!agent?.externalConfig) {
    throw new Error(`Agent ${req.agentId} has runtime=external but no externalConfig`);
  }
  const extCfg = agent.externalConfig;

  if (extCfg.protocol !== 'google-genai') {
    throw new Error(
      `google-genai-executor invocado com protocol incorreto: "${extCfg.protocol}". ` +
      `Esperado: "google-genai".`,
    );
  }

  // -------------------------------------------------------------------------
  // 2. Warn about MCP tools being dropped (SPEC-005 §8.1 + AC-008)
  // MCP tools are not supported in this executor.
  // -------------------------------------------------------------------------
  warnMcpToolsDroppedOnce({
    agentId: req.agentId,
    runtime: 'external',
    provider: extCfg.provider,
    allowedTools: config.allowedTools,
  });

  // -------------------------------------------------------------------------
  // 3. Resolve API key from Vault (SPEC-005 §8.1, AC-004, AC-007)
  //
  // Two distinct error cases:
  //   a) apiKeyRef absent/empty: agent was saved without configuring credentials
  //      (config is invalid — user must edit the agent).
  //   b) apiKeyRef present but secret was removed from Vault: operational error
  //      (user disconnected Vertex / deleted the secret after saving the agent).
  // -------------------------------------------------------------------------
  if (!extCfg.apiKeyRef || extCfg.apiKeyRef.trim().length === 0) {
    throw new Error(
      `Agent ${req.agentId} (provider ${extCfg.provider}) sem apiKeyRef configurado. ` +
      `Edite o agente em Settings > SubAgents e selecione uma chave do Vault.`,
    );
  }

  const resolvedApiKeyRef = resolveGeminiApiKeyRef(extCfg.apiKeyRef);
  const apiKey = await getSecret(resolvedApiKeyRef);
  if (!apiKey) {
    const refLabel = resolvedApiKeyRef === extCfg.apiKeyRef
      ? `"${extCfg.apiKeyRef}"`
      : `"${extCfg.apiKeyRef}" (resolvido para "${resolvedApiKeyRef}")`;
    throw new Error(
      `Agent ${req.agentId}: secret apontado por apiKeyRef ${refLabel} foi removido do Vault. ` +
      `Reconfigure a credencial em Settings > Vault ou no card de provider correspondente.`,
    );
  }

  // -------------------------------------------------------------------------
  // 4. Create Google GenAI client in express mode (SPEC-005 §8.1)
  // vertexai: true, apiKey: the resolved key.
  // -------------------------------------------------------------------------
  const ai = new GoogleGenAI({ vertexai: true, apiKey });

  // -------------------------------------------------------------------------
  // 5. Build contents and system instruction
  // -------------------------------------------------------------------------
  const { systemInstruction, contents } = toGeminiContents(
    config.systemPrompt,
    req.prompt,
    req.priorMessages,
  );

  // -------------------------------------------------------------------------
  // 6. Build tool declarations
  // -------------------------------------------------------------------------
  const tools = buildGeminiTools(config.allowedTools);
  const toolConfig: ToolConfig | undefined = tools
    ? { functionCallingConfig: { mode: FunctionCallingConfigMode.AUTO } }
    : undefined;

  // -------------------------------------------------------------------------
  // 7. Tool loop (SPEC-005 §8.1)
  //
  // Cardinality rule: each functionCall in turn N has exactly one functionResponse in turn N+1.
  // thoughtSignature: captured when present and re-included in the model part of the next turn.
  // usageMetadata: only the final chunk has it; we keep the last seen value.
  // -------------------------------------------------------------------------
  let toolCallsTotal = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  // thoughtSignature from the current model turn; propagated into the model Part of the next turn.
  let lastThoughtSignature: string | undefined;
  let usageReported = false;
  let finalText = '';
  let apiRequests = 0;

  const maxRounds = agent.maxToolRounds ?? 50;
  const startedAt = Date.now();

  for (let round = 0; round < maxRounds; round++) {
    // Notify watchdog: we are making progress even if this turn produces only tool calls.
    // Without this, a long tool loop with no text output would time out after 3 min.
    req.onActivity?.();
    apiRequests += 1;

    const stream = await ai.models.generateContentStream({
      model: extCfg.model,
      contents,
      config: {
        ...(systemInstruction ? { systemInstruction } : {}),
        ...(tools ? { tools, toolConfig } : {}),
        ...(extCfg.maxTokens ? { maxOutputTokens: extCfg.maxTokens } : {}),
        ...(extCfg.temperature !== undefined ? { temperature: extCfg.temperature } : {}),
        abortSignal: req.abortController.signal,
      },
    });

    let roundText = '';
    // functionCalls accumulated during this streaming turn
    const pendingFunctionCalls: Array<{
      name: string;
      args: Record<string, unknown>;
    }> = [];
    // Reset the signature for this turn; will be set if the model includes one
    let turnThoughtSignature: string | undefined;

    for await (const chunk of stream as AsyncGenerator<GenerateContentResponse>) {
      // ---- Parse parts ----
      for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
        if (part.text) {
          roundText += part.text;
          req.onText?.(part.text);
        }

        if (part.functionCall) {
          const fcName = part.functionCall.name ?? '';
          const fcArgs = (part.functionCall.args ?? {}) as Record<string, unknown>;
          pendingFunctionCalls.push({ name: fcName, args: fcArgs });
          req.onToolUse?.(fcName);
          toolCallsTotal += 1;
        }

        // Capture thoughtSignature when the model includes thinking output.
        // Absence is silent — no warning, no error.
        // SPEC-005 §8.1: re-include in the next turn to preserve reasoning context.
        if (part.thoughtSignature) {
          turnThoughtSignature = part.thoughtSignature;
        }
      }

      // ---- Usage metadata (SPEC-005 §8.1, §10.2) ----
      //
      // Formula EXATA (commentario obrigatorio por SPEC):
      //   inputTokens  = (promptTokenCount ?? 0) + (toolUsePromptTokenCount ?? 0)
      //   outputTokens = (candidatesTokenCount ?? 0) + (thoughtsTokenCount ?? 0)
      //   cacheReadTokens = 0; cacheCreationTokens = 0
      //
      // `cachedContentTokenCount` DELIBERADAMENTE excluido:
      //   O modelo de cache do Google nao mapeia 1:1 com cacheReadTokens do Claude SDK.
      //   Tratar como zero ate haver mapping validado.
      //
      // `totalTokenCount` DELIBERADAMENTE excluido:
      //   Evita dupla contagem (ja e a soma de input + output + cache interno do Google).
      //
      // NAO "consertar" esta logica achando que e bug. Modificar exige nova SPEC.
      const um = chunk.usageMetadata;
      if (um) {
        usageReported = true;
        inputTokens = (um.promptTokenCount ?? 0) + (um.toolUsePromptTokenCount ?? 0);
        outputTokens = (um.candidatesTokenCount ?? 0) + (um.thoughtsTokenCount ?? 0);
      }

      // ---- Fatal finish reasons ----
      const finishReason = chunk.candidates?.[0]?.finishReason;
      if (finishReason && FATAL_FINISH_REASONS.has(String(finishReason))) {
        throw new Error(`Gemini retornou finishReason fatal: ${String(finishReason)}`);
      }
    }

    // Keep the thought signature from this turn for propagation to the next
    lastThoughtSignature = turnThoughtSignature;

    // ---- If no tool calls, the model has produced its final answer ----
    if (pendingFunctionCalls.length === 0) {
      finalText = roundText;
      break;
    }

    // ---- Append model turn with function calls to contents ----
    // Include thoughtSignature in each function-call part if present.
    // SPEC-005 AC-010: "snapshot do payload do turn 2+ contem o signature do turn anterior"
    const modelParts: Part[] = [];
    if (roundText) {
      modelParts.push({ text: roundText });
    }
    for (const fc of pendingFunctionCalls) {
      const fcPart: Part = {
        functionCall: { name: fc.name, args: fc.args },
      };
      // Attach thought signature to preserve reasoning context across turns.
      // When absent (model without thinking), do not set the field — no warning emitted.
      if (lastThoughtSignature) {
        (fcPart as Part & { thoughtSignature?: string }).thoughtSignature = lastThoughtSignature;
      }
      modelParts.push(fcPart);
    }
    contents.push({ role: 'model', parts: modelParts });

    // ---- Execute tool calls and build function responses (cardinality 1:1) ----
    // For each functionCall in turn N, exactly one functionResponse goes into turn N+1.
    const responseParts: Part[] = [];
    for (const fc of pendingFunctionCalls) {
      // executeLocalTool handles Read, Write, Edit, Glob, Grep, Bash.
      // MCP tools have already been dropped by warnMcpToolsDroppedOnce.
      const toolResult = await executeLocalTool(fc.name, fc.args, req.cwd);

      req.onToolUseComplete?.(fc.name, fc.args);

      responseParts.push({
        functionResponse: {
          name: fc.name,
          response: { result: toolResult.result, isError: toolResult.isError },
        },
      });
    }

    // Append user turn with all function responses
    contents.push({ role: 'user', parts: responseParts });
  }

  // -------------------------------------------------------------------------
  // 8. Pricing (SPEC-005 §6, §10.1, §10.2)
  // -------------------------------------------------------------------------
  const durationMs = Date.now() - startedAt;
  const pricing = resolveExternalPricing(extCfg);

  let costUsd: number;
  let costStatus: 'known' | 'unknown' | undefined;
  let tokenStatus: 'reported' | 'not_reported' | undefined;
  let costUnknownReason: 'unknown-pricing' | 'no-usage-reported' | undefined;

  // `usageReported` reflects PRESENCE of usageMetadata in any chunk of the stream.
  // A value of all-zeros in usageMetadata is still considered reported (cache-hit total).
  // Initialized to false; set to true in the loop when any chunk has usageMetadata.
  if (!usageReported) {
    // Provider did not return usage in any chunk.
    tokenStatus = 'not_reported';
    costStatus = 'unknown';
    costUnknownReason = 'no-usage-reported';
    costUsd = 0;
    warnOncePerAgent(req.agentId, 'no-usage-reported', {
      agentId: req.agentId,
      provider: extCfg.provider,
      model: extCfg.model,
      reason: 'no-usage-reported',
    });
  } else if (pricing.status === 'unknown') {
    // Usage reported, but no pricing entry in the catalog for this model.
    tokenStatus = 'reported';
    costStatus = 'unknown';
    costUnknownReason = 'unknown-pricing';
    costUsd = 0;
  } else {
    // Usage reported + pricing known.
    tokenStatus = 'reported';
    costStatus = 'known';
    costUnknownReason = undefined;
    costUsd = calculateCost(pricing.pricingKey, inputTokens, outputTokens, 0, 0);
  }

  logger.info(
    {
      agentId: req.agentId,
      provider: extCfg.provider,
      model: extCfg.model,
      inputTokens,
      outputTokens,
      costUsd,
      costStatus,
      tokenStatus,
      durationMs,
      apiRequests,
      toolCallsTotal,
    },
    'google-genai-executor: completed',
  );

  return {
    output: finalText,
    metrics: {
      inputTokens,
      outputTokens,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      toolUses: toolCallsTotal,
      apiRequests,
      costUsd,
      durationMs,
      costStatus,
      tokenStatus,
      costUnknownReason,
    },
    model: extCfg.model,
    runtime: 'external',
    // MANTER ?? 'unknown' para nao quebrar tipagem opcional do shape compartilhado.
    provider: extCfg.provider ?? 'unknown',
  };
}

export const googleGenAiExecutor: RuntimeExecutor = { run };
