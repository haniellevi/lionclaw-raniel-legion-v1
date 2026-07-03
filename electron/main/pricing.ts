import type { OrchestratorRuntime, OrchestratorProvider, OpenAiCompatiblePreset } from '../../src/types';

// Precos por 1M tokens (em USD)
// Fonte: https://www.anthropic.com/pricing
export const MODEL_PRICING: Record<string, { input: number; output: number; cacheRead: number; cacheCreation: number }> = {
  // Claude (Anthropic SDK): valores INTOCADOS
  'sonnet': { input: 3.00, output: 15.00, cacheRead: 0.30, cacheCreation: 3.75 },
  'opus': { input: 5.00, output: 25.00, cacheRead: 0.50, cacheCreation: 6.25 },
  'haiku': { input: 1.00, output: 5.00, cacheRead: 0.10, cacheCreation: 1.25 },
  // Claude Fable 5 (I7, spec-drive-ux-pack V1): preco publicado oficial.
  // Entrada explicita obrigatoria: sem ela o fallback por keyword ('claude')
  // cairia em pricing de sonnet, subestimando o custo.
  'claude-fable-5': { input: 10.00, output: 50.00, cacheRead: 1.00, cacheCreation: 12.50 },
  'claude-opus-4-8': { input: 5.00, output: 25.00, cacheRead: 0.50, cacheCreation: 6.25 },
  'claude-opus-4-7': { input: 5.00, output: 25.00, cacheRead: 0.50, cacheCreation: 6.25 },
  'claude-opus-4-6': { input: 5.00, output: 25.00, cacheRead: 0.50, cacheCreation: 6.25 },
  'claude-sonnet-4-6': { input: 3.00, output: 15.00, cacheRead: 0.30, cacheCreation: 3.75 },
  'claude-haiku-4-5-20251001': { input: 1.00, output: 5.00, cacheRead: 0.10, cacheCreation: 1.25 },
  // legacy (deprecado, retire em Jun/2026)
  'claude-sonnet-4-5-20250514': { input: 3.00, output: 15.00, cacheRead: 0.30, cacheCreation: 3.75 },
  'claude-sonnet-4-0-20250514': { input: 3.00, output: 15.00, cacheRead: 0.30, cacheCreation: 3.75 },
  'claude-opus-4-0-20250514': { input: 15.00, output: 75.00, cacheRead: 1.50, cacheCreation: 18.75 },
  'claude-haiku-3-5-20241022': { input: 0.80, output: 4.00, cacheRead: 0.08, cacheCreation: 1.00 },

  // OpenAI direto (10 curated models, Sprint 2)
  'gpt-5.5':       { input: 5.00,  output: 30.00,  cacheRead: 0.50,   cacheCreation: 0 },
  'gpt-5.5-pro':   { input: 30.00, output: 180.00, cacheRead: 3.00,   cacheCreation: 0 },
  // Codex CLI models — fonte: developers.openai.com/api/docs/pricing (Maio/2026)
  // Cached input = 10% do input em toda familia gpt-5.x.
  'gpt-5.4':       { input: 2.50,  output: 15.00,  cacheRead: 0.25,   cacheCreation: 0 },
  'gpt-5.4-mini':  { input: 0.75,  output: 4.50,   cacheRead: 0.075,  cacheCreation: 0 },
  'gpt-5.3-codex': { input: 1.75,  output: 14.00,  cacheRead: 0.175,  cacheCreation: 0 },
  'gpt-5.2':       { input: 1.75,  output: 14.00,  cacheRead: 0.175,  cacheCreation: 0 },

  // OpenRouter curated models (prefixo "or:")
  'or:deepseek/deepseek-v4-pro':    { input: 0.435,  output: 0.87,  cacheRead: 0.10,  cacheCreation: 0 },
  'or:deepseek/deepseek-v4-flash':  { input: 0.14,   output: 0.28,  cacheRead: 0.04,  cacheCreation: 0 },
  'or:moonshotai/kimi-k2.6':        { input: 0.7448, output: 4.655, cacheRead: 0,     cacheCreation: 0 },
  'or:moonshotai/kimi-k2-thinking': { input: 0.60,   output: 2.50,  cacheRead: 0,     cacheCreation: 0 },
  'or:qwen/qwen3.6-max-preview':    { input: 1.04,   output: 6.24,  cacheRead: 0,     cacheCreation: 0 },
  'or:qwen/qwen3.6-plus':           { input: 0.325,  output: 1.95,  cacheRead: 0,     cacheCreation: 0 },
  'or:minimax/minimax-m2.7':        { input: 0.30,   output: 1.20,  cacheRead: 0.059, cacheCreation: 0 },
  'or:minimax/minimax-m2.5':        { input: 0.15,   output: 1.15,  cacheRead: 0,     cacheCreation: 0 },
  'or:minimax/minimax-m1':          { input: 0.40,   output: 2.20,  cacheRead: 0,     cacheCreation: 0 },
  'or:z-ai/glm-4.7':                { input: 0.38,   output: 1.74,  cacheRead: 0,     cacheCreation: 0 },
  'or:z-ai/glm-4.7-flash':          { input: 0.06,   output: 0.40,  cacheRead: 0,     cacheCreation: 0 },

  // Defensive aliases: Claude via OpenRouter (rare but possible)
  'or:anthropic/claude-sonnet-4-5': { input: 3.00,  output: 15.00, cacheRead: 0.30, cacheCreation: 3.75 },
  'or:anthropic/claude-opus-4':     { input: 15.00, output: 75.00, cacheRead: 1.50, cacheCreation: 18.75 },
  'or:anthropic/claude-haiku-4-5':  { input: 1.00,  output: 5.00,  cacheRead: 0.10, cacheCreation: 1.25 },

  // Z.ai GLM (direto, runtime claude-compat-sdk, provider zai)
  // Fonte: platform.z.ai/docs/pricing (Mai/2026 — valores aproximados, documentados como tal)
  'glm-4.7':      { input: 0.38,  output: 1.74,  cacheRead: 0, cacheCreation: 0 },
  'glm-4.5-air':  { input: 0.14,  output: 0.56,  cacheRead: 0, cacheCreation: 0 },
  'glm-5.1':      { input: 1.00,  output: 4.00,  cacheRead: 0, cacheCreation: 0 },
  // GLM-5.2: preco PLACEHOLDER (espelha o GLM-5.1) ate o dono confirmar o valor real na Z.ai.
  'glm-5.2':      { input: 1.00,  output: 4.00,  cacheRead: 0, cacheCreation: 0 },
  'glm-5-turbo':  { input: 0.50,  output: 2.00,  cacheRead: 0, cacheCreation: 0 },

  // MiniMax (oficial — platform.minimax.io/document/Pricing)
  // Atualizado para pricing oficial direto MiniMax (substitui valores anteriores
  // derivados de OpenRouter or:minimax/*). Mesmo pricing serve runtime
  // claude-compat-sdk (TokenPlan) e runtime external (pay-as-you-go) — origem unica.
  // NOTA: chaves LOWERCASE porque `calculateCost` faz `model.toLowerCase()` no input.
  // O model.id em CLAUDE_COMPAT_PRESETS continua case original ('MiniMax-M2.7').
  'minimax-m2.7':           { input: 0.30, output: 1.20, cacheRead: 0.06, cacheCreation: 0.375 },
  'minimax-m2.7-highspeed': { input: 0.60, output: 2.40, cacheRead: 0.06, cacheCreation: 0.375 },
  'minimax-m2.5':           { input: 0.30, output: 1.20, cacheRead: 0.03, cacheCreation: 0.375 },
  'minimax-m2.5-highspeed': { input: 0.60, output: 2.40, cacheRead: 0.03, cacheCreation: 0.375 },
  // MiniMax-M3 (lancou 31/05/2026; disponivel via MiniMax Token Plan + pay-as-you-go).
  // Standard tier <=512K (pos-promo de 7 dias; durante a promo input/output caem 50% p/ 0.30/1.20).
  // Tier >512K (input 1.20 / output 4.80) NAO modelado — MODEL_PRICING e flat (mesma limitacao do resto da tabela).
  'minimax-m3':             { input: 0.60, output: 2.40, cacheRead: 0.12, cacheCreation: 0.375 },
  'm2-her':                 { input: 0.30, output: 1.20, cacheRead: 0,    cacheCreation: 0     },

  // ---- SPEC-005 Sprint 1: Direct providers (new entries only) ----

  // DeepSeek direto — api-docs.deepseek.com/quick_start/pricing (Mai/2026)
  // Cache read confirmed. Cache creation (context caching) $0/1M (not charged separately).
  // NOTA: chaves lowercase porque calculateCost normaliza o modelo para lowercase antes do lookup.
  'deepseek-chat':       { input: 0.27,    output: 1.10,  cacheRead: 0.07,    cacheCreation: 0 },
  'deepseek-reasoner':   { input: 0.55,    output: 2.19,  cacheRead: 0.14,    cacheCreation: 0 },
  // DeepSeek V4 (fonte oficial: api-docs.deepseek.com/quick_start/pricing).
  // V4-Pro tem desconto promocional de 75% vigente. Valores abaixo sao o PROMOCIONAL ativo.
  // Pricing original (sem desconto): input cacheMiss $1.74, cacheHit $0.0145, output $3.48.
  // Se/quando o desconto expirar, atualizar para os valores originais.
  'deepseek-v4-flash':   { input: 0.14,    output: 0.28,  cacheRead: 0.0028,  cacheCreation: 0 },
  'deepseek-v4-pro':     { input: 0.435,   output: 0.87,  cacheRead: 0.003625, cacheCreation: 0 },

  // Qwen direto (DashScope international) — alibabacloud.com/help/en/model-studio/models (Mai/2026)
  // qwen3-max: $0.40/$1.20 confirmado no endpoint internacional.
  // qwen3-coder-plus: $1/$5 confirmado (Alibaba Model Studio).
  // qwen3-coder (variante base): pricing nao confirmado; pricingKey: null in catalog.
  'qwen3-max':         { input: 0.40,  output: 1.20,  cacheRead: 0,     cacheCreation: 0 },
  'qwen3-coder-plus':  { input: 1.00,  output: 5.00,  cacheRead: 0,     cacheCreation: 0 },

  // MiniMax pay-as-you-go direto — pricing oficial em platform.minimax.io/document/Pricing
  // ja foi gravado mais acima (minimax-m2.7, minimax-m2.5, *-highspeed, m2-her).
  // Esta linha mantida apenas para retrocompat de configs antigas que usavam pricingKey
  // 'minimax-m2' (Sprint 1). Aponta para o pricing do M2.7 (sucessor natural).
  'minimax-m2':        { input: 0.30,  output: 1.20,  cacheRead: 0.06, cacheCreation: 0.375 },

  // Kimi (Moonshot) — platform.moonshot.ai (oficial).
  // kimi-k2.6: cache hit $0.16, cache miss $0.95, output $4.00. Cache read = cache hit price.
  // kimi-k2-turbo-preview — pricing nao confirmado; pricingKey: null no catalogo.
  'kimi-k2.6':         { input: 0.95,  output: 4.00,  cacheRead: 0.16,  cacheCreation: 0 },

  // Gemini Agent Platform — pricing oficial Google AI / Vertex.
  // Flash Lite Preview 09-2025: confirmado em ai.google.dev/pricing.
  // NOTA: pricing oficial distingue modalidades (texto/img/video vs audio) e tem
  // cache storage por hora. O shape atual de MODEL_PRICING so cobre texto/imagem/video
  // por 1M tokens. Para audio, custo sera SUBESTIMADO (cobramos $0.10 mas real e $0.30).
  // Para storage de cache contextual (cobrado $1/1M por hora), tambem fica fora do calculo.
  // Esses limites estao documentados; tratam-se de aproximacao razoavel para texto/codigo.
  'gemini-2.5-flash-lite-preview-09-2025': { input: 0.10, output: 0.40, cacheRead: 0.01, cacheCreation: 0 },

  // Gemini 2.5 Pro Preview e Gemini 2.5 Flash Preview ficam com pricingKey: null
  // no catalogo ate pricing oficial ser trazido.

  // Kimi nativo (runtime 'kimi', SPEC-011 §6.4/§7) - Moonshot Platform (oficial).
  // Kimi e FULL ASSINATURA (via CLI /login). O modelo subjacente do "Kimi for
  // Coding" e o mesmo kimi-k2.7-code da plataforma Moonshot, cujas rates servem
  // de base para a estimativa PAYG-equivalente da assinatura (decisao 8).
  // Rates kimi-k2.7-code: cache miss (input) $0.95, cache hit (cacheRead) $0.16,
  // output $4.00 (mesma familia k2 do entry 'kimi-k2.6' acima).
  // NOTA: chaves LOWERCASE porque calculateCost normaliza o modelo para lowercase
  // antes do lookup. Nenhuma das duas contem 'opus'/'haiku'/'sonnet'/'claude',
  // entao sem estas entradas calculateCost cairia no fallback zero (L218-220).
  // - 'kimi-for-coding' (assinatura): custo e estimativa PAYG-equivalente, marcada
  //   nao-cobrada via costEstimationKind no executor (igual MiniMax TokenPlan).
  // - 'kimi-k2.7-code': entry de PRECO usado SO como base de custo (KIMI_PRICING_MODEL
  //   remapeia 'kimi-code/kimi-for-coding' para ele no calculo da estimativa).
  'kimi-for-coding': { input: 0.95, output: 4.00, cacheRead: 0.16, cacheCreation: 0 },
  'kimi-k2.7-code':  { input: 0.95, output: 4.00, cacheRead: 0.16, cacheCreation: 0 },
};

