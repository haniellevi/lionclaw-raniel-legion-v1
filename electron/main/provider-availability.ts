// SPEC-001 §6: Provider availability & model discovery.
//
// Computes the live "connected?" state for each (runtime, provider) pair the
// router knows about. Connection semantics per provider come straight from
// SPEC §6:
//
//   claude-sdk / anthropic           -> always connected (Rule #1: SDK auth is
//                                       opaque to us). Models come from the
//                                       curated CLAUDE_MODELS constant.
//   claude-compat-sdk / zai          -> connected iff Vault holds the API key
//                                       referenced by orchestratorZaiApiKeyRef.
//                                       NO HTTP probe (Z.ai's anthropic-compat
//                                       endpoint does not reliably expose
//                                       /v1/models). Models come from the
//                                       curated CLAUDE_COMPAT_PRESETS list.
//   codex-sdk / codex                -> connected iff isCodexAvailable() reports
//                                       binary + auth. Models come from CODEX_MODELS.
//   lion-sdk / ollama                -> GET {base}/api/tags returns 2xx; models
//                                       come from the response.
//   lion-sdk / lmstudio              -> GET {base}/v1/models returns 2xx; models
//                                       come from the response.
//   lion-sdk / openai-compatible     -> Vault has the configured api-key ref AND
//                                       GET {base}/v1/models returns 2xx with
//                                       Bearer auth. Models come from the
//                                       response, with the preset's static
//                                       fallback when the response is empty or
//                                       cannot be parsed.
//
// listProviderStatuses() runs all checks concurrently and caches the result for
// 60 seconds (SPEC §6: "Discovery is cached for 60 seconds to avoid flooding").
// IPC handlers in S12 will own the invalidation triggers (provider:connect /
// provider:disconnect / manual provider:check). For this sprint we only expose
// the in-process invalidation hook; wiring is deferred.
//
// All Lion-SDK probes normalize the configured base URL by stripping a trailing
// /v1 or /v1/ before composing the path (SPEC §5 normalization rule).

import { getSetting } from './db';
import { getSecret } from './secrets-vault';
import { isCodexAvailable } from './codex-bridge';
import { createCodexDriver } from './codex-runtime/factory';
import { toFactorySettings } from './codex-runtime/official-config';
import { createLogger } from './logger';
import { CLAUDE_MODELS } from '../../src/constants/claude-models';
import { CODEX_MODELS } from '../../src/constants/codex-models';
import { KIMI_MODELS } from '../../src/constants/kimi-models';
import { CLAUDE_COMPAT_PRESETS } from '../../src/constants/claude-compat-presets';
import { OPENAI_COMPATIBLE_PRESETS } from '../../src/constants/openai-compatible-presets';
import { VERTEX_MODEL_CATALOG } from '../../src/constants/vertex-gemini-models';
import type {
  OrchestratorProvider,
  OrchestratorRuntime,
  OpenAiCompatiblePreset,
} from '../../src/types';

const log = createLogger('provider-availability');

// ---- Public types (SPEC §6) ----

export interface ModelInfo {
  id: string;
  displayName: string;
  /** Effective context window in tokens when the provider reports it. */
  contextWindow?: number;
}

export interface ProviderStatus {
  runtime: OrchestratorRuntime;
  provider: OrchestratorProvider;
  connected: boolean;
  reason?: string;
  models?: ModelInfo[];
}

// ---- Base URL normalization (SPEC §5) ----

/**
 * Strip a trailing /v1 or /v1/ from a base URL so the adapter can safely append
 * /v1/<endpoint> itself. Tolerates user-pasted URLs that already end with /v1.
 *
 * Exported for unit testing.
 */
export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/v1\/?$/, '');
}

// ---- HTTP probe helper ----

const DEFAULT_PROBE_TIMEOUT_MS = 4000;

interface ProbeResult {
  ok: boolean;
  status?: number;
  body?: string;
  error?: string;
}

