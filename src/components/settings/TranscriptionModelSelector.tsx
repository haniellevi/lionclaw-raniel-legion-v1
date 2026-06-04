import { useCallback, useEffect, useMemo, useState } from 'react';
import { AudioLines } from 'lucide-react';
import type { AppSettings, LocalWhisperRuntimeStatus, VoiceTranscriptionModel } from '@/types';
import {
  DEFAULT_VOICE_TRANSCRIPTION_MODEL,
  VOICE_TRANSCRIPTION_MODELS,
} from '@/constants/transcription-models';

interface Props {
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => void;
}

export function TranscriptionModelSelector({ settings, onUpdate }: Props) {
  const selected = settings.voiceTranscriptionModel || DEFAULT_VOICE_TRANSCRIPTION_MODEL;
  const apiModels = useMemo(
    () => VOICE_TRANSCRIPTION_MODELS.filter((model) => model.provider === 'openai'),
    [],
  );
  const localModels = useMemo(
    () => VOICE_TRANSCRIPTION_MODELS.filter((model) => model.provider === 'local'),
    [],
  );
  const [statusByModel, setStatusByModel] = useState<Record<string, { installed: boolean; path?: string; sizeBytes?: number }>>({});
  const [runtimeStatus, setRuntimeStatus] = useState<LocalWhisperRuntimeStatus | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [installingRuntime, setInstallingRuntime] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshLocalStatuses = useCallback(async () => {
    const [runtime, entries] = await Promise.all([
      window.lionclaw.voice.getTranscriptionRuntimeStatus(),
      Promise.all(
        localModels.map(async (model) => {
          const status = await window.lionclaw.voice.getTranscriptionModelStatus(model.id);
          return [model.id, status] as const;
        }),
      ),
    ]);
    setRuntimeStatus(runtime);
    setStatusByModel(Object.fromEntries(entries.map(([id, status]) => [
      id,
      {
        installed: status.installed === true,
        path: status.path,
        sizeBytes: status.sizeBytes,
      },
    ])));
  }, [localModels]);

  useEffect(() => {
    void refreshLocalStatuses().catch(() => undefined);
  }, [refreshLocalStatuses]);

  const handleSelect = (model: VoiceTranscriptionModel) => {
    onUpdate({ voiceTranscriptionModel: model });
  };

  const handleDownload = async (model: VoiceTranscriptionModel) => {
    setError(null);
    setDownloading(model);
    try {
      const result = await window.lionclaw.voice.downloadTranscriptionModel(model);
      if ('error' in result && result.error) {
        throw new Error(result.error);
      }
      await refreshLocalStatuses();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDownloading(null);
    }
  };

  const handleInstallRuntime = async () => {
    setError(null);
    setInstallingRuntime(true);
    try {
      const result = await window.lionclaw.voice.installTranscriptionRuntime();
      if (result.error) {
        throw new Error(result.error);
      }
      await refreshLocalStatuses();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstallingRuntime(false);
    }
  };

  return (
    <section className="space-y-2">
      <div>
        <h2 className="text-sm font-medium text-zinc-300 flex items-center gap-2">
          <AudioLines size={16} className="text-amber-500" />
          Modelo de transcricao
        </h2>
        <p className="text-xs text-zinc-500 mt-1">
          Usado por audio no chat, conversa por voz e Telegram. Independente do SDK escolhido.
        </p>
      </div>

      <div className="bg-zinc-900 rounded-lg border border-zinc-800 px-4 py-3 space-y-4">
        <ModelGroup
          title="API"
          models={apiModels}
          selected={selected}
          onSelect={handleSelect}
        />
        <LocalRuntimePanel
          status={runtimeStatus}
          installing={installingRuntime}
          onInstall={handleInstallRuntime}
        />
        <ModelGroup
          title="Local"
          models={localModels}
          selected={selected}
          onSelect={handleSelect}
          statusByModel={statusByModel}
          downloading={downloading}
          onDownload={handleDownload}
        />
        {error && (
          <p className="text-xs text-red-400 leading-relaxed">{error}</p>
        )}
        <p className="text-[11px] leading-relaxed text-zinc-600">
          Downloads ficam fora do projeto: modelos em ~/.lionclaw/models/whisper e binarios em ~/.lionclaw/bin.
        </p>
      </div>
    </section>
  );
}

