// SPEC-003 §6: Vertex Gemini curated model catalog.
//
// Static catalog because model listing by API key varies by project, region,
// preview access, and endpoint mode. The 10 entries below come from the
// official Gemini Enterprise Agent Platform / Vertex AI model pages and are
// the SINGLE source of truth -- imported by:
//   - electron/main/provider-availability.ts (checkLionVertexAi)
//   - src/lib/orchestrator-options.ts        (UI option groups)
//   - electron/main/lion-sdk/adapters/google-genai.ts (Sprint 2)
//
// Default model is `gemini-3-flash-preview` (SPEC §6 line 271): the official
// quickstart's choice -- Gemini 3, function calling, 1M-token input, lower
// latency than Pro.
//
// PURE module: no imports from `electron/main/**` and no Node.js APIs, so the
// renderer can pull it without breaking the Vite bundle.

export type VertexModelStage =
  | 'Public preview'
  | 'Preview'
  | 'Current'
  | 'Current legacy';

export interface VertexModelEntry {
  /** Slug sent to the Vertex Gemini endpoint. */
  id: string;
  /** Human-readable label shown in selector dropdowns. */
  displayName: string;
  /** Lifecycle stage per the official Vertex / Gemini Enterprise model page. */
  stage: VertexModelStage;
  /** Input context window in tokens. */
  contextWindow: number;
  /** Maximum output tokens per response. */
  outputCap: number;
}

/**
 * Canonical Vertex Gemini catalog (SPEC-003 §6 lines 281-292).
 *
 * All entries support function calling. Image-generation, Live API, embedding,
 * Veo, Imagen, Lyria, and Vertex Model Garden partner models are intentionally
 * excluded from first release (SPEC §6 lines 294-300).
 */
export const VERTEX_MODEL_CATALOG: VertexModelEntry[] = [
  {
    id: 'gemini-3.1-pro-preview',
    displayName: 'Gemini 3.1 Pro Preview',
    stage: 'Public preview',
    contextWindow: 1048576,
    outputCap: 65536,
  },
  {
    id: 'gemini-3.1-pro-preview-customtools',
    displayName: 'Gemini 3.1 Pro Custom Tools Preview',
    stage: 'Public preview',
    contextWindow: 1048576,
    outputCap: 65536,
  },
  {
    id: 'gemini-3-pro-preview',
    displayName: 'Gemini 3 Pro Preview',
    stage: 'Preview',
    contextWindow: 1048576,
    outputCap: 65536,
  },
  {
    id: 'gemini-3-flash-preview',
    displayName: 'Gemini 3 Flash Preview',
    stage: 'Preview',
    contextWindow: 1048576,
    outputCap: 65536,
  },
  {
    id: 'gemini-3.1-flash-lite',
    displayName: 'Gemini 3.1 Flash-Lite',
    stage: 'Current',
    contextWindow: 1048576,
    outputCap: 65535,
  },
  {
    id: 'gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro',
    stage: 'Current',
    contextWindow: 1048576,
    outputCap: 65535,
  },
  {
    id: 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    stage: 'Current',
    contextWindow: 1048576,
    outputCap: 65535,
  },
  {
    id: 'gemini-2.5-flash-lite',
    displayName: 'Gemini 2.5 Flash-Lite',
    stage: 'Current',
    contextWindow: 1048576,
    outputCap: 65535,
  },
  {
    id: 'gemini-2.0-flash',
    displayName: 'Gemini 2.0 Flash',
    stage: 'Current legacy',
    contextWindow: 1048576,
    outputCap: 8192,
  },
  {
    id: 'gemini-2.0-flash-lite',
    displayName: 'Gemini 2.0 Flash-Lite',
    stage: 'Current legacy',
    contextWindow: 1048576,
    outputCap: 8192,
  },
];

/** Default model slug used when settings have no Vertex selection yet. */
export const VERTEX_DEFAULT_MODEL = 'gemini-3-flash-preview';

/** Lookup helper. Returns undefined when the slug is not in the catalog. */
export function findVertexModel(id: string): VertexModelEntry | undefined {
  return VERTEX_MODEL_CATALOG.find(m => m.id === id);
}
