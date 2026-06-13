/**
 * external-executor.ts
 *
 * Runs an agent via an external OpenAI-compatible HTTP API
 * (OpenRouter, OpenAI direct, or any compatible endpoint).
 * Extracted from pipeline-engine.spawnAgent lines 1609-1705.
 *
 * Does NOT import from pipeline-engine, harness-engine, or security-audit-runner.
 * Watchdog callbacks are already injected by execute.ts before calling run().
 *
 * SPEC-005 Sprint 2: adds protocol dispatch, baseUrl guard, resolveExternalPricing,
 * MCP warning, and the 3 new cost/token status fields in the result.
 */

import { createLogger } from '../logger';
import {
  resolveExternalAuth,
  ollamaChatWithRetry,
  computePricingKey,
  mapReasoningParams,
  isContextLengthError,
  resolveExternalPricing,
} from './external-http';
import { calculateCost } from '../pricing';
import { getAgent } from '../db';
import { warnMcpToolsDroppedOnce, warnOncePerAgent } from './mcp-warning';
import { googleGenAiExecutor } from './google-genai-executor';
import type { AgentQueryConfig } from '../agent-config-resolver';
import type { RuntimeExecutor, AgentExecutionRequest, AgentExecutionResult } from './types';
import { builtinToolsToOllamaSchemas } from './tool-schemas';

const logger = createLogger('external-executor');

