// SPEC-001 §7: Orchestrator selection resolver.
//
// Reads orchestrator_* keys from settings, validates compatibility between the
// resolved runtime and any caller-provided model id, resolves base URL / API
// key dependencies for runtimes that need them, and returns a fully populated
// OrchestratorSelection ready to be passed to the router (S5) and to the
// individual runtime executors (S9 / S10 / S11).
//
// Rules implemented (numbered per SPEC §7):
//   1. Read orchestrator_* settings; fall back to default_model with runtime
//      inference if the runtime/provider/model triple is incomplete.
//   2. requestedModel (if provided) must belong to the resolved runtime.
//      Cross-runtime requests throw InvalidOrchestratorSelectionError.
//   3. agentModel influences subagent dispatch only; main-chat runtime is
//      derived from settings, not from the agent.
//   4. claude-compat-sdk / zai: resolve apiKey from vault via
//      orchestratorZaiApiKeyRef. Throw when missing.
//   5. lion-sdk: resolve baseUrl from the matching settings key (ollama /
//      lmstudio / openai-compatible). Throw when missing.
//   6. lion-sdk / openai-compatible: also resolve apiKey via the vault key
//      reference stored under orchestratorOpenAiCompatApiKeyRef. Throw when
//      missing.
//   7. The resolver is never invoked for the pipeline runtime. Callers (chat
//      router) enforce this; pipelines have their own runtime resolution.

import { getSetting } from './db';
import { getSecret } from './secrets-vault';
import { CLAUDE_MODELS, CLAUDE_DEFAULT_MODEL } from '../../src/constants/claude-models';
import { CODEX_MODELS, CODEX_DEFAULT_MODEL } from '../../src/constants/codex-models';
import { KIMI_MODELS, KIMI_DEFAULT_MODEL } from '../../src/constants/kimi-models';
import { CLAUDE_COMPAT_PRESETS } from '../../src/constants/claude-compat-presets';
import type {
  OrchestratorProvider,
  OrchestratorRuntime,
} from '../../src/types';

// ---- Public types ----

export class InvalidOrchestratorSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidOrchestratorSelectionError';
  }
}

export interface OrchestratorSelection {
  runtime: OrchestratorRuntime;
  provider: OrchestratorProvider;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  // SPEC-003 §10.2 lines 685-697: populated only for lion-sdk / vertex-ai.
  vertexLocation?: string;
  vertexProjectId?: string;
  vertexAuthMode?: 'api-key';
  source: 'settings' | 'agent' | 'request' | 'legacy-default';
}

export interface ResolveOrchestratorSelectionInput {
  // SPEC-008 §5.3 (F1): `'compaction'` reuses the exact same resolver as the
  // main chat (same runtime/provider/credentials); the only degree of freedom
  // is `requestedModel`. It is used by the memory pipeline's subscription
  // backend (resolveCompactionSelection -> kind:'subscription') so that
  // LionClaw's own compaction/dreaming run on the orchestrator's
  // subscription/credential instead of a raw Anthropic API key.
  surface: 'main-chat' | 'compaction';
  requestedModel?: string;
  agentModel?: string;
}

// ---- Runtime inference helpers ----

const CLAUDE_SLUG_PREFIX = 'claude-';
const CODEX_SLUG_PREFIX = 'gpt-';
const GLM_SLUG_PREFIX = 'glm-';

/**
 * Infer the runtime owning a given model slug. Used as a fallback (Rule #1)
 * when settings hold only `default_model` and not the full orchestrator_* set,
 * and as the cross-runtime validation primitive (Rule #2).
 *
 * Mapping:
 *   - claude-*  -> claude-sdk        (Anthropic-native slugs)
 *   - gpt-5.*   -> codex-sdk         (Codex CLI catalog)
 *   - glm-*     -> claude-compat-sdk (Z.ai GLM family)
 *   - anything else -> lion-sdk      (catch-all for Ollama / LM Studio / OpenAI-compat)
 *
 * NOTE: this is intentionally coarse. The resolver still validates against the
 * resolved runtime's curated catalog via `isModelInRuntime` below, which
 * provides the final cross-runtime guard.
 */
