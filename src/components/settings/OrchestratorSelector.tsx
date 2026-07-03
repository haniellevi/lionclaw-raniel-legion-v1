// SPEC-001 §13.2 (S12): Orchestrator Selector.
//
// 2-stage UX:
//   Stage 1: SDK tab (Claude SDK | Codex SDK | Lion-SDK)
//   Stage 2: provider sub-selector + model dropdown
//
// Internal mapping: each (uiTabId, uiProviderId) resolves to the backend
// (runtime, provider) pair. The "Z.ai" provider lives under the Claude SDK
// tab in the UI but maps internally to runtime=claude-compat-sdk because
// Z.ai uses the Anthropic SDK with env injection.
//
// Reads provider:list-statuses on mount and exposes ONLY providers whose
// status reports connected===true. Inside each provider, the model dropdown
// is sourced from ProviderStatus.models (curated lists for Claude / Z.ai /
// Codex; discovered live for Ollama / LM Studio / OpenAI-compatible with
// static fallbacks per preset).
//
// On change, writes settings (orchestratorRuntime, orchestratorProvider,
// orchestratorModel) via settings:update. The change takes effect on the
// NEXT chat message (SPEC §13.2).

import { useState, useEffect, useCallback, useMemo } from 'react';
import { Cpu, Loader2, RefreshCw } from 'lucide-react';
import type {
  ProviderStatusEntry,
  OrchestratorRuntime,
  OrchestratorProvider,
  AppSettings,
} from '@/types';
import { useChatStore } from '@/stores/chat-store';

// ---------- UI-side taxonomy -------------------------------------------------

type UiTabId = 'claude' | 'codex' | 'kimi' | 'lion';

interface UiProviderDescriptor {
  /** Identifier used internally by the UI (stable, decoupled from backend). */
  uiProviderId: string;
  /** Label shown in the provider sub-selector. */
  label: string;
  /** Backend runtime this UI provider maps to. */
  runtime: OrchestratorRuntime;
  /** Backend provider this UI provider maps to. */
  provider: OrchestratorProvider;
  /** Optional hint shown below the model dropdown. */
  hint?: string;
}

interface UiTabDescriptor {
  id: UiTabId;
  label: string;
  /** Providers exposed under this tab, in the order they should render. */
  providers: UiProviderDescriptor[];
  /** Message shown when no provider under this tab is connected. */
  emptyMessage: string;
}

const UI_TABS: UiTabDescriptor[] = [
  {
    id: 'claude',
    label: 'Claude SDK',
    emptyMessage:
      'Nenhum provedor Claude SDK conectado. Conecte Anthropic, Z.ai ou Minimax TokenPlan no painel Provedores externos.',
    providers: [
      {
        uiProviderId: 'anthropic',
        label: 'Anthropic',
        runtime: 'claude-sdk',
        provider: 'anthropic',
      },
      {
        uiProviderId: 'zai',
        label: 'Z.ai',
        runtime: 'claude-compat-sdk',
        provider: 'zai',
      },
      {
        uiProviderId: 'minimax',
        label: 'Minimax TokenPlan',
        runtime: 'claude-compat-sdk',
        provider: 'minimax',
      },
    ],
  },
  {
    id: 'codex',
    label: 'Codex SDK',
    emptyMessage: 'Codex OAuth nao conectado. Conecte em Provedores externos.',
    providers: [
      {
        uiProviderId: 'codex',
        label: 'Codex OAuth',
        runtime: 'codex-sdk',
        provider: 'codex',
      },
    ],
  },
  {
    id: 'kimi',
    label: 'Kimi SDK',
    emptyMessage: 'Kimi nao conectado. Conecte em Provedores externos.',
    providers: [
      {
        uiProviderId: 'kimi',
        label: 'Kimi',
        runtime: 'kimi-sdk',
        provider: 'kimi',
      },
    ],
  },
  {
    id: 'lion',
    label: 'Lion-SDK',
    emptyMessage:
      'Nenhum provedor Lion-SDK conectado. Conecte Ollama, LM Studio ou OpenAI-compat no painel Provedores externos.',
    providers: [
      {
        uiProviderId: 'ollama',
        label: 'Ollama',
        runtime: 'lion-sdk',
        provider: 'ollama',
        hint: 'Lista dinamica de /api/tags',
      },
      {
        uiProviderId: 'lmstudio',
        label: 'LM Studio',
        runtime: 'lion-sdk',
        provider: 'lmstudio',
        hint: 'Lista dinamica de /v1/models',
      },
      {
        uiProviderId: 'openai-compatible',
        label: 'OpenAI-compat',
        runtime: 'lion-sdk',
        provider: 'openai-compatible',
        hint: 'Lista dinamica de {base}/v1/models, fallback estatico per preset',
      },
      // Gemini Agent Platform Express API key. No baseUrl, project, or location.
      {
        uiProviderId: 'vertex-ai',
        label: 'Gemini Agent Platform',
        runtime: 'lion-sdk',
        provider: 'vertex-ai',
        hint: 'Express API key',
      },
    ],
  },
];

