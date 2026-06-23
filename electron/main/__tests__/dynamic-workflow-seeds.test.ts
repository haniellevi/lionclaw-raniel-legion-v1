/**
 * dynamic-workflow-seeds.test.ts
 *
 * SPEC-010 S02 - Squad seed `dynamic-workflow` (spec 6.4, 8.8, 10.4):
 *  - os 8 agentes por PAPEL existem no registry consolidado (ALL_SEED_AGENTS),
 *    com ids unicos e squad 'dynamic-workflow';
 *  - closer com runtime guard-capable (cloud/zai/minimax-tp, matriz 8.7);
 *  - writers (coder/fixer) com prompt continuation-aware (10.4) e proibicao de
 *    git de escrita (8.6.1);
 *  - papeis read-only sem Write/Edit/Bash em allowedTools;
 *  - validadores em eixos ortogonais retornando FINDINGS_SCHEMA (7.5);
 *  - zero em-dash (U+2014) nos textos dos seeds;
 *  - categoria 'dynamic-workflow' presente em AGENT_CATEGORIES (kind workflow),
 *    senao a squad cai no fallback 'library' da UI (spec 6.4).
 *
 * ABI-safe: importa somente seed-agents (configs puras) e agent-categories;
 * NUNCA importa db.ts nem better-sqlite3 (vitest roda sob Node).
 */

import { describe, it, expect } from 'vitest';
import {
  ALL_SEED_AGENTS,
  DYNAMIC_WORKFLOW_AGENT_IDS,
  DYNAMIC_WORKFLOW_SEED_AGENTS,
  DYNAMIC_WORKFLOW_BUILDER_ID,
  DYNAMIC_WORKFLOW_SCOUT_ID,
  DYNAMIC_WORKFLOW_CODER_ID,
  DYNAMIC_WORKFLOW_FIXER_ID,
  DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID,
  DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID,
  DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID,
  DYNAMIC_WORKFLOW_CLOSER_ID,
  DYNAMIC_WORKFLOW_MAESTRO_ID,
  DYNAMIC_WORKFLOW_REFUTER_ID,
  dynamicWorkflowMaestro,
} from '../seed-agents';
import { AGENT_CATEGORIES } from '../../../src/lib/agent-categories';

// Os 8 papeis originais do squad (spec 6.4). As assertions de papel
// (read-only/writer, eixos de validador, closer, disciplina de git) sao
// especificas destes 8.
const BASE_IDS = [
  'dynamic-workflow-builder',
  'dynamic-workflow-scout',
  'dynamic-workflow-coder',
  'dynamic-workflow-fixer',
  'dynamic-workflow-validator-spec',
  'dynamic-workflow-validator-regression',
  'dynamic-workflow-validator-tests',
  'dynamic-workflow-closer',
];

// Redesign por sprints (SPEC-010 sec 4.1): planner + 3 validadores de PLANO.
// READ-ONLY (Read/Glob/Grep), produzem via forced tool (planner) / PLAN_FINDINGS
// (validadores). Entram em DYNAMIC_WORKFLOW_SEED_AGENTS/IDS como NODES do grafo.
const PLAN_IDS = [
  'dynamic-workflow-sprint-planner',
  'dynamic-workflow-plan-validator-coverage',
  'dynamic-workflow-plan-validator-topology',
  'dynamic-workflow-plan-validator-criteria',
];

// Fase 2 (SPEC "Dynamic Workflow no rigor do Claude Code", sec 4.2; F2-S6): o
// refuter por evidencia. READ-ONLY (Read/Glob/Grep); recebe os findings dos
// validadores de codigo + a saida do green-check do host e devolve REFUTE_SCHEMA.
// Entra no roster por PAPEL (DYNAMIC_WORKFLOW_SEED_AGENTS/IDS) porque F2-S7
// materializa o no via buildRefuterNode (manifest + executableIds), nao como AUX.
const REFUTE_IDS = ['dynamic-workflow-refuter'];

// Roster canonico completo, na MESMA ordem de DYNAMIC_WORKFLOW_AGENT_IDS.
const EXPECTED_IDS = [...BASE_IDS, ...PLAN_IDS, ...REFUTE_IDS];