function inferRuntimeFromModel(modelId: string): OrchestratorRuntime {
  if (modelId.startsWith(CLAUDE_SLUG_PREFIX)) return 'claude-sdk';
  if (modelId.startsWith(CODEX_SLUG_PREFIX)) return 'codex-sdk';
  if (modelId.startsWith(GLM_SLUG_PREFIX)) return 'claude-compat-sdk';
  // SPEC-004 §5.4: MiniMax Token Plan model ids (e.g. 'MiniMax-M2.7') map to
  // the same claude-compat-sdk runtime as Z.ai. The 'MiniMax-' prefix is the
  // discriminator the resolver uses to route the request to the MiniMax preset.
  if (modelId.startsWith('MiniMax-')) return 'claude-compat-sdk';
  // SPEC-011 §6.5 + §6 (G-06): kimi-* ids intentionally stay on lion-sdk (the
  // frozen HTTP Kimi preset). The CLI-native 'kimi-sdk' runtime is reached ONLY
  // by explicit selection, NEVER by inference, so we deliberately add NO kimi-
  // prefix branch here (rerouting would hijack the frozen preset).
  return 'lion-sdk';
}

/**
 * Returns true when `modelId` is recognized as belonging to `runtime`.
 *
 * For claude-sdk, codex-sdk, and claude-compat-sdk we have a curated static
 * catalog; the check is membership in that list. For lion-sdk the catalog is
 * dynamic (discovered from the live provider), so we accept any slug that does
 * NOT match a different runtime's static catalog. This keeps the check honest
 * without making the resolver depend on a live HTTP probe.
 */
function isModelInRuntime(modelId: string, runtime: OrchestratorRuntime): boolean {
  switch (runtime) {
    case 'claude-sdk':
      return CLAUDE_MODELS.some(m => m.id === modelId);
    case 'codex-sdk':
      return CODEX_MODELS.some(m => m.slug === modelId);
    case 'claude-compat-sdk':
      return CLAUDE_COMPAT_PRESETS.some(p => p.models.some(m => m.id === modelId));
    // SPEC-011 §6.5: curated Kimi CLI-native catalog membership (explicit-only).
    case 'kimi-sdk':
      return KIMI_MODELS.some(m => m.slug === modelId);
    case 'lion-sdk': {
      // lion-sdk owns the residual: any slug that is NOT in the other curated
      // catalogs is acceptable. This permits user-installed Ollama /
      // LM Studio / OpenAI-compatible model ids without hard-coding them.
      const inClaude = CLAUDE_MODELS.some(m => m.id === modelId);
      const inCodex = CODEX_MODELS.some(m => m.slug === modelId);
      const inCompat = CLAUDE_COMPAT_PRESETS.some(p => p.models.some(m => m.id === modelId));
      // SPEC-011 §6: exclude curated Kimi CLI-native ids so a kimi-sdk model is
      // not reported true for BOTH kimi-sdk and lion-sdk.
      const inKimi = KIMI_MODELS.some(m => m.slug === modelId);
      return !(inClaude || inCodex || inCompat || inKimi);
    }
    default: {
      const _exhaustive: never = runtime;
      return _exhaustive;
    }
  }
}

// ---- Settings readers ----

interface OrchestratorSettings {
  runtime?: OrchestratorRuntime;
  provider?: OrchestratorProvider;
  model?: string;
  ollamaBaseUrl?: string;
  lmstudioBaseUrl?: string;
  openAiCompatPreset?: string;
  openAiCompatBaseUrl?: string;
  openAiCompatApiKeyRef?: string;
  zaiApiKeyRef?: string;
  // SPEC-003 §10.2 line 680: Vertex Gemini settings.
  vertexApiKeyRef?: string;
  vertexLocation?: string;
  vertexProjectId?: string;
  vertexAuthMode?: string;
  defaultModel?: string;
}

function readOrchestratorSettings(): OrchestratorSettings {
  return {
    runtime: getSetting('orchestrator_runtime') as OrchestratorRuntime | undefined,
    provider: getSetting('orchestrator_provider') as OrchestratorProvider | undefined,
    model: getSetting('orchestrator_model'),
    ollamaBaseUrl: getSetting('orchestrator_ollama_base_url'),
    lmstudioBaseUrl: getSetting('orchestrator_lmstudio_base_url'),
    openAiCompatPreset: getSetting('orchestrator_openai_compat_preset'),
    openAiCompatBaseUrl: getSetting('orchestrator_openai_compat_base_url'),
    openAiCompatApiKeyRef: getSetting('orchestrator_openai_compat_api_key_ref'),
    zaiApiKeyRef: getSetting('orchestrator_zai_api_key_ref'),
    vertexApiKeyRef: getSetting('orchestrator_vertex_api_key_ref'),
    vertexLocation: getSetting('orchestrator_vertex_location'),
    vertexProjectId: getSetting('orchestrator_vertex_project_id'),
    vertexAuthMode: getSetting('orchestrator_vertex_auth_mode'),
    defaultModel: getSetting('default_model'),
  };
}