function LocalRuntimePanel({
  status,
  installing,
  onInstall,
}: {
  status: LocalWhisperRuntimeStatus | null;
  installing: boolean;
  onInstall: () => void;
}) {
  const installed = status?.installed === true;
  const runtimePath = status?.path || status?.managedPath;
  const sourceLabel = status?.source ? {
    custom: 'caminho customizado',
    managed: '~/.lionclaw',
    bundled: 'app',
    path: 'PATH',
  }[status.source] : null;

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/30 px-3 py-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-zinc-300">Runtime whisper.cpp</p>
          <p className="mt-0.5 text-[11px] text-zinc-500">
            {installed ? `Instalado${sourceLabel ? ` (${sourceLabel})` : ''}` : 'Necessario para modelos locais.'}
          </p>
          {runtimePath && (
            <p className="mt-1 truncate text-[11px] text-zinc-600">{runtimePath}</p>
          )}
        </div>
        <button
          type="button"
          onClick={onInstall}
          disabled={installed || installing}
          className={`shrink-0 px-2.5 py-1 rounded-md text-[11px] border transition-colors ${
            installed
              ? 'border-emerald-700/60 text-emerald-400 bg-emerald-950/20'
              : 'border-amber-600/40 text-amber-300 bg-amber-600/10 hover:bg-amber-600/20 disabled:opacity-60'
          }`}
        >
          {installed ? 'Instalado' : installing ? 'Instalando...' : 'Instalar runtime'}
        </button>
      </div>
    </div>
  );
}

function ModelGroup({
  title,
  models,
  selected,
  onSelect,
  statusByModel,
  downloading,
  onDownload,
}: {
  title: string;
  models: typeof VOICE_TRANSCRIPTION_MODELS;
  selected: VoiceTranscriptionModel;
  onSelect: (model: VoiceTranscriptionModel) => void;
  statusByModel?: Record<string, { installed: boolean; path?: string; sizeBytes?: number }>;
  downloading?: string | null;
  onDownload?: (model: VoiceTranscriptionModel) => void;
}) {
  return (
    <div className="space-y-2">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">{title}</p>
      {models.map((model) => {
        const isSelected = selected === model.id;
        const status = statusByModel?.[model.id];
        const isDownloading = downloading === model.id;
        const isLocal = model.provider === 'local';
        return (
          <div
            key={model.id}
            className={`w-full text-left px-3 py-2 rounded-lg border transition-colors ${
              isSelected
                ? 'bg-amber-600/15 text-amber-200 border-amber-600/40'
                : 'bg-zinc-800/40 text-zinc-300 border-zinc-700 hover:border-zinc-600'
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <button
                type="button"
                onClick={() => onSelect(model.id)}
                className="min-w-0 flex-1 text-left"
              >
                <span className="block text-sm font-medium">{model.label}</span>
                <span className="block text-xs text-zinc-500 mt-0.5">
                  {model.description}
                  {model.sizeLabel ? ` (${model.sizeLabel})` : ''}
                </span>
                {isLocal && status?.path && (
                  <span className="block text-[11px] text-zinc-600 mt-1 truncate">{status.path}</span>
                )}
              </button>

              {isLocal && onDownload && (
                <button
                  type="button"
                  onClick={() => onDownload(model.id)}
                  disabled={isDownloading || status?.installed}
                  className={`shrink-0 px-2.5 py-1 rounded-md text-[11px] border transition-colors ${
                    status?.installed
                      ? 'border-emerald-700/60 text-emerald-400 bg-emerald-950/20'
                      : 'border-amber-600/40 text-amber-300 bg-amber-600/10 hover:bg-amber-600/20 disabled:opacity-60'
                  }`}
                >
                  {status?.installed ? 'Instalado' : isDownloading ? 'Baixando...' : 'Baixar'}
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