// Matriz 8.7: runtimes com canal canUseTool (guard-capable).
const GUARD_CAPABLE_RUNTIMES = ['cloud', 'zai', 'minimax-tp'];

const WRITE_TOOLS = ['Write', 'Edit', 'Bash'];

// Construido por charCode para nao colocar o caractere proibido neste arquivo.
const EM_DASH = String.fromCharCode(0x2014);

function seedById(id: string) {
  const seed = DYNAMIC_WORKFLOW_SEED_AGENTS.find((a) => a.id === id);
  if (!seed) throw new Error(`seed ${id} ausente em DYNAMIC_WORKFLOW_SEED_AGENTS`);
  return seed;
}

describe('squad seed dynamic-workflow - registry (spec 6.4 + redesign sec 4.1)', () => {
  it('expoe exatamente os 13 ids (8 papeis 6.4 + 4 do plano 4.1 + 1 refuter F2-S6)', () => {
    expect([...DYNAMIC_WORKFLOW_AGENT_IDS]).toEqual(EXPECTED_IDS);
    expect(DYNAMIC_WORKFLOW_SEED_AGENTS).toHaveLength(13);
    expect(DYNAMIC_WORKFLOW_SEED_AGENTS.map((a) => a.id)).toEqual(EXPECTED_IDS);
  });

  it('os 13 estao em ALL_SEED_AGENTS, cada um exatamente uma vez (ids unicos)', () => {
    const allIds = ALL_SEED_AGENTS.map((a) => a.id);
    for (const id of EXPECTED_IDS) {
      expect(allIds.filter((x) => x === id)).toHaveLength(1);
    }
    // Ids unicos entre si (sem duplicata interna do bloco novo).
    expect(new Set(EXPECTED_IDS).size).toBe(13);
  });

  it('todos com squad dynamic-workflow, ativos, runtime cloud default e shape padrao', () => {
    for (const seed of DYNAMIC_WORKFLOW_SEED_AGENTS) {
      expect(seed.squad).toBe('dynamic-workflow');
      expect(seed.isActive).toBe(true);
      expect(seed.runtime).toBe('cloud');
      expect(seed.name.length).toBeGreaterThan(0);
      expect(seed.description.length).toBeGreaterThan(0);
      expect(seed.model.length).toBeGreaterThan(0);
      expect(seed.systemPrompt.length).toBeGreaterThan(0);
      expect(Array.isArray(seed.allowedTools)).toBe(true);
      expect(seed.allowedTools.length).toBeGreaterThan(0);
      expect(Array.isArray(seed.mcpServers)).toBe(true);
      expect(seed.maxTurns).toBeGreaterThan(0);
    }
  });
});

describe('papeis read-only vs writers (spec 6.4, 7.4, 7.5)', () => {
  const READ_ONLY_IDS = [
    DYNAMIC_WORKFLOW_BUILDER_ID,
    DYNAMIC_WORKFLOW_SCOUT_ID,
    DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID,
    DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID,
    DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID,
  ];

  it.each(READ_ONLY_IDS)('%s e read-only: sem Write/Edit/Bash em allowedTools', (id) => {
    const seed = seedById(id);
    for (const tool of WRITE_TOOLS) {
      expect(seed.allowedTools).not.toContain(tool);
    }
    expect(seed.allowedTools).toContain('Read');
  });

  it.each([DYNAMIC_WORKFLOW_CODER_ID, DYNAMIC_WORKFLOW_FIXER_ID])(
    '%s e writer: Write/Edit/Bash presentes em allowedTools',
    (id) => {
      const seed = seedById(id);
      for (const tool of WRITE_TOOLS) {
        expect(seed.allowedTools).toContain(tool);
      }
    },
  );

  it('scout nao propoe arquivo fora do writeSet (7.1/7.4): regra explicita no prompt', () => {
    const prompt = seedById(DYNAMIC_WORKFLOW_SCOUT_ID).systemPrompt;
    expect(prompt).toContain('writeSet');
    expect(prompt).toContain('NAO proponha criar/editar arquivo fora do writeSet');
    expect(prompt).toContain('BLOQUEIO');
  });

  it('builder e read-only e gera o pacote completo (6.1-6.3) sem escrever arquivos', () => {
    const prompt = seedById(DYNAMIC_WORKFLOW_BUILDER_ID).systemPrompt;
    expect(prompt).toContain('workflow.js');
    expect(prompt).toContain('workflow.manifest.json');
    expect(prompt).toContain('schemas/*.json');
    expect(prompt).toContain('builder-report.md');
    expect(prompt).toContain('cost-estimate.json');
    expect(prompt).toContain('NAO executa o workflow');
    expect(prompt).toContain('READ-ONLY');
  });
});

