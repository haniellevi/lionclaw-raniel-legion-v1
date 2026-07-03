/**
 * src/components/dynamic-workflow/NewDynamicWorkflowModal.tsx
 *
 * Modal de criacao de workflow dinamico (SPEC 13.2 / AC-12, parte UI). Campos:
 * projectPath; specPath OU texto da SPEC; workflowPath opcional; politica de
 * gate padrao; escolha do builder agent; autonomia (`semi` default, `full`
 * apenas explicito); e o PREVIEW OBRIGATORIO do manifest antes de iniciar.
 *
 * Modo unico Executar (SPEC-010 redesign sec 8): o fluxo sempre gera, valida e
 * INICIA o run apos o preview. Os 3 modos cosmeticos (gerar/validar/executar)
 * foram removidos; o backend (createFromSpec/generateAndStart/validate) segue
 * intacto, so muda o call-site da UI.
 *
 * Regra dura do AC-12 (parte UI): o botao de iniciar fica DESABILITADO ate
 * existir um preview. S07 e shell, entao o preview e dirigido por DADOS dos
 * proprios campos (placeholder honesto); a geracao REAL do manifest (builder +
 * validate) chega na S09 e substitui o corpo do preview sem mudar este gate.
 *
 * Fidelidade visual obrigatoria (SPEC 13.6): dialog `bg-zinc-900` borda
 * `border-zinc-800`, inputs `bg-zinc-800` borda `border-zinc-700` foco amber,
 * botoes amber-600, erros vermelhos. Espelha o NewPipelineModal sem editar o
 * original.
 */
import { useState, useEffect, useRef } from 'react';
import {
  X,
  Folder,
  Loader2,
  FileText,
  Eye,
  PlayCircle,
} from 'lucide-react';
import { useDynamicWorkflowStore } from '@/stores/dynamic-workflow-store';
import type {
  AgentConfig,
  DynamicWorkflowGateMode,
  DynamicWorkflowAutonomyMode,
} from '@/types';

// ---------------------------------------------------------------------------
// Opcoes estaticas (SPEC 13.2)
// ---------------------------------------------------------------------------

const GATE_MODE_OPTIONS: Array<{ value: DynamicWorkflowGateMode; label: string }> = [
  { value: 'human', label: 'Humano aprova' },
  { value: 'orchestrator', label: 'Orquestrador decide' },
  { value: 'auto', label: 'Automatico (checks)' },
];

const DEFAULT_BUILDER_ID = 'dynamic-workflow-builder';

// ---------------------------------------------------------------------------

interface FieldErrors {
  projectPath?: string;
  spec?: string;
}

interface NewDynamicWorkflowModalProps {
  onClose: () => void;
  onCreated: (runId: string) => Promise<void>;
}