export interface OpenAiCompatibleProbeResult {
  ok: boolean;
  status?: number;
  url: string;
  models?: ModelInfo[];
  error?: string;
}

/**
 * Minimal GET probe used by Lion-SDK availability checks. Uses the global
 * `fetch` (available in Node 18+; the electron runtime ships a modern Node).
 * Adds a timeout via AbortController so we never block listProviderStatuses on
 * an unreachable provider.
 */
async function probeJsonGet(
  url: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<ProbeResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: opts.headers,
      signal: controller.signal,
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, body: text };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  } finally {
    clearTimeout(timeout);
  }
}

// ---- Response parsers ----

interface OllamaTagsModel { name?: string; model?: string }
interface OllamaTagsResponse { models?: OllamaTagsModel[] }

function parseOllamaTags(body: string): ModelInfo[] {
  try {
    const data = JSON.parse(body) as OllamaTagsResponse;
    if (!data || !Array.isArray(data.models)) return [];
    return data.models
      .map(m => m.name ?? m.model ?? '')
      .filter(id => id.length > 0)
      .map(id => ({ id, displayName: id }));
  } catch (err) {
    log.warn({ err }, 'failed to parse Ollama /api/tags response');
    return [];
  }
}

interface OpenAiModelsModel {
  id?: string;
  context_length?: number;
  context_window?: number;
  max_context_length?: number;
}
interface OpenAiModelsResponse { data?: OpenAiModelsModel[] }

function positiveInteger(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.floor(value);
  return rounded > 0 ? rounded : undefined;
}

function parseOpenAiStyleModels(body: string): ModelInfo[] {
  try {
    const data = JSON.parse(body) as OpenAiModelsResponse;
    if (!data || !Array.isArray(data.data)) return [];
    return data.data
      .map((m) => {
        const id = m.id ?? '';
        if (id.length === 0) return null;
        const contextWindow =
          positiveInteger(m.context_length) ??
          positiveInteger(m.context_window) ??
          positiveInteger(m.max_context_length);
        return { id, displayName: id, ...(contextWindow ? { contextWindow } : {}) };
      })
      .filter((m): m is ModelInfo => m !== null);
  } catch (err) {
    log.warn({ err }, 'failed to parse OpenAI-style /v1/models response');
    return [];
  }
}

function compactBodySnippet(body: string | undefined, maxLength = 260): string {
  if (!body) return '';
  return body.replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function formatOpenAiCompatibleProbeFailure(
  probe: ProbeResult,
  url: string,
  preset?: OpenAiCompatiblePreset,
): string {
  if (probe.error) return `OpenAI-compatible probe failed: ${probe.error}`;

  const status = probe.status ?? 'unknown';
  const bodySnippet = compactBodySnippet(probe.body);
  const bodySuffix = bodySnippet ? ` Resposta: ${bodySnippet}` : '';
  const kimiHint =
    (status === 401 || status === 403) && (preset === 'kimi' || preset === 'kimi-cn')
      ? ' Verifique se a chave e a Base URL sao da mesma plataforma: platform.kimi.ai usa https://api.moonshot.ai; platform.kimi.com usa https://api.moonshot.cn.'
      : '';

  return `OpenAI-compatible returned HTTP ${status} on ${url}.${bodySuffix}${kimiHint}`;
}

export async function probeOpenAiCompatibleModels(
  baseRaw: string,
  apiKey: string,
  preset?: OpenAiCompatiblePreset,
): Promise<OpenAiCompatibleProbeResult> {
  const base = normalizeBaseUrl(baseRaw);
  const url = `${base}/v1/models`;
  const probe = await probeJsonGet(url, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });

  if (!probe.ok) {
    return {
      ok: false,
      status: probe.status,
      url,
      error: formatOpenAiCompatibleProbeFailure(probe, url, preset),
    };
  }

  return {
    ok: true,
    status: probe.status,
    url,
    models: parseOpenAiStyleModels(probe.body ?? ''),
  };
}