describe('writers continuation-aware + disciplina de git (spec 10.4, 8.6.1)', () => {
  it.each([DYNAMIC_WORKFLOW_CODER_ID, DYNAMIC_WORKFLOW_FIXER_ID])(
    '%s tem prompt continuation-aware (inspeciona git status/diff e CONTINUA)',
    (id) => {
      const prompt = seedById(id).systemPrompt;
      expect(prompt).toContain('git status');
      expect(prompt).toContain('git diff');
      expect(prompt).toContain('CONTINUE do ponto em que esta');
      expect(prompt).toContain('nao refaca o que ja esta feito');
    },
  );

  it.each([DYNAMIC_WORKFLOW_CODER_ID, DYNAMIC_WORKFLOW_FIXER_ID])(
    '%s proibe git de escrita (host commita) e respeita o writeSet',
    (id) => {
      const prompt = seedById(id).systemPrompt;
      expect(prompt).toContain('NUNCA rode git de escrita');
      expect(prompt).toContain('HOST');
      expect(prompt).toContain('writeSet');
    },
  );
});

describe('validadores adversariais em eixos ortogonais (spec 7.5)', () => {
  const VALIDATOR_IDS = [
    DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID,
    DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID,
    DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID,
  ];

  it.each(VALIDATOR_IDS)('%s retorna FINDINGS_SCHEMA (verdict + findings)', (id) => {
    const prompt = seedById(id).systemPrompt;
    expect(prompt).toContain('FINDINGS_SCHEMA');
    expect(prompt).toContain('verdict');
    expect(prompt).toContain('findings');
    expect(prompt).toContain('severity');
    // Nao corrige: papel de reporte.
    expect(prompt).toContain('NAO corrige nada');
  });

  it('cada validador declara um eixo distinto (correcao / regressao / testes)', () => {
    expect(seedById(DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID).systemPrompt).toContain(
      'criterios de aceite',
    );
    expect(seedById(DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID).systemPrompt).toContain(
      'regressao',
    );
    const tests = seedById(DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID).systemPrompt;
    // V109: o eixo do validator-tests e cobertura + QUALIDADE de testes; containment
    // de writeSet saiu (enforcement desligado) e NAO e mais finding P1.
    expect(tests).toContain('Cobertura e qualidade de testes');
    expect(tests).toContain('enforcement do writeSet foi desligado');
    expect(tests).not.toContain('e finding P1');
  });
});

describe('closer conversacional (spec 8.8)', () => {
  it('runtime e guard-capable (cloud/zai/minimax-tp, matriz 8.7)', () => {
    const closer = seedById(DYNAMIC_WORKFLOW_CLOSER_ID);
    expect(GUARD_CAPABLE_RUNTIMES).toContain(closer.runtime);
    expect(closer.runtime).toBe('cloud');
  });

  it('prompt cobre git local sob confirmacao e push sempre negado', () => {
    const prompt = seedById(DYNAMIC_WORKFLOW_CLOSER_ID).systemPrompt;
    expect(prompt).toContain('confirmacao');
    expect(prompt).toContain('git push');
    expect(prompt).toContain('SEMPRE negados');
    // Cenarios do papel: friccao, socorro e walkthrough pos-entrega.
    expect(prompt).toContain('walkthrough');
    expect(prompt).toContain('Socorro');
    // Limites: nao re-executa o grafo nem aprova gates.
    expect(prompt).toContain('NAO re-executa o grafo');
    expect(prompt).toContain('NAO aprova gates');
  });
});

