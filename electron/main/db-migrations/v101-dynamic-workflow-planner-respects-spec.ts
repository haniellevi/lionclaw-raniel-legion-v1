import type Database from 'better-sqlite3';

/**
 * Migration V101 (SPEC-010 SM-40; par R10 do edit em
 * seed-agents/dynamic-workflow-sprint-planner.ts, que cobre fresh installs via
 * ensureAllSeedAgents no boot).
 *
 * SMOKE (run cpf-utils de 1 sprint) mostrou o planner ESTOURANDO o escopo: a SPEC
 * dizia "NAO implementar geracao de CPF (fora de escopo)" e o planner colocou
 * generateCPF/generateFormattedCPF nos ACs da sprint. Isso gerou conflito SPEC vs
 * plano (validator-0), bug de loop infinito num generateCPF que nem devia existir
 * (validator-1) e arquivos extras que estouraram o writeSet -> churn caro.
 *
 * A regra "5. ESCOPO FECHADO" do seed nao era forte o bastante sobre a secao
 * "fora de escopo". Esta migration reforca: (a) RESPEITAR explicitamente
 * "fora de escopo"/"out of scope"/"NAO implementar" (a SPEC prevalece, nao expandir
 * por conta propria); (b) writeSetHint completo (incluir os configs que a sprint
 * toca, ex package.json/tsconfig), senao o coder "falha por fora do writeSet".
 *
 * Padrao: REPLACE CIRURGICO do bloco (mais robusto que reproduzir o prompt inteiro
 * + preserva customizacao). Atualiza SOMENTE onde o bloco OLD existe inalterado; se
 * o usuario customizou esse trecho, o LIKE/REPLACE nao casa e o prompt fica VERBATIM.
 *
 * Idempotente: re-rodar e no-op (o bloco OLD ja virou NEW; nao casa mais).
 */

const OLD_BLOCK = `5. ESCOPO FECHADO
   - Sprints cobrem TODA a SPEC; nada que a SPEC pede pode ficar de fora
   - Nenhuma sprint inventa trabalho que a SPEC nao pediu`;

const NEW_BLOCK = `5. ESCOPO FECHADO (a SPEC manda)
   - Sprints cobrem TODA a SPEC; nada que a SPEC pede pode ficar de fora
   - Nenhuma sprint inventa trabalho que a SPEC nao pediu
   - RESPEITE a secao "fora de escopo" / "out of scope" / "NAO implementar" da SPEC: o que estiver marcado como fora de escopo NUNCA vira feature, criterio ou sprint. Se houver conflito aparente entre a SPEC e o que parece util, a SPEC PREVALECE; nao expanda o escopo por conta propria (expandir gera conflito SPEC vs plano e churn no fix loop)
   - writeSetHint: quando declarar, inclua TODOS os arquivos que a sprint vai tocar de fato (codigo-fonte + configs que a sprint precisa: package.json, tsconfig*, etc). Um hint que esquece arquivo legitimo faz o coder "falhar por fora do writeSet"; na duvida, prefira um hint MAIS LARGO (ou nenhum) a um estreito demais`;

export function applyMigrationV101(db: Database.Database): void {
  db.prepare(
    `UPDATE agents SET system_prompt = REPLACE(system_prompt, ?, ?)
       WHERE id = 'dynamic-workflow-sprint-planner' AND system_prompt LIKE ?`,
  ).run(OLD_BLOCK, NEW_BLOCK, `%${OLD_BLOCK}%`);
}