// Pricing para OpenAI-compat presets (lion-sdk, provider openai-compatible).
// Keyado por presetId -> model -> pricing entry.
// Fonte: docs oficiais de cada provedor (Mai/2026).
const KIMI_MODEL_PRICING: Record<string, { input: number; output: number; cacheRead: number; cacheCreation: number }> = {
  // Moonshot AI — platform.kimi.ai / platform.kimi.com (Mai/2026)
  'moonshot-v1-8k':    { input: 0.12,   output: 0.12,   cacheRead: 0, cacheCreation: 0 },
  'moonshot-v1-32k':   { input: 0.24,   output: 0.24,   cacheRead: 0, cacheCreation: 0 },
  'moonshot-v1-128k':  { input: 0.81,   output: 0.81,   cacheRead: 0, cacheCreation: 0 },
  'kimi-k2-instruct':  { input: 0.7448, output: 4.655,  cacheRead: 0, cacheCreation: 0 },
};

export const PRESET_MODEL_PRICING: Record<
  string,
  Record<string, { input: number; output: number; cacheRead: number; cacheCreation: number }>
> = {
  kimi: KIMI_MODEL_PRICING,
  'kimi-cn': KIMI_MODEL_PRICING,
  qwen: {
    // Alibaba Cloud — DashScope pricing (Mai/2026)
    'qwen-plus':         { input: 0.40,   output: 1.20,   cacheRead: 0, cacheCreation: 0 },
    'qwen-turbo':        { input: 0.20,   output: 0.60,   cacheRead: 0, cacheCreation: 0 },
    'qwen-max':          { input: 2.40,   output: 9.60,   cacheRead: 0, cacheCreation: 0 },
    'qwen3-235b-a22b':   { input: 0.325,  output: 1.95,   cacheRead: 0, cacheCreation: 0 },
    'qwen3-32b':         { input: 0.20,   output: 0.60,   cacheRead: 0, cacheCreation: 0 },
  },
  deepseek: {
    // DeepSeek — platform.deepseek.com/api-docs (Mai/2026)
    'deepseek-chat':     { input: 0.27,   output: 1.10,   cacheRead: 0.07, cacheCreation: 0 },
    'deepseek-reasoner': { input: 0.55,   output: 2.19,   cacheRead: 0.14, cacheCreation: 0 },
    'deepseek-v3':       { input: 0.27,   output: 1.10,   cacheRead: 0.07, cacheCreation: 0 },
    'deepseek-r1':       { input: 0.55,   output: 2.19,   cacheRead: 0.14, cacheCreation: 0 },
  },
  minimax: {
    // MiniMax — platform.minimaxi.com (Mai/2026)
    'MiniMax-Text-01':   { input: 0.40,   output: 2.20,   cacheRead: 0, cacheCreation: 0 },
    'abab6.5s-chat':     { input: 0.10,   output: 0.10,   cacheRead: 0, cacheCreation: 0 },
    'abab6.5g-chat':     { input: 0.15,   output: 0.15,   cacheRead: 0, cacheCreation: 0 },
    'minimax-m2':        { input: 0.30,   output: 1.20,   cacheRead: 0.059, cacheCreation: 0 },
    // MiniMax-M3 (pay-as-you-go, standard <=512K pos-promo). Lookup e match EXATO por id (sem lowercase),
    // entao a chave precisa casar o model.id do preset openai-compatible ('MiniMax-M3').
    'MiniMax-M3':        { input: 0.60,   output: 2.40,   cacheRead: 0.12,  cacheCreation: 0 },
  },
};

