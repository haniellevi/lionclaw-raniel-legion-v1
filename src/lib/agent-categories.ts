/**
 * Categorias canonicas de agentes (campo `squad`).
 *
 * FONTE UNICA DE VERDADE para labels e ordem de exibicao das categorias, usada
 * por toda a UI (SubAgentsPage tabs, AgentFormModal). Viaja no codigo, entao e
 * identica em qualquer instalacao do LionClaw - nao depende do estado do banco.
 *
 * O `value` (lowercase, kebab) e o que fica armazenado em `agents.squad`. O
 * `label` e so exibicao. Squads desconhecidos (ex: categorias custom de um
 * usuario) continuam funcionando via fallback (categoryLabel capitaliza, e
 * sortCategories joga pro fim) - nada quebra, so nao ganham label/ordem fixos.
 *
 * Para adicionar uma categoria nova: inclua uma entrada aqui. Seed agents
 * referenciam o mesmo `value` no campo squad dos arquivos .ts.
 */
export interface AgentCategory {
  /** Valor armazenado em agents.squad (lowercase, kebab-case). */
  value: string;
  /** Label exibido na UI. */
  label: string;
  /** workflow = parte de um pipeline; library = especialista generico de delegacao. */
  kind: 'workflow' | 'library';
}

export const AGENT_CATEGORIES: AgentCategory[] = [
  // ---- Workflow (fazem parte de um pipeline/loop) ----
  { value: 'harness', label: 'Harness', kind: 'workflow' },
  { value: 'pipeline', label: 'Pipeline', kind: 'workflow' },
  { value: 'feature', label: 'Feature', kind: 'workflow' },
  { value: 'enrich', label: 'Enrich', kind: 'workflow' },
  { value: 'security', label: 'Segurança', kind: 'workflow' },
  { value: 'dynamic-workflow', label: 'Workflow Dinamico', kind: 'workflow' },
  // ---- Biblioteca (especialistas genericos por dominio) ----
  { value: 'backend', label: 'Backend', kind: 'library' },
  { value: 'frontend', label: 'Frontend', kind: 'library' },
  { value: 'database', label: 'Banco', kind: 'library' },
  { value: 'data-ai', label: 'Dados e IA', kind: 'library' },
  { value: 'infra', label: 'Infra', kind: 'library' },
  { value: 'quality', label: 'Qualidade', kind: 'library' },
  { value: 'tooling', label: 'Ferramentas', kind: 'library' },
];

const LABEL_BY_VALUE = new Map(AGENT_CATEGORIES.map((c) => [c.value, c.label]));
const KIND_BY_VALUE = new Map(AGENT_CATEGORIES.map((c) => [c.value, c.kind]));
const ORDER = AGENT_CATEGORIES.map((c) => c.value);

// Sinonimos/variantes legadas -> valor canonico. O lowercase ja resolve caixa
// (Backend->backend, Tooling->tooling); aqui ficam so os sinonimos semanticos.
const ALIASES: Record<string, string> = {
  infraestrutura: 'infra',
  devops: 'infra',
  banco: 'database',
  'banco-de-dados': 'database',
  qualidade: 'quality',
  ferramentas: 'tooling',
};

/**
 * Normaliza um valor de squad para a forma canonica: trim + lowercase + alias.
 * Garante que 'Backend', 'backend' e ' BACKEND ' colapsem em 'backend', e que
 * variantes como 'Infraestrutura' virem 'infra'. Valores sem canonico
 * conhecido sao retornados lowercased (ainda consistentes entre si).
 */
export function normalizeCategory(value: string | null | undefined): string {
  const v = (value ?? '').trim().toLowerCase();
  return ALIASES[v] ?? v;
}

/** Tipo (workflow|library) de uma categoria; desconhecidos contam como library. */
export function categoryKind(value: string): 'workflow' | 'library' {
  return KIND_BY_VALUE.get(normalizeCategory(value)) ?? 'library';
}

/** Valores canonicos, na ordem de exibicao. */
export const CANONICAL_CATEGORY_VALUES: string[] = ORDER;

/** Label de exibicao de uma categoria; fallback capitaliza o valor cru. */
export function categoryLabel(value: string): string {
  return LABEL_BY_VALUE.get(value) ?? (value.charAt(0).toUpperCase() + value.slice(1));
}

/** Ordena squads pela ordem canonica; valores desconhecidos vao pro fim (alfabetico). */
export function sortCategories(values: string[]): string[] {
  return [...values].sort((a, b) => {
    const ia = ORDER.indexOf(a);
    const ib = ORDER.indexOf(b);
    return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib) || a.localeCompare(b);
  });
}
