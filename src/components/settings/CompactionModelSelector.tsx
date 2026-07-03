/**
 * SPEC-008 §7 (Sprint 3 / F5) + SPEC-compaction-providers S3.
 * Seletor de modelo de compactacao.
 *
 * Renderiza abaixo do OrchestratorSelector na aba Orquestrador.
 * Label: "Modelo de compactacao (opcional)".
 *
 * Grupos:
 *   1. Provedores de assinatura -- QUALQUER provedor de assinatura conectado
 *      (anthropic | zai | minimax | codex | kimi), independente do orquestrador
 *      ativo. O provedor ativo no momento recebe uma tag sutil "atual".
 *      Backend -> kind:'subscription'.
 *   2. Locais / Lion conectados -- todo provider lion-sdk conectado
 *      (ollama | lmstudio | openai-compatible | vertex-ai). De graca, poupa
 *      tokens da assinatura. Backend -> kind:'lion-sdk' source:'explicit'.
 *   + Auto (chat): limpa os tres campos, herda o modelo do chat.
 *
 * A tabela estatica SUBSCRIPTION_PROVIDERS espelha o OrchestratorSelector
 * UI_TABS e mantem lockstep com o mapa provider->runtime do backend
 * (resolveCompactionSelection) e com o roteamento de checkProvider
 * (provider-availability.ts). codex-official NAO entra na tabela (e apenas um
 * label de health-probe), entao nunca gera chip.
 *
 * A logica de agrupamento e reconciliacao vive em funcoes puras exportadas
 * (buildCompactionGroups / reconcileCompactionSelection / buildClearPatch) para
 * permitir teste em ambiente node sem JSX. Reusa visual zinc + amber.
 */

import { useState, useEffect, useCallback } from 'react';
import { PackageSearch } from 'lucide-react';
import type {
  ProviderStatusEntry,
  ProviderModelEntry,
  OrchestratorRuntime,
  OrchestratorProvider,
  AppSettings,
} from '@/types';

// Tabela estatica de provedores de assinatura selecionaveis no picker.
// Espelha o OrchestratorSelector UI_TABS (labels) e mantem lockstep com o mapa
// provider->runtime do backend (resolveCompactionSelection) e com o roteamento
// de checkProvider (provider-availability.ts).
// codex-official NAO entra aqui (label de health-probe), entao nunca gera chip.
interface SubscriptionProviderDescriptor {
  runtime: OrchestratorRuntime;
  provider: OrchestratorProvider;
  label: string;
}

const SUBSCRIPTION_PROVIDERS: ReadonlyArray<SubscriptionProviderDescriptor> = [
  { runtime: 'claude-sdk', provider: 'anthropic', label: 'Anthropic' },
  { runtime: 'claude-compat-sdk', provider: 'zai', label: 'Z.ai' },
  { runtime: 'claude-compat-sdk', provider: 'minimax', label: 'Minimax TokenPlan' },
  { runtime: 'codex-sdk', provider: 'codex', label: 'Codex' },
  // SPEC-011 §7: Kimi is subscription-backed (CLI login), so it can drive
  // LionClaw's own compaction/dreaming. Roteado por mapa estatico, nunca por
  // inferRuntimeFromModel.
  { runtime: 'kimi-sdk', provider: 'kimi', label: 'Kimi' },
];

// Providers lion-sdk que podem compactar localmente.
const LION_PROVIDERS: ReadonlyArray<OrchestratorProvider> = [
  'ollama',
  'lmstudio',
  'openai-compatible',
  'vertex-ai',
];

// Rotulo amigavel por provider lion (Grupo 2).
const LION_PROVIDER_LABELS: Record<string, string> = {
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  'openai-compatible': 'OpenAI-compat',
  'vertex-ai': 'Gemini Agent Platform',
};

function findStatus(
  statuses: ProviderStatusEntry[],
  runtime: OrchestratorRuntime,
  provider: OrchestratorProvider,
): ProviderStatusEntry | undefined {
  return statuses.find((s) => s.runtime === runtime && s.provider === provider);
}

/**
 * Rotulo amigavel para um provider salvo (assinatura ou lion). Usado pelo chip
 * "Escolha salva" quando o provedor escolhido esta offline (fora dos grupos).
 */
function savedProviderLabel(provider: OrchestratorProvider): string {
  const sub = SUBSCRIPTION_PROVIDERS.find((d) => d.provider === provider);
  if (sub) return sub.label;
  return LION_PROVIDER_LABELS[provider] ?? provider;
}

