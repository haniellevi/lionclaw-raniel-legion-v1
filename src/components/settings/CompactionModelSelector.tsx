/**
 * SPEC-002 §5.9 line 213.
 * Seletor opcional de modelo de compactacao Lion-SDK.
 *
 * Renderiza abaixo do OrchestratorSelector na aba Orquestrador.
 * Label: "Modelo de compactacao (opcional)".
 * Helper: "Vazio = usar o mesmo modelo do chat".
 * Reusa visual do OrchestratorSelector (zinc + amber).
 * Apenas providers Lion-SDK conectados aparecem.
 */

import { useState, useEffect, useCallback } from 'react';
import { PackageSearch } from 'lucide-react';
import type {
  ProviderStatusEntry,
  OrchestratorRuntime,
  OrchestratorProvider,
  AppSettings,
} from '@/types';

// Lion-SDK providers que suportam compactacao local.
// SPEC-003 §13.3 lines 885-889: Gemini Agent Platform incluido pois Sprint 2 S2.14
// adicionou o branch server-side no compaction resolver.
const COMPACTION_PROVIDERS: Array<{
  label: string;
  runtime: OrchestratorRuntime;
  provider: OrchestratorProvider;
}> = [
  { label: 'Ollama', runtime: 'lion-sdk', provider: 'ollama' },
  { label: 'LM Studio', runtime: 'lion-sdk', provider: 'lmstudio' },
  { label: 'OpenAI-compat', runtime: 'lion-sdk', provider: 'openai-compatible' },
  { label: 'Gemini Agent Platform', runtime: 'lion-sdk', provider: 'vertex-ai' },
];

function findStatus(
  statuses: ProviderStatusEntry[],
  runtime: OrchestratorRuntime,
  provider: OrchestratorProvider,
): ProviderStatusEntry | undefined {
  return statuses.find((s) => s.runtime === runtime && s.provider === provider);
}

interface Props {
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => void;
}

export function CompactionModelSelector({ settings, onUpdate }: Props) {
  const [statuses, setStatuses] = useState<ProviderStatusEntry[]>([]);

  useEffect(() => {
    window.lionclaw.provider.listStatuses().then((result) => {
      if (Array.isArray(result)) setStatuses(result);
    }).catch(() => setStatuses([]));
  }, []);

  const handleClear = useCallback(() => {
    onUpdate({
      orchestratorCompactionRuntime: '' as unknown as OrchestratorRuntime,
      orchestratorCompactionProvider: '' as unknown as OrchestratorProvider,
      orchestratorCompactionModel: '' as unknown as AppSettings['orchestratorCompactionModel'],
    });
  }, [onUpdate]);

  const handleModelChange = useCallback(
    (
      runtime: OrchestratorRuntime,
      provider: OrchestratorProvider,
      model: string,
    ) => {
      onUpdate({
        orchestratorCompactionRuntime: runtime,
        orchestratorCompactionProvider: provider,
        orchestratorCompactionModel: model,
      });
    },
    [onUpdate],
  );

  const connected = COMPACTION_PROVIDERS.filter((p) => {
    const st = findStatus(statuses, p.runtime, p.provider);
    return st?.connected === true;
  });

  const savedProvider = settings.orchestratorCompactionProvider;
  const savedModel = settings.orchestratorCompactionModel;

  const activeEntry = connected.find((p) => p.provider === savedProvider) ?? null;
  const activeModels = activeEntry
    ? (findStatus(statuses, activeEntry.runtime, activeEntry.provider)?.models ?? [])
    : [];

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium text-zinc-300 flex items-center gap-2">
          <PackageSearch size={16} className="text-amber-500" />
          Modelo de compactacao (opcional)
        </h2>
        {(savedProvider || savedModel) && (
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
        Vazio = usar o mesmo modelo do chat. Apenas provedores Lion-SDK conectados aparecem.
      </p>

      {connected.length === 0 ? (
        <div className="bg-zinc-900 rounded-lg border border-zinc-800 px-4 py-3">
          <p className="text-xs text-zinc-500">
            Nenhum provedor Lion-SDK conectado para usar como compactador.
          </p>
        </div>
      ) : (
        <div className="bg-zinc-900 rounded-lg border border-zinc-800 px-4 py-3 space-y-3">
          {/* Provider selector */}
          <div className="flex flex-wrap gap-1">
            <button
              type="button"
              onClick={handleClear}
              className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors border ${
                !savedProvider
                  ? 'bg-amber-600/15 text-amber-300 border-amber-600/40'
                  : 'bg-zinc-800/50 text-zinc-400 hover:text-zinc-200 border-zinc-700'
              }`}
            >
              Auto (chat)
            </button>
            {connected.map((p) => {
              const isActive = savedProvider === p.provider;
              return (
                <button
                  key={p.provider}
                  type="button"
                  onClick={() => {
                    const st = findStatus(statuses, p.runtime, p.provider);
                    const firstModel = st?.models?.[0]?.id ?? '';
                    if (firstModel) {
                      handleModelChange(p.runtime, p.provider, firstModel);
                    }
                  }}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors border ${
                    isActive
                      ? 'bg-amber-600/15 text-amber-300 border-amber-600/40'
                      : 'bg-zinc-800/50 text-zinc-400 hover:text-zinc-200 border-zinc-700'
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>

          {/* Model dropdown (when a provider is selected) */}
          {activeEntry && activeModels.length > 0 && (
            <select
              value={savedModel ?? activeModels[0]?.id ?? ''}
              onChange={(e) =>
                handleModelChange(activeEntry.runtime, activeEntry.provider, e.target.value)
              }
              className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-zinc-100 outline-none focus:border-amber-500/50"
            >
              {activeModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName || m.id}
                </option>
              ))}
            </select>
          )}

          {activeEntry && activeModels.length === 0 && (
            <p className="text-xs text-zinc-500">
              Nenhum modelo disponivel reportado pelo provedor.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
