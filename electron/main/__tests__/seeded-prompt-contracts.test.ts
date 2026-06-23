/**
 * seeded-prompt-contracts.test.ts
 *
 * SPEC chat-repo-codegraph PARTE B, sprint B2-B7 — contratos do prompt SEMEADO
 * do drive (buildSeededPrompt do pipeline-drive-coordinator):
 *
 *  - B7: contrato de gate por pipelineType — o prompt contem SO o bloco do tipo
 *    corrente (arch-review menciona selectedCandidateId e "## DN"; dev-v2
 *    menciona lock-and-continue; security/feature/development tem linha unica
 *    sem metadata). NUNCA despeja a tabela inteira.
 *  - B2: anuncio condicional do preview_open — presente pos Design Lock
 *    (dev-v2, openDesign.locked) e nas fases de execucao (type 'loop');
 *    AUSENTE nas demais fases. Guidance de path canonico pos-lock + politica
 *    "PROPONHA antes" (B2-AC2).
 *  - B1 (linha movida pra ca): "design_prompt" presente SO quando a fase
 *    corrente e a do Open Design Studio.
 *
 * Mocks identicos ao pipeline-drive-coordinator.test.ts (db/chat-push/
 * activity-log/orchestrator/pipeline-control-core/electron/logger); as tabelas
 * de fases (src/types/pipeline) sao REAIS. ABI-safe: nao toca SQLite/node-pty.
 */

import { describe, it, expect } from 'vitest';
import { vi } from 'vitest';
import type { HarnessProject, HarnessConfig } from '../../../src/types';
import type { PipelineType } from '../../../src/types/pipeline';

// ---- Mock logger ----
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// ---- Mock electron ----
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));

// ---- Mock db (buildSeededPrompt nao toca o db, mas o modulo importa) ----
vi.mock('../db', () => ({
  getHarnessProject: vi.fn(() => undefined),
  listHarnessProjects: vi.fn(() => []),
  getDriveState: vi.fn(() => null),
  setDriveState: vi.fn(),
  getLatestUserTurnIndex: vi.fn(() => 0),
}));

// ---- Mock chat-push ----
vi.mock('../chat-push', () => ({
  pushAssistantMessage: vi.fn(() => 1),
}));

// ---- Mock activity-log ----
vi.mock('../activity-log', () => ({
  recordActivity: vi.fn(),
}));

// ---- Mock orchestrator.submitMessage ----
vi.mock('../orchestrator', () => ({
  submitMessage: vi.fn(),
}));

// ---- Mock resolvePendingQuestion (evita carregar a cadeia do engine) ----
vi.mock('../pipeline-control-core', () => ({
  resolvePendingQuestion: vi.fn(() => null),
}));

// ---- Imports after mocks ----
import { PipelineDriveCoordinator } from '../pipeline-drive-coordinator';

// ---- Helpers ----

const BASE_CONFIG: HarnessConfig = {
  maxRoundsPerSprint: 3,
  usePlaywright: false,
  evaluatorAgentId: 'harness-evaluator',
  plannerAgentId: 'harness-planner',
  stack: [],
};

function makeProject(
  over: Partial<Omit<HarnessProject, 'config'>> & { config?: Partial<HarnessConfig> } = {},
): HarnessProject {
  const { config, ...rest } = over;
  return {
    id: 'proj_x',
    name: 'Demo',
    projectPath: '/tmp/demo-project',
    specPath: '/tmp/demo-project/SPEC.md',
    status: 'running',
    config: { ...BASE_CONFIG, ...(config ?? {}) },
    currentSprintIndex: 0,
    totalSprints: 0,
    totalFeatures: 0,
    plannerInputTokens: 0,
    plannerOutputTokens: 0,
    plannerCacheTokens: 0,
    plannerCostUsd: 0,
    plannerDurationMs: 0,
    createdAt: '2026-06-10T00:00:00.000Z',
    updatedAt: '2026-06-10T00:00:00.000Z',
    pipelineType: 'development',
    ...rest,
  };
}

const coord = new PipelineDriveCoordinator(() => null);