// ---- Defaults per (runtime, provider) ----

function defaultProviderForRuntime(runtime: OrchestratorRuntime): OrchestratorProvider {
  switch (runtime) {
    case 'claude-sdk':        return 'anthropic';
    case 'claude-compat-sdk': return 'zai';
    case 'codex-sdk':         return 'codex';
    case 'kimi-sdk':          return 'kimi';
    case 'lion-sdk':          return 'ollama';
    default: {
      const _exhaustive: never = runtime;
      return _exhaustive;
    }
  }
}

function defaultModelForRuntime(runtime: OrchestratorRuntime): string {
  switch (runtime) {
    case 'claude-sdk':        return CLAUDE_DEFAULT_MODEL;
    case 'codex-sdk':         return CODEX_DEFAULT_MODEL;
    case 'kimi-sdk':          return KIMI_DEFAULT_MODEL;
    case 'claude-compat-sdk': return CLAUDE_COMPAT_PRESETS[0]?.models[0]?.id ?? '';
    case 'lion-sdk':          return '';
    default: {
      const _exhaustive: never = runtime;
      return _exhaustive;
    }
  }
}

// ---- Resolver ----

/**
 * Resolves the full orchestrator selection for a main-chat user message OR for
 * LionClaw's own compaction/dreaming (SPEC-008 §5.3, surface:'compaction').
 *
 * Both surfaces share identical resolution: the compaction surface reuses the
 * same runtime/provider/credential resolution as the chat and only differs in
 * the optional `requestedModel`. Pipelines still never invoke this resolver
 * (Rule #7 caller contract).
 *
 * Throws InvalidOrchestratorSelectionError when:
 *   - the surface is neither 'main-chat' nor 'compaction';
 *   - requestedModel does not belong to the resolved runtime (Rule #2);
 *   - Z.ai API key is missing for claude-compat-sdk/zai (Rule #4);
 *   - baseUrl is missing for a lion-sdk provider (Rule #5);
 *   - API key is missing for lion-sdk/openai-compatible (Rule #6).
 */
