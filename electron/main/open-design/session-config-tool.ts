/**
 * open-design/session-config-tool.ts
 *
 * (F6 - SPEC estrada-fixes) Handler main-side da tool `design_session_config`
 * do orquestrador: configura a sessao do Open Design Studio de um pipeline
 * development-v2 dirigido pelo drive — escolher agente/modelo (ex: agentId
 * 'claude' + model 'opus'), reasoning e design system — SEM a UI aberta.
 *
 * Era o passo que TRAVAVA o Design Lock (anomalia #11, T17b): o drive-autostart
 * so aplica ultimo-usado/fallback; a selecao de agente/modelo da sessao OD so
 * existia no form humano (SessionConfigView -> open-design:set-session-config).
 * NAO existe conceito separado de "agente de frontend": a selecao E o proprio
 * par agentId+model do OpenDesignSessionConfig. (A1) O orquestrador NAO passa
 * briefing por aqui: pos-GO a fase OD e 100% do dono na UI.
 *
 * Mecanica:
 *  1. MERGE dos campos recebidos sobre o `getSessionConfig(projectId)` atual
 *     (ou sobre a base do drive-autostart — ultimo-usado -> fallback — se nulo).
 *  2. Aplica via `setSessionConfig` (open-design/session-config.ts) — o MESMO
 *     helper central do form humano, que valida compatibilidade agente/modelo,
 *     aplica a secret policy e invalida `conversationId` para reboot limpo.
 *  3. Invoca `ensureSession(projectId)` main-side (padrao drive-autostart,
 *     import dinamico de './bootstrap' — INV-7) para a sessao OD rebootar com o
 *     novo agente sem a UI aberta. Falha do ensureSession NAO desfaz o set: o
 *     config persiste (o autostart/fase re-garante a sessao) e o motorista
 *     recebe o motivo no payload.
 *
 * Validacoes de dominio vivem AQUI; gates de caller/permissao/
 * driveConductBlocked vivem em pipeline-control-core.ts + jsonrpc-methods.ts
 * (mesmo enforcement do design_prompt).
 */

import { createLogger } from '../logger';
import { getHarnessProject } from '../db';
import { getSessionConfig, setSessionConfig } from './session-config';
import { resolveAutostartBaseSessionConfig } from './drive-autostart';
import type { OpenDesignSessionConfig } from '../../../src/types/open-design';

const logger = createLogger('od-session-config-tool');

/**
 * Campos configuraveis via tool (subset do OpenDesignSessionConfig).
 */
export interface DesignSessionConfigPatch {
  agentId?: string;
  model?: string;
  reasoning?: 'low' | 'medium' | 'high';
  designSystemId?: string;
}

export interface DesignSessionConfigApplied {
  applied: true;
  projectId: string;
  agentId: string;
  model: string;
  reasoning?: 'low' | 'medium' | 'high';
  designSystemId?: string;
  /** true = ensureSession pos-set garantiu a sessao OD com o novo config. */
  sessionEnsured: boolean;
  conversationId?: string;
  /** Presente quando sessionEnsured=false: motivo (o config foi salvo mesmo assim). */
  ensureError?: string;
}

export type DesignSessionConfigResult = DesignSessionConfigApplied | { error: string };

/**
 * (W3.0-AC4) GO start-only: dispara ensureSession SOBRE o sessionConfig vigente
 * SEM invalidar nada (nao passa por setSessionConfig). Idempotente: se a sessao
 * ja foi iniciada, o initialPromptHash guard do bootstrap evita reenvio. Mesma
 * politica best-effort do path normal: falha do ensureSession nao e fatal (o
 * config segue vigente), so reportada no payload.
 */
async function ensureSessionStartOnly(
  projectId: string,
  current: OpenDesignSessionConfig,
): Promise<DesignSessionConfigResult> {
  let sessionEnsured = false;
  let conversationId: string | undefined;
  let ensureError: string | undefined;
  try {
    const { ensureSession } = await import('./bootstrap');
    const result = await ensureSession(projectId);
    if ('error' in result) {
      ensureError = result.error;
      logger.warn(
        { projectId, error: result.error },
        'design_session_config (GO start-only): ensureSession falhou (config vigente preservado)',
      );
    } else {
      sessionEnsured = true;
      conversationId = result.conversationId;
    }
  } catch (err) {
    ensureError = err instanceof Error ? err.message : String(err);
    logger.error(
      { projectId, error: ensureError },
      'design_session_config (GO start-only): ensureSession lancou (config vigente preservado)',
    );
  }

  logger.info(
    { projectId, agentId: current.agentId, model: current.model, sessionEnsured },
    'design_session_config GO start-only (patch vazio sobre config vigente)',
  );

  return {
    applied: true,
    projectId,
    agentId: current.agentId,
    model: current.model,
    ...(current.reasoning ? { reasoning: current.reasoning } : {}),
    ...(current.designSystemId ? { designSystemId: current.designSystemId } : {}),
    sessionEnsured,
    ...(conversationId ? { conversationId } : {}),
    ...(ensureError ? { ensureError } : {}),
  };
}

/**
 * Aplica `patch` a sessao OD de `projectId`. Retorna { error } instrutivo em
 * fluxo normal (convencao da casa), nunca throw.
 */
