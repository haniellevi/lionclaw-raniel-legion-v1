/**
 * SPEC-002 §5.7 / §5.8.
 * Heuristica v1: chars/4 como estimativa de tokens.
 * Tabela de context window por model id (fallback conservador: 32768).
 */

/** Aproximacao simples: 1 token ~= 4 caracteres. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Context window por model id (substring match, case-insensitive). */
const CONTEXT_TABLE: ReadonlyArray<readonly [string, number]> = [
  // Qwen
  ['qwen2.5:27b', 130000],
  ['qwen2.5-72b', 131072],
  ['qwen2.5-32b', 131072],
  ['qwen2.5-14b', 131072],
  ['qwen2.5-7b', 131072],
  ['qwen2.5', 131072],
  ['qwen', 131072],
  // Llama 3.x
  ['llama-3.3', 131072],
  ['llama-3.2', 131072],
  ['llama-3.1', 131072],
  ['llama3', 131072],
  ['llama-3', 131072],
  // DeepSeek
  ['deepseek-r1', 131072],
  ['deepseek-v3', 131072],
  ['deepseek-coder', 128000],
  ['deepseek', 128000],
  // Mistral / Mixtral
  ['mistral-small', 131072],
  ['mistral-large', 131072],
  ['mixtral', 32768],
  ['mistral', 32768],
  // Gemma
  ['gemma3', 131072],
  ['gemma2', 8192],
  ['gemma', 8192],
  // Phi
  ['phi-4', 16384],
  ['phi3.5', 131072],
  ['phi3', 131072],
  // Command R
  ['command-r-plus', 131072],
  ['command-r', 131072],
  // StarCoder
  ['starcoder2', 16384],
  ['starcoder', 8192],
  // SPEC-003 §10.3 lines 695-727: Vertex Gemini catalog.
  // All 10 models have a 1,048,576-token input context window.
  ['gemini-3.1-pro-preview-customtools', 1048576],
  ['gemini-3.1-pro-preview', 1048576],
  ['gemini-3-pro-preview', 1048576],
  ['gemini-3-flash-preview', 1048576],
  ['gemini-3.1-flash-lite', 1048576],
  ['gemini-2.5-pro', 1048576],
  ['gemini-2.5-flash-lite', 1048576],
  ['gemini-2.5-flash', 1048576],
  ['gemini-2.0-flash-lite', 1048576],
  ['gemini-2.0-flash', 1048576],
];

/**
 * Retorna o context window estimado do modelo.
 * Faz substring match case-insensitive na tabela acima.
 * Fallback conservador: 32768.
 */
export function getMaxContext(_provider: string, model: string): number {
  const lower = model.toLowerCase();
  for (const [key, ctx] of CONTEXT_TABLE) {
    if (lower.includes(key)) return ctx;
  }
  return 32768;
}