function buildPrompt(
  project: HarnessProject,
  phase: number,
  over: Partial<{
    mode: 'semi' | 'full';
    // (C-02) control gate (SEMI escala / FULL avalia+decide) e human gate (FULL
    // tambem cede); substituem o antigo boolean highRiskGate.
    controlGate: boolean;
    humanGate: boolean;
    pendingQuestion: string | null;
  }> = {},
): string {
  return coord.buildSeededPrompt({
    project,
    phase,
    pendingQuestion: over.pendingQuestion ?? null,
    mode: over.mode ?? 'semi',
    controlGate: over.controlGate ?? false,
    humanGate: over.humanGate ?? false,
  });
}

function typed(pipelineType: PipelineType, over: Parameters<typeof makeProject>[0] = {}): HarnessProject {
  return makeProject({ pipelineType, ...over });
}

// ---------------------------------------------------------------------------
// B7 — contrato de gate por tipo (B7-AC1).
// ---------------------------------------------------------------------------

describe('buildSeededPrompt - contratos de gate por tipo (B7)', () => {
  it('architecture-review fase 2 (Triagem): menciona selectedCandidateId e a escolha via inspect', () => {
    const prompt = buildPrompt(typed('architecture-review'), 2);
    expect(prompt).toContain('selectedCandidateId');
    expect(prompt).toContain('Triagem de Alvos');
    expect(prompt).toContain('pipeline_inspect');
    // Nao vaza contrato de outro tipo.
    expect(prompt).not.toContain('lock-and-continue');
  });

  it('architecture-review fase 4 (Decisao): menciona a exigencia de >=1 secao "## DN"', () => {
    const prompt = buildPrompt(typed('architecture-review'), 4);
    expect(prompt).toContain('## DN');
    expect(prompt).toContain('Entrevista de Decisao');
    expect(prompt).not.toContain('lock-and-continue');
  });

  it('development-v2: o gate do Design Lock e HUMANO (motorista nao aprova o lock por tool) - C-03', () => {
    const prompt = buildPrompt(typed('development-v2'), 3);
    // (C-03) O contrato NAO manda o motorista fazer lock-and-continue nem dar GO: a
    // fase do design e a faixa silenciosa, 100% do dono na UI. O motorista dorme e
    // e acordado pos-lock.
    expect(prompt).not.toContain("pipeline_approve(id, { action: 'lock-and-continue' })");
    expect(prompt).toContain('A fase do design e do DONO, na UI');
    expect(prompt).toContain('acionavel pos-lock');
    // (C-03) NUNCA instrui a dar o GO da geracao.
    expect(prompt).not.toContain('de o GO da geracao');
    // O token literal design_session_config nao aparece (removido do prompt).
    expect(prompt).not.toContain('design_session_config');
    // Nao vaza contrato do architecture-review.
    expect(prompt).not.toContain('selectedCandidateId');
    expect(prompt).not.toContain('## DN');
  });

  it.each(['security', 'feature', 'development'] as PipelineType[])(
    '%s: linha unica sem metadata especial (nunca despeja a tabela inteira)',
    (pipelineType) => {
      const prompt = buildPrompt(typed(pipelineType), 1);
      expect(prompt).toContain('nao ha metadata especial de gate');
      expect(prompt).toContain(`(${pipelineType})`);
      expect(prompt).not.toContain('selectedCandidateId');
      expect(prompt).not.toContain('lock-and-continue');
      expect(prompt).not.toContain('## DN');
    },
  );

  it('pipelineType ausente cai no contrato do development (sem metadata)', () => {
    const prompt = buildPrompt(makeProject({ pipelineType: undefined }), 1);
    expect(prompt).toContain('nao ha metadata especial de gate');
    expect(prompt).not.toContain('selectedCandidateId');
    expect(prompt).not.toContain('lock-and-continue');
  });
});

// ---------------------------------------------------------------------------
// B2 — anuncio condicional do preview_open.
// ---------------------------------------------------------------------------