interface LmStudioNativeModel {
  type?: string;
  key?: string;
  display_name?: string;
  selected_variant?: string;
  max_context_length?: number;
  loaded_instances?: Array<{
    id?: string;
    config?: {
      context_length?: number;
    };
  }>;
}

interface LmStudioNativeModelsResponse {
  models?: LmStudioNativeModel[];
}

function parseLmStudioNativeModels(body: string): ModelInfo[] {
  try {
    const data = JSON.parse(body) as LmStudioNativeModelsResponse;
    if (!data || !Array.isArray(data.models)) return [];
    const models: ModelInfo[] = [];

    for (const m of data.models) {
      if (m.type && m.type !== 'llm') continue;
      const fallbackContextWindow = positiveInteger(m.max_context_length);
      const baseDisplayName = m.display_name ?? m.key ?? m.selected_variant ?? '';

      const instances = Array.isArray(m.loaded_instances) ? m.loaded_instances : [];
      if (instances.length > 0) {
        for (const instance of instances) {
          const id = instance.id ?? m.selected_variant ?? m.key ?? '';
          if (!id) continue;
          const contextWindow =
            positiveInteger(instance.config?.context_length) ?? fallbackContextWindow;
          models.push({
            id,
            displayName: baseDisplayName || id,
            ...(contextWindow ? { contextWindow } : {}),
          });
        }
        continue;
      }

      const id = m.selected_variant ?? m.key ?? '';
      if (!id) continue;
      models.push({
        id,
        displayName: baseDisplayName || id,
        ...(fallbackContextWindow ? { contextWindow: fallbackContextWindow } : {}),
      });
    }

    return models;
  } catch (err) {
    log.warn({ err }, 'failed to parse LM Studio /api/v1/models response');
    return [];
  }
}

function enrichModelsWithContext(primary: ModelInfo[], metadata: ModelInfo[]): ModelInfo[] {
  if (primary.length === 0 || metadata.length === 0) return primary;
  const byId = new Map(metadata.map((m) => [m.id, m]));
  return primary.map((m) => {
    const meta = byId.get(m.id);
    if (!meta) return m;
    return {
      ...m,
      displayName: m.displayName || meta.displayName,
      contextWindow: m.contextWindow ?? meta.contextWindow,
    };
  });
}

// ---- Static fallbacks per OpenAI-compatible preset ----
//
// SPEC §6 mandates a static fallback "per preset" when /v1/models returns no
// usable list. These are conservative best-effort defaults; the user can still
// type a custom slug in the selector. They MUST NOT be confused with the
// curated catalogs of Claude / Codex / Z.ai which are authoritative.

const KIMI_FALLBACK_MODELS: ModelInfo[] = [
  { id: 'moonshot-v1-8k',   displayName: 'Moonshot v1 8k' },
  { id: 'moonshot-v1-32k',  displayName: 'Moonshot v1 32k' },
  { id: 'moonshot-v1-128k', displayName: 'Moonshot v1 128k' },
];

const OPENAI_COMPAT_FALLBACK_MODELS: Record<OpenAiCompatiblePreset, ModelInfo[]> = {
  kimi: KIMI_FALLBACK_MODELS,
  'kimi-cn': KIMI_FALLBACK_MODELS,
  qwen: [
    { id: 'qwen-plus',  displayName: 'Qwen Plus' },
    { id: 'qwen-max',   displayName: 'Qwen Max' },
    { id: 'qwen-turbo', displayName: 'Qwen Turbo' },
  ],
  deepseek: [
    { id: 'deepseek-chat',     displayName: 'DeepSeek Chat' },
    { id: 'deepseek-reasoner', displayName: 'DeepSeek Reasoner' },
  ],
  minimax: [
    { id: 'abab6.5s-chat', displayName: 'ABAB 6.5s Chat' },
  ],
  custom: [],
};

function fallbackForPreset(preset: OpenAiCompatiblePreset | undefined): ModelInfo[] {
  if (!preset) return [];
  return OPENAI_COMPAT_FALLBACK_MODELS[preset] ?? [];
}

// ---- Per-provider checks ----

