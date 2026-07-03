import { useMemo } from 'react';
import {
  Workflow,
  Bot,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  Ban,
  Lock,
  Hand,
} from 'lucide-react';
import { useAppStore } from '@/stores/app-store';
import { useDynamicWorkflowStore } from '@/stores/dynamic-workflow-store';
import type {
  DynamicWorkflowAutonomyMode,
  LiveActivity,
  LiveActivityStatus,
} from '@/types';

/**
 * WorkflowRunRow (SPEC-010, S16).
 *
 * Row dedicado para o bloco `kind: 'workflow'` da activity bar do orquestrador
 * (Activity Log v2), espelho do `PipelinePhaseRow` (kind `'pipeline'`) porem para
 * um run de Dynamic Workflow Pipe. Componente NOVO por composicao: os rows de
 * tool/subagent/pipeline ficam INALTERADOS (SPEC 13.3.3).
 *
 * Conteudo do bloco (SPEC 13.3.3):
 * - header: nome do workflow, status (running/paused/awaiting-gate), fase atual,
 *   node atual, custo acumulado, tempo; animacao de execucao igual a dos pipes
 *   (spinner enquanto running);
 * - filhos: cada node-agente como item estilo subagente (status-texto, reloginho,
 *   tokens, custo, summary ao concluir);
 * - grupo paralelo (validadores): sub-lista com status individual por validador;
 * - gate pendente: item destacado com CTA (abre a pagina do run para aprovar/rejeitar);
 * - intervencoes (reply/adjust/replan): itens auditaveis do bloco;
 * - clicar no header navega para a pagina do run (Workflows Dinamicos).
 *
 * Alem do que o `PipelinePhaseRow` tem, o card do workflow na barra carrega o
 * SELETOR de autonomia semi/full (SPEC 13.3.3/13.6: o seletor fica SO neste card,
 * NUNCA no header da pagina do run). Elevar para `full` e acao HUMANA (13.2/22.5);
 * o seletor chama `intervene` `{ type: 'set-autonomy', mode }` (handler da S11),
 * que gera evento + mensagem auditaveis.
 *
 * Fonte dos dados: o bloco vem do `activity_log` (migration v79), alimentado pelo
 * bridge `workflow-activity.ts` (S16) que assina o `workflowEventBus` (S06). Aqui
 * so renderizamos a arvore ja montada (`node` + `node.children`), com o mesmo
 * padrao visual e os mesmos tokens dos pipes (13.6). O `runId` viaja no campo
 * `projectId` da atividade (mesma convencao do `PipelinePhaseRow`, que reusa
 * `projectId` para habilitar o clique do bloco), permitindo abrir o run certo.
 */

// A arvore ja vem montada pelo ActivityPanel (buildTree por parentId). Reusamos a
// MESMA forma de no (LiveActivity + children) sem reimportar o helper privado do
// painel, para manter este componente testavel isoladamente.
export interface WorkflowActivityNode extends LiveActivity {
  children: WorkflowActivityNode[];
}

const STATUS_TEXT: Record<LiveActivityStatus, string> = {
  running: 'Executando',
  done: 'Concluido',
  error: 'Erro',
  stopped: 'Parado',
};

const STATUS_TEXT_CLASS: Record<LiveActivityStatus, string> = {
  running: 'text-amber-400',
  done: 'text-emerald-400',
  error: 'text-red-400',
  stopped: 'text-zinc-500',
};

function StatusIcon({ status }: { status: LiveActivityStatus }) {
  if (status === 'running') return <Loader2 className="w-3 h-3 shrink-0 text-amber-400 animate-spin" />;
  if (status === 'done') return <CheckCircle2 className="w-3 h-3 shrink-0 text-emerald-400" />;
  if (status === 'error') return <AlertTriangle className="w-3 h-3 shrink-0 text-red-400" />;
  return <Ban className="w-3 h-3 shrink-0 text-zinc-500" />;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 10_000) return `${(tokens / 1_000).toFixed(1)}K`;
  if (tokens >= 1_000) return tokens.toLocaleString();
  return String(tokens);
}