// ---------- Mapping helpers --------------------------------------------------

function findStatus(
  statuses: ProviderStatusEntry[],
  runtime: OrchestratorRuntime,
  provider: OrchestratorProvider,
): ProviderStatusEntry | undefined {
  return statuses.find((s) => s.runtime === runtime && s.provider === provider);
}

/** Locate the UI tab + provider descriptor for a backend (runtime, provider). */
function locateBackend(
  runtime: OrchestratorRuntime,
  provider: OrchestratorProvider,
): { tab: UiTabDescriptor; provider: UiProviderDescriptor } | undefined {
  for (const tab of UI_TABS) {
    const match = tab.providers.find(
      (p) => p.runtime === runtime && p.provider === provider,
    );
    if (match) return { tab, provider: match };
  }
  return undefined;
}

/** Default fallback when the saved selection is not currently connected. */
const FALLBACK_TAB: UiTabId = 'claude';
const FALLBACK_PROVIDER_ID = 'anthropic';

// ---------- Component --------------------------------------------------------

interface OrchestratorSelectorProps {
  onSettingsChange?: (patch: Partial<AppSettings>) => void;
}

type PendingSelection = {
  runtime: OrchestratorRuntime;
  provider: OrchestratorProvider;
  model: string;
};

function formatContextWindow(value: number | undefined): string {
  if (!value || value <= 0) return '';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return String(value);
}