export async function resolveOrchestratorSelection(
  input: ResolveOrchestratorSelectionInput,
): Promise<OrchestratorSelection> {
  // Rule #7 is a caller contract; the resolver itself does not branch on
  // pipeline because pipelines never invoke it. Both 'main-chat' and
  // 'compaction' (SPEC-008 §5.3) are accepted — they resolve identically.
  if (input.surface !== 'main-chat' && input.surface !== 'compaction') {
    throw new InvalidOrchestratorSelectionError(
      `resolveOrchestratorSelection invoked with unsupported surface=${String(input.surface)}`,
    );
  }

  const settings = readOrchestratorSettings();

  // ----- Rule #1: read settings, fall back to default_model with inference -----
  let runtime: OrchestratorRuntime;
  let provider: OrchestratorProvider;
  let model: string;
  let source: OrchestratorSelection['source'];

  if (settings.runtime && settings.provider && settings.model) {
    runtime = settings.runtime;
    provider = settings.provider;
    model = settings.model;
    source = 'settings';
  } else if (settings.defaultModel) {
    runtime = inferRuntimeFromModel(settings.defaultModel);
    provider = defaultProviderForRuntime(runtime);
    model = settings.defaultModel;
    source = 'legacy-default';
  } else {
    runtime = 'claude-sdk';
    provider = 'anthropic';
    model = CLAUDE_DEFAULT_MODEL;
    source = 'legacy-default';
  }

  // ----- Rule #2: requestedModel must belong to the resolved runtime -----
  // Rule #3 lives outside this block: agentModel never overrides the main-chat
  // runtime/model, so we just ignore input.agentModel here. It is consumed
  // separately by the subagent dispatch path in the router.
  if (input.requestedModel) {
    if (!isModelInRuntime(input.requestedModel, runtime)) {
      const inferred = inferRuntimeFromModel(input.requestedModel);
      throw new InvalidOrchestratorSelectionError(
        `Requested model "${input.requestedModel}" does not belong to runtime "${runtime}" ` +
          `(inferred from slug: "${inferred}"). Switch the orchestrator runtime first or pick a model from "${runtime}".`,
      );
    }
    model = input.requestedModel;
    source = 'request';
  }

  // Sanity-default the model if settings somehow yielded an empty slug for a
  // runtime that has a curated default (e.g. claude-sdk on a fresh install).
  if (!model) {
    model = defaultModelForRuntime(runtime);
  }

  const selection: OrchestratorSelection = {
    runtime,
    provider,
    model,
    source,
  };

  // ----- Rule #4: claude-compat-sdk requires Vault API key (any preset) -----
  // SPEC-004 §5.4: generalized for any provider registered in CLAUDE_COMPAT_PRESETS
  // (today: 'zai' + 'minimax'). The setting key follows the convention
  // `orchestrator_<provider>_api_key_ref` (snake_case lowercase) and the vault
  // ref it stores is the UPPER_SNAKE vault key written by `provider:connect`.
  // No fallback to `preset.apiKeyVaultRef`: the setting MUST be populated by
  // the connect flow; if it is missing, the resolver throws so the user is
  // redirected to External Providers settings.
  if (runtime === 'claude-compat-sdk') {
    const preset = CLAUDE_COMPAT_PRESETS.find(p => p.id === provider);
    if (!preset) {
      throw new InvalidOrchestratorSelectionError(
        `Provider "${provider}" nao registrado em CLAUDE_COMPAT_PRESETS.`,
      );
    }
    const settingKey = `orchestrator_${provider}_api_key_ref`;
    const vaultRef = getSetting(settingKey);
    if (!vaultRef) {
      throw new InvalidOrchestratorSelectionError(
        `API key do provedor "${preset.displayName}" nao configurada. Va em Settings > External Providers.`,
      );
    }
    const apiKey = await getSecret(vaultRef);
    if (!apiKey) {
      throw new InvalidOrchestratorSelectionError(
        `Vault sem valor para "${vaultRef}" — reconecte ${preset.displayName} em Settings.`,
      );
    }
    selection.apiKey = apiKey;
    selection.baseUrl = preset.baseUrl;
  }

  // ----- SPEC-003 §10.2 lines 666-693: lion-sdk / vertex-ai -----
  // Vertex Gemini does NOT require baseUrl (the Google SDK builds the endpoint
  // from `vertexai: true` + location). Handle it BEFORE the generic Lion-SDK
  // baseUrl-required block so the existing case is left untouched.
  if (runtime === 'lion-sdk' && provider === 'vertex-ai') {
    const vaultRef = settings.vertexApiKeyRef;
    if (!vaultRef || vaultRef.trim().length === 0) {
      throw new InvalidOrchestratorSelectionError(
        'Vertex Gemini is selected but orchestrator_vertex_api_key_ref is not set. ' +
          'Connect Vertex Gemini in External Providers before chatting.',
      );
    }
    const apiKey = await getSecret(vaultRef);
    if (!apiKey) {
      throw new InvalidOrchestratorSelectionError(
        `Vertex Gemini API key is missing from the vault (ref=${vaultRef}). ` +
          'Reconnect Vertex Gemini in External Providers.',
      );
    }
    selection.apiKey = apiKey;
    // Agent Platform / Vertex express API-key auth must not pass project or
    // location. The Google SDK treats apiKey + project/location as mutually
    // exclusive and fails before issuing the request.
    // Only `api-key` is supported today; reserved for future modes (ADC, OAuth).
    selection.vertexAuthMode = 'api-key';
    if (!selection.model || selection.model.trim().length === 0) {
      selection.model = 'gemini-3-flash-preview';
    }
    return selection;
  }

  // ----- Rule #5: lion-sdk requires baseUrl from the matching settings key -----
  if (runtime === 'lion-sdk') {
    let baseUrl: string | undefined;
    switch (provider) {
      case 'ollama':
        baseUrl = settings.ollamaBaseUrl;
        break;
      case 'lmstudio':
        baseUrl = settings.lmstudioBaseUrl;
        break;
      case 'openai-compatible':
        baseUrl = settings.openAiCompatBaseUrl;
        break;
      default:
        throw new InvalidOrchestratorSelectionError(
          `Unsupported provider "${provider}" for runtime "lion-sdk".`,
        );
    }
    if (!baseUrl || baseUrl.trim().length === 0) {
      throw new InvalidOrchestratorSelectionError(
        `Lion-SDK provider "${provider}" requires a base URL in settings, but none is configured.`,
      );
    }
    selection.baseUrl = baseUrl;

    // ----- Rule #6: openai-compatible additionally requires a Vault API key -----
    if (provider === 'openai-compatible') {
      const vaultRef = settings.openAiCompatApiKeyRef;
      if (!vaultRef) {
        throw new InvalidOrchestratorSelectionError(
          'OpenAI-compatible provider is selected but orchestrator_openai_compat_api_key_ref is not set. ' +
            'Connect the provider in External Providers before chatting.',
        );
      }
      const apiKey = await getSecret(vaultRef);
      if (!apiKey) {
        throw new InvalidOrchestratorSelectionError(
          `OpenAI-compatible API key is missing from the vault (ref=${vaultRef}). ` +
            'Reconnect the provider in External Providers.',
        );
      }
      selection.apiKey = apiKey;
    }
  }

  return selection;
}