export interface SubscriptionCompactionGroup {
  runtime: OrchestratorRuntime;
  provider: OrchestratorProvider;
  label: string;
  models: ProviderModelEntry[];
}

export interface LionCompactionGroup {
  provider: OrchestratorProvider;
  label: string;
  models: ProviderModelEntry[];
}

export interface CompactionGroups {
  /**
   * Grupo 1: TODOS os provedores de assinatura conectados (tabela estatica
   * SUBSCRIPTION_PROVIDERS), independente do orquestrador ativo.
   */
  subscriptionGroups: SubscriptionCompactionGroup[];
  /** Grupo 2: providers lion-sdk conectados. */
  lionGroups: LionCompactionGroup[];
  /**
   * true quando o orquestrador ativo (de assinatura) esta desconectado.
   * Usado para o estado de warning quando nao ha nenhum provider disponivel.
   */
  orchestratorDisconnected: boolean;
}

/**
 * Constroi os grupos do seletor a partir dos statuses dos provedores.
 * Puro, sem efeitos.
 *
 * Grupo 1 (subscriptionGroups): itera a tabela estatica SUBSCRIPTION_PROVIDERS
 * e inclui cada provedor cujo status reporta connected===true. Como a tabela
 * NAO contem codex-official, esse label de health-probe nunca gera chip e
 * Codex aparece no maximo uma vez.
 *
 * Grupo 2 (lionGroups): providers lion-sdk conectados. Inalterado.
 */
export function buildCompactionGroups(
  statuses: ProviderStatusEntry[],
  settings: AppSettings,
): CompactionGroups {
  const orchRuntime = settings.orchestratorRuntime;
  const orchProvider = settings.orchestratorProvider;

  // ----- Grupo 1: provedores de assinatura conectados -----
  // Itera a tabela estatica (nunca os statuses crus), entao codex-official
  // jamais entra. O orquestrador ativo, se for de assinatura e estiver na
  // tabela, aparece como qualquer outro (a tag "atual" e derivada no render).
  const subscriptionGroups: SubscriptionCompactionGroup[] = [];
  for (const desc of SUBSCRIPTION_PROVIDERS) {
    const st = findStatus(statuses, desc.runtime, desc.provider);
    if (st?.connected !== true) continue;
    subscriptionGroups.push({
      runtime: desc.runtime,
      provider: desc.provider,
      label: desc.label,
      models: st.models ?? [],
    });
  }

  // ----- Grupo 2: providers lion-sdk conectados -----
  const lionGroups: LionCompactionGroup[] = [];
  for (const provider of LION_PROVIDERS) {
    const st = findStatus(statuses, 'lion-sdk', provider);
    if (st?.connected !== true) continue;
    lionGroups.push({
      provider,
      label: LION_PROVIDER_LABELS[provider] ?? provider,
      models: st.models ?? [],
    });
  }

  // Warning "nenhum provedor disponivel": o orquestrador ativo e de assinatura
  // mas nao esta conectado (nao apareceu em subscriptionGroups) e nenhum provedor
  // de assinatura nem lion esta disponivel. orchIsSubscription e derivado da
  // tabela estatica (nunca de inferRuntimeFromModel).
  const orchIsSubscription = SUBSCRIPTION_PROVIDERS.some(
    (d) => d.runtime === orchRuntime && d.provider === orchProvider,
  );
  const orchConnected = subscriptionGroups.some((g) => g.provider === orchProvider);
  const orchestratorDisconnected = orchIsSubscription && !orchConnected;

  return { subscriptionGroups, lionGroups, orchestratorDisconnected };
}

export interface ReconciledSelection {
  /** Provider atualmente selecionado, ou null = Auto (chat). */
  selectedProvider: OrchestratorProvider | null;
  /** true se a escolha (lion) salva esta offline mas mantida selecionada. */
  offline: boolean;
}

/**
 * Reconcilia a escolha salva com os statuses dos provedores. Puro.
 *
 * Regras (SPEC-compaction-providers S3):
 *  - Escolha de ASSINATURA (anthropic|zai|minimax|codex|kimi): permanece
 *    selecionada INDEPENDENTE do orquestrador ativo. offline=true se o status
 *    do (runtime, provider) salvo nao reporta connected. Sem fallback silencioso
 *    para Auto (a regra stale foi removida).
 *  - Escolha LION (orchestratorCompactionRuntime === 'lion-sdk'): permanece
 *    selecionada mesmo se o orquestrador mudou; offline se desconectada (backend
 *    dara erro claro na hora da compactacao).
 *  - Vazio: Auto.
 */
