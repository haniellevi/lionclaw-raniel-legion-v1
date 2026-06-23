/**
 * open-design/drive-autostart.ts
 *
 * (I5 - SPEC drive-ux-pack rev5) Auto-start da sessao do Open Design Studio
 * quando o ORQUESTRADOR dirige um pipeline dev-v2.
 *
 * Sem drive, a fase do Open Design Studio abre o form `SessionConfigView`
 * (gate: sessionConfig === null) e o humano preenche. Com drive, ninguem
 * preenche o form e a fase ficaria ORFA (resolvePendingQuestion devolve null,
 * o orquestrador nao tem acao possivel). Este modulo fecha o gap SEM tocar
 * pipeline-engine/** nem o form: integration layer puro, chamado pelo
 * pipeline-drive-coordinator na transicao para a fase do open-design-studio,
 * SOMENTE com drive ativo (I5-AC2: fluxo humano intocado).
 *
 * Ordem de resolucao do config (rev5):
 *  1. sessionConfig do projeto ja existe -> no-op idempotente (I5-AC3:
 *     reentrada reaproveita; o sessionConfigHash do bootstrap cobre o resto).
 *  2. Ultimo sessionConfig salvo com sucesso (settings key
 *     `openDesign.lastSessionConfig`, gravada DENTRO de setSessionConfig - V6).
 *  3. Fallback hardcoded EXATO da rev5/X1: agentId 'claude' +
 *     CLAUDE_DEFAULT_MODEL, SEM `reasoning` e SEM `designSystemId` (W1:
 *     session-config rejeita string vazia nesses campos).
 *
 * (W3.0 - SPEC drive-webhooks-od) Sob drive, o autostart passa a apenas SEMEAR
 * o sessionConfig (ultimo-usado -> fallback, mecanica inalterada) e NAO inicia a
 * geracao: o coordinator invoca com `startGeneration: false`. O START da geracao
 * ganha GATILHO UNICO, o `design_session_config` do motorista (atomico
 * config+ensureSession). Antes do W3.0, o autostart disparava ensureSession ->
 * startInitialRun ANTES do turno do motorista entrar na fila; um GO tardio
 * invalidaria conversationId+initialPromptHash e ORFARIA a geracao em curso.
 *
 * Com `startGeneration: true` (default, fluxo legado / sem GATILHO unico), apos
 * setar o config dispara MAIN-SIDE o MESMO `ensureSession` que o handler IPC
 * `open-design:ensure-session` invoca (o caminho que o
 * `Phase4Container.triggerEnsureSession` usa no renderer) - para o caso de a UI
 * nao estar aberta. O fluxo HUMANO sem drive nao passa por aqui:
 * maybeAutostartDesignSession so roda sob drive (coordinator).
 */

import { createLogger } from '../logger';
import { getSetting, isDriveEngaged } from '../db';
import {
  getSessionConfig,
  setSessionConfig,
  LAST_SESSION_CONFIG_SETTINGS_KEY,
} from './session-config';
import { getOpenDesignConfig } from './config';
import { CLAUDE_DEFAULT_MODEL } from '../../../src/constants/claude-models';
import type { OpenDesignSessionConfig } from '../../../src/types/open-design';

const logger = createLogger('od-drive-autostart');

/**
 * Fallback hardcoded da rev5/X1 (W1): `OpenDesignSessionConfig` EXIGE
 * agentId/model; os opcionais vazios (`reasoning`, `designSystemId`) sao
 * OMITIDOS porque o validador rejeita string vazia.
 */
function buildFallbackSessionConfig(): OpenDesignSessionConfig {
  return {
    agentId: 'claude',
    model: CLAUDE_DEFAULT_MODEL,
    memoryEnabled: false,
    mcpServerIds: [],
    locale: 'pt-BR',
    configuredAt: new Date().toISOString(),
  };
}

/**
 * Ultimo sessionConfig salvo com sucesso (settings), ou null se ausente,
 * ilegivel ou sem os campos obrigatorios. A validacao fina fica no
 * `setSessionConfig` (que rejeita shapes invalidos); aqui so o minimo para
 * nao propagar lixo.
 */
function readLastSessionConfig(): OpenDesignSessionConfig | null {
  try {
    const raw = getSetting(LAST_SESSION_CONFIG_SETTINGS_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as { agentId?: unknown }).agentId !== 'string' ||
      typeof (parsed as { model?: unknown }).model !== 'string'
    ) {
      return null;
    }
    return parsed as OpenDesignSessionConfig;
  } catch (err) {
    logger.warn(
      { error: (err as Error).message },
      'openDesign.lastSessionConfig ilegivel; usando o fallback hardcoded',
    );
    return null;
  }
}

/**
 * (F6 - SPEC estrada-fixes) Base de merge do `design_session_config` quando o
 * projeto ainda NAO tem sessionConfig: a MESMA ordem de resolucao do autostart
 * (ultimo-usado salvo nas settings -> fallback hardcoded). Exportada para o
 * handler open-design/session-config-tool.ts — fonte unica, nada duplicado.
 */
export function resolveAutostartBaseSessionConfig(): OpenDesignSessionConfig {
  return readLastSessionConfig() ?? buildFallbackSessionConfig();
}