async function checkClaudeSdkAnthropic(): Promise<ProviderStatus> {
  return {
    runtime: 'claude-sdk',
    provider: 'anthropic',
    connected: true,
    models: CLAUDE_MODELS.map(m => ({ id: m.id, displayName: m.displayName })),
  };
}

// SPEC-004 §5.5: generalized claude-compat-sdk availability check.
// Resolves the preset from CLAUDE_COMPAT_PRESETS by the provider id and reports
// connected iff the vault has a value for the setting-referenced key. NO HTTP
// probe (the Anthropic-compat endpoints we target — Z.ai and MiniMax Token
// Plan — do not reliably expose /v1/models). The reason strings preserve the
// shape the existing Z.ai tests assert against (`/not configured/i` and
// `/missing from vault/i`).
async function checkClaudeCompatPreset(
  provider: OrchestratorProvider,
): Promise<ProviderStatus> {
  const preset = CLAUDE_COMPAT_PRESETS.find(p => p.id === provider);
  if (!preset) {
    return {
      runtime: 'claude-compat-sdk',
      provider,
      connected: false,
      reason: `Claude-compat preset desconhecido para provider="${provider}".`,
    };
  }
  const settingKey = `orchestrator_${provider}_api_key_ref`;
  const vaultRef = getSetting(settingKey);
  const models = preset.models.map(m => ({ id: m.id, displayName: m.displayName }));
  if (!vaultRef) {
    return {
      runtime: 'claude-compat-sdk',
      provider,
      connected: false,
      reason: `${preset.displayName} API key reference not configured (${settingKey}).`,
      models,
    };
  }
  const apiKey = await getSecret(vaultRef);
  if (!apiKey) {
    return {
      runtime: 'claude-compat-sdk',
      provider,
      connected: false,
      reason: `${preset.displayName} API key missing from vault (ref=${vaultRef}).`,
      models,
    };
  }
  return {
    runtime: 'claude-compat-sdk',
    provider,
    connected: true,
    models,
  };
}

async function checkCodexSdk(): Promise<ProviderStatus> {
  try {
    const status = await isCodexAvailable();
    if (!status.installed) {
      return {
        runtime: 'codex-sdk',
        provider: 'codex',
        connected: false,
        reason: 'Codex CLI binary not found.',
      };
    }
    if (!status.authenticated) {
      return {
        runtime: 'codex-sdk',
        provider: 'codex',
        connected: false,
        reason: 'Codex CLI is installed but not authenticated (run `codex login`).',
      };
    }
    return {
      runtime: 'codex-sdk',
      provider: 'codex',
      connected: true,
      models: CODEX_MODELS.map(m => ({ id: m.slug, displayName: m.label })),
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      runtime: 'codex-sdk',
      provider: 'codex',
      connected: false,
      reason: `Codex availability check failed: ${message}`,
    };
  }
}

// SPEC-011 §5: Codex OFFICIAL driver health probe, ALONGSIDE the existing checkCodexSdk() bridge
// probe (both coexist so the panel shows bridge health AND official-driver health). Routes through
// the CodexDriverFactory so the reported reason reflects the ACTIVE driver/implementation. With the
// flag OFF (default) the factory resolves the legacy bridge and this reports the same CLI health,
// labeled implementation:'legacy-bridge'.
async function checkCodexOfficial(): Promise<ProviderStatus> {
  try {
    const availability = await createCodexDriver(toFactorySettings()).isAvailable();
    if (!availability.installed) {
      return {
        runtime: 'codex-sdk',
        provider: 'codex-official',
        connected: false,
        reason: `Codex official driver (${availability.implementation}): CLI binary not found.`,
      };
    }
    if (!availability.authenticated) {
      return {
        runtime: 'codex-sdk',
        provider: 'codex-official',
        connected: false,
        reason: `Codex official driver (${availability.implementation}): installed but not authenticated (run \`codex login\`).`,
      };
    }
    return {
      runtime: 'codex-sdk',
      provider: 'codex-official',
      connected: true,
      models: CODEX_MODELS.map(m => ({ id: m.slug, displayName: m.label })),
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      runtime: 'codex-sdk',
      provider: 'codex-official',
      connected: false,
      reason: `Codex official availability check failed: ${message}`,
    };
  }
}

