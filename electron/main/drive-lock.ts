/**
 * drive-lock.ts
 *
 * Lock GLOBAL de drive do orquestrador (SPEC orchestrator-pipeline-control
 * secao 4.5, resolve A8). 1 drive ativo por vez no v1.
 *
 * Diferente do lock per-projeto de pipeline-shared/lock.ts (que so impede
 * concorrencia de EXECUCAO no mesmo projeto). Este lock e GLOBAL: enquanto o
 * orquestrador dirige UM projeto, iniciar um 2o drive (em qualquer projeto)
 * retorna erro.
 *
 * RAM-only (zera em restart - intencional; o coordenador remonta o estado a
 * partir de config.drive no boot e NAO retoma drives sozinho - ver R5/AC-20).
 */

let _activeDriveProjectId: string | null = null;

export type AcquireDriveLockResult =
  | { ok: true; projectId: string }
  | { ok: false; activeProjectId: string };

/**
 * Adquire o lock global de drive para `projectId`.
 *
 * - Se nenhum drive ativo: adquire e retorna { ok: true }.
 * - Se ja for o MESMO projeto: idempotente, retorna { ok: true }.
 * - Se outro projeto ja dirige: retorna { ok: false, activeProjectId }.
 */
export function acquireDriveLock(projectId: string): AcquireDriveLockResult {
  if (_activeDriveProjectId !== null && _activeDriveProjectId !== projectId) {
    return { ok: false, activeProjectId: _activeDriveProjectId };
  }
  _activeDriveProjectId = projectId;
  return { ok: true, projectId };
}

/**
 * Libera o lock global de drive. No-op se nada estiver ativo.
 *
 * Liberado em stop / Assumir (handoff permanente) / conclusao do drive.
 */
export function releaseDriveLock(): void {
  _activeDriveProjectId = null;
}

/**
 * projectId do drive ativo, ou null se nenhum drive esta ativo.
 */
export function activeDriveProjectId(): string | null {
  return _activeDriveProjectId;
}

/**
 * FOR TESTING ONLY. Zera o lock global. Nao chamar em producao - o lock e
 * RAM-only e o restart natural do app ja zera tudo.
 */
export function _resetDriveLockForTesting(): void {
  if (process.env['NODE_ENV'] !== 'test' && !process.env['VITEST']) {
    throw new Error(
      '_resetDriveLockForTesting can only be called in test environment',
    );
  }
  _activeDriveProjectId = null;
}