function formatCost(costUsd?: number): string | null {
  if (typeof costUsd !== 'number') return null;
  if (costUsd === 0) return '$0';
  if (costUsd < 0.001) return '<$0.001';
  if (costUsd < 0.01) return `~$${costUsd.toFixed(4)}`;
  return `~$${costUsd.toFixed(3)}`;
}

function formatDuration(ms?: number): string | null {
  if (typeof ms !== 'number' || ms <= 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  return `${m}m${rem}s`;
}

// Reloginho: enquanto roda mostra (now - startedAt); ao terminar congela na
// duracao final (durationMs se houver, senao endedAt - startedAt). Igual ao
// formatLiveClock do ActivityPanel (copia de comportamento, 13.6).
function formatLiveClock(node: LiveActivity, now: number): string | null {
  if (node.status === 'running') {
    if (!node.startedAt) return null;
    const started = Date.parse(node.startedAt);
    if (Number.isNaN(started)) return null;
    return formatDuration(Math.max(0, now - started));
  }
  if (typeof node.durationMs === 'number' && node.durationMs > 0) {
    return formatDuration(node.durationMs);
  }
  if (node.startedAt && node.endedAt) {
    const a = Date.parse(node.startedAt);
    const b = Date.parse(node.endedAt);
    if (!Number.isNaN(a) && !Number.isNaN(b) && b > a) return formatDuration(b - a);
  }
  return null;
}

// Um node-agente filho do bloco workflow: item estilo subagente do Activity Log
// v2 (status-texto, reloginho, tokens, custo, summary). Recursivo para sub-listas
// (grupo paralelo: um node "grupo" com os validadores como filhos).
function WorkflowChildRow({ node, now }: { node: WorkflowActivityNode; now: number }) {
  const tin = node.tokens?.input ?? 0;
  const tout = node.tokens?.output ?? 0;
  const hasTokens = tin > 0 || tout > 0;
  const cost = formatCost(node.costUsd);
  const clock = formatLiveClock(node, now);

  return (
    <div className="rounded border border-zinc-800/70 bg-zinc-900/30 px-2 py-1.5">
      <div className="flex items-center gap-1.5">
        <Bot className={`w-3.5 h-3.5 shrink-0 ${node.status === 'running' ? 'text-amber-400' : 'text-zinc-500'}`} />
        <span className={`truncate text-xs ${node.status === 'running' ? 'text-zinc-200' : 'text-zinc-300'}`}>
          {node.label}
        </span>
        <span className={`ml-auto shrink-0 text-[10px] font-medium ${STATUS_TEXT_CLASS[node.status]}`}>
          {STATUS_TEXT[node.status]}
        </span>
        <StatusIcon status={node.status} />
      </div>
      {node.description && (
        <div className="mt-0.5 truncate pl-5 text-[10px] text-zinc-500" title={node.description}>
          {node.description}
        </div>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-5 font-mono text-[10px] text-zinc-600">
        {clock && <span className={node.status === 'running' ? 'text-amber-400/80' : ''}>{clock}</span>}
        {hasTokens && (
          <span>
            {formatTokenCount(tin)}
            <span className="text-zinc-700">in</span> {formatTokenCount(tout)}
            <span className="text-zinc-700">out</span>
          </span>
        )}
        {cost !== null && <span>{cost}</span>}
      </div>
      {node.summary && (
        <div className="mt-0.5 line-clamp-2 pl-5 text-[10px] leading-snug text-zinc-500" title={node.summary}>
          {node.summary}
        </div>
      )}
      {node.children.length > 0 && (
        // Grupo paralelo (validadores): sub-lista com status individual por filho.
        <div className="mt-1 space-y-1 border-l border-zinc-800 pl-2">
          {node.children.map((child) => (
            <WorkflowChildRow key={child.id} node={child} now={now} />
          ))}
        </div>
      )}
    </div>
  );
}

// Seletor de autonomia semi/full (13.3.3/13.6). Fica SO neste card da activity
// bar, NUNCA no header da pagina do run. Elevar para `full` e acao humana
// (13.2/22.5); o clique dispara `intervene` `set-autonomy` (handler da S11).
function AutonomySelector({ runId, mode }: { runId: string; mode: DynamicWorkflowAutonomyMode }) {
  const intervene = useDynamicWorkflowStore((s) => s.intervene);
  const set = (next: DynamicWorkflowAutonomyMode): void => {
    if (next === mode) return;
    void intervene(runId, {
      type: 'set-autonomy',
      mode: next,
      reason: 'seletor de autonomia (activity bar)',
    });
  };

  return (
    <div
      className="mt-1.5 flex items-center gap-1 pl-5"
      role="group"
      aria-label="Autonomia do workflow"
      data-testid="workflow-autonomy-selector"
    >
      <span className="text-[10px] text-zinc-600">Autonomia</span>
      {(['semi', 'full'] as const).map((m) => (
        <button
          key={m}
          type="button"
          data-testid={`workflow-autonomy-${m}`}
          aria-pressed={mode === m}
          onClick={(e) => {
            e.stopPropagation();
            set(m);
          }}
          className={`rounded border px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
            mode === m
              ? 'border-amber-500/40 bg-amber-500/10 text-amber-400'
              : 'border-zinc-700 bg-zinc-900 text-zinc-500 hover:text-zinc-300'
          }`}
          title={
            m === 'full'
              ? 'Autonomia total (acao humana): o workflow segue sem confirmacao a cada passo'
              : 'Semi: confirma com voce nas acoes de escrita/risco'
          }
        >
          {m === 'full' ? 'Total' : 'Semi'}
        </button>
      ))}
    </div>
  );
}

/**
 * Bloco `kind: 'workflow'` da activity bar. `node` e o no raiz do workflow (com
 * `node.children` = node-agentes / grupos paralelos / intervencoes). `now` e o
 * relogio compartilhado do painel (tick 1s enquanto algo roda).
 */
export function WorkflowRunRow({ node, now }: { node: WorkflowActivityNode; now: number }) {
  const setPage = useAppStore((s) => s.setPage);
  const openRun = useDynamicWorkflowStore((s) => s.openRun);
  const selectedRun = useDynamicWorkflowStore((s) => s.selectedRun);
  const runs = useDynamicWorkflowStore((s) => s.runs);

  // O runId viaja em `projectId` (mesma convencao do PipelinePhaseRow). Sem ele,
  // o bloco renderiza estatico (sem clique), graceful para blocos antigos.
  const runId = node.projectId ?? null;
  const clickable = Boolean(runId);

  // Autonomia atual do run (de input_json.autonomy, exposto pelo run). Default
  // 'semi' (SPEC 13.2). Le do run aberto OU da lista (o que estiver disponivel),
  // sem novo canal IPC.
  const autonomy = useMemo<DynamicWorkflowAutonomyMode>(() => {
    if (!runId) return 'semi';
    const run =
      selectedRun?.id === runId ? selectedRun : runs.find((r) => r.id === runId) ?? null;
    if (!run) return 'semi';
    try {
      const parsed = JSON.parse(run.inputJson) as { autonomy?: unknown };
      if (parsed.autonomy === 'full') return 'full';
    } catch {
      // input_json malformado: cai no default seguro.
    }
    return 'semi';
  }, [runId, selectedRun, runs]);

  const clock = formatLiveClock(node, now);
  const cost = formatCost(node.costUsd);

  const navigate = (): void => {
    if (!runId) return;
    void openRun(runId);
    setPage('dynamic-workflow');
  };

  // Gate pendente: filho cujo label/description sinaliza gate aguardando. O bridge
  // (S16) marca esses filhos; aqui so renderizamos o CTA destacado. Heuristica
  // tolerante por kind do summary/description (o evento canonico e do motor).
  const gateChild = node.children.find(
    (c) =>
      c.status !== 'done' &&
      ((c.description ?? '').toLowerCase().includes('gate') ||
        (c.label ?? '').toLowerCase().includes('gate')),
  );

  return (
    <div
      className={`rounded border px-2 py-1.5 ${
        node.status === 'running'
          ? 'border-amber-500/30 bg-amber-500/5'
          : 'border-zinc-700/60 bg-zinc-900/60'
      }`}
      data-testid="workflow-run-row"
    >
      {/* Header: clicavel para abrir a pagina do run (13.3.3). */}
      <div
        role={clickable ? 'button' : undefined}
        tabIndex={clickable ? 0 : undefined}
        onClick={clickable ? navigate : undefined}
        onKeyDown={
          clickable
            ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') navigate();
              }
            : undefined
        }
        title={clickable ? 'Abrir workflow' : undefined}
        className={`flex items-center gap-1.5 ${clickable ? 'cursor-pointer' : ''}`}
      >
        <Workflow
          className={`w-3.5 h-3.5 shrink-0 ${node.status === 'running' ? 'text-amber-400' : 'text-zinc-500'}`}
        />
        <span
          className={`truncate text-xs font-medium ${node.status === 'running' ? 'text-zinc-200' : 'text-zinc-300'}`}
        >
          {node.label}
        </span>
        <span className={`ml-auto shrink-0 text-[10px] font-medium ${STATUS_TEXT_CLASS[node.status]}`}>
          {STATUS_TEXT[node.status]}
        </span>
        <StatusIcon status={node.status} />
      </div>

      {/* Fase atual / node atual: o bridge poe a fase/node no description. */}
      {node.description && (
        <div className="mt-0.5 truncate pl-5 text-[10px] text-zinc-500" title={node.description}>
          {node.description}
        </div>
      )}

      {/* Metricas do header: tempo + custo acumulado (13.3.3). */}
      {(clock || cost !== null) && (
        <div className="mt-1 flex flex-wrap items-center gap-x-2 pl-5 font-mono text-[10px] text-zinc-600">
          {clock && <span className={node.status === 'running' ? 'text-amber-400/80' : ''}>{clock}</span>}
          {cost !== null && <span>{cost}</span>}
        </div>
      )}

      {/* Seletor de autonomia: SO aqui, nunca no header da pagina do run (13.6). */}
      {runId && <AutonomySelector runId={runId} mode={autonomy} />}

      {/* Gate pendente: CTA destacado que abre a pagina do run (aprovar/rejeitar
          no modal de la). O CTA so aparece quando ha gate pendente. */}
      {gateChild && (
        <button
          type="button"
          data-testid="workflow-gate-cta"
          onClick={(e) => {
            e.stopPropagation();
            navigate();
          }}
          className="mt-1.5 ml-5 inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-400 transition-colors hover:bg-amber-500/20"
          title="Gate aguardando decisao. Abrir o run para aprovar ou rejeitar."
        >
          <Lock className="h-2.5 w-2.5" />
          Gate pendente
        </button>
      )}

      {/* Filhos: node-agentes, grupos paralelos (validadores) e intervencoes,
          todos como itens estilo subagente do Activity Log v2 (13.3.3). */}
      {node.children.length > 0 && (
        <div className="mt-1.5 space-y-1 border-l border-zinc-800 pl-2">
          {node.children.map((child) => (
            <WorkflowChildRow key={child.id} node={child} now={now} />
          ))}
        </div>
      )}

      {/* Intervencoes auditaveis sem filho dedicado caem no summary do bloco. */}
      {node.summary && (
        <div className="mt-1 flex items-start gap-1 pl-5 text-[10px] leading-snug text-zinc-500">
          <Hand className="mt-0.5 h-2.5 w-2.5 shrink-0 text-zinc-600" />
          <span className="line-clamp-2" title={node.summary}>
            {node.summary}
          </span>
        </div>
      )}
    </div>
  );
}
