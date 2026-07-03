/**
 * src/components/dynamic-workflow/RecoveryBanner.tsx (SPEC-010 S17)
 *
 * Jornada de recuperacao do usuario sozinho na UI (SPEC 13.8). Regra de produto:
 * NENHUMA MORTE SILENCIOSA - toda parada anormal vira um ESTADO NOMEADO com
 * motivo legivel e ACAO DE 1 CLIQUE, no card da lista e na pagina do run. Este
 * banner materializa a tabela 13.8 na pagina do run: deriva o cenario do status
 * do run + pendingDecision + retomada agendada e mostra o estado + as acoes.
 *
 * Cenarios (13.8):
 *  - stall (watchdog 3min): "sem progresso ha Xmin" -> Pausar -> Retomar;
 *  - provider-limit: blocked + "limite; nova tentativa em Xmin" (durante backoff)
 *    ou "aguardando voce" (esgotado) -> Retomar agora / Agendar / Trocar agente /
 *    Abortar;
 *  - provider-auth: blocked + "reconecte..." -> Retomar (apos reconectar);
 *  - policy-changed: blocked + "permissao mudou" -> Aceitar/Reexecutar (resume);
 *  - interrupted (crash/boot recovery): "interrompido - retomar de onde parou" ->
 *    Retomar;
 *  - desistir: Abortar (branch dynworkflow/<runId> fica VIVA).
 *
 * E em TODA linha existe o botao "Resolver com agente" (abre o closer 8.8). Os
 * botoes deterministicos vivem aqui; o RunView injeta os callbacks (que delegam
 * ao store: resume/abort/resolveWithCloser/switchAgent/approveGate/resetNodeRound).
 *
 * So aparece em estados de friccao (blocked/interrupted/failed/stall). Em
 * running/paused/delivered/completed nao renderiza (return null).
 */
import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  PlayCircle,
  Clock,
  UserCog,
  Square,
  LifeBuoy,
  RotateCcw,
  KeyRound,
} from 'lucide-react';
import type { DynamicWorkflowRun, DynamicWorkflowSnapshot } from '@/types';

// ---------------------------------------------------------------------------
// Derivacao do cenario (13.8). PURA, exportada para teste direto.
// ---------------------------------------------------------------------------

export type RecoveryScenario =
  | 'stall'
  | 'provider-limit'
  | 'provider-auth'
  | 'policy-changed'
  | 'interrupted'
  | 'failed'
  | 'node-failed'
  | 'none';

/**
 * Classes de falha que SAO de provedor (limite/erro/timeout retryavel). Qualquer
 * outra (`logic`, `schema`) que chegue no ramo de pendingDecision `provider` NAO e
 * "Limite do provedor" - e falha de TRABALHO do node e deve ser mostrada como tal,
 * com o erro real e acoes de re-execucao (nao "Agendar/Trocar agente").
 */
const PROVIDER_FAILURE_CLASSES = ['provider-limit', 'provider-error', 'timeout'];

export interface RecoveryView {
  scenario: RecoveryScenario;
  /** Titulo curto do estado nomeado. */
  title: string;
  /** Motivo legivel (a frase que o usuario le). */
  reason: string;
  /** Node alvo quando o cenario o conhece. */
  nodeId: string | null;
}

interface PendingDecisionShape {
  type?: string;
  prompt?: string;
  nodeId?: string;
  failureClass?: string;
  retriesExhausted?: boolean;
  policyChanged?: boolean;
  invalidatedNodeIds?: string[];
}

/** Le o pendingDecision do input_json do run (mesma forma que o snapshot 13.3.2). */
export function readPendingDecision(run: DynamicWorkflowRun): PendingDecisionShape | null {
  try {
    const input = JSON.parse(run.inputJson || '{}') as { pendingDecision?: PendingDecisionShape };
    return input.pendingDecision ?? null;
  } catch {
    return null;
  }
}

/** Inc5: stall capturado do evento `node-stalled` do watchdog (por run, do store). */
export interface StallInfo {
  message: string;
  at: string;
}