describe('buildSeededPrompt - anuncio condicional do preview_open (B2)', () => {
  it('dev-v2 POS-lock: anuncia preview_open com o path canonico do artifact (via runDir)', () => {
    const project = typed('development-v2', {
      config: {
        openDesign: { enabled: true, locked: true, runDir: '/tmp/run-dir' },
      },
    });
    // Fase 8 (Database, conversacional) - pos-lock qualquer fase anuncia.
    const prompt = buildPrompt(project, 8);
    expect(prompt).toContain('preview_open');
    expect(prompt).toContain('/tmp/run-dir/open-design/snapshots/latest/artifact/index.html');
  });

  it('dev-v2 POS-lock: artifactHtmlPath persistido tem precedencia sobre o join do runDir', () => {
    const project = typed('development-v2', {
      config: {
        openDesign: {
          enabled: true,
          locked: true,
          runDir: '/tmp/run-dir',
          artifactHtmlPath: '/tmp/run-dir/custom/artifact.html',
        },
      },
    });
    const prompt = buildPrompt(project, 8);
    expect(prompt).toContain('/tmp/run-dir/custom/artifact.html');
    expect(prompt).not.toContain('/tmp/run-dir/open-design/snapshots/latest/artifact/index.html');
  });

  it('B2-AC2: a politica "propor antes, nao abrir sem anuencia" esta no texto do anuncio', () => {
    const project = typed('development-v2', {
      config: { openDesign: { enabled: true, locked: true, runDir: '/tmp/run-dir' } },
    });
    const prompt = buildPrompt(project, 8);
    expect(prompt).toContain('PROPONHA antes');
    expect(prompt).toContain('nao abra sem o humano pedir/concordar');
  });

  it('dev-v2 PRE-lock (Discovery): NAO anuncia preview_open', () => {
    const prompt = buildPrompt(typed('development-v2'), 1);
    expect(prompt).not.toContain('preview_open');
  });

  it('dev-v2 PRE-lock na fase do studio: NAO anuncia preview_open (artifact ainda nao existe)', () => {
    const project = typed('development-v2', {
      config: { openDesign: { enabled: true, locked: false } },
    });
    const prompt = buildPrompt(project, 5); // 5 = Open Design Studio
    expect(prompt).not.toContain('preview_open');
  });

  it('fase de execucao (Coder, type loop) anuncia preview_open com guidance do projeto', () => {
    const prompt = buildPrompt(typed('development'), 13); // 13 = Coder (loop)
    expect(prompt).toContain('preview_open');
    expect(prompt).toContain('/tmp/demo-project');
  });

  it('fase de execucao em outro tipo (security Evaluator) tambem anuncia', () => {
    const prompt = buildPrompt(typed('security'), 11); // 11 = Evaluator (loop)
    expect(prompt).toContain('preview_open');
  });

  it('fases nao-loop / nao-pos-lock NAO anunciam (development PRD Validator)', () => {
    const prompt = buildPrompt(typed('development'), 3);
    expect(prompt).not.toContain('preview_open');
  });
});

// ---------------------------------------------------------------------------
// A4 - design_prompt NAO e anunciada no prompt semeado da fase OD.
//
// A tool design_prompt foi REMOVIDA do catalogo do orquestrador (A4). Antes (B1)
// a linha era anunciada na fase do studio; agora a tool nao existe mais. A linha
// condicional da fase OD anuncia SO design_session_config (o GO) + o contrato de
// gate. Pos-GO a fase OD e 100% do dono na UI (A-AC2).
// ---------------------------------------------------------------------------

describe('buildSeededPrompt - design_prompt nao anunciada no prompt semeado (A4)', () => {
  it('dev-v2 fase do studio: NAO anuncia design_prompt (mantem pipeline_reply)', () => {
    const prompt = buildPrompt(typed('development-v2'), 5); // 5 = Open Design Studio
    expect(prompt).not.toContain('design_prompt');
    expect(prompt).toContain('pipeline_reply(id, message)');
  });

  it('dev-v2 fora da fase do studio: ausente', () => {
    const prompt = buildPrompt(typed('development-v2'), 8);
    expect(prompt).not.toContain('design_prompt');
  });

  it('outros tipos nunca incluem design_prompt', () => {
    const prompt = buildPrompt(typed('development'), 5);
    expect(prompt).not.toContain('design_prompt');
  });
});

// ---------------------------------------------------------------------------
// (C-03) design_session_config NAO e mais anunciada no prompt semeado: a fase do
// design e a faixa silenciosa, 100% do dono na UI. O motorista nao da GO algum.
// ---------------------------------------------------------------------------