// SPEC-011 §5 / §6.5 / §10: Kimi CLI-native availability probe.
//
// Mirrors checkCodexOfficial(): routes through the real isKimiAvailable()
// (binary resolution + isLoggedIn subscription detection) so the External
// Providers panel AND the orchestrator picker reflect live state. Kimi is FULL
// SUBSCRIPTION: connected iff the kimi binary is installed AND the user is
// authenticated via subscription /login. The models list is what lets
// OrchestratorSelector expose the Kimi model picker once connected.
//
// The probe is loaded lazily so the kimi-agent-sdk is not pulled eagerly into the
// module graph when the user never selects Kimi.
async function checkKimiSdk(): Promise<ProviderStatus> {
  try {
    const { isKimiAvailable } = await import('./agent-runtime/kimi-availability');
    const availability = await isKimiAvailable();
    if (!availability.installed) {
      return {
        runtime: 'kimi-sdk',
        provider: 'kimi',
        connected: false,
        reason: 'Kimi CLI nao encontrado.',
      };
    }
    if (!availability.authenticated && availability.authMode === 'none') {
      return {
        runtime: 'kimi-sdk',
        provider: 'kimi',
        connected: false,
        reason:
          'Kimi instalado mas nao autenticado (faca login no CLI por assinatura).',
      };
    }
    // authMode 'subscription' (logged in) counts as connected: Kimi is full
    // subscription and the runtime can service requests via the /login session.
    return {
      runtime: 'kimi-sdk',
      provider: 'kimi',
      connected: true,
      models: KIMI_MODELS.map(m => ({ id: m.slug, displayName: m.label })),
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      runtime: 'kimi-sdk',
      provider: 'kimi',
      connected: false,
      reason: `Kimi availability check failed: ${message}`,
    };
  }
}

async function checkLionOllama(): Promise<ProviderStatus> {
  const baseRaw = getSetting('orchestrator_ollama_base_url');
  if (!baseRaw) {
    return {
      runtime: 'lion-sdk',
      provider: 'ollama',
      connected: false,
      reason: 'Ollama base URL not configured (orchestrator_ollama_base_url).',
    };
  }
  const base = normalizeBaseUrl(baseRaw);
  const url = `${base}/api/tags`;
  const probe = await probeJsonGet(url);
  if (!probe.ok) {
    return {
      runtime: 'lion-sdk',
      provider: 'ollama',
      connected: false,
      reason: probe.error
        ? `Ollama probe failed: ${probe.error}`
        : `Ollama returned HTTP ${probe.status ?? 'unknown'} on ${url}.`,
    };
  }
  return {
    runtime: 'lion-sdk',
    provider: 'ollama',
    connected: true,
    models: parseOllamaTags(probe.body ?? ''),
  };
}

async function checkLionLmStudio(): Promise<ProviderStatus> {
  const baseRaw = getSetting('orchestrator_lmstudio_base_url');
  if (!baseRaw) {
    return {
      runtime: 'lion-sdk',
      provider: 'lmstudio',
      connected: false,
      reason: 'LM Studio base URL not configured (orchestrator_lmstudio_base_url).',
    };
  }
  const base = normalizeBaseUrl(baseRaw);
  const url = `${base}/v1/models`;
  const probe = await probeJsonGet(url);
  if (!probe.ok) {
    return {
      runtime: 'lion-sdk',
      provider: 'lmstudio',
      connected: false,
      reason: probe.error
        ? `LM Studio probe failed: ${probe.error}`
        : `LM Studio returned HTTP ${probe.status ?? 'unknown'} on ${url}.`,
    };
  }
  const nativeProbe = await probeJsonGet(`${base}/api/v1/models`);
  const openAiModels = parseOpenAiStyleModels(probe.body ?? '');
  const nativeModels = nativeProbe.ok
    ? parseLmStudioNativeModels(nativeProbe.body ?? '')
    : [];
  return {
    runtime: 'lion-sdk',
    provider: 'lmstudio',
    connected: true,
    models: enrichModelsWithContext(openAiModels, nativeModels),
  };
}

