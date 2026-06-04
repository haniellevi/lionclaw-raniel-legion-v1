import type Database from 'better-sqlite3';

/**
 * Migration V76: categoriza os agentes de biblioteca (squad) de forma consistente.
 *
 * Contexto: 16 agentes da biblioteca foram inseridos no seed (electron/main/seed-agents/)
 * em 2026-05-29, e os 5 agentes historicos do antigo squad 'dev' foram recategorizados.
 * Em bancos existentes esses agentes ja podem existir com squads inconsistentes
 * (ex: 'Produto', 'Infraestrutura', 'Backend', 'dev', 'pipeline') porque o
 * reconcileSeedAgent e insert-only e nao corrige registros ja presentes (R10).
 *
 * Esta migration forca o squad CORRETO para os 21 ids abaixo. Fresh installs
 * recebem o squad direto dos arquivos .ts; esta migration so reconcilia DBs
 * antigos. Idempotente: rodar duas vezes nao muda nada.
 *
 * NAO mexe em nenhum outro campo (prompt, model, tools, etc) — so o squad.
 * NAO toca em agents fora desta lista.
 */
const LIBRARY_AGENT_SQUADS: Record<string, string> = {
  // backend
  'backend-developer': 'backend',
  'python-pro': 'backend',
  'typescript-pro': 'backend',
  // frontend
  'frontend-developer': 'frontend',
  'electron-pro': 'frontend',
  'javascript-pro': 'frontend',
  'nextjs-developer': 'frontend',
  'react-specialist': 'frontend',
  // database
  'sql-pro': 'database',
  'postgres-pro': 'database',
  // data-ai
  'ai-engineer': 'data-ai',
  'llm-architect': 'data-ai',
  'ml-engineer': 'data-ai',
  'data-analyst': 'data-ai',
  // infra
  'cloud-architect': 'infra',
  'devops-engineer': 'infra',
  // quality
  'code-reviewer': 'quality',
  'debugger': 'quality',
  'security-auditor': 'quality',
  // pipeline (design lock do development-v2)
  'pipe2-design-planner': 'pipeline',
  'pipe2-design-plan-validator': 'pipeline',
};

export function applyMigrationV76(db: Database.Database): void {
  const stmt = db.prepare(
    'UPDATE agents SET squad = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND (squad IS NULL OR squad != ?)',
  );
  for (const [id, squad] of Object.entries(LIBRARY_AGENT_SQUADS)) {
    stmt.run(squad, id, squad);
  }
}