/**
 * Deriva o cenario de recuperacao (13.8) do run + snapshot. Precedencia: provider
 * (pendingDecision) > policy-changed > status interrupted/failed > stall.
 * Em running/delivered/completed (sem stall) retorna 'none'. O stall e o unico
 * cenario que vale com o run em `paused`: o watchdog pausa o run ao detectar
 * "sem progresso ha Xmin", entao um paused COM stall registrado vira o cenario
 * nomeado; um paused comum (pausa do usuario) segue sem banner.
 */
export function deriveRecoveryView(
  run: DynamicWorkflowRun | null,
  snapshot: DynamicWorkflowSnapshot | null,
  stall: StallInfo | null = null,
): RecoveryView {
  const none: RecoveryView = { scenario: 'none', title: '', reason: '', nodeId: null };
  if (!run) return none;

  const pd = readPendingDecision(run) as any;
  const snapPd = (snapshot?.pendingDecision ?? null) as any;

  // Provider (limite/auth/policy) chega como pendingDecision type 'provider'.
  if (pd?.type === 'provider' || snapPd?.type === 'provider') {
    // Mudanca de policy (10.1): aceite humano para reusar/reexecutar.
    if (pd?.policyChanged) {
      return {
        scenario: 'policy-changed',
        title: 'Permissao/config mudou',
        reason:
          pd.prompt ??
          'A permissao ou config de um ou mais nodes mudou desde a ultima execucao. Aceite reusar os resultados antigos ou reexecute os nodes afetados.',
        nodeId: pd.nodeId ?? null,
      };
    }
    // Auth: reconexao manual, sem retry automatico.
    if (pd?.failureClass === 'provider-auth') {
      return {
        scenario: 'provider-auth',
        title: 'Autenticacao caiu',
        reason: pd.prompt ?? 'A credencial do provedor expirou. Reconecte em Settings > Provedores e clique em Retomar.',
        nodeId: pd.nodeId ?? null,
      };
    }
    // Falha de TRABALHO (logic/schema) que escapou para o ramo provider: NAO e
    // limite de provedor. Mostra o erro REAL do node + acoes de re-execucao, em vez
    // do generico "Limite do provedor" (que so faz sentido para classes de provedor).
    const fc = pd?.failureClass ?? snapPd?.failureClass;
    if (fc && !PROVIDER_FAILURE_CLASSES.includes(fc)) {
      return {
        scenario: 'node-failed',
        title: fc === 'schema' ? 'Saida fora do schema' : 'Falha no node',
        // NAO usa pd.prompt aqui de proposito: quando um logic/schema escapa pelo
        // ramo provider, o prompt carrega a boilerplate "Limite do provedor"
        // (enganosa). Usa mensagem propria que reflete a falha de trabalho real.
        reason:
          fc === 'schema'
            ? 'O node nao produziu saida no formato esperado (schema). Veja o erro do node, ajuste e re-execute a rodada (Resetar node/rodada) ou resolva com agente.'
            : `O node falhou no proprio trabalho (${fc}), nao e limite de provedor. Veja o erro do node, ajuste o escopo/plano e re-execute a rodada (Resetar node/rodada) ou resolva com agente.`,
        nodeId: pd?.nodeId ?? snapPd?.nodeId ?? null,
      };
    }

    // Limite/quota REAL do provedor: Retomar agora / Agendar / Trocar agente / Abortar.
    return {
      scenario: 'provider-limit',
      title: 'Limite do provedor',
      reason:
        pd?.prompt ??
        snapPd?.prompt ??
        'O limite do provedor estourou. Retomar agora, Agendar retomada, Trocar agente ou Abortar.',
      nodeId: pd?.nodeId ?? null,
    };
  }

  // Crash / boot recovery: run interrompido, retomar de onde parou.
  if (run.status === 'interrupted') {
    return {
      scenario: 'interrupted',
      title: 'Interrompido',
      reason: 'O run foi interrompido (queda do app ou pausa). Retomar de onde parou; o progresso foi preservado (WIP commit).',
      nodeId: run.currentNodeId ?? null,
    };
  }

  // Falha estrutural: o motor parou com erro. SM-51 (REGRA MAXIMA - nenhuma morte
  // sem saida): a acao PRIMARIA e Retomar (reopen -> resume re-executa do checkpoint
  // saneando o plano; branch + WIP + journal preservados pelo failRun). Resolver com
  // agente e abortar ficam como secundarios.
  if (run.status === 'failed') {
    return {
      scenario: 'failed',
      title: 'Falha no run',
      reason:
        run.error ??
        'O run falhou. Retomar (re-executa do checkpoint, historico preservado), Resolver com agente ou abortar.',
      nodeId: run.currentNodeId ?? null,
    };
  }

  // Stall (watchdog 3min, 13.8): o node parou de progredir e o motor pausou. So
  // vale enquanto o run NAO estiver rodando/entregue/finalizado (um stall stale
  // some assim que o run volta a progredir; o store limpa em node-started etc).
  if (
    stall &&
    run.status !== 'running' &&
    run.status !== 'delivered' &&
    run.status !== 'completed' &&
    run.status !== 'aborted'
  ) {
    return {
      scenario: 'stall',
      title: 'Sem progresso',
      reason: stall.message,
      nodeId: run.currentNodeId ?? null,
    };
  }

  return none;
}

