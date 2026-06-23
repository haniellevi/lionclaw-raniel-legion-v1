// SPEC-011 §1.4, §6.4: Kimi CLI-native orchestrator model catalog.
//
// 'kimi-code/kimi-for-coding' is the SUBSCRIPTION model id (auth via the Kimi CLI
// login). It is the NAMESPACED id the CLI 0.15.0 actually accepts; the short
// 'kimi-for-coding' is REJECTED ("Model not configured in config.toml"). The
// CLI reports its display name as "K2.7 Code" (same model the owner asked for).
// Kimi is FULL SUBSCRIPTION: there is no api-key model. This catalog is the
// single source of truth consumed by orchestrator-selection (membership +
// default) for the explicit-only 'kimi-sdk' runtime.

export interface KimiModelOption {
  slug: string;
  label: string;
  description?: string;
}

export const KIMI_MODELS: KimiModelOption[] = [
  { slug: 'kimi-code/kimi-for-coding', label: 'Kimi K2.7 Code' },
];

export const KIMI_DEFAULT_MODEL = 'kimi-code/kimi-for-coding';

// SPEC-011 §6.4 / §10 / decision 4 / OD-7: catalogo Kimi nativo POR MODO DE AUTH,
// consumido pelo picker do AgentFormModal. Kimi e FULL ASSINATURA: o unico modo e
// 'subscription' (window.lionclaw.kimi.status().authMode):
//   - assinatura via /login => kimi-code/kimi-for-coding (base api.kimi.com/coding/v1)
// Simbolo distinto de MODEL_CATALOG.kimi (provider-presets.ts), que e o catalogo
// do runtime `external` (HTTP) e fica congelado.
export const KIMI_MODELS_BY_AUTH: Record<'subscription', KimiModelOption[]> = {
  subscription: [
    {
      slug: 'kimi-code/kimi-for-coding',
      label: 'Kimi K2.7 Code',
      description: 'Assinatura via CLI (base_url api.kimi.com/coding/v1, ctx 262144)',
    },
  ],
};
