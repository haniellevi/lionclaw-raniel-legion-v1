import { useState } from 'react';
import { AlertTriangle, X, Loader2 } from 'lucide-react';

interface DestructiveUnlockModalProps {
  projectId: string;
  onClose: () => void;
  /** Called when destructive unlock succeeds (parent should navigate to Studio) */
  onSuccess?: (designRevisionId: string) => void;
}

const REQUIRED_CONFIRMATION = 'DESBLOQUEAR DESIGN';

export function DestructiveUnlockModal({
  projectId,
  onClose,
  onSuccess,
}: DestructiveUnlockModalProps) {
  const [inputValue, setInputValue] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isConfirmed = inputValue === REQUIRED_CONFIRMATION;

  const handleConfirm = async () => {
    if (!isConfirmed) return;
    setLoading(true);
    setError(null);
    try {
      const result = await window.lionclaw.openDesign.destructiveUnlock(projectId, inputValue) as
        | { ok: true; designRevisionId: string; archivePath: string }
        | { error: string };

      if ('error' in result) {
        if (result.error === 'invalid-confirmation') {
          setError('Confirmacao invalida. Digite exatamente: DESBLOQUEAR DESIGN');
        } else {
          setError(result.error);
        }
        return;
      }

      onSuccess?.(result.designRevisionId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70">
      <div className="relative w-full max-w-md bg-zinc-900 border border-red-800/60 rounded-xl shadow-2xl p-6">
        {/* Close */}
        <button
          onClick={onClose}
          className="absolute top-4 right-4 text-zinc-500 hover:text-zinc-300 transition-colors"
          aria-label="Fechar"
        >
          <X size={16} />
        </button>

        {/* Header */}
        <div className="flex items-center gap-3 mb-4">
          <div className="p-2 rounded-full bg-red-950/60">
            <AlertTriangle size={20} className="text-red-400" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-red-300">
              Desbloqueio destrutivo do Design Lock
            </h2>
            <p className="text-[11px] text-zinc-500 mt-0.5">Acao irreversivel</p>
          </div>
        </div>

        {/* Warning body */}
        <div className="space-y-2 mb-4 text-[12px] text-zinc-300 leading-relaxed">
          <p>
            Esta acao vai <strong className="text-red-300">arquivar</strong> o design lock
            atual, incluindo mensagens, metricas e artefatos das fases 5 em diante.
          </p>
          <p>
            O projeto voltara para a Fase 5 (Open Design Studio). O design travado anterior
            ficara disponivel somente como referencia historica em{' '}
            <code className="text-zinc-400 bg-zinc-800 px-1 rounded">snapshots/revisions/</code>.
          </p>
          <p className="text-amber-400 font-medium">
            Nenhum dado e apagado, apenas arquivado. Mas o estado ativo do pipeline sera resetado.
          </p>
        </div>

        {/* Confirmation input */}
        <div className="mb-4">
          <label className="block text-[11px] text-zinc-400 mb-1.5">
            Para confirmar, digite:{' '}
            <code className="text-red-300 bg-zinc-800 px-1 rounded">{REQUIRED_CONFIRMATION}</code>
          </label>
          <input
            type="text"
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            placeholder={REQUIRED_CONFIRMATION}
            className="w-full px-3 py-2 text-sm bg-zinc-800 border border-zinc-700 rounded-lg text-zinc-100 placeholder-zinc-600 focus:outline-none focus:border-red-600 transition-colors"
            autoComplete="off"
            spellCheck={false}
          />
        </div>

        {/* Error */}
        {error && (
          <p className="text-[11px] text-red-400 mb-3">{error}</p>
        )}

        {/* Actions */}
        <div className="flex justify-end gap-2">
          <button
            onClick={onClose}
            disabled={loading}
            className="px-4 py-2 text-xs text-zinc-400 border border-zinc-700 rounded-lg hover:bg-zinc-800 hover:text-zinc-200 transition-colors disabled:opacity-40"
          >
            Cancelar
          </button>
          <button
            onClick={() => void handleConfirm()}
            disabled={!isConfirmed || loading}
            className="flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-red-700 hover:bg-red-600 text-white rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {loading ? (
              <>
                <Loader2 size={12} className="animate-spin" />
                Arquivando...
              </>
            ) : (
              'Confirmar Desbloqueio Destrutivo'
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