export function reconcileCompactionSelection(
  settings: AppSettings,
  statuses: ProviderStatusEntry[],
): ReconciledSelection {
  const savedRuntime = settings.orchestratorCompactionRuntime;
  const savedProvider = settings.orchestratorCompactionProvider;

  // Nada salvo -> Auto.
  if (!savedProvider || !savedRuntime) {
    return { selectedProvider: null, offline: false };
  }

  // Qualquer escolha salva (assinatura ou lion) permanece selecionada; offline
  // reflete o status do par (runtime, provider) salvo. Mesma semantica para
  // ambos os ramos: nao cai para Auto so porque o orquestrador trocou.
  const st = findStatus(statuses, savedRuntime, savedProvider);
  const offline = st?.connected !== true;
  return { selectedProvider: savedProvider, offline };
}

/**
 * Patch que limpa a escolha de compactacao (Auto / herda chat). Puro.
 * Mantem a forma legada: os tres campos vao para string vazia.
 */
export function buildClearPatch(): Partial<AppSettings> {
  return {
    orchestratorCompactionRuntime: '' as unknown as OrchestratorRuntime,
    orchestratorCompactionProvider: '' as unknown as OrchestratorProvider,
    orchestratorCompactionModel: '',
  };
}

interface Props {
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => void;
}