export function OrchestratorSelector({ onSettingsChange }: OrchestratorSelectorProps = {}) {
  const [statuses, setStatuses] = useState<ProviderStatusEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [savingSelection, setSavingSelection] = useState(false);
  const [pendingSelection, setPendingSelection] =
    useState<PendingSelection | null>(null);
  const [savedHint, setSavedHint] = useState(false);

  /** Active tab in the UI. Distinct from the saved setting until user picks a model. */
  const [activeTabId, setActiveTabId] = useState<UiTabId>(FALLBACK_TAB);
  /** Active provider within the active tab. */
  const [activeProviderId, setActiveProviderId] =
    useState<string>(FALLBACK_PROVIDER_ID);
  const [errorHint, setErrorHint] = useState<string | null>(null);

  const loadStatuses = useCallback(async () => {
    setRefreshing(true);
    try {
      const result = await window.lionclaw.provider.listStatuses();
      if (Array.isArray(result)) {
        setStatuses(result);
      } else if (result && 'error' in result) {
        setStatuses([]);
      }
    } catch {
      setStatuses([]);
    } finally {
      setRefreshing(false);
      setLoading(false);
    }
  }, []);

  const loadSettings = useCallback(async () => {
    const s = await window.lionclaw.settings.get();
    setSettings(s);
  }, []);

  useEffect(() => {
    loadSettings();
    loadStatuses();
  }, [loadSettings, loadStatuses]);

  /**
   * Sync the active tab + provider to whatever settings + statuses tell us.
   * If the saved selection is not connected, fall back to Claude SDK / Anthropic
   * (visually). The settings are NOT overwritten on the fallback.
   */
  useEffect(() => {
    if (!settings) return;
    if (pendingSelection) return;
    const located = locateBackend(
      settings.orchestratorRuntime,
      settings.orchestratorProvider,
    );
    if (located) {
      const status = findStatus(
        statuses,
        located.provider.runtime,
        located.provider.provider,
      );
      if (status?.connected === true) {
        setActiveTabId(located.tab.id);
        setActiveProviderId(located.provider.uiProviderId);
        return;
      }
    }
    // Fallback: pick the first tab with any connected provider; otherwise Claude.
    for (const tab of UI_TABS) {
      const firstConnected = tab.providers.find((p) => {
        const st = findStatus(statuses, p.runtime, p.provider);
        return st?.connected === true;
      });
      if (firstConnected) {
        setActiveTabId(tab.id);
        setActiveProviderId(firstConnected.uiProviderId);
        return;
      }
    }
    setActiveTabId(FALLBACK_TAB);
    setActiveProviderId(FALLBACK_PROVIDER_ID);
  }, [pendingSelection, settings, statuses]);

  const persistSelection = useCallback(
    async (
      runtime: OrchestratorRuntime,
      provider: OrchestratorProvider,
      modelId: string,
    ) => {
      if (!settings) return;
      const status = findStatus(statuses, runtime, provider);
      const selectedModel = status?.models?.find((m) => m.id === modelId);
      const next: Partial<AppSettings> = {
        orchestratorRuntime: runtime,
        orchestratorProvider: provider,
        orchestratorModel: modelId,
      };
      if (runtime === 'lion-sdk' && provider === 'lmstudio') {
        next.orchestratorContextWindowTokens = selectedModel?.contextWindow ?? 0;
      }
      const pending: PendingSelection = { runtime, provider, model: modelId };
      setPendingSelection(pending);
      setSavingSelection(true);
      setSettings((prev) => (prev ? { ...prev, ...next } : prev));
      onSettingsChange?.(next);
      try {
        const result = await window.lionclaw.settings.update(next);
        setSettings((prev) => (prev ? { ...prev, ...next } : prev));
        setErrorHint(null);

        if (result.compaction?.success && result.compaction.newSessionId) {
          await useChatStore
            .getState()
            .selectSession(result.compaction.newSessionId);
        }

        setSavedHint(true);
        setTimeout(() => setSavedHint(false), 1500);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setErrorHint(message);
        const fresh = await window.lionclaw.settings.get();
        setSettings(fresh);
        onSettingsChange?.({
          orchestratorRuntime: fresh.orchestratorRuntime,
          orchestratorProvider: fresh.orchestratorProvider,
          orchestratorModel: fresh.orchestratorModel,
          orchestratorContextWindowTokens: fresh.orchestratorContextWindowTokens,
        });
      } finally {
        setPendingSelection(null);
        setSavingSelection(false);
      }
    },
    [onSettingsChange, settings, statuses],
  );

  useEffect(() => {
    if (
      !settings ||
      pendingSelection ||
      settings.orchestratorRuntime !== 'lion-sdk' ||
      settings.orchestratorProvider !== 'lmstudio'
    ) {
      return;
    }
    const status = findStatus(statuses, 'lion-sdk', 'lmstudio');
    const selectedModel = status?.models?.find((m) => m.id === settings.orchestratorModel);
    const contextWindow = selectedModel?.contextWindow;
    if (!contextWindow || contextWindow === settings.orchestratorContextWindowTokens) {
      return;
    }
    const patch: Partial<AppSettings> = {
      orchestratorContextWindowTokens: contextWindow,
    };
    window.lionclaw.settings.update(patch).then(() => {
      setSettings((prev) => prev ? { ...prev, ...patch } : prev);
      onSettingsChange?.(patch);
    }).catch(() => {
      // Best-effort auto-sync; manual input remains available.
    });
  }, [onSettingsChange, pendingSelection, settings, statuses]);

  // Pick the first connected provider in a tab that has a model available.
  const pickAutoSelectionForTab = useCallback(
    (
      tab: UiTabDescriptor,
    ): { provider: UiProviderDescriptor; modelId: string } | undefined => {
      for (const p of tab.providers) {
        const st = findStatus(statuses, p.runtime, p.provider);
        if (!st?.connected) continue;
        const firstModel = st.models?.[0]?.id;
        if (firstModel) return { provider: p, modelId: firstModel };
      }
      return undefined;
    },
    [statuses],
  );

  const handleTabClick = useCallback(
    (tabId: UiTabId) => {
      if (savingSelection) return;
      if (tabId === activeTabId) return;
      const tab = UI_TABS.find((t) => t.id === tabId);
      if (!tab) return;
      setActiveTabId(tabId);
      const auto = pickAutoSelectionForTab(tab);
      if (auto) {
        setActiveProviderId(auto.provider.uiProviderId);
        persistSelection(
          auto.provider.runtime,
          auto.provider.provider,
          auto.modelId,
        );
      } else {
        // No connected provider in this tab. Show first provider visually,
        // do NOT touch settings.
        setActiveProviderId(tab.providers[0]?.uiProviderId ?? '');
      }
    },
    [activeTabId, pickAutoSelectionForTab, persistSelection, savingSelection],
  );

  const handleProviderClick = useCallback(
    (providerId: string) => {
      if (savingSelection) return;
      if (providerId === activeProviderId) return;
      const tab = UI_TABS.find((t) => t.id === activeTabId);
      if (!tab) return;
      const desc = tab.providers.find((p) => p.uiProviderId === providerId);
      if (!desc) return;
      setActiveProviderId(providerId);
      const st = findStatus(statuses, desc.runtime, desc.provider);
      const firstModel = st?.models?.[0]?.id;
      if (firstModel) {
        persistSelection(desc.runtime, desc.provider, firstModel);
      }
    },
    [activeTabId, activeProviderId, statuses, persistSelection, savingSelection],
  );

  const activeTab = useMemo(
    () => UI_TABS.find((t) => t.id === activeTabId) ?? UI_TABS[0],
    [activeTabId],
  );
  const activeProvider = useMemo(
    () => activeTab.providers.find((p) => p.uiProviderId === activeProviderId),
    [activeTab, activeProviderId],
  );

  if (loading || !settings) {
    return (
      <section className="space-y-3">
        <h2 className="text-sm font-medium text-zinc-300 flex items-center gap-2">
          <Cpu size={16} className="text-amber-500" />
          Orquestrador principal
        </h2>
        <div className="flex items-center gap-2 text-xs text-zinc-500 bg-zinc-900 rounded-lg border border-zinc-800 px-4 py-3">
          <Loader2 size={14} className="animate-spin" />
          Carregando status dos provedores...
        </div>
      </section>
    );
  }

  // Build connected-provider list for the active tab.
  const connectedProvidersInTab = activeTab.providers.filter((p) => {
    const st = findStatus(statuses, p.runtime, p.provider);
    return st?.connected === true;
  });

  // Models list for the active (tab, provider).
  const activeStatus = activeProvider
    ? findStatus(statuses, activeProvider.runtime, activeProvider.provider)
    : undefined;
  const activeModels = activeStatus?.models ?? [];

  // Determine which value to highlight in the model dropdown: the saved one if
  // it matches the active (runtime, provider), otherwise the first available.
  const savedMatchesActive =
    activeProvider !== undefined &&
    settings.orchestratorRuntime === activeProvider.runtime &&
    settings.orchestratorProvider === activeProvider.provider;
  const selectedModelValue = savedMatchesActive
    ? settings.orchestratorModel
    : (activeModels[0]?.id ?? '');

  // Detect "active tab marker" for SELECIONADO badge: the tab that owns the
  // currently saved (runtime, provider) pair.
  const savedLocated = locateBackend(
    settings.orchestratorRuntime,
    settings.orchestratorProvider,
  );
  const savedTabId = savedLocated?.tab.id;

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium text-zinc-300 flex items-center gap-2">
          <Cpu size={16} className="text-amber-500" />
          Orquestrador principal
        </h2>
        <div className="flex items-center gap-2">
          {savingSelection && (
            <span className="text-[10px] text-amber-400">Compactando...</span>
          )}
          {savedHint && (
            <span className="text-[10px] text-green-400">Salvo</span>
          )}
          {errorHint && (
            <span
              className="text-[10px] text-red-400 max-w-[220px] truncate"
              title={errorHint}
            >
              {errorHint}
            </span>
          )}
          <button
            onClick={loadStatuses}
            disabled={refreshing || savingSelection}
            title="Recarregar status dos provedores"
            className="text-zinc-500 hover:text-zinc-300 transition-colors disabled:opacity-40"
          >
            <RefreshCw size={13} className={refreshing ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      <p className="text-xs text-zinc-500">
        Apenas grupos conectados aparecem abaixo. Para conectar um provedor, use
        o painel &quot;Provedores externos&quot; acima.
      </p>

      {/* Stage 1: SDK tabs (segmented control) */}
      <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900 p-1 gap-1">
        {UI_TABS.map((tab) => {
          const isActive = tab.id === activeTabId;
          const isSaved = tab.id === savedTabId;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => handleTabClick(tab.id)}
              disabled={savingSelection}
              aria-pressed={isActive}
              className={`relative px-3 py-1.5 rounded-md text-xs font-medium transition-colors disabled:cursor-wait disabled:opacity-80 ${isActive ? 'bg-amber-600/20 text-amber-300 border border-amber-600/40' : 'text-zinc-400 hover:text-zinc-200 border border-transparent'}`}
            >
              <span>{tab.label}</span>
              {isSaved && (
                <span className="ml-2 text-[9px] text-amber-400 uppercase tracking-wide align-middle">
                  selecionado
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Stage 2: provider sub-selector + model dropdown */}
      <div className="bg-zinc-900 rounded-lg border border-zinc-800 px-4 py-3 space-y-3">
        {connectedProvidersInTab.length === 0 ? (
          <p className="text-xs text-zinc-500">{activeTab.emptyMessage}</p>
        ) : (
          <>
            {connectedProvidersInTab.length > 1 && (
              <div className="flex flex-wrap gap-1">
                {connectedProvidersInTab.map((p) => {
                  const isActive = p.uiProviderId === activeProviderId;
                  return (
                    <button
                      key={p.uiProviderId}
                      type="button"
                      onClick={() => handleProviderClick(p.uiProviderId)}
                      disabled={savingSelection}
                      aria-pressed={isActive}
                      className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors border disabled:cursor-wait disabled:opacity-80 ${isActive ? 'bg-amber-600/15 text-amber-300 border-amber-600/40' : 'bg-zinc-800/50 text-zinc-400 hover:text-zinc-200 border-zinc-700'}`}
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
            )}

            {connectedProvidersInTab.length === 1 && activeProvider && (
              <div className="text-xs text-zinc-400">
                {activeProvider.label}
              </div>
            )}

            {activeProvider && activeModels.length === 0 && (
              <p className="text-xs text-zinc-500">
                Nenhum modelo disponivel reportado pelo provedor.
              </p>
            )}

            {activeProvider && activeModels.length > 0 && (
              <select
                value={selectedModelValue}
                disabled={savingSelection}
                onChange={(e) => {
                  persistSelection(
                    activeProvider.runtime,
                    activeProvider.provider,
                    e.target.value,
                  );
                }}
                className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-zinc-100 outline-none focus:border-amber-500/50 disabled:cursor-wait disabled:opacity-80"
              >
                {activeModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName || m.id}
                    {m.contextWindow ? ` - ctx ${formatContextWindow(m.contextWindow)}` : ''}
                  </option>
                ))}
              </select>
            )}

            {activeProvider?.runtime === 'claude-sdk' &&
              activeProvider?.provider === 'anthropic' && (
                <div className="space-y-1">
                  <label className="text-[11px] text-zinc-400">
                    Reasoning effort
                  </label>
                  <select
                    value={settings.orchestratorEffort ?? 'high'}
                    onChange={async (e) => {
                      const value = e.target.value as NonNullable<
                        AppSettings['orchestratorEffort']
                      >;
                      const patch: Partial<AppSettings> = {
                        orchestratorEffort: value,
                      };
                      try {
                        await window.lionclaw.settings.update(patch);
                        setSettings((prev) => (prev ? { ...prev, ...patch } : prev));
                        onSettingsChange?.(patch);
                        setErrorHint(null);
                        setSavedHint(true);
                        setTimeout(() => setSavedHint(false), 1500);
                      } catch (err) {
                        setErrorHint(
                          err instanceof Error ? err.message : String(err),
                        );
                      }
                    }}
                    className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-zinc-100 outline-none focus:border-amber-500/50"
                  >
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high">High (padrao)</option>
                    <option value="max">Max (mais alto)</option>
                  </select>
                  <p className="text-[10px] text-zinc-600">
                    Esforco de raciocinio. Aplica so ao Claude SDK Anthropic; o
                    Max e o tier mais alto disponivel.
                  </p>
                </div>
              )}

            {activeProvider?.hint && (
              <p className="text-[10px] text-zinc-600">{activeProvider.hint}</p>
            )}
          </>
        )}
      </div>
    </section>
  );
}
