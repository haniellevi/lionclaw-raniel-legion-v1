/**
 * pipeline-engine/stream.ts
 *
 * Sub-fase 8B (SPEC v3 §4.9, "higiene"): centraliza os emits inline de
 * `pipeline:stream` num unico helper `emitPipelineStream`, e hospeda a fabrica
 * `makeConversationOnText` (que NAO e pura: emite `pipeline:agent-completed` E
 * `pipeline:stream`).
 *
 * Movimento MECANICO, zero comportamento novo:
 * - `emitPipelineStream(chunk)` e literalmente `emitIPC('pipeline:stream', chunk)`.
 *   O payload e preservado byte-a-byte, incluindo os campos extras nao-canonicos
 *   `metadata: { agent, round }` (loop rounds de spec-builder/validator) e
 *   `auditAgentId`/`auditAgentSlug` (emitidos por security-audit-runner.ts, FORA
 *   do escopo desta extracao, mas o TIPO os permite para que aquele call-site
 *   possa migrar no futuro sem mudar o shape).
 * - INV-1 / R2: o canal e o SHAPE de `pipeline:stream` permanecem IDENTICOS.
 *   `ipc-channels-snapshot.test.ts` captura esses shapes via literais e deve
 *   sair byte-identico.
 */

import { emitIPC } from '../pipeline-shared/ipc-emitter';

/**
 * Payload do canal `pipeline:stream`.
 *
 * Superset de TODOS os shapes emitidos pelo pipeline-engine (e pelo
 * security-audit-runner, via os campos `auditAgent*`). Campos opcionais por
 * variante:
 * - `type: 'text'`     -> `content` (e opcionalmente `metadata: { agent, round }`).
 * - `type: 'tool_call'`-> `tool`.
 * - `type: 'done'`     -> (nenhum extra).
 * - `type: 'thinking'` -> (nenhum extra).
 * - `type: 'error'`    -> `message`.
 *
 * Mantido deliberadamente permissivo (todos os extras opcionais) para que cada
 * call-site existente compile sem mudanca de shape e o emit saia byte-identico.
 */
export interface PipelineStreamChunk {
  projectId: string;
  phase: number;
  type: 'text' | 'tool_call' | 'done' | 'thinking' | 'error';
  content?: string;
  tool?: string;
  message?: string;
  metadata?: { agent?: string; round?: number };
  /** Emitido por security-audit-runner.ts (fora do escopo do 8B). */
  auditAgentId?: string;
  /** Emitido por security-audit-runner.ts (fora do escopo do 8B). */
  auditAgentSlug?: string;
}

/**
 * Helper unico para emitir `pipeline:stream`. Substitui os emits inline
 * espalhados pelo index.ts e pelos handlers/*. Passthrough puro do payload.
 */
export function emitPipelineStream(chunk: PipelineStreamChunk): void {
  emitIPC('pipeline:stream', chunk);
}

/**
 * Fabrica do callback `onText` de fases conversacionais.
 *
 * NAO e pura: alem de fazer stream do texto limpo, detecta o marcador
 * PHASE_COMPLETE e dispara `onPhaseComplete` (que o caller usa para emitir
 * `pipeline:agent-completed` + log). O corpo veio verbatim de
 * `PipelineEngine.makeConversationOnText` (index.ts), parametrizando apenas o
 * marcador e o side-effect de conclusao (em vez de `this.PHASE_COMPLETE_MARKER`
 * e do emit inline de `pipeline:agent-completed`).
 */
export function makeConversationOnText(args: {
  projectId: string;
  phase: number;
  accumulatedRef: { text: string; completed: boolean };
  phaseCompleteMarker: string;
  onPhaseComplete: () => void;
}): (chunk: string) => void {
  const { projectId, phase, accumulatedRef, phaseCompleteMarker, onPhaseComplete } = args;
  return (chunk: string) => {
    const combined = accumulatedRef.text + chunk;
    accumulatedRef.text = combined;

    if (!accumulatedRef.completed && combined.includes(phaseCompleteMarker)) {
      accumulatedRef.completed = true;
      onPhaseComplete();
    }

    const cleaned = chunk.replace(phaseCompleteMarker, '');
    if (cleaned.length > 0) {
      emitPipelineStream({ projectId, phase, type: 'text', content: cleaned });
    }
  };
}