const WEB_SEARCH_COST_PER_REQUEST = 0.01; // $10 per 1,000 searches

/**
 * Compute cost in USD for a model call given token usage.
 *
 * **Funcao canonica de calculo de custo do LionClaw.**
 *
 * **Prefira `result.metrics.costUsd` retornado pelo `executeAgent` quando o
 * fluxo passa pelos executors unificados.** O `cloud-executor.ts` (e demais
 * executors) ja chama esta funcao internamente e expoe o valor pronto em
 * `result.metrics.costUsd`. Recalcular do lado do caller causa double-count
 * (S0.4 corrigiu esse bug no planner regen e S1.1 alinhou o enrich helper).
 *
 * Excecoes legitimas que continuam chamando `calculateCost` diretamente
 * (auditadas em S1.3 e mantidas conscientemente):
 * - `orchestrator.ts` -> chat usa `query()` direto fora do executor unificado
 *   (decisao D5/D6 da SPEC: chat tem fluxo proprio).
 * - `harness-engine.ts` paths local/external -> `ollamaChatWithTools` /
 *   `ollamaChatWithRetry` retornam tokens crus (sem costUsd embutido).
 * - `harness-engine.ts` paths cloud direct (planner/coder/evaluator) -> ainda
 *   usam `query()` + `processAgentStream` direto, sem passar pelo
 *   `executeAgent`. Sprint futura migra esses callsites para o executor
 *   unificado e ai sim eles passam a ler `result.metrics.costUsd`.
 * - Pipeline phases que agregam custo de varias chamadas separadas.
 *
 * @param model - Identificador do modelo (ex: 'claude-sonnet-4-6', 'or:z-ai/glm-4.7')
 * @param inputTokens - Tokens de input totais (incluindo cache; a funcao subtrai)
 * @param outputTokens - Tokens de output
 * @param cacheReadTokens - Tokens lidos do cache (opcional)
 * @param cacheCreationTokens - Tokens gravados no cache (opcional)
 * @param webSearchRequests - Numero de chamadas a web_search (opcional)
 * @returns Custo em USD arredondado a 6 casas decimais
 */