// ---------------------------------------------------------------------------
// Countdown do backoff (13.8: "nova tentativa em 2min"). PURA, exportada.
// ---------------------------------------------------------------------------

/** Formata o tempo restante ate `atIso` de forma legivel ("2min 5s", "8s"). */
export function formatCountdown(atIso: string | null, nowMs: number): string | null {
  if (!atIso) return null;
  const at = Date.parse(atIso);
  if (Number.isNaN(at)) return null;
  const remaining = Math.max(0, at - nowMs);
  const totalSec = Math.ceil(remaining / 1000);
  if (totalSec <= 0) return 'agora';
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min > 0) return `${min}min${sec > 0 ? ` ${sec}s` : ''}`;
  return `${sec}s`;
}

// ---------------------------------------------------------------------------

export interface RecoveryBannerProps {
  run: DynamicWorkflowRun | null;
  snapshot: DynamicWorkflowSnapshot | null;
  /** Timestamp-alvo da retomada agendada (countdown); null = sem backoff ativo. */
  scheduledResumeAt: string | null;
  /** Inc5: stall do watchdog (por run, do store); null = sem stall ativo. */
  stalled?: StallInfo | null;
  onResume: () => void;
  /**
   * SM-51 (REGRA MAXIMA - recuperabilidade): reabre um run terminal recuperavel
   * (failed) -> reopen/resume re-executa do checkpoint. Acao PRIMARIA do cenario
   * 'failed'. Distinto de onResume (que serve cenarios resumiveis nao terminais).
   */
  onReopen: () => void;
  /** S17/R2-F4: agenda a retomada (botao "Agendar retomada"); distinto de onResume. */
  onScheduleResume: () => void;
  onAbort: () => void;
  onResolveWithCloser: () => void;
  /** Abre a UI de troca de agente para o node alvo (provider-limit). */
  onSwitchAgent: (nodeId: string | null) => void;
  /** Resetar node/rodada (git reset + nova attempt via replan). */
  onResetNode: (nodeId: string | null) => void;
}

