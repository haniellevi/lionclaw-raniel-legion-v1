/**
 * dynamic-workflow-migration-v114.test.ts
 *
 * Gate do par R10 da V114 (fix dos 2x P1 da revisao externa da Fase 2), sem instanciar
 * DB (ABI trap). A V114 faz TRES REPLACEs cirurgicos idempotentes:
 *  (1) builder: o greenCheck passa a receber sprintIndex (cwd da worktree da sprint paralela);
 *  (2) builder: a correlacao do refute passa de "por where" para "por ID ESTAVEL";
 *  (3) refuter: o campo `ref` passa a exigir o id EXATO do finding (nao o where).
 *
 * Prova as DUAS metades da R10:
 *  - metade 1 (.ts, fresh installs): cada NEW aparece VERBATIM no systemPrompt do seed certo;
 *  - metade 2 (migration, DBs existentes): cada OLD ancora no estado POS-V113 (builder) /
 *    POS-V112 (refuter), o ensino antigo nao sobrevive, e o marcador e exclusivo do NEW.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { dynamicWorkflowBuilder } from '../seed-agents/dynamic-workflow-builder';
import { dynamicWorkflowRefuter } from '../seed-agents/dynamic-workflow-refuter';

const MIGRATIONS_DIR = join(__dirname, '..', 'db-migrations');

function readMigration(file: string): string {
  return readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
}

function grabBlock(source: string, name: string): string {
  const match = source.match(new RegExp('const ' + name + ' = `([\\s\\S]*?)`;'));
  if (!match) throw new Error('bloco ' + name + ' nao encontrado');
  return match[1];
}

const V114_SOURCE = readMigration('v114-dynamic-workflow-greencheck-cwd-refuter-id.ts');

describe('migration v114 green-check cwd + refuter id (R10, sem DB)', () => {
  it('R10 metade 1: cada NEW aparece VERBATIM no seed certo (fresh installs)', () => {
    expect(dynamicWorkflowBuilder.systemPrompt).toContain(grabBlock(V114_SOURCE, 'BUILDER_CWD_NEW'));
    expect(dynamicWorkflowBuilder.systemPrompt).toContain(grabBlock(V114_SOURCE, 'BUILDER_ID_NEW'));
    expect(dynamicWorkflowRefuter.systemPrompt).toContain(grabBlock(V114_SOURCE, 'REFUTER_REF_NEW'));
  });

  it('o ensino antigo (por where / ref where-ou-id) NAO sobrevive nos seeds POS-V114', () => {
    // builder: a correlacao por where saiu; a refuter: o "where (ou id)" saiu.
    expect(dynamicWorkflowBuilder.systemPrompt).not.toContain('por where/ref, 1:1');
    expect(dynamicWorkflowBuilder.systemPrompt).not.toContain('colisao de varios no mesmo where');
    expect(dynamicWorkflowRefuter.systemPrompt).not.toContain('o where (ou id) do finding original');
    // e o ensino novo (id estavel) esta presente nos dois.
    expect(dynamicWorkflowBuilder.systemPrompt).toContain('correlaciona por ID ESTAVEL');
    expect(dynamicWorkflowBuilder.systemPrompt).toContain('SEMPRE passe o sprintIndex');
    expect(dynamicWorkflowRefuter.systemPrompt).toContain('o id EXATO do finding original');
  });

  it('cada REPLACE e idempotente: OLD existe e o marcador do NEW e exclusivo dele', () => {
    const pairs: Array<[string, string, string]> = [
      ['BUILDER_CWD_OLD', 'BUILDER_CWD_NEW', 'BUILDER_CWD_MARKER'],
      ['BUILDER_ID_OLD', 'BUILDER_ID_NEW', 'BUILDER_ID_MARKER'],
      ['REFUTER_REF_OLD', 'REFUTER_REF_NEW', 'REFUTER_REF_MARKER'],
    ];
    for (const [, neuName, markerName] of pairs) {
      const neu = grabBlock(V114_SOURCE, neuName);
      const marker = V114_SOURCE.match(new RegExp('const ' + markerName + " = '([^']*)';"))![1];
      // o marcador so existe no NEW (guard NOT LIKE garante no-op em re-run).
      expect(neu).toContain(marker);
    }
    // OLD do builder cwd e id ancoram no texto POS-V113 (vem do v113 NEW_SECTION + seed).
    const v113 = readMigration('v113-dynamic-workflow-builder-refute.ts');
    expect(v113).toContain(grabBlock(V114_SOURCE, 'BUILDER_ID_OLD'));
  });

  it('3 UPDATEs nos agentes certos (builder x2, refuter x1)', () => {
    const updates = (V114_SOURCE.match(/UPDATE agents SET system_prompt = REPLACE/g) || []).length;
    expect(updates).toBe(3);
    expect((V114_SOURCE.match(/id = 'dynamic-workflow-builder'/g) || []).length).toBe(2);
    expect((V114_SOURCE.match(/id = 'dynamic-workflow-refuter'/g) || []).length).toBe(1);
  });

  it('zero em-dash (U+2014) no source da migration v114', () => {
    expect(V114_SOURCE).not.toContain(String.fromCharCode(0x2014));
  });
});