describe('agentes do plano (redesign por sprints, sec 4.1)', () => {
  it('os 4 do plano tem squad dynamic-workflow e estao no roster canonico', () => {
    for (const id of PLAN_IDS) {
      const seed = seedById(id);
      expect(seed.squad).toBe('dynamic-workflow');
      expect([...DYNAMIC_WORKFLOW_AGENT_IDS]).toContain(id);
    }
  });

  it.each(PLAN_IDS)('%s e read-only: so Read/Glob/Grep, sem Write/Edit/Bash', (id) => {
    const seed = seedById(id);
    for (const tool of WRITE_TOOLS) {
      expect(seed.allowedTools).not.toContain(tool);
    }
    expect(seed.allowedTools).toContain('Read');
    expect(seed.allowedTools).toContain('Glob');
    expect(seed.allowedTools).toContain('Grep');
  });

  it('sprint-planner espelha o harness-planner em espirito (O QUE nao COMO, opus, thinking)', () => {
    const seed = seedById('dynamic-workflow-sprint-planner');
    expect(seed.model).toContain('opus');
    expect(seed.thinking).toBe('enabled');
    expect(seed.thinkingBudget).toBe(16000);
    const prompt = seed.systemPrompt;
    expect(prompt).toContain('O QUE');
    expect(prompt).toContain('sprints');
    // Retorna SO { sprints }; o host normaliza/atribui planVersion/planHash.
    expect(prompt).toContain('sprints');
    expect(prompt).toContain('planVersion');
    expect(prompt).toContain('planHash');
  });

  const PLAN_VALIDATOR_IDS = [
    'dynamic-workflow-plan-validator-coverage',
    'dynamic-workflow-plan-validator-topology',
    'dynamic-workflow-plan-validator-criteria',
  ];

  it.each(PLAN_VALIDATOR_IDS)(
    '%s retorna PLAN_FINDINGS_SCHEMA (verdict + findings + severity) e nao corrige',
    (id) => {
      const prompt = seedById(id).systemPrompt;
      expect(prompt).toContain('PLAN_FINDINGS_SCHEMA');
      expect(prompt).toContain('verdict');
      expect(prompt).toContain('findings');
      expect(prompt).toContain('severity');
      expect(prompt).toContain('NAO corrige nada');
    },
  );

  it('cada validador de plano declara um eixo distinto (cobertura/topologia/criterios)', () => {
    expect(
      seedById('dynamic-workflow-plan-validator-coverage').systemPrompt,
    ).toContain('COBERTURA');
    expect(
      seedById('dynamic-workflow-plan-validator-topology').systemPrompt,
    ).toContain('TOPOLOGIA');
    expect(
      seedById('dynamic-workflow-plan-validator-criteria').systemPrompt,
    ).toContain('CRITERIOS');
  });
});

