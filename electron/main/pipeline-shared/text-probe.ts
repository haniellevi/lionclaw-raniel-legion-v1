/**
 * pipeline-shared/text-probe.ts
 *
 * (F8 - SPEC estrada-fixes, Trilho A) Sonda de integridade de texto para a
 * investigacao da pendingQuestion corrompida (anomalia #6, T14): sha256 dos
 * bytes UTF-8 + byte-length. Logada em nivel DEBUG (pino) em cada costura do
 * caminho NAO protegido (persistMessage -> pipeline_messages ->
 * resolvePendingQuestion -> linha JSON-RPC do main -> linha lida pelo
 * subprocess). Divergencia de hash entre etapas = camada identificada.
 *
 * Helper PURO (so node:crypto) — sem dependencia de db/engine, importavel de
 * qualquer camada sem ciclo.
 */

import crypto from 'crypto';

export interface TextProbe {
  /** sha256 (hex) dos bytes UTF-8 do texto. */
  sha256: string;
  /** Tamanho em BYTES UTF-8 (nao length de string JS). */
  bytes: number;
}

export function textProbe(text: string): TextProbe {
  const buf = Buffer.from(text, 'utf8');
  return {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
  };
}