describe('buildSeededPrompt - design_session_config removida do prompt (C-03)', () => {
  it('dev-v2 fase do studio: NAO anuncia design_session_config nem instrui a dar GO', () => {
    const prompt = buildPrompt(typed('development-v2'), 5); // 5 = Open Design Studio
    expect(prompt).not.toContain('design_session_config');
    // (C-03) nenhum framing de GO/gatilho de start sob drive.
    expect(prompt).not.toContain('da o GO');
    expect(prompt).not.toContain('GATILHO UNICO do start sob drive');
    // A faixa silenciosa: a fase e 100% do dono na UI.
    expect(prompt).toContain('esta fase e 100% do DONO, na UI');
  });

  it('dev-v2 fora da fase do studio: linha ausente', () => {
    const prompt = buildPrompt(typed('development-v2'), 8);
    expect(prompt).not.toContain('design_session_config');
  });

  it('outros tipos nunca incluem design_session_config (mesmo numero de fase do studio)', () => {
    const prompt = buildPrompt(typed('development'), 5);
    expect(prompt).not.toContain('design_session_config');
  });
});

// ---------------------------------------------------------------------------
// F9 (SPEC estrada-fixes) — padroes de sobrevivencia viram contrato de prompt.
// ---------------------------------------------------------------------------

describe('buildSeededPrompt - padroes de sobrevivencia (F9-AC1)', () => {
  it.each(['development', 'development-v2', 'security', 'feature', 'architecture-review'] as PipelineType[])(
    '%s: as 3 regras de sobrevivencia estao no prompt semeado',
    (pipelineType) => {
      const prompt = buildPrompt(typed(pipelineType), 1);
      expect(prompt).toContain('PADROES DE SOBREVIVENCIA (obrigatorios):');
      // (1) inspect antes de agir diante de QUALQUER divergencia.
      expect(prompt).toContain('SEMPRE rode pipeline_inspect ANTES de agir');
      // (2) erro de transporte NAO significa falha; inspecionar antes de repetir escrita.
      expect(prompt).toContain('Erro de TRANSPORTE (Connection closed / timeout) NAO significa falha');
      expect(prompt).toContain('ANTES de repetir uma escrita');
      // (3) erro instrutivo do approve guia, sem alternancia cega.
      expect(prompt).toContain('SIGA a instrucao');
      expect(prompt).toContain('em vez de alternar reply/approve cegamente');
    },
  );

  it('as regras aparecem tanto em modo semi quanto full', () => {
    const semi = buildPrompt(typed('development'), 1, { mode: 'semi' });
    const full = buildPrompt(typed('development'), 1, { mode: 'full', controlGate: true });
    expect(semi).toContain('PADROES DE SOBREVIVENCIA (obrigatorios):');
    expect(full).toContain('PADROES DE SOBREVIVENCIA (obrigatorios):');
  });
});

// ---------------------------------------------------------------------------
// W1 (SPEC drive-webhooks-od) - contrato de STAND-DOWN no prompt semeado:
// a secao "COMO VOCE OPERA" (operatingContractLines). Contrato reativo geral +
// uma linha CONDICIONAL pelo tipo da fase corrente (conversation/auto/loop/OD).
// O objetivo e tirar o motorista dos loops de vigilancia (ls/ps/tail/sleep,
// inspect repetido, leitura direta do sqlite) tornando-o REATIVO: faz a acao,
// reporta e ENCERRA o turno.
// ---------------------------------------------------------------------------