describe('refuter por evidencia (Fase 2, sec 4.2; F2-S6)', () => {
  it('esta no roster por papel com squad dynamic-workflow, ativo, runtime cloud', () => {
    const seed = seedById(DYNAMIC_WORKFLOW_REFUTER_ID);
    expect(DYNAMIC_WORKFLOW_REFUTER_ID).toBe('dynamic-workflow-refuter');
    expect(seed.squad).toBe('dynamic-workflow');
    expect(seed.isActive).toBe(true);
    expect(seed.runtime).toBe('cloud');
    expect([...DYNAMIC_WORKFLOW_AGENT_IDS]).toContain(DYNAMIC_WORKFLOW_REFUTER_ID);
  });

  it('e read-only PURO: allowedTools === Read/Glob/Grep, sem Write/Edit/Bash', () => {
    const seed = seedById(DYNAMIC_WORKFLOW_REFUTER_ID);
    expect(seed.allowedTools).toEqual(['Read', 'Glob', 'Grep']);
    for (const tool of WRITE_TOOLS) {
      expect(seed.allowedTools).not.toContain(tool);
    }
  });

  it('devolve REFUTE_SCHEMA com verdict real|ruido + evidencia + severityConfirmada', () => {
    const prompt = seedById(DYNAMIC_WORKFLOW_REFUTER_ID).systemPrompt;
    expect(prompt).toContain('REFUTE_SCHEMA');
    expect(prompt).toContain('verdict');
    expect(prompt).toContain('real');
    expect(prompt).toContain('ruido');
    expect(prompt).toContain('evidencia');
    expect(prompt).toContain('severityConfirmada');
  });

  it('e evidence-anchored (sem evidencia -> ruido) e NAO rebaixa severidade (Q3)', () => {
    const prompt = seedById(DYNAMIC_WORKFLOW_REFUTER_ID).systemPrompt;
    expect(prompt).toContain('Sem evidencia reproduzivel -> ruido');
    // Q3 cravado: confirma/descarta, nunca re-severa.
    expect(prompt).toContain('NAO re-severa');
    // Read-only de juiz: nao corrige nem implementa.
    expect(prompt).toContain('NAO corrige nada');
  });
});

describe('calibragem de severidade dos plan-validators (SM5-CONV: convergencia)', () => {
  const PLAN_VALIDATOR_IDS = [
    'dynamic-workflow-plan-validator-coverage',
    'dynamic-workflow-plan-validator-topology',
    'dynamic-workflow-plan-validator-criteria',
  ];

  it.each(PLAN_VALIDATOR_IDS)(
    '%s tem o bloco de severidade DURO (lista fechada de P1, default P3)',
    (id) => {
      const prompt = seedById(id).systemPrompt;
      // Header novo (SM5-R3); o marcador NEW da migration V99 (substitui o da V96).
      expect(prompt).toContain('regra DURISSIMA - calibragem SM5-R3');
      // Lista FECHADA de P1 e lista do que NUNCA e P1.
      expect(prompt).toContain('lista FECHADA');
      expect(prompt).toContain('NUNCA e P1');
      // Default explicito = P3 (a chave anti-inflacao).
      expect(prompt).toContain('Default = P3');
      // P2/P3 sao advisory e nao travam a convergencia do plano.
      expect(prompt).toContain('ADVISORY');
      expect(prompt).toContain('NAO travam o plano');
    },
  );

  it.each(PLAN_VALIDATOR_IDS)(
    '%s NAO carrega mais o marcador de calibragem antigo do V94 (OLD_MARKER da V96)',
    (id) => {
      // A linha "Na duvida entre P1 e P2, use P2." era a marca V94; a V96 a
      // remove. Se ela reaparecer, a guard da migration V96 (UPDATE so quando o
      // OLD_MARKER existe e o NEW_MARKER nao) deixa de casar em DBs V94.
      expect(seedById(id).systemPrompt).not.toContain('Na duvida entre P1 e P2, use P2.');
    },
  );

  it('criteria rebaixa explicitamente os nits que travavam o plano (inspecao visual / mais objetivo)', () => {
    const prompt = seedById('dynamic-workflow-plan-validator-criteria').systemPrompt;
    // Os dois nits nomeados no smoke SM5-CONV viram P2/P3, nunca P1.
    expect(prompt).toContain('Inspecao visual sem seletor');
    expect(prompt).toContain('poderia ser MAIS objetivo');
  });

  it('topology nunca trata sizing como bloqueio (sizing JAMAIS bloqueia)', () => {
    const prompt = seedById('dynamic-workflow-plan-validator-topology').systemPrompt;
    expect(prompt).toContain('Sizing JAMAIS bloqueia');
  });

  it('coverage reserva P1 a buraco total de cobertura ou escopo inventado material', () => {
    const prompt = seedById('dynamic-workflow-plan-validator-coverage').systemPrompt;
    expect(prompt).toContain('BURACO TOTAL DE COBERTURA');
    expect(prompt).toContain('ESCOPO INVENTADO MATERIAL');
  });
});

