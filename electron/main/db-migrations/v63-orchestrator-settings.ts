import type Database from 'better-sqlite3';

/**
 * Migration V63: seed dos defaults dos 9 keys de `orchestrator_*` em `settings`.
 *
 * Motivacao (SPEC-001 Sprint 2, SP-2.2 / SPEC §5, §15):
 *  - O orchestrator quad-SDK le `orchestrator_runtime`, `orchestrator_provider`
 *    e `orchestrator_model` para escolher o runtime de cada turn. Os demais
 *    keys descrevem provedores opcionais (Ollama, LM Studio, OpenAI-compat,
 *    Z.ai). Ate o usuario configurar via `ExternalProvidersPanel`, mantemos
 *    placeholders vazios (`''`) para api keys e base URLs externas, e os
 *    defaults pra Ollama/LM Studio apontando para localhost.
 *  - Usamos `INSERT OR IGNORE` para PRESERVAR qualquer valor que o usuario
 *    ja tenha customizado (ex: alguem que rodou uma versao pre-release
 *    deste SPEC ja teria preenchido `orchestrator_model`). A migration
 *    NUNCA sobrescreve valores existentes.
 *
 * Defaults (SPEC §5):
 *  - orchestrator_runtime                  = 'claude-sdk'
 *  - orchestrator_provider                 = 'anthropic'
 *  - orchestrator_model                    = 'claude-opus-4-7'
 *  - orchestrator_ollama_base_url          = 'http://localhost:11434'
 *  - orchestrator_lmstudio_base_url        = 'http://localhost:1234'
 *  - orchestrator_openai_compat_preset     = ''   (usuario escolhe na UI)
 *  - orchestrator_openai_compat_base_url   = ''   (preenchido apos preset)
 *  - orchestrator_openai_compat_api_key_ref= ''   (preenchido apos connect)
 *  - orchestrator_zai_api_key_ref          = ''   (preenchido apos connect)
 *
 * Idempotencia:
 *  - `INSERT OR IGNORE INTO settings (key, value)` eh no-op quando o key
 *    ja existe (PRIMARY KEY em `key`). Reexecucao da migration eh segura.
 *  - `value` eh NOT NULL na tabela `settings`. Strings vazias sao validas
 *    (NOT NULL bloqueia apenas NULL, nao a string vazia).
 */

const ORCHESTRATOR_DEFAULTS: ReadonlyArray<readonly [string, string]> = [
  ['orchestrator_runtime', 'claude-sdk'],
  ['orchestrator_provider', 'anthropic'],
  ['orchestrator_model', 'claude-opus-4-7'],
  ['orchestrator_ollama_base_url', 'http://localhost:11434'],
  ['orchestrator_lmstudio_base_url', 'http://localhost:1234'],
  ['orchestrator_openai_compat_preset', ''],
  ['orchestrator_openai_compat_base_url', ''],
  ['orchestrator_openai_compat_api_key_ref', ''],
  ['orchestrator_zai_api_key_ref', ''],
];

export function applyMigrationV63(db: Database.Database): void {
  const stmt = db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`);
  const insertAll = db.transaction((rows: ReadonlyArray<readonly [string, string]>) => {
    for (const [key, value] of rows) {
      stmt.run(key, value);
    }
  });
  insertAll(ORCHESTRATOR_DEFAULTS);
}

// Re-export para testes (mesma convencao da V50).
export const __V63_INTERNAL = {
  ORCHESTRATOR_DEFAULTS,
};