export function NewDynamicWorkflowModal({ onClose, onCreated }: NewDynamicWorkflowModalProps) {
  // SM-12: a geracao do pacote (builder) e NAO-BLOQUEANTE - dispara e libera a
  // tela com um card "criando workflow..." na lista. `generateAndStart` (blocking)
  // fica para o caminho que ainda quiser esperar (nao usado aqui).
  const generateAndStartBackground = useDynamicWorkflowStore(
    (s) => s.generateAndStartBackground,
  );
  const start = useDynamicWorkflowStore((s) => s.start);
  const createFromWorkflow = useDynamicWorkflowStore((s) => s.createFromWorkflow);

  // ---- Campos (SPEC 13.2) ----
  const [name, setName] = useState('');
  const [projectPath, setProjectPath] = useState('');
  const [specPath, setSpecPath] = useState('');
  const [specText, setSpecText] = useState('');
  const [specSource, setSpecSource] = useState<'path' | 'text'>('path');
  const [workflowPath, setWorkflowPath] = useState('');
  const [gateMode, setGateMode] = useState<DynamicWorkflowGateMode>('human');
  const [builderAgentId, setBuilderAgentId] = useState(DEFAULT_BUILDER_ID);
  const [autonomy, setAutonomy] = useState<DynamicWorkflowAutonomyMode>('semi');

  // ---- Catalogo de builders (squad dynamic-workflow) ----
  const [builders, setBuilders] = useState<AgentConfig[]>([]);

  // ---- Preview obrigatorio (AC-12) ----
  // `hasPreview` e o gate: o botao iniciar so habilita depois que o usuario
  // gerou o preview com os campos atuais. Qualquer edicao de campo INVALIDA o
  // preview (forca regerar), para o usuario nunca iniciar com dados defasados.
  const [hasPreview, setHasPreview] = useState(false);

  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Aviso quando o builder cai no template semeado (fallback): NAO navega em
  // silencio; mostra o motivo e deixa o usuario abrir o run explicitamente.
  const [fallbackNotice, setFallbackNotice] = useState<{
    runId: string;
    reason?: string;
    alreadyStarted?: boolean;
  } | null>(null);
  // Atividade ao vivo do builder (chunks kind 'builder' do canal de stream):
  // o que o agente esta fazendo (Read/Glob/Grep + progresso do pacote) + elapsed.
  const [builderActivity, setBuilderActivity] = useState<string[]>([]);
  const [builderElapsed, setBuilderElapsed] = useState(0);
  const activityEndRef = useRef<HTMLDivElement | null>(null);
  const [creating, setCreating] = useState(false);

  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    nameInputRef.current?.focus();
  }, []);

  // Carrega os builders do squad dynamic-workflow (seed da S02).
  useEffect(() => {
    let mounted = true;
    window.lionclaw.agents
      .list()
      .then((agents) => {
        if (!mounted) return;
        const dwBuilders = agents.filter(
          (a) => a.squad === 'dynamic-workflow' && a.id.includes('builder'),
        );
        setBuilders(dwBuilders);
        // Se o builder default nao existir no catalogo, cai no primeiro disponivel.
        if (dwBuilders.length > 0 && !dwBuilders.some((a) => a.id === DEFAULT_BUILDER_ID)) {
          setBuilderAgentId(dwBuilders[0].id);
        }
      })
      .catch(() => {
        if (mounted) setBuilders([]);
      });
    return () => {
      mounted = false;
    };
  }, []);

  // Qualquer mudanca nos campos que alimentam o pacote invalida o preview.
  // (eslint exhaustive-deps: invalidar quando QUALQUER um destes muda.)
  useEffect(() => {
    setHasPreview(false);
  }, [projectPath, specPath, specText, specSource, workflowPath, builderAgentId, gateMode]);

  // Assina o stream do builder enquanto cria: mostra a geracao acontecendo
  // em vez de spinner cego. Cleanup obrigatorio (convencao de listener IPC).
  useEffect(() => {
    if (!creating) return;
    const off = window.lionclaw.dynamicWorkflow.onEvent((chunk) => {
      if (chunk.kind !== 'builder') return;
      setBuilderActivity((prev) => {
        const line =
          chunk.type === 'tool_call'
            ? `${chunk.toolName ?? 'tool'}  ${chunk.content ?? ''}`.trimEnd()
            : chunk.type === 'done'
              ? `pronto: ${chunk.content ?? 'pacote gerado'}`
              : chunk.type === 'error'
                ? `erro: ${chunk.content ?? ''}`
                : chunk.content ?? '';
        if (!line) return prev;
        // Progresso de texto atualiza a propria linha (sem spam visual).
        const next =
          chunk.type === 'text' &&
          prev.length > 0 &&
          prev[prev.length - 1].startsWith('escrevendo')
            ? [...prev.slice(0, -1), line]
            : [...prev, line];
        return next.slice(-40);
      });
    });
    return off;
  }, [creating]);

  // Elapsed (1s) da geracao enquanto o modal esta criando.
  useEffect(() => {
    if (!creating) return;
    const startedAt = Date.now();
    setBuilderElapsed(0);
    const t = window.setInterval(
      () => setBuilderElapsed(Math.floor((Date.now() - startedAt) / 1000)),
      1000,
    );
    return () => window.clearInterval(t);
  }, [creating]);

  // Auto-scroll do painel de atividade conforme chegam linhas novas.
  useEffect(() => {
    activityEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [builderActivity]);

  // ---- Validacao ----

  const validate = (): FieldErrors => {
    const errors: FieldErrors = {};
    if (!projectPath.trim()) {
      errors.projectPath = 'Caminho do projeto e obrigatorio.';
    }
    // SPEC obrigatoria a menos que o usuario traga um workflow.js pronto.
    const hasWorkflow = workflowPath.trim().length > 0;
    if (!hasWorkflow) {
      if (specSource === 'path' && !specPath.trim()) {
        errors.spec = 'Informe o caminho da SPEC ou cole o texto.';
      } else if (specSource === 'text' && !specText.trim()) {
        errors.spec = 'Cole o texto da SPEC ou informe o caminho.';
      }
    }
    return errors;
  };

  const liveErrors = validate();
  const isValid = Object.keys(liveErrors).length === 0;

  const visibleErrors: FieldErrors = {};
  for (const key of Object.keys(liveErrors) as Array<keyof FieldErrors>) {
    if (touched[key]) visibleErrors[key] = liveErrors[key];
  }

  // ---- Acoes ----

  const handlePickDirectory = async () => {
    const dir = await window.lionclaw.shell.selectDirectory();
    if (dir) setProjectPath(dir);
  };

  const handlePickSpec = async () => {
    const file = await window.lionclaw.dialog.openFile([
      { name: 'SPEC (Markdown/texto)', extensions: ['md', 'markdown', 'txt'] },
    ]);
    if (file) {
      setSpecPath(file);
      setTouched((p) => ({ ...p, spec: true }));
    }
  };

  const handlePickWorkflow = async () => {
    const file = await window.lionclaw.dialog.openFile([
      { name: 'workflow.js', extensions: ['js'] },
    ]);
    if (file) setWorkflowPath(file);
  };

  // Preview obrigatorio. Na S07 o conteudo e placeholder dirigido pelos campos;
  // a S09 substitui por manifest real (builder + validate). O importante aqui e
  // o GATE: marcar hasPreview habilita o iniciar.
  const handleGeneratePreview = () => {
    setTouched({ projectPath: true, spec: true });
    if (!isValid) return;
    setHasPreview(true);
  };

  const buildCommonInput = () => {
    return {
      projectPath: projectPath.trim(),
      name: name.trim() || undefined,
      specPath: specSource === 'path' && specPath.trim() ? specPath.trim() : undefined,
      specText: specSource === 'text' && specText.trim() ? specText.trim() : undefined,
      autonomy,
    };
  };

  const handleStart = async () => {
    if (!hasPreview || !isValid) return;
    const hasWorkflow = workflowPath.trim().length > 0;

    // SM-12: caminho da SPEC (com builder) e NAO-BLOQUEANTE. Dispara o
    // gerar-e-iniciar em BACKGROUND (card "criando workflow..." + cronometro na
    // lista) e FECHA o modal na hora - o run real aparece quando o pacote conclui.
    // Sem builder (workflow.js pronto) o caminho e quase instantaneo: mantemos o
    // fluxo bloqueante (cria + inicia + abre o run / trata fallback inline).
    if (!hasWorkflow) {
      // buildCommonInput ja carrega `name` (rotulo do card + param de build).
      generateAndStartBackground({
        ...buildCommonInput(),
        defaultGateMode: gateMode,
        builderAgentId,
      });
      onClose();
      return;
    }

    setCreating(true);
    setSubmitError(null);
    setFallbackNotice(null);
    setBuilderActivity([]);
    try {
      // workflow.js pronto: cria e inicia explicitamente (rapido, sem builder).
      const result = await createFromWorkflow({
        ...buildCommonInput(),
        workflowPath: workflowPath.trim(),
      });
      if ('error' in result) {
        setSubmitError(result.error);
        setCreating(false);
        return;
      }
      await start(result.runId);
      if ('fallback' in result && result.fallback) {
        setFallbackNotice({
          runId: result.runId,
          // `result` e uniao dos retornos de 2 IPCs; nem toda perna declara
          // fallbackReason e o narrowing por `in` deixa o campo como unknown,
          // entao confirmamos string via typeof antes de usar.
          reason:
            'fallbackReason' in result && typeof result.fallbackReason === 'string'
              ? result.fallbackReason
              : undefined,
          alreadyStarted: true,
        });
        setCreating(false);
        return;
      }
      await onCreated(result.runId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSubmitError(msg);
      setCreating(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onKeyDown={handleKeyDown}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-lg flex-col rounded-2xl border border-zinc-800 bg-zinc-900 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <div>
            <h2 className="text-sm font-bold text-zinc-100">Novo Workflow Dinamico</h2>
            <p className="mt-0.5 text-xs text-zinc-500">
              Gere o pacote a partir de uma SPEC e inicie apos o preview.
            </p>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-300"
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* Nome (opcional) */}
          <Field label="Nome do workflow" optional>
            <input
              ref={nameInputRef}
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Meu workflow"
              className={inputClass(false)}
            />
          </Field>

          {/* Project path */}
          <Field label="Caminho do projeto" required error={visibleErrors.projectPath}>
            <div className="flex gap-2">
              <input
                type="text"
                value={projectPath}
                onChange={(e) => setProjectPath(e.target.value)}
                onBlur={() => setTouched((p) => ({ ...p, projectPath: true }))}
                placeholder="/Users/eu/meu-projeto"
                className={`flex-1 min-w-0 font-mono text-xs ${inputClass(!!visibleErrors.projectPath)}`}
              />
              <button
                onClick={() => void handlePickDirectory()}
                className="flex shrink-0 items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-xs text-zinc-400 transition-colors hover:bg-zinc-700 hover:text-zinc-200"
                title="Selecionar pasta"
              >
                <Folder size={14} />
                Escolher
              </button>
            </div>
          </Field>

          {/* SPEC: path OU texto */}
          <Field label="SPEC" required error={visibleErrors.spec}>
            <div className="mb-2 flex gap-1">
              <SourceTab active={specSource === 'path'} onClick={() => setSpecSource('path')} label="Caminho" />
              <SourceTab active={specSource === 'text'} onClick={() => setSpecSource('text')} label="Texto" />
            </div>
            {specSource === 'path' ? (
              <div className="flex gap-2">
                <input
                  type="text"
                  value={specPath}
                  onChange={(e) => setSpecPath(e.target.value)}
                  onBlur={() => setTouched((p) => ({ ...p, spec: true }))}
                  placeholder="/Users/eu/meu-projeto/SPEC.md"
                  className={`flex-1 min-w-0 font-mono text-xs ${inputClass(!!visibleErrors.spec)}`}
                />
                <button
                  onClick={() => void handlePickSpec()}
                  className="flex shrink-0 items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-xs text-zinc-400 transition-colors hover:bg-zinc-700 hover:text-zinc-200"
                  title="Selecionar arquivo da SPEC"
                >
                  <Folder size={14} />
                  Escolher
                </button>
              </div>
            ) : (
              <textarea
                value={specText}
                onChange={(e) => setSpecText(e.target.value)}
                onBlur={() => setTouched((p) => ({ ...p, spec: true }))}
                placeholder="Cole aqui o texto da SPEC..."
                rows={4}
                className={`resize-y ${inputClass(!!visibleErrors.spec)}`}
              />
            )}
          </Field>

          {/* Workflow.js pronto (opcional) */}
          <Field label="Pacote workflow.js" optional hint="Pule o builder usando um pacote ja gerado.">
            <div className="flex gap-2">
              <input
                type="text"
                value={workflowPath}
                onChange={(e) => setWorkflowPath(e.target.value)}
                placeholder="/Users/eu/meu-projeto/.lionclaw/workflows/.../workflow.js"
                className={`flex-1 min-w-0 font-mono text-xs ${inputClass(false)}`}
              />
              <button
                onClick={() => void handlePickWorkflow()}
                className="flex shrink-0 items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-xs text-zinc-400 transition-colors hover:bg-zinc-700 hover:text-zinc-200"
                title="Selecionar workflow.js"
              >
                <Folder size={14} />
                Escolher
              </button>
            </div>
          </Field>

          {/* Builder agent */}
          <Field label="Builder agent">
            <select
              value={builderAgentId}
              onChange={(e) => setBuilderAgentId(e.target.value)}
              disabled={workflowPath.trim().length > 0}
              className={`${inputClass(false)} disabled:opacity-50`}
            >
              {builders.length === 0 && (
                <option value={DEFAULT_BUILDER_ID}>{DEFAULT_BUILDER_ID}</option>
              )}
              {builders.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </Field>

          {/* Politica de gate + Autonomia */}
          <div className="grid grid-cols-2 gap-3">
            <Field label="Politica de gate padrao">
              <select
                value={gateMode}
                onChange={(e) => setGateMode(e.target.value as DynamicWorkflowGateMode)}
                className={inputClass(false)}
              >
                {GATE_MODE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </Field>

            <Field label="Autonomia" hint="`full` exige escolha explicita.">
              <div className="flex gap-2">
                <button
                  onClick={() => setAutonomy('semi')}
                  className={`flex-1 rounded-lg border px-2 py-1.5 text-[11px] font-medium transition-colors ${
                    autonomy === 'semi'
                      ? 'border-amber-500/50 bg-amber-500/10 text-amber-300'
                      : 'border-zinc-700 bg-zinc-800/50 text-zinc-400 hover:border-zinc-600'
                  }`}
                >
                  Semi
                </button>
                <button
                  onClick={() => setAutonomy('full')}
                  className={`flex-1 rounded-lg border px-2 py-1.5 text-[11px] font-medium transition-colors ${
                    autonomy === 'full'
                      ? 'border-amber-500/50 bg-amber-500/10 text-amber-300'
                      : 'border-zinc-700 bg-zinc-800/50 text-zinc-400 hover:border-zinc-600'
                  }`}
                >
                  Full
                </button>
              </div>
            </Field>
          </div>

          {/* Preview obrigatorio (AC-12) */}
          <div className="rounded-xl border border-zinc-700 bg-zinc-800/40 p-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-300">
                <FileText size={13} />
                Preview do manifest
              </div>
              <button
                onClick={handleGeneratePreview}
                disabled={!isValid}
                className="flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-300 transition-colors hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Eye size={13} />
                {hasPreview ? 'Regerar preview' : 'Gerar preview'}
              </button>
            </div>
            {hasPreview ? (
              <div className="mt-2 space-y-1 text-[11px] text-zinc-400">
                <p className="text-zinc-300">Pacote pronto para iniciar.</p>
                <p className="font-mono text-zinc-500">projeto: {projectPath.trim()}</p>
                <p className="font-mono text-zinc-500">
                  fonte:{' '}
                  {workflowPath.trim()
                    ? 'workflow.js'
                    : specSource === 'path'
                      ? specPath.trim()
                      : 'texto da SPEC'}
                </p>
                <p className="font-mono text-zinc-500">
                  gate: {gateMode} · autonomia: {autonomy}
                </p>
                <p className="mt-1 text-zinc-600">
                  A topologia detalhada do manifest aparece aqui apos a geracao real do pacote.
                </p>
              </div>
            ) : (
              <p className="mt-2 text-[11px] text-zinc-600">
                Gere o preview para revisar o pacote antes de iniciar (obrigatorio).
              </p>
            )}
          </div>

          {/* Atividade ao vivo do builder durante a geracao */}
          {creating && (
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2.5">
              <div className="mb-1.5 flex items-center gap-2">
                <Loader2 size={12} className="animate-spin text-amber-400" />
                <span className="text-[11px] font-medium text-zinc-300">
                  Builder gerando o pacote
                </span>
                <span className="ml-auto font-mono text-[11px] text-zinc-500">
                  {formatElapsed(builderElapsed)}
                </span>
              </div>
              <div className="max-h-36 space-y-0.5 overflow-y-auto">
                {builderActivity.length === 0 && (
                  <p className="font-mono text-[10px] text-zinc-600">
                    preparando contexto e lendo a SPEC...
                  </p>
                )}
                {builderActivity.map((line, i) => (
                  <p key={i} className="truncate font-mono text-[10px] text-zinc-500">
                    {line}
                  </p>
                ))}
                <div ref={activityEndRef} />
              </div>
            </div>
          )}

          {/* Erro de submit */}
          {submitError && (
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5">
              <p className="text-xs text-red-300">{submitError}</p>
            </div>
          )}

          {/* Aviso de fallback: builder caiu no template oficial semeado */}
          {fallbackNotice && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5">
              <p className="text-xs font-medium text-amber-300">
                O builder nao gerou um pacote valido. O run foi criado a partir do
                template oficial semeado (adversarial-feature-delivery).
              </p>
              {fallbackNotice.reason && (
                <p className="mt-1 break-words font-mono text-[11px] text-amber-400/80">
                  motivo: {fallbackNotice.reason}
                </p>
              )}
              {fallbackNotice.alreadyStarted && (
                <p className="mt-1 text-[11px] text-amber-400/80">
                  O run ja foi iniciado com este template.
                </p>
              )}
              <div className="mt-2 flex gap-2">
                {!fallbackNotice.alreadyStarted && (
                  <button
                    onClick={() => {
                      const id = fallbackNotice.runId;
                      void start(id).then(() => onCreated(id));
                    }}
                    className="flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-amber-500"
                  >
                    <PlayCircle size={12} />
                    Iniciar assim mesmo
                  </button>
                )}
                <button
                  onClick={() => void onCreated(fallbackNotice.runId)}
                  className="rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-[11px] font-medium text-zinc-300 transition-colors hover:bg-zinc-700"
                >
                  Abrir run
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 border-t border-zinc-800 px-5 py-4">
          <button
            onClick={onClose}
            disabled={creating}
            className="rounded-lg bg-zinc-800 px-4 py-2 text-xs font-medium text-zinc-400 transition-colors hover:bg-zinc-700 hover:text-zinc-200 disabled:opacity-40"
          >
            Cancelar
          </button>
          <button
            onClick={() => void handleStart()}
            disabled={!hasPreview || !isValid || creating}
            title={!hasPreview ? 'Gere o preview antes de iniciar' : undefined}
            className="flex items-center gap-2 rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-amber-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {creating ? (
              <>
                <Loader2 size={13} className="animate-spin" />
                Gerando... {formatElapsed(builderElapsed)}
              </>
            ) : (
              <>
                <PlayCircle size={13} />
                Iniciar workflow
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Subcomponentes de layout (tokens 13.6)
// ---------------------------------------------------------------------------

function formatElapsed(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return m > 0 ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`;
}

function inputClass(hasError: boolean): string {
  return `w-full rounded-lg border bg-zinc-800 px-3 py-2 text-sm text-zinc-100 placeholder-zinc-600 outline-none transition-colors focus:border-amber-500/60 ${
    hasError ? 'border-red-500/60' : 'border-zinc-700'
  }`;
}

function Field({
  label,
  required,
  optional,
  hint,
  error,
  children,
}: {
  label: string;
  required?: boolean;
  optional?: boolean;
  hint?: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <label className="mb-1.5 block text-xs font-medium text-zinc-400">
        {label}
        {required && <span className="text-red-400"> *</span>}
        {optional && <span className="text-zinc-600"> (opcional)</span>}
      </label>
      {children}
      {hint && !error && <p className="mt-1 text-[11px] text-zinc-600">{hint}</p>}
      {error && (
        <p className="mt-1 text-red-400" style={{ fontSize: '12px' }}>
          {error}
        </p>
      )}
    </div>
  );
}

function SourceTab({ active, onClick, label }: { active: boolean; onClick: () => void; label: string }) {
  return (
    <button
      onClick={onClick}
      className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
        active ? 'bg-zinc-700 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300'
      }`}
    >
      {label}
    </button>
  );
}