async function checkLionOpenAiCompatible(): Promise<ProviderStatus> {
  const baseRaw = getSetting('orchestrator_openai_compat_base_url');
  const vaultRef = getSetting('orchestrator_openai_compat_api_key_ref');
  const presetRaw = getSetting('orchestrator_openai_compat_preset');
  const preset = (presetRaw as OpenAiCompatiblePreset | undefined) ?? undefined;
  const isKnownPreset = preset
    ? OPENAI_COMPATIBLE_PRESETS.some(p => p.id === preset)
    : false;
  const presetSafe: OpenAiCompatiblePreset | undefined = isKnownPreset ? preset : undefined;

  if (!vaultRef) {
    return {
      runtime: 'lion-sdk',
      provider: 'openai-compatible',
      connected: false,
      reason: 'OpenAI-compatible API key reference not configured.',
    };
  }
  if (!baseRaw) {
    return {
      runtime: 'lion-sdk',
      provider: 'openai-compatible',
      connected: false,
      reason: 'OpenAI-compatible base URL not configured.',
    };
  }
  const apiKey = await getSecret(vaultRef);
  if (!apiKey) {
    return {
      runtime: 'lion-sdk',
      provider: 'openai-compatible',
      connected: false,
      reason: `OpenAI-compatible API key missing from vault (ref=${vaultRef}).`,
    };
  }
  const probe = await probeOpenAiCompatibleModels(baseRaw, apiKey, presetSafe);
  if (!probe.ok) {
    return {
      runtime: 'lion-sdk',
      provider: 'openai-compatible',
      connected: false,
      reason: probe.error,
    };
  }
  const discovered = probe.models ?? [];
  const models = discovered.length > 0 ? discovered : fallbackForPreset(presetSafe);
  return {
    runtime: 'lion-sdk',
    provider: 'openai-compatible',
    connected: true,
    models,
  };
}

// SPEC-003 §8: lion-sdk / vertex-ai availability check.
//
// Important: this MUST NOT do an HTTP probe. Settings UI calls
// listProviderStatuses() frequently, Gemini calls can bill tokens or hit
// quota, and some preview models are project/region gated. Active validation
// is performed only by the explicit `provider:test-vertex-ai` IPC handler.
async function checkLionVertexAi(): Promise<ProviderStatus> {
  const vaultRef = getSetting('orchestrator_vertex_api_key_ref');
  if (!vaultRef) {
    return {
      runtime: 'lion-sdk',
      provider: 'vertex-ai',
      connected: false,
      reason: 'API key not configured (orchestrator_vertex_api_key_ref).',
    };
  }
  const apiKey = await getSecret(vaultRef);
  if (!apiKey) {
    return {
      runtime: 'lion-sdk',
      provider: 'vertex-ai',
      connected: false,
      reason: `API key missing from vault (ref=${vaultRef}).`,
    };
  }
  return {
    runtime: 'lion-sdk',
    provider: 'vertex-ai',
    connected: true,
    models: VERTEX_MODEL_CATALOG.map(m => ({
      id: m.id,
      displayName: m.displayName,
      contextWindow: m.contextWindow,
    })),
  };
}

// ---- Public API ----

/**
 * Run the availability check for a single (runtime, provider) pair without
 * touching the cache. IPC handlers in S12 will call this for the "Test
 * connection" buttons on the External Providers panel.
 */