describe('buildSeededPrompt - contrato de stand-down "COMO VOCE OPERA" (W1)', () => {
  // -- W1-AC1: contrato geral presente em todos os tipos + a LINHA DO TIPO certo.

  it.each([
    'development',
    'development-v2',
    'security',
    'feature',
    'architecture-review',
  ] as PipelineType[])(
    'W1-AC1: o contrato REATIVO geral esta presente em %s',
    (pipelineType) => {
      const prompt = buildPrompt(typed(pipelineType), 1);
      expect(prompt).toContain('COMO VOCE OPERA:');
      expect(prompt).toContain('Voce opera em turnos REATIVOS');
      // Proibicao explicita de vigilancia, polling E leitura direta do banco.
      expect(prompt).toContain('NUNCA monitore, aguarde, faca polling');
      expect(prompt).toContain('leia o banco de dados direto');
      expect(prompt).toContain('.lionclaw/data/lionclaw.db');
      expect(prompt).toContain('Vigiar dentro do turno NAO acelera nada');
    },
  );

  it('W1-AC1: fase CONVERSACIONAL (development fase 1 Discovery) traz a linha de conversation', () => {
    const prompt = buildPrompt(typed('development'), 1);
    expect(prompt).toContain('Fase CONVERSACIONAL: responda com pipeline_reply');
    expect(prompt).toContain('encadeie as respostas no MESMO turno');
    // NAO vaza as linhas dos outros tipos.
    expect(prompt).not.toContain('Fase AUTOMATICA rodando');
    expect(prompt).not.toContain('Fase de EXECUCAO (loop)');
    expect(prompt).not.toContain('Fase do Open Design');
  });

  it('W1-AC1: fase AUTO (development fase 2 PRD Generator) traz a linha de auto', () => {
    const prompt = buildPrompt(typed('development'), 2);
    expect(prompt).toContain('Fase AUTOMATICA rodando: NAO ha nada a fazer');
    expect(prompt).toContain('Encerre o turno IMEDIATAMENTE');
    expect(prompt).not.toContain('Fase CONVERSACIONAL: responda com pipeline_reply');
    expect(prompt).not.toContain('Fase de EXECUCAO (loop)');
  });

  it('W1-AC1: fase LOOP (development fase 13 Coder) traz a linha de loop', () => {
    const prompt = buildPrompt(typed('development'), 13);
    expect(prompt).toContain('Fase de EXECUCAO (loop): voce sera acordado por MARCO');
    expect(prompt).toContain('nao por progresso');
    expect(prompt).not.toContain('Fase CONVERSACIONAL: responda com pipeline_reply');
    expect(prompt).not.toContain('Fase AUTOMATICA rodando');
  });

  it('W1-AC1 / C-03: fase do OPEN DESIGN (dev-v2 fase 5 Studio) traz a linha da faixa silenciosa', () => {
    const prompt = buildPrompt(typed('development-v2'), 5);
    // (C-03) faixa silenciosa: a fase e 100% do dono na UI; o motorista dorme.
    expect(prompt).toContain('Fase do Open Design: esta fase e 100% do DONO, na UI');
    expect(prompt).toContain('VALIDA/TRAVA o layout');
    expect(prompt).toContain('voce DORME nesta fase');
    expect(prompt).toContain('te acorda no proximo ponto acionavel');
    // (C-03) NAO instrui a dar START/GO do design.
    expect(prompt).not.toContain('apos dar o START do design');
    // A fase OD tem prioridade sobre a linha generica de conversation (mesmo a
    // fase 5 sendo type:'conversation' na tabela dev-v2).
    expect(prompt).not.toContain('Fase CONVERSACIONAL: responda com pipeline_reply');
  });

  // -- W1-AC2: a lista de gatilhos de "voce SERA acordado" bate EXATAMENTE com a
  //    lista enumerada (sem contagem magica). Sincronizado com operatingContractLines.

  it('W1-AC2: a lista de gatilhos de "voce SERA acordado" enumera exatamente os 4 grupos', () => {
    const prompt = buildPrompt(typed('development'), 1);
    expect(prompt).toContain('Voce SERA acordado automaticamente por um turno novo quando:');
    // Lista enumerada (sem "N gatilhos" magico). Sincronizada com a fonte:
    const triggers = [
      'a fase mudar (inclusive quando o dono travar o Design Lock);',
      'uma pergunta abrir;',
      'um erro/stall ocorrer (eu pauso e te pergunto como seguir);',
      'o humano intervir.',
    ];
    for (const t of triggers) {
      expect(prompt).toContain(t);
    }
    // E NADA alem desses: nenhuma linha de gatilho sobre "geracao do OD concluida"
    // (decisao do dono na rev2 - sem evento de conclusao do sidecar).
    expect(prompt).not.toContain('geracao do design concluida');
    expect(prompt).not.toContain('artifact pronto');
    // Conferencia estrutural SEM contagem magica: os bullets indentados ('  - ')
    // logo apos o cabecalho sao EXATAMENTE os 4 da lista-fonte, na ordem. Cortamos
    // o trecho entre o cabecalho e a proxima linha de topo ('- ', sem indentacao).
    const header = 'Voce SERA acordado automaticamente por um turno novo quando:';
    const after = prompt.slice(prompt.indexOf(header) + header.length);
    const indentedBullets = (after.match(/\n {2}- [^\n]*/g) ?? []).map((b) => b.trim().slice(2));
    expect(indentedBullets.slice(0, triggers.length)).toEqual(triggers);
  });

  // -- W1-AC3: o ajuste do F9 ("inspecione antes de AGIR; nunca para ESPERAR").

  it('W1-AC3: o ajuste do F9 (nunca inspecione para ESPERAR) esta presente', () => {
    const prompt = buildPrompt(typed('development'), 1);
    expect(prompt).toContain('Inspecione antes de AGIR');
    expect(prompt).toContain('NUNCA inspecione para ESPERAR');
    expect(prompt).toContain('voce sera acordado por evento');
  });

  it('W1: o contrato de stand-down aparece em modo semi E full', () => {
    const semi = buildPrompt(typed('development'), 1, { mode: 'semi' });
    const full = buildPrompt(typed('development'), 1, { mode: 'full', controlGate: true });
    expect(semi).toContain('COMO VOCE OPERA:');
    expect(full).toContain('COMO VOCE OPERA:');
  });
});