export function calculateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens?: number,
  cacheCreationTokens?: number,
  webSearchRequests?: number,
): number {
  const normalizedModel = model.toLowerCase();

  let pricing = MODEL_PRICING[normalizedModel];

  if (!pricing) {
    if (normalizedModel.includes('opus')) {
      pricing = MODEL_PRICING['opus'];
    } else if (normalizedModel.includes('haiku')) {
      pricing = MODEL_PRICING['haiku'];
    } else if (normalizedModel.includes('sonnet') || normalizedModel.includes('claude')) {
      pricing = MODEL_PRICING['sonnet'];
    } else {
      // Fallback final: zero cost for unknown non-Claude models.
      // The UI uses hasKnownPricing() to show "Custo nao estimado" in this case.
      pricing = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
    }
  }

  let inputCost: number;
  if (cacheReadTokens !== undefined || cacheCreationTokens !== undefined) {
    const pureInput = inputTokens - (cacheReadTokens || 0) - (cacheCreationTokens || 0);
    inputCost = (pureInput / 1_000_000) * pricing.input
      + ((cacheReadTokens || 0) / 1_000_000) * pricing.cacheRead
      + ((cacheCreationTokens || 0) / 1_000_000) * pricing.cacheCreation;
  } else {
    inputCost = (inputTokens / 1_000_000) * pricing.input;
  }

  const outputCost = (outputTokens / 1_000_000) * pricing.output;
  const webCost = (webSearchRequests || 0) * WEB_SEARCH_COST_PER_REQUEST;

  return Math.round((inputCost + outputCost + webCost) * 1_000_000) / 1_000_000;
}