describe('higiene dos textos', () => {
  it('zero em-dash (U+2014) em id/name/description/systemPrompt dos 13 seeds', () => {
    for (const seed of DYNAMIC_WORKFLOW_SEED_AGENTS) {
      const text = [seed.id, seed.name, seed.description, seed.systemPrompt].join('\n');
      expect(text.includes(EM_DASH)).toBe(false);
    }
  });

  it('nenhum prompt menciona o id de outro seed agent (regra de isolamento)', () => {
    // Carve-out UNICO e documentado: o Sprint Planner nomeia o coder GENERICO
    // dynamic-workflow-coder como FALLBACK DE ULTIMO RECURSO da escolha de coder por
    // stack. Nao e "coordenar outro agente" (proibido pela regra) - e selecionar um
    // NODE coder, exatamente como o harness-planner (referencia) nomeia 'harness-coder'
    // no seu prompt ("NUNCA use harness-coder"). A excecao e PONTUAL: so o planner, so
    // o id do coder generico. Todo o resto da matriz continua estrito.
    const ALLOWED_MENTIONS: Record<string, readonly string[]> = {
      'dynamic-workflow-sprint-planner': ['dynamic-workflow-coder'],
    };
    for (const seed of DYNAMIC_WORKFLOW_SEED_AGENTS) {
      const allowed = ALLOWED_MENTIONS[seed.id] ?? [];
      for (const otherId of EXPECTED_IDS) {
        if (otherId === seed.id) continue;
        if (allowed.includes(otherId)) continue;
        expect(
          seed.systemPrompt.includes(otherId),
          `${seed.id} menciona ${otherId} (regra de isolamento)`,
        ).toBe(false);
      }
    }
  });
});

describe('Maestro seed registrado e editavel (SPEC-010 SM-11)', () => {
  it('o Maestro esta em ALL_SEED_AGENTS (semeado no boot, aparece em SubAgents)', () => {
    const ids = ALL_SEED_AGENTS.map((a) => a.id);
    expect(ids.filter((x) => x === DYNAMIC_WORKFLOW_MAESTRO_ID)).toHaveLength(1);
    expect(DYNAMIC_WORKFLOW_MAESTRO_ID).toBe('dynamic-workflow-maestro');
  });

  it('squad dynamic-workflow (cai na aba "Workflow Dinamico", nao no fallback library)', () => {
    expect(dynamicWorkflowMaestro.squad).toBe('dynamic-workflow');
    const cat = AGENT_CATEGORIES.find((c) => c.value === 'dynamic-workflow');
    expect(cat?.kind).toBe('workflow');
  });

  it('nasce LEAN e editavel: model/effort/thinking/maxTurns preenchidos, skills/mcp vazios', () => {
    expect(dynamicWorkflowMaestro.model.length).toBeGreaterThan(0);
    expect(dynamicWorkflowMaestro.effort).toBeDefined();
    expect(dynamicWorkflowMaestro.thinking).toBeDefined();
    expect(dynamicWorkflowMaestro.maxTurns).toBeGreaterThan(0);
    expect(dynamicWorkflowMaestro.skills).toEqual([]);
    expect(dynamicWorkflowMaestro.mcpServers).toEqual([]);
    expect(dynamicWorkflowMaestro.allowedTools).toEqual(['Read', 'Glob', 'Grep']);
    expect(dynamicWorkflowMaestro.isActive).toBe(true);
  });

  it('zero em-dash (U+2014) nos textos do Maestro', () => {
    const text = [
      dynamicWorkflowMaestro.id,
      dynamicWorkflowMaestro.name,
      dynamicWorkflowMaestro.description,
      dynamicWorkflowMaestro.systemPrompt,
    ].join('\n');
    expect(text.includes(EM_DASH)).toBe(false);
  });
});

describe('categoria de UI (spec 6.4)', () => {
  it('AGENT_CATEGORIES contem dynamic-workflow com kind workflow e label fixo', () => {
    const cat = AGENT_CATEGORIES.find((c) => c.value === 'dynamic-workflow');
    expect(cat).toBeDefined();
    expect(cat?.label).toBe('Workflow Dinamico');
    expect(cat?.kind).toBe('workflow');
  });
});