// ---- Compaction: resolve a subscription selection for a SPECIFIC provider ----
//
// SPEC compaction-providers S1: builds an OrchestratorSelection (kind
// subscription) for a chosen subscription provider INDEPENDENT of the active
// orchestrator, WITHOUT reading orchestrator_runtime/provider/model. Used by the
// memory pipeline (resolveCompactionSelection, S2) so compaction can run on any
// connected subscription provider, not only the active orchestrator.
//
// It deliberately does NOT call inferRuntimeFromModel (that would reroute kimi-*
// to lion-sdk); the caller passes the runtime from the static provider->runtime
// map. Cross-runtime model ids and non-subscription runtimes throw
// InvalidOrchestratorSelectionError.
//
// Credential resolution for claude-compat-sdk reuses the exact form of the
// inline block above (preset lookup + orchestrator_<provider>_api_key_ref +
// vault read), parameterized by provider. claude-sdk / codex-sdk / kimi-sdk do
// NOT populate apiKey/baseUrl (OAuth/CLI auth happens at execution time).
export async function resolveSubscriptionSelectionFor(
  runtime: OrchestratorRuntime,
  provider: OrchestratorProvider,
  model: string,
): Promise<OrchestratorSelection> {
  // Rule #1: only subscription runtimes are accepted. lion-sdk (and any unknown
  // runtime) is rejected; lion picks have their own explicit resolution path.
  if (
    runtime !== 'claude-sdk' &&
    runtime !== 'claude-compat-sdk' &&
    runtime !== 'codex-sdk' &&
    runtime !== 'kimi-sdk'
  ) {
    throw new InvalidOrchestratorSelectionError(
      `Runtime "${runtime}" nao e um runtime de assinatura suportado para compactacao.`,
    );
  }

  // Rule #2: the model must belong to the chosen runtime (no inference; the
  // runtime is fixed by the caller's static map, so a cross-runtime model id
  // such as glm-* under codex-sdk is a hard error).
  if (!isModelInRuntime(model, runtime)) {
    throw new InvalidOrchestratorSelectionError(
      `Modelo "${model}" nao pertence ao runtime "${runtime}". ` +
        `Escolha um modelo valido para esse provedor de assinatura.`,
    );
  }

  const selection: OrchestratorSelection = {
    runtime,
    provider,
    model,
    source: 'request',
  };

  // Rule #4: claude-compat-sdk requires a Vault API key (parameterized by
  // provider). Identical form to the inline block of resolveOrchestratorSelection.
  if (runtime === 'claude-compat-sdk') {
    const preset = CLAUDE_COMPAT_PRESETS.find(p => p.id === provider);
    if (!preset) {
      throw new InvalidOrchestratorSelectionError(
        `Provider "${provider}" nao registrado em CLAUDE_COMPAT_PRESETS.`,
      );
    }
    const settingKey = `orchestrator_${provider}_api_key_ref`;
    const vaultRef = getSetting(settingKey);
    if (!vaultRef) {
      throw new InvalidOrchestratorSelectionError(
        `API key do provedor "${preset.displayName}" nao configurada. Va em Settings > External Providers.`,
      );
    }
    const apiKey = await getSecret(vaultRef);
    if (!apiKey) {
      throw new InvalidOrchestratorSelectionError(
        `Vault sem valor para "${vaultRef}" - reconecte ${preset.displayName} em Settings.`,
      );
    }
    selection.apiKey = apiKey;
    selection.baseUrl = preset.baseUrl;
  }

  // Rule #5: claude-sdk / codex-sdk / kimi-sdk do NOT populate apiKey/baseUrl
  // (OAuth / CLI credentials are resolved at execution time by the executor).
  return selection;
}

// ---- Internal helpers exposed for testing ----
//
// Kept module-private in the public API surface (not re-exported from any
// barrel). The orchestrator-selection.test.ts file imports them directly when
// it needs to assert on the inference / membership semantics.

export const __internal = {
  inferRuntimeFromModel,
  isModelInRuntime,
  defaultProviderForRuntime,
  defaultModelForRuntime,
};
