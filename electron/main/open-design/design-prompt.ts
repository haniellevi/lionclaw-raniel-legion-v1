/**
 * open-design/design-prompt.ts
 *
 * (B1 - SPEC spec-chat-repo-codegraph.md, PARTE B) Handler main-side da tool
 * `design_prompt` do orquestrador: manda um prompt/instrucao pra DENTRO da
 * conversa da sessao do Open Design Studio durante o drive de um pipeline
 * development-v2 (ajustar layout, iterar o visual), nao so auto-iniciar.
 *
 * REALIDADE rev5: NAO existia canal main-side de conversa do OD (os handlers
 * `open-design:*` cobrem setup/sessao/lifecycle; a conversa do studio era
 * renderer->sidecar). Este modulo e o canal novo, no integration layer, usando
 * o MESMO transporte HTTP do lifecycle (`adapter-http.ts`) - nada de transporte
 * paralelo, nada de tocar o sidecar (vendor/).
 *
 * Sequencia de envio = a MESMA do botao Send do OD (e do startInitialRun do
 * bootstrap, SPEC L779-789):
 *   1. PUT user message na conversa ativa;
 *   2. PUT assistant placeholder com runStatus:'running';
 *   3. POST /api/runs (o agente do OD processa e responde na conversa).
 * A mensagem fica visivel na UI do studio (B1-AC1) porque o web do OD renderiza
 * a conversa a partir de /messages.
 *
 * Validacoes (B1): projeto existe; pipelineType e development-v2; ha sessao OD
 * ativa (sessionConfig + projeto/conversa criados no OD + sidecar rodando).
 * Sem sessao ativa -> { error } instrutivo (B1-AC2). Gates de caller/permissao/
 * driveConductBlocked NAO vivem aqui: ficam em pipeline-control-core.ts +
 * jsonrpc-methods.ts (mesmo enforcement das demais tools de escrita).
 *
 * (A4) A tool `design_prompt` foi REMOVIDA do catalogo do orquestrador (decisao
 * do dono): o motorista nunca manda prompt por cima da sessao OD viva (prompt
 * sobre geracao em voo destruiu o layout no run real). Este modulo PERMANECE
 * porque o caminho humano-dirigido (UI do OD) ainda usa `sendDesignPrompt`;
 * correcoes do motorista, quando houver, entram pelo dono na UI do OD.
 */

import crypto from 'crypto';
import { createLogger } from '../logger';
import { getHarnessProject } from '../db';
import { getOpenDesignConfig } from './config';
import { getSessionConfig } from './session-config';
import * as manager from './manager';
import { createAdapter } from './adapter-http';

const logger = createLogger('od-design-prompt');

/** Texto instrutivo canonico da B1 quando a sessao OD nao esta ativa. */
export const DESIGN_SESSION_INACTIVE_ERROR =
  'a sessao de design ainda nao esta ativa; o autostart roda quando a fase do studio abrir';

export interface DesignPromptDelivery {
  delivered: true;
  projectId: string;
  openDesignProjectId: string;
  conversationId: string;
  runId: string;
}

export type DesignPromptResult = DesignPromptDelivery | { error: string };

/**
 * Envia `message` para a conversa da sessao OD ativa de `projectId`.
 * Retorna { error } instrutivo em fluxo normal (convencao da casa), nunca throw.
 */
export async function sendDesignPrompt(
  projectId: string,
  message: string,
): Promise<DesignPromptResult> {
  try {
    if (!projectId || typeof message !== 'string' || !message.trim()) {
      return { error: 'design_prompt: id e message sao obrigatorios' };
    }

    const project = getHarnessProject(projectId);
    if (!project) {
      return { error: `design_prompt: pipeline "${projectId}" nao encontrado` };
    }

    const pipelineType = project.pipelineType ?? 'development';
    if (pipelineType !== 'development-v2') {
      return {
        error:
          `design_prompt: o pipeline "${projectId}" e do tipo "${pipelineType}" - ` +
          'so pipelines development-v2 tem sessao do Open Design Studio.',
      };
    }

    // Sessao OD ativa = sessionConfig preenchido + projeto/conversa criados no
    // OD (bootstrap ensureSession) + sidecar deste projeto rodando agora.
    const sessionConfig = getSessionConfig(projectId);
    const cfg = getOpenDesignConfig(projectId);
    if (!sessionConfig || !cfg?.openDesignProjectId || !cfg?.conversationId) {
      return { error: `design_prompt: ${DESIGN_SESSION_INACTIVE_ERROR}` };
    }
    const live = manager.status(projectId);
    if (!live.running || !live.daemonUrl) {
      return { error: `design_prompt: ${DESIGN_SESSION_INACTIVE_ERROR}` };
    }

    const adapter = createAdapter({ baseUrl: live.daemonUrl });
    const openDesignProjectId = cfg.openDesignProjectId;
    const conversationId = cfg.conversationId;

    // Ids unicos por envio (prompts repetidos do orquestrador sao mensagens
    // NOVAS na conversa - diferente do bootstrap, que e idempotente por hash).
    const stamp = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const userMessageId = `lionclaw-orch-user-${stamp}`;
    const assistantMessageId = `lionclaw-orch-assistant-${stamp}`;

    // 1. PUT user message (a instrucao do orquestrador, visivel no studio).
    await adapter.putMessage(openDesignProjectId, conversationId, userMessageId, {
      id: userMessageId,
      role: 'user',
      content: message,
    });

    // 2. PUT assistant placeholder com runStatus:'running'.
    await adapter.putMessage(openDesignProjectId, conversationId, assistantMessageId, {
      id: assistantMessageId,
      role: 'assistant',
      content: '',
      runStatus: 'running',
    });

    // 3. POST /api/runs - o agente do OD itera o design com a instrucao.
    const run = await adapter.startRun({
      projectId: openDesignProjectId,
      conversationId,
      assistantMessageId,
      clientRequestId: `lionclaw-orch-${stamp}`,
      agentId: sessionConfig.agentId,
      message,
      currentPrompt: message,
      model: sessionConfig.model,
      ...(sessionConfig.reasoning ? { reasoning: sessionConfig.reasoning } : {}),
      designSystemId: sessionConfig.designSystemId ?? null,
    });

    logger.info(
      { projectId, openDesignProjectId, conversationId, runId: run.runId },
      'design_prompt entregue a conversa da sessao OD',
    );

    return {
      delivered: true,
      projectId,
      openDesignProjectId,
      conversationId,
      runId: run.runId,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ projectId, error: msg }, 'design_prompt falhou');
    return { error: `design_prompt: falha ao enviar a instrucao ao Open Design: ${msg}` };
  }
}