async function run(
  req: AgentExecutionRequest,
  config: AgentQueryConfig,
): Promise<AgentExecutionResult> {
  const agentRecord = getAgent(req.agentId);
  if (!agentRecord?.externalConfig) {
    throw new Error(`Agent ${req.agentId} has runtime=external but no externalConfig`);
  }

  const extCfg = agentRecord.externalConfig;

  // -------------------------------------------------------------------------
  // Protocol dispatch — SPEC-005 §7.1 + Sprint 2.2.1
  // -------------------------------------------------------------------------
  const protocol = extCfg.protocol ?? 'openai-compatible';

  if (protocol === 'google-genai') {
    return googleGenAiExecutor.run(req, config);
  }

  // -------------------------------------------------------------------------
  // Branch openai-compatible (OpenRouter, OpenAI, Custom + Kimi/DeepSeek/Qwen/MiniMax)
  // -------------------------------------------------------------------------

  // MCP warning: detectar e logar UMA vez por agente antes de qualquer fetch.
  // SPEC-005 §7.2 + Sprint 2.2.2.
  warnMcpToolsDroppedOnce({
    agentId: req.agentId,
    runtime: 'external',
    provider: extCfg.provider,
    allowedTools: config.allowedTools,
  });

  // Guard de baseUrl: obrigatoria para openai-compatible.
  // SPEC-005 §7.2 + Sprint 2.2.1.
  if (!extCfg.baseUrl || extCfg.baseUrl.trim().length === 0) {
    throw new Error(
      `Agent ${req.agentId} (provider ${extCfg.provider}) sem baseUrl. ` +
      `Custom OpenAI-compatible exige baseUrl; presets devem preencher a partir de PROVIDER_PRESETS.`,
    );
  }

  const authHeaders = await resolveExternalAuth(extCfg);
  const reasoningParams = mapReasoningParams(
    config.effort,
    config.thinking,
    config.thinkingBudget,
    extCfg.provider,
    extCfg.model,
  );
  const ollamaTools = builtinToolsToOllamaSchemas(config.allowedTools);
  const startedAt = Date.now();

  logger.info(
    { agentId: req.agentId, provider: extCfg.provider, model: extCfg.model },
    'external-executor: running agent',
  );

  let extResult: Awaited<ReturnType<typeof ollamaChatWithRetry>>;
  try {
    extResult = await ollamaChatWithRetry(
      extCfg.baseUrl,
      extCfg.model,
      config.systemPrompt,
      req.prompt,
      ollamaTools,
      {
        cwd: req.cwd,
        // Callbacks are already watchdog-wrapped by execute.ts
        onText: req.onText,
        onTextDelta: req.onText,
        onToolUse: (record) => {
          req.onToolUse?.(record.tool);
          let parsedInput: unknown = record.input;
          if (typeof record.input === 'string') {
            try { parsedInput = JSON.parse(record.input); } catch { parsedInput = null; }
          }
          req.onToolUseComplete?.(record.tool, parsedInput);
        },
        provider: extCfg.provider,
        authHeaders,
        maxTokens: extCfg.maxTokens,
        streaming: true,
        extraBodyParams: reasoningParams,
        maxRounds: agentRecord.maxToolRounds ?? 50,
        priorMessages: req.priorMessages,
      },
    );
  } catch (err) {
    const errMsg = (err as Error).message || '';
    if (isContextLengthError(errMsg)) {
      throw new Error(
        `Contexto excedido para modelo ${extCfg.model}. Considere usar um modelo com janela maior.`,
      );
    }
    throw err;
  }

  const durationMs = Date.now() - startedAt;

  // -------------------------------------------------------------------------
  // Pricing + tokenStatus + costStatus (SPEC-005 §6, §10.1 + Sprint 2.2.1)
  // -------------------------------------------------------------------------
  //
  // IMPORTANTE: usageReported detecta PRESENCA do campo usage no payload,
  // NAO valor zero. Zero pode ser cache hit total legitimo.
  // ollama-client expoe usageReported: boolean para esta distincao.
  // Para providers legados (openrouter/openai/openai-compatible) com streaming +
  // include_usage: true, usageReported sera true (eles sempre reportam).
  //
  // Para providers existentes (openrouter/openai/openai-compatible),
  // pricing.status === 'known' SEMPRE — comportamento byte-identico ao atual.

  const pricing = resolveExternalPricing(extCfg);
  const reportedCostUsd = extResult.reportedCostUsd;

  let costUsd: number;
  let costStatus: 'known' | 'unknown' | undefined;
  let tokenStatus: 'reported' | 'not_reported' | undefined;
  let costUnknownReason: 'unknown-pricing' | 'no-usage-reported' | undefined;

  const usageReported: boolean = extResult.usageReported ?? false;

  if (!usageReported) {
    // Provider nao retornou usage no payload.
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
    // Usage reportado mas sem pricing no catalogo.
    tokenStatus = 'reported';
    costStatus = 'unknown';
    costUnknownReason = 'unknown-pricing';
    costUsd = 0;
  } else {
    // Usage reportado + pricing conhecido.
    tokenStatus = 'reported';
    costStatus = 'known';
    costUnknownReason = undefined;
    if (reportedCostUsd !== undefined && reportedCostUsd > 0) {
      costUsd = reportedCostUsd;
    } else {
      costUsd = calculateCost(
        pricing.pricingKey,
        extResult.promptTokens,
        extResult.tokensUsed,
        extResult.cacheHitTokens ?? 0,
        0,
      );
    }
  }

  return {
    output: extResult.content,
    metrics: {
      inputTokens: extResult.promptTokens,
      outputTokens: extResult.tokensUsed,
      cacheReadTokens: extResult.cacheHitTokens ?? 0,
      cacheCreationTokens: 0,
      toolUses: extResult.toolCalls.length,
      apiRequests: extResult.apiRequests,
      costUsd,
      durationMs,
      costStatus,
      tokenStatus,
      costUnknownReason,
    },
    model: extCfg.model,
    runtime: 'external',
    // MANTER ?? 'unknown' para nao quebrar tipagem opcional do shape compartilhado.
    // NAO remover este fallback (SPEC-005 Sprint 2.2.5).
    provider: extCfg.provider ?? 'unknown',
    toolCalls: extResult.toolCalls,
  };
}

export const externalExecutor: RuntimeExecutor = { run };