/**
 * (W3.0 - SPEC drive-webhooks-od, secao "Anti-furo pela UI") true quando o
 * projeto esta SOB DRIVE e o motorista ainda NAO deu o GO (gatilho unico
 * `design_session_config`): nenhuma geracao foi iniciada ainda.
 *
 * O renderer (Phase4Container) auto-dispara `openDesign.ensureSession` ao entrar
 * na fase OD com sessionConfig presente - exatamente a condicao que o autostart
 * config-only (W3.0) cria sem ter iniciado a geracao. Sem este gate, a tela
 * aberta FURARIA o gatilho unico e iniciaria a geracao antes do GO do motorista.
 *
 * Deteccao (estado JA disponivel no DB, zero mecanismo novo):
 *  - drive ENGAJADO: `isDriveEngaged(projectId)` (orquestrador dirigindo ou em
 *    awaiting-human; NAO conta drive PARADO/ASSUMIDO - MESMA condicao do gate do
 *    lock humano, pipelineApproveCore / W4.1). Se o humano parou o drive ANTES do
 *    GO, ele volta a poder usar a UI do OD: sem isto ficaria preso em
 *    'drive-pending-go' aguardando um GO que nunca viria.
 *  - start ainda nao dado: sem `conversationId` E sem `initialPromptSentAt`
 *    vigentes em openDesign.config. O GO (`design_session_config` -> ensureSession)
 *    grava ambos; apos isso este helper retorna false e o canal volta ao normal
 *    (idempotente via initialPromptHash). O auto-correct do lock roda pos-GO,
 *    entao nunca cai aqui.
 *
 * Fluxo humano SEM drive (ou com drive parado/assumido): sempre false.
 */
export function isDriveStartPending(projectId: string): boolean {
  if (!isDriveEngaged(projectId)) return false;
  const od = getOpenDesignConfig(projectId);
  const started =
    !!od &&
    (typeof od.conversationId === 'string' && od.conversationId.length > 0
      ? true
      : typeof od.initialPromptSentAt === 'string' &&
        od.initialPromptSentAt.length > 0);
  return !started;
}

/**
 * Auto-start idempotente da sessao OD de `projectId`. Chamado pelo coordenador
 * de drive (fire-and-forget) na transicao para a fase do open-design-studio.
 * NUNCA lanca: erros sao logados e a fase fica para o humano (comportamento
 * que ja existia antes do I5).
 *
 * (W3.0) `startGeneration` controla se o autostart dispara `ensureSession`:
 *  - `false` (o coordinator passa isto sob drive): apenas SEMEIA o sessionConfig
 *    e PARA: o start da geracao fica para o GATILHO UNICO (`design_session_config`
 *    do motorista). Zero startInitialRun na entrada da fase (W3.0-AC1).
 *  - `true` (default, sem GATILHO unico): preserva o comportamento legado de
 *    semear + ensureSession main-side.
 */
export async function maybeAutostartDesignSession(
  projectId: string,
  startGeneration = true,
): Promise<void> {
  try {
    const existing = getSessionConfig(projectId);
    if (existing) {
      // (I5-AC3) Reentrada na fase com sessionConfig existente: no-op
      // idempotente - nao duplica sessao (sessionConfigHash do bootstrap
      // cobre o resto da reentrada).
      logger.info({ projectId }, 'sessionConfig ja existe; autostart e no-op');
      return;
    }

    const last = readLastSessionConfig();
    let configured = false;
    if (last) {
      try {
        setSessionConfig(projectId, { ...last, configuredAt: new Date().toISOString() });
        configured = true;
        logger.info(
          { projectId, agentId: last.agentId, model: last.model },
          'autostart: aplicado o ultimo sessionConfig salvo',
        );
      } catch (err) {
        logger.warn(
          { projectId, error: (err as Error).message },
          'ultimo sessionConfig salvo foi rejeitado; caindo para o fallback',
        );
      }
    }
    if (!configured) {
      const fallback = buildFallbackSessionConfig();
      setSessionConfig(projectId, fallback);
      logger.info(
        { projectId, agentId: fallback.agentId, model: fallback.model },
        'autostart: aplicado o fallback hardcoded (claude + CLAUDE_DEFAULT_MODEL)',
      );
    }

    // (W3.0) Sob drive (`startGeneration: false`), o autostart PARA aqui: o
    // sessionConfig esta semeado, mas a geracao so comeca com o GATILHO UNICO
    // (`design_session_config` do motorista). Zero startInitialRun na entrada da
    // fase (W3.0-AC1).
    if (!startGeneration) {
      logger.info(
        { projectId },
        'autostart config-only sob drive: sessionConfig semeado, geracao aguarda o GO do motorista',
      );
      return;
    }

    // MESMO caminho do handler IPC `open-design:ensure-session` (o que o
    // Phase4Container.triggerEnsureSession dispara no renderer), invocado
    // main-side porque a UI pode estar fechada. Import dinamico: mesmo padrao
    // do ipc/open-design.ts (INV-7).
    const { ensureSession } = await import('./bootstrap');
    const result = await ensureSession(projectId);
    if ('error' in result) {
      logger.error(
        { projectId, error: result.error },
        'autostart: ensureSession falhou (fase fica para o humano)',
      );
      return;
    }
    logger.info(
      { projectId, conversationId: result.conversationId },
      'autostart: sessao OD garantida (ensureSession ok)',
    );
  } catch (err) {
    logger.error(
      { projectId, error: err instanceof Error ? err.message : String(err) },
      'maybeAutostartDesignSession falhou (fase fica para o humano)',
    );
  }
}
