/**
 * credential-usage.ts
 *
 * Helper centralizado para listar quais agentes referenciam uma vault key.
 * Usado por VaultPage, cards de provider em Settings e qualquer callsite que
 * precise exibir aviso antes de deletar um secret (SPEC-005 §9.3).
 */

export interface CredentialUsage {
  agentsReferencing: Array<{ id: string; name: string; runtime: string; provider?: string }>;
}

function matchesVaultKey(
  vaultKey: string,
  apiKeyRef: string | undefined,
  provider: string | undefined,
): boolean {
  if (apiKeyRef === vaultKey) return true;
  if (provider !== 'gemini-agent-platform') return false;

  const geminiRefs = new Set([
    'ORCHESTRATOR_VERTEX_API_KEY',
    'orchestrator_vertex_api_key_ref',
  ]);
  return geminiRefs.has(vaultKey) && apiKeyRef !== undefined && geminiRefs.has(apiKeyRef);
}

/**
 * Lista todos os agentes que referenciam uma vault key.
 * Cobre dois casos:
 * 1. Agentes external com externalConfig.apiKeyRef === vaultKey, incluindo a
 *    ref legada do Gemini (`orchestrator_vertex_api_key_ref`).
 * 2. Runtimes claude-compat (minimax-tp / zai) que dependem implicitamente
 *    das vault keys compartilhadas com Settings > Provedores externos (SPEC-006 §12).
 *
 * Usado por VaultPage, cards de provider em Settings e qualquer callsite de deleteSecret.
 */
export async function getAgentsUsingVaultKey(vaultKey: string): Promise<CredentialUsage> {
  const agents = await window.lionclaw.agents.list();
  const agentsReferencing = agents
    .filter((a) => {
      if (matchesVaultKey(vaultKey, a.externalConfig?.apiKeyRef, a.externalConfig?.provider)) return true;
      // SPEC-006: runtimes claude-compat nao tem externalConfig.apiKeyRef.
      // MiniMax TokenPlan e Z.ai dependem implicitamente das vault keys compartilhadas.
      if (vaultKey === 'ORCHESTRATOR_MINIMAX_API_KEY' && a.runtime === 'minimax-tp') return true;
      if (vaultKey === 'ORCHESTRATOR_ZAI_API_KEY' && a.runtime === 'zai') return true;
      return false;
    })
    .map((a) => ({
      id: a.id,
      name: a.name,
      runtime: a.runtime,
      provider: a.externalConfig?.provider,
    }));
  return { agentsReferencing };
}