export async function checkProvider(
  runtime: OrchestratorRuntime,
  provider: OrchestratorProvider,
): Promise<ProviderStatus> {
  if (runtime === 'claude-sdk' && provider === 'anthropic') return checkClaudeSdkAnthropic();
  if (runtime === 'claude-compat-sdk') return checkClaudeCompatPreset(provider);
  if (runtime === 'codex-sdk' && provider === 'codex') return checkCodexSdk();
  if (runtime === 'codex-sdk' && provider === 'codex-official') return checkCodexOfficial();
  if (runtime === 'kimi-sdk' && provider === 'kimi') return checkKimiSdk();
  if (runtime === 'lion-sdk' && provider === 'ollama') return checkLionOllama();
  if (runtime === 'lion-sdk' && provider === 'lmstudio') return checkLionLmStudio();
  if (runtime === 'lion-sdk' && provider === 'openai-compatible') return checkLionOpenAiCompatible();
  if (runtime === 'lion-sdk' && provider === 'vertex-ai') return checkLionVertexAi();
  return {
    runtime,
    provider,
    connected: false,
    reason: `Unsupported (runtime, provider) pair: ${runtime} / ${provider}.`,
  };
}

// ---- Cache (60s TTL, SPEC §6) ----

interface CacheEntry {
  expiresAt: number;
  promise: Promise<ProviderStatus[]>;
}

const CACHE_TTL_MS = 60_000;
let cacheEntry: CacheEntry | null = null;

/**
 * Returns the availability status for every (runtime, provider) pair the
 * router supports, cached for 60 seconds. Subsequent calls within the TTL
 * receive the SAME promise (so concurrent callers fan-in to a single probe
 * burst). After the TTL expires the next call triggers a fresh round.
 */
export async function listProviderStatuses(): Promise<ProviderStatus[]> {
  const now = Date.now();
  if (cacheEntry && cacheEntry.expiresAt > now) {
    return cacheEntry.promise;
  }
  const promise = (async () => {
    // SPEC-004 §5.5: claude-compat-sdk is now multi-preset (Z.ai + MiniMax).
    // Iterate over every preset registered in CLAUDE_COMPAT_PRESETS so adding a
    // new compat host (append-only entry in the constants file) automatically
    // produces a status entry — no edit here required.
    const compatResults = await Promise.all(
      CLAUDE_COMPAT_PRESETS.map(p => checkClaudeCompatPreset(p.id)),
    );
    const results = await Promise.all([
      checkProvider('claude-sdk',        'anthropic'),
      checkProvider('codex-sdk',         'codex'),
      checkProvider('lion-sdk',          'ollama'),
      checkProvider('lion-sdk',          'lmstudio'),
      checkProvider('lion-sdk',          'openai-compatible'),
      checkProvider('lion-sdk',          'vertex-ai'),
      // SPEC-011 §10: appended to the tail so the kimi entry lands in
      // results.slice(1) and preserves the results[0] claude-sdk-first ordering
      // the spread below depends on.
      checkProvider('kimi-sdk',          'kimi'),
      // SPEC-011 §5: Codex official-driver health probe, ALONGSIDE the codex (bridge) entry above.
      // Also appended to the tail so it lands in results.slice(1).
      checkProvider('codex-sdk',         'codex-official'),
    ]);
    return [results[0], ...compatResults, ...results.slice(1)];
  })();
  cacheEntry = {
    expiresAt: now + CACHE_TTL_MS,
    promise,
  };
  // If the underlying promise rejects, drop the cache so the next caller can
  // retry. Connected providers are recomputed on the next TTL boundary.
  promise.catch(() => {
    if (cacheEntry && cacheEntry.promise === promise) {
      cacheEntry = null;
    }
  });
  return promise;
}

/**
 * Drop the cached statuses. S12 IPC handlers will call this on
 * provider:connect, provider:disconnect, and manual provider:check. Exposed
 * here so the wiring can land later without touching this module.
 */
export function invalidateProviderStatusCache(): void {
  cacheEntry = null;
}

// ---- Internals exposed for tests ----

export const __internal = {
  parseOllamaTags,
  parseOpenAiStyleModels,
  parseLmStudioNativeModels,
  enrichModelsWithContext,
  fallbackForPreset,
  CACHE_TTL_MS,
};