export function CompactionModelSelector({ settings, onUpdate }: Props) {
  const [statuses, setStatuses] = useState<ProviderStatusEntry[]>([]);

  useEffect(() => {
    window.lionclaw.provider
      .listStatuses()
      .then((result) => {
        if (Array.isArray(result)) setStatuses(result);
      })
      .catch(() => setStatuses([]));
  }, []);

  const handleClear = useCallback(() => {
    onUpdate(buildClearPatch());
  }, [onUpdate]);

  const handleModelChange = useCallback(
    (runtime: OrchestratorRuntime, provider: OrchestratorProvider, model: string) => {
      onUpdate({
        orchestratorCompactionRuntime: runtime,
        orchestratorCompactionProvider: provider,
        orchestratorCompactionModel: model,
      });
    },
    [onUpdate],
  );

  const { subscriptionGroups, lionGroups, orchestratorDisconnected } = buildCompactionGroups(
    statuses,
    settings,
  );
  const { selectedProvider, offline } = reconcileCompactionSelection(settings, statuses);

  const savedModel = settings.orchestratorCompactionModel;
  const isAuto = selectedProvider === null;

  // Nenhum provider disponivel: orquestrador (de assinatura) desconectado E sem
  // nenhum provedor de assinatura nem lion conectado.
  const hasAnyProvider = subscriptionGroups.length > 0 || lionGroups.length > 0;
  const showDisconnectedWarning = !hasAnyProvider && orchestratorDisconnected;

  // Modelos do provider selecionado, para o dropdown. Procura primeiro nos
  // provedores de assinatura, depois nos lion.
  let selectedModels: ProviderModelEntry[] = [];
  let selectedRuntime: OrchestratorRuntime | null = null;
  if (selectedProvider) {
    const sub = subscriptionGroups.find((g) => g.provider === selectedProvider);
    if (sub) {
      selectedModels = sub.models;
      selectedRuntime = sub.runtime;
    } else {
      const lion = lionGroups.find((g) => g.provider === selectedProvider);
      if (lion) {
        selectedModels = lion.models;
        selectedRuntime = 'lion-sdk';
      } else if (offline) {
        // Selecionado mas offline (provedor nao mais conectado): sem modelos no
        // status, ainda preservamos o runtime salvo para nao perder a escolha.
        selectedRuntime = settings.orchestratorCompactionRuntime ?? null;
      }
    }
  }

  const renderProviderChip = (
    key: string,
    label: string,
    active: boolean,
    onClick: () => void,
    opts?: { offline?: boolean },
  ) => (
    <button
      key={key}
      type="button"
      onClick={onClick}
      className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors border ${
        active
          ? 'bg-amber-600/15 text-amber-300 border-amber-600/40'
          : 'bg-zinc-800/50 text-zinc-400 hover:text-zinc-200 border-zinc-700'
      }`}
    >
      {label}
      {opts?.offline && <span className="ml-1 text-[9px] text-red-400">offline</span>}
    </button>
  );

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium text-zinc-300 flex items-center gap-2">
          <PackageSearch size={16} className="text-amber-500" />
          Modelo de compactacao (opcional)
        </h2>
        {!isAuto && (
          <button
            type="button"
            onClick={handleClear}
            className="text-[10px] text-zinc-500 hover:text-zinc-300 transition-colors underline"
          >
            Limpar
          </button>
        )}
      </div>

      <p className="text-xs text-zinc-500">
        Vazio = usar o mesmo modelo do chat. Escolha qualquer provedor de assinatura conectado ou um provedor local conectado (Ollama/LM Studio). Vale para compactacao e dreaming.
      </p>

      <div className="bg-zinc-900 rounded-lg border border-zinc-800 px-4 py-3 space-y-3">
        {showDisconnectedWarning && (
          <p className="text-xs text-amber-400/80">
            Conecte um provedor em External Providers
          </p>
        )}

        {/* Grupo 1: provedores de assinatura conectados */}
        {subscriptionGroups.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-[10px] uppercase tracking-wide text-zinc-500">
              Provedores de assinatura
            </p>
            <div className="flex flex-wrap gap-1">
              {subscriptionGroups.map((g) => {
                const isActiveOrch =
                  settings.orchestratorRuntime === g.runtime &&
                  settings.orchestratorProvider === g.provider;
                const chipLabel = isActiveOrch ? `${g.label} (atual)` : g.label;
                return renderProviderChip(
                  `sub-${g.provider}`,
                  chipLabel,
                  selectedProvider === g.provider,
                  () => {
                    const firstModel = g.models[0]?.id ?? '';
                    if (firstModel) {
                      handleModelChange(g.runtime, g.provider, firstModel);
                    }
                  },
                );
              })}
            </div>
          </div>
        )}

        {/* Grupo 2: locais / lion conectados */}
        {lionGroups.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-[10px] uppercase tracking-wide text-zinc-500">
              Locais / Lion conectados
            </p>
            <div className="flex flex-wrap gap-1">
              {lionGroups.map((g) =>
                renderProviderChip(
                  `lion-${g.provider}`,
                  g.label,
                  selectedProvider === g.provider,
                  () => {
                    const firstModel = g.models[0]?.id ?? '';
                    if (firstModel) {
                      handleModelChange('lion-sdk', g.provider, firstModel);
                    }
                  },
                ),
              )}
            </div>
          </div>
        )}

        {/* Escolha salva mas offline (provedor de assinatura ou lion nao mais
            conectado). Cobre ambos os ramos: o pick fica selecionado, sem chip
            ativo em nenhum dos grupos visiveis. */}
        {offline &&
          selectedProvider &&
          !subscriptionGroups.some((g) => g.provider === selectedProvider) &&
          !lionGroups.some((g) => g.provider === selectedProvider) && (
            <div className="space-y-1.5">
              <p className="text-[10px] uppercase tracking-wide text-zinc-500">
                Escolha salva
              </p>
              <div className="flex flex-wrap gap-1">
                {renderProviderChip(
                  `offline-${selectedProvider}`,
                  savedProviderLabel(selectedProvider),
                  true,
                  () => {
                    /* mantida selecionada; clique nao reseta */
                  },
                  { offline: true },
                )}
              </div>
            </div>
          )}

        {/* Auto (chat) sempre presente */}
        <div className="flex flex-wrap gap-1">
          {renderProviderChip('auto', 'Auto (chat)', isAuto, handleClear)}
        </div>

        {/* Dropdown de modelos do provider selecionado */}
        {!isAuto && selectedRuntime && selectedModels.length > 0 && (
          <select
            value={savedModel ?? selectedModels[0]?.id ?? ''}
            onChange={(e) =>
              selectedProvider &&
              handleModelChange(selectedRuntime, selectedProvider, e.target.value)
            }
            className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-zinc-100 outline-none focus:border-amber-500/50"
          >
            {selectedModels.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName || m.id}
              </option>
            ))}
          </select>
        )}

        {!isAuto && selectedProvider && selectedModels.length === 0 && !offline && (
          <p className="text-xs text-zinc-500">
            Nenhum modelo disponivel reportado pelo provedor.
          </p>
        )}
      </div>
    </section>
  );
}