export function RecoveryBanner({
  run,
  snapshot,
  scheduledResumeAt,
  stalled = null,
  onResume,
  onReopen,
  onScheduleResume,
  onAbort,
  onResolveWithCloser,
  onSwitchAgent,
  onResetNode,
}: RecoveryBannerProps) {
  const view = deriveRecoveryView(run, snapshot, stalled);

  // Tick de 1s so quando ha countdown ativo (evita re-render desnecessario).
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!scheduledResumeAt) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [scheduledResumeAt]);

  if (view.scenario === 'none') return null;

  const countdown = formatCountdown(scheduledResumeAt, nowMs);

  return (
    <div
      className="flex flex-col gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2.5 shrink-0"
      data-testid="recovery-banner"
      data-scenario={view.scenario}
    >
      <div className="flex items-start gap-2">
        <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-400" />
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-[12px] font-semibold text-amber-200">{view.title}</span>
            {view.nodeId && (
              <span className="font-mono text-[10px] text-amber-300/70">[{view.nodeId}]</span>
            )}
            {countdown && (
              <span
                className="rounded-md border border-amber-500/40 px-1.5 py-0.5 font-mono text-[10px] text-amber-300"
                data-testid="recovery-countdown"
              >
                nova tentativa em {countdown}
              </span>
            )}
          </div>
          <p className="break-words text-[11px] text-amber-100/90">{view.reason}</p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 pl-6">
        {/* Acao deterministica por cenario (1 clique - 13.8). */}
        {(view.scenario === 'provider-limit' ||
          view.scenario === 'provider-auth' ||
          view.scenario === 'interrupted' ||
          view.scenario === 'policy-changed' ||
          view.scenario === 'node-failed' ||
          view.scenario === 'stall') && (
          <RecoveryButton
            onClick={onResume}
            icon={<PlayCircle size={12} />}
            label={view.scenario === 'provider-limit' ? 'Retomar agora' : 'Retomar'}
            tone="green"
          />
        )}
        {view.scenario === 'provider-limit' && (
          <>
            <RecoveryButton
              onClick={onScheduleResume}
              icon={<Clock size={12} />}
              label="Agendar retomada"
              tone="amber"
              title="Re-tenta quando a janela do provedor renovar (backoff)"
            />
            <RecoveryButton
              onClick={() => onSwitchAgent(view.nodeId)}
              icon={<UserCog size={12} />}
              label="Trocar agente"
              tone="amber"
              title="Continua o node com outro provedor (switch-agent, 14.1.1)"
            />
          </>
        )}
        {view.scenario === 'provider-auth' && (
          <span className="flex items-center gap-1 text-[10px] text-amber-300/70">
            <KeyRound size={11} /> reconecte o provedor antes de retomar
          </span>
        )}
        {/* SM-51 (REGRA MAXIMA): num run failed a acao PRIMARIA e Retomar (reopen ->
            resume re-executa do checkpoint saneando o plano; branch e historico
            preservados). NUNCA um beco sem saida. */}
        {view.scenario === 'failed' && (
          <RecoveryButton
            onClick={onReopen}
            icon={<PlayCircle size={12} />}
            label="Retomar"
            tone="green"
            title="Re-executa do checkpoint saneando o plano; branch e historico preservados"
          />
        )}
        {/* Resetar node/rodada em interrupted E node-failed: ha node vivo e o
            requestReplan scope:node faz sentido (re-executa a rodada do node que
            falhou por trabalho). Num failed estrutural pre-node o currentNodeId
            costuma ser null e o reset cairia num no-op (botao morto) - removido. */}
        {(view.scenario === 'interrupted' || view.scenario === 'node-failed') &&
          view.nodeId && (
          <RecoveryButton
            onClick={() => onResetNode(view.nodeId)}
            icon={<RotateCcw size={12} />}
            label="Resetar node/rodada"
            tone="amber"
            title="git reset ao commit do node anterior + nova attempt (13.8)"
          />
        )}

        {/* Botao universal de TODA linha (13.8): Resolver com agente (closer 8.8). */}
        <RecoveryButton
          onClick={onResolveWithCloser}
          icon={<LifeBuoy size={12} />}
          label="Resolver com agente"
          tone="amber"
          title="Abre o chat do closer com o contexto do problema (8.8)"
        />

        {/* Abortar: a branch dynworkflow/<runId> fica VIVA por default (autopsia). */}
        <RecoveryButton
          onClick={onAbort}
          icon={<Square size={12} />}
          label="Abortar"
          tone="red"
          title="Aborta o run; a branch fica viva por default para autopsia"
        />
      </div>
    </div>
  );
}

function RecoveryButton({
  onClick,
  icon,
  label,
  tone,
  title,
}: {
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  tone: 'green' | 'amber' | 'red';
  title?: string;
}) {
  const toneClass =
    tone === 'green'
      ? 'text-green-400 border-green-500/30 hover:bg-green-500/10'
      : tone === 'red'
        ? 'text-zinc-400 border-zinc-700 hover:bg-red-500/10 hover:text-red-400'
        : 'text-amber-300 border-amber-500/30 hover:bg-amber-500/10';
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={`flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors ${toneClass}`}
    >
      {icon}
      {label}
    </button>
  );
}