// ---------------------------------------------------------------------------
// Regressao: a espinha do prompt semeado continua a mesma.
// ---------------------------------------------------------------------------

describe('buildSeededPrompt - regressao da espinha do prompt', () => {
  it('header, tools pipeline_* e regras de autonomia continuam presentes', () => {
    const prompt = buildPrompt(typed('development'), 1);
    expect(prompt).toContain('[DRIVE DE PIPELINE]');
    expect(prompt).toContain('pipeline_reply(id, message)');
    expect(prompt).toContain('pipeline_approve(id, metadata?)');
    // (C-02) a tool de escalada explicita e anunciada no prompt semeado.
    expect(prompt).toContain('pipeline_escalate(id, message)');
    expect(prompt).toContain('pipeline_inspect(id)');
    expect(prompt).toContain('REGRAS DE AUTONOMIA E ESCALONAMENTO (obrigatorias):');
    expect(prompt).toContain('Modo SEMI');
  });

  // (C-04) o prompt instrui explicitamente a NAO especular/prever a proxima fase.
  it('C-04: instrui a nao especular a proxima fase', () => {
    const prompt = buildPrompt(typed('development'), 1);
    expect(prompt).toContain('NAO especule nem anuncie a proxima fase');
    expect(prompt).toContain('voce sera acordado quando for a hora');
  });

  // (C-02) FULL num control gate: LE + AVALIA + DECIDE com justificativa (nao
  // mais "sempre escale"); a escalada da divergencia e via pipeline_escalate.
  it('modo full + control gate manda LER+AVALIAR+DECIDIR (com justificativa)', () => {
    const prompt = buildPrompt(typed('development'), 3, { mode: 'full', controlGate: true });
    expect(prompt).toContain('Modo FULL');
    expect(prompt).toContain('CONTROL GATE');
    expect(prompt).toContain('LEIA o artefato');
    expect(prompt).toContain('justificativa');
    expect(prompt).toContain('pipeline_escalate');
    // A enumeracao fixa de "GATE DE ALTO RISCO / sempre escale" foi removida.
    expect(prompt).not.toContain('GATE DE ALTO RISCO');
  });

  // (C-02) SEMI num control gate: escala via pipeline_escalate (nao "escreva no chat").
  it('modo semi + control gate manda escalar via pipeline_escalate', () => {
    const prompt = buildPrompt(typed('development'), 3, { mode: 'semi', controlGate: true });
    expect(prompt).toContain('Modo SEMI');
    expect(prompt).toContain('CONTROL GATE');
    expect(prompt).toContain('pipeline_escalate');
  });

  // (C-02) HUMAN GATE: o FULL TAMBEM cede ao humano (dev-v2 open-design-studio).
  it('human gate (dev-v2 fase OD) instrui ceder ao humano mesmo em full', () => {
    const prompt = buildPrompt(typed('development-v2'), 5, { mode: 'full', humanGate: true });
    expect(prompt).toContain('DECISAO DO HUMANO');
    expect(prompt).toContain('pipeline_escalate');
    expect(prompt).toContain('nem em full');
  });
});