/**
 * Returns true when the model has a known pricing entry or can be matched via
 * Claude keyword fallback (opus / haiku / sonnet / claude).
 * The UI uses this to decide between showing a formatted cost or "Custo nao estimado".
 */
export function hasKnownPricing(model: string): boolean {
  const normalizedModel = model.toLowerCase();
  if (MODEL_PRICING[normalizedModel]) return true;
  if (
    normalizedModel.includes('opus') ||
    normalizedModel.includes('haiku') ||
    normalizedModel.includes('sonnet') ||
    normalizedModel.includes('claude')
  ) {
    return true;
  }
  return false;
}

export function formatCost(costUsd: number): string {
  if (costUsd < 0.01) {
    return `$${costUsd.toFixed(4)}`;
  }
  return `$${costUsd.toFixed(2)}`;
}

export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}K`;
  }
  return String(tokens);
}

export interface PricingCalculateInput {
  runtime: OrchestratorRuntime;
  provider: OrchestratorProvider;
  model: string;
  presetId?: OpenAiCompatiblePreset | string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

/**
 * Wrapper de calculo de custo ciente de runtime/provider.
 *
 * - Local providers (ollama / lmstudio) -> { costUsd: 0 }
 * - OpenAI-compat custom sem entry na tabela -> { costUsd: null }
 * - Tudo mais -> chamar calculateCost e retornar { costUsd: number }
 */
export function pricingCalculate(
  input: PricingCalculateInput,
): { costUsd: number | null } {
  const { runtime, provider, model, presetId, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = input;

  // Local providers: sempre $0
  if (runtime === 'lion-sdk' && (provider === 'ollama' || provider === 'lmstudio')) {
    return { costUsd: 0 };
  }

  // OpenAI-compat preset: tentar lookup na tabela de presets primeiro
  if (provider === 'openai-compatible' && presetId) {
    if (presetId === 'custom') {
      // Custom sem tabela -> omitir custo
      return { costUsd: null };
    }
    const presetTable = PRESET_MODEL_PRICING[presetId];
    if (presetTable) {
      const presetPricing = presetTable[model];
      if (presetPricing) {
        let inputCost: number;
        if (cacheReadTokens !== undefined || cacheCreationTokens !== undefined) {
          const pureInput = inputTokens - (cacheReadTokens || 0) - (cacheCreationTokens || 0);
          inputCost = (pureInput / 1_000_000) * presetPricing.input
            + ((cacheReadTokens || 0) / 1_000_000) * presetPricing.cacheRead
            + ((cacheCreationTokens || 0) / 1_000_000) * presetPricing.cacheCreation;
        } else {
          inputCost = (inputTokens / 1_000_000) * presetPricing.input;
        }
        const outputCost = (outputTokens / 1_000_000) * presetPricing.output;
        const costUsd = Math.round((inputCost + outputCost) * 1_000_000) / 1_000_000;
        return { costUsd };
      }
    }
    // Preset reconhecido mas modelo desconhecido -> omitir custo
    return { costUsd: null };
  }

  // Vertex Gemini: pricing tiered/preview/varies; ate validacao oficial, sem custo estimado.
  // Para habilitar custo no futuro: adicionar entries em MODEL_PRICING e remover este branch.
  if (runtime === 'lion-sdk' && provider === 'vertex-ai') {
    return { costUsd: null };
  }

  // Tudo mais (claude-sdk, codex-sdk, claude-compat-sdk, zai, openrouter, etc)
  const costUsd = calculateCost(model, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens);
  return { costUsd };
}