export async function applyDesignSessionConfig(
  projectId: string,
  patch: DesignSessionConfigPatch,
): Promise<DesignSessionConfigResult> {
  try {
    if (!projectId) {
      return { error: 'design_session_config: id e obrigatorio' };
    }
    const hasField =
      patch.agentId !== undefined ||
      patch.model !== undefined ||
      patch.reasoning !== undefined ||
      patch.designSystemId !== undefined;

    const project = getHarnessProject(projectId);
    if (!project) {
      return { error: `design_session_config: pipeline "${projectId}" nao encontrado` };
    }
    const pipelineType = project.pipelineType ?? 'development';
    if (pipelineType !== 'development-v2') {
      return {
        error:
          `design_session_config: o pipeline "${projectId}" e do tipo "${pipelineType}" - ` +
          'so pipelines development-v2 tem sessao do Open Design Studio.',
      };
    }

    const current = getSessionConfig(projectId);

    // (W3.0-AC4) GO start-only: patch VAZIO com sessionConfig vigente (o
    // pre-semeado pelo autostart config-only) e o GATILHO UNICO do start sob
    // drive. NAO invalida nada (nao chama setSessionConfig, que zeraria
    // conversationId/initialPromptHash): usa o config como esta e so dispara
    // ensureSession (idempotente via initialPromptHash). Patch vazio SEM config
    // vigente continua erro instrutivo (nada para "dar GO").
    if (!hasField) {
      if (!current) {
        return {
          error:
            'design_session_config: informe ao menos um campo (agentId, model, reasoning, designSystemId) ' +
            'ou de o GO quando ja houver uma sessao configurada. ' +
            'Ex: { agentId: "claude", model: "opus" }.',
        };
      }
      return ensureSessionStartOnly(projectId, current);
    }

    // (W3-AC2) Gate "geracao em curso": ANTES de qualquer invalidacao,
    // rejeitar se a conversa OD tem run ATIVO. Regen por cima de geracao viva foi
    // o que destruiu o layout no run real. So o run ATIVO bloqueia;
    // initialPromptSentAt sozinho NAO (regeneracao pos-conclusao e permitida,
    // item 3b). Roda para todo patch que invalida - nunca para o GO start-only
    // acima (esse nao invalida).
    const { hasActiveDesignRun } = await import('./bootstrap');
    if (await hasActiveDesignRun(projectId)) {
      return {
        error:
          'design_session_config: a sessao do Open Design tem uma geracao em curso. ' +
          'Espere a geracao concluir (o dono valida e trava o Design Lock na UI) antes de trocar ' +
          'agente/modelo - troca por cima de geracao viva destroi o layout.',
      };
    }

    // Base do merge: config atual do projeto, ou a MESMA base do
    // drive-autostart (ultimo-usado -> fallback hardcoded) quando nulo.
    const base = current ?? resolveAutostartBaseSessionConfig();

    const merged: OpenDesignSessionConfig = {
      ...base,
      ...(patch.agentId !== undefined ? { agentId: patch.agentId } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.reasoning !== undefined ? { reasoning: patch.reasoning } : {}),
      ...(patch.designSystemId !== undefined ? { designSystemId: patch.designSystemId } : {}),
      configuredAt: new Date().toISOString(),
    };

    // Helper CENTRAL do form humano: valida compatibilidade agente/modelo +
    // secret policy e invalida conversationId/initialPromptHash para reboot
    // limpo. Validacao falhou -> { error } instrutivo pro motorista.
    try {
      setSessionConfig(projectId, merged);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `design_session_config: ${msg}` };
    }

    // ensureSession main-side (padrao drive-autostart.ts, import dinamico):
    // reboota a sessao OD com o novo agente sem a UI aberta. Best-effort
    // EXPLICITO: falha nao desfaz o set (config persistido; autostart/fase
    // re-garante) — mas e logada e reportada no payload, nunca engolida.
    let sessionEnsured = false;
    let conversationId: string | undefined;
    let ensureError: string | undefined;
    try {
      const { ensureSession } = await import('./bootstrap');
      const result = await ensureSession(projectId);
      if ('error' in result) {
        ensureError = result.error;
        logger.warn(
          { projectId, error: result.error },
          'design_session_config: config salvo, mas ensureSession falhou (sessao fica para o autostart/fase)',
        );
      } else {
        sessionEnsured = true;
        conversationId = result.conversationId;
      }
    } catch (err) {
      ensureError = err instanceof Error ? err.message : String(err);
      logger.error(
        { projectId, error: ensureError },
        'design_session_config: ensureSession lancou (config salvo mesmo assim)',
      );
    }

    logger.info(
      { projectId, agentId: merged.agentId, model: merged.model, sessionEnsured },
      'design_session_config aplicado',
    );

    return {
      applied: true,
      projectId,
      agentId: merged.agentId,
      model: merged.model,
      ...(merged.reasoning ? { reasoning: merged.reasoning } : {}),
      ...(merged.designSystemId ? { designSystemId: merged.designSystemId } : {}),
      sessionEnsured,
      ...(conversationId ? { conversationId } : {}),
      ...(ensureError ? { ensureError } : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ projectId, error: msg }, 'design_session_config falhou');
    return { error: `design_session_config: falha ao configurar a sessao do Open Design: ${msg}` };
  }
}
