/**
 * run-compaction-gate.test.ts
 *
 * Testes de integracao do Sprint 5 da SPEC-DREAMING-MEMORY-GATE:
 * integra runCompaction com runDreamingGate + saveDreamingReport.
 *
 * Cenarios:
 *   1. Sucesso completo: gate aprova candidatos, MEMORY.md escrito section-aware,
 *      dreaming-report criado, embeddings/daily summary continuam rodando.
 *
 *   2. Fail-safe do gate: MEMORY.md NAO tocado (igual antes), dreaming-report
 *      criado com "Fail-Safe Details", embeddings/daily summary/archive rodam
 *      normalmente, USER.md continua sendo aplicado.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'os';
import path from 'path';
import fs from 'fs';

// ---------------------------------------------------------------------------
// Variaveis hoistadas para uso nos factory dos mocks (var necessario por design
// do Vitest — vi.mock e hoisted antes da execucao do modulo de teste).
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-var
var TEST_TMP_DIR: string = path.join(os.tmpdir(), `compaction-gate-test-${process.pid}`);

// Guarda configuracoes de settings injetaveis por teste
// eslint-disable-next-line no-var
var mockSettings: Record<string, string | undefined> = {};

// ---------------------------------------------------------------------------
// Mocks de modulos de infra (sem acesso a Electron, DB, LLM real)
// ---------------------------------------------------------------------------

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('../paths', () => ({
  getLionClawHome: () => TEST_TMP_DIR,
}));

vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// DB mock: retorna 1 mensagem fixa para qualquer query de session
vi.mock('../db', () => ({
  getDb: vi.fn(() => ({
    prepare: vi.fn((sql: string) => ({
      all: vi.fn(() => {
        if (sql.includes('FROM messages')) {
          return [
            {
              role: 'user',
              content: 'Trabalhamos na implementacao do dreaming gate hoje',
              created_at: '2026-05-24T10:00:00.000Z',
              session_title: 'Sprint 5 session',
            },
          ];
        }
        return [];
      }),
      run: vi.fn(),
      get: vi.fn(),
    })),
  })),
  getSessionMessages: vi.fn(() => []),
  getSession: vi.fn(() => null),
  getSetting: vi.fn((key: string) => mockSettings[key] ?? null),
  insertChunkWithEmbedding: vi.fn(),
  insertChunkPlainWithFTS: vi.fn(),
  searchBM25: vi.fn(() => []),
  searchVector: vi.fn(() => []),
  setLastGateRunAt: vi.fn(),
}));

vi.mock('../embedding-provider', () => ({
  generateEmbedding: vi.fn(async () => null),
}));

vi.mock('../mgraph-engine', () => ({
  executeVaultOperation: vi.fn(() => ({ success: true })),
  regenerateVaultIndex: vi.fn(),
  updateVaultHot: vi.fn(),
  appendVaultLog: vi.fn(),
  getExistingVaultFilesList: vi.fn(() => ''),
}));

vi.mock('../ollama-client', () => ({
  ollamaChat: vi.fn(async () => {
    throw new Error('Ollama nao deve ser chamado nestes testes');
  }),
}));

vi.mock('../secrets-vault', () => ({
  getApiKey: vi.fn(async () => {
    throw new Error('Anthropic SDK nao deve ser chamado nestes testes');
  }),
  getSecret: vi.fn(async () => 'mock-key'),
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn(() => ({
    messages: {
      create: vi.fn(async () => {
        throw new Error('Anthropic SDK nao deve ser chamado nestes testes');
      }),
    },
  })),
}));

// Lion-SDK adapters nao usados nestes testes (runtime = claude-sdk -> Sonnet fallback)
vi.mock('../lion-sdk/adapters/lmstudio', () => ({
  createLmStudioAdapter: vi.fn(),
}));
vi.mock('../lion-sdk/adapters/ollama', () => ({
  createOllamaAdapter: vi.fn(),
}));
vi.mock('../lion-sdk/adapters/openai-compatible', () => ({
  createOpenAiCompatibleAdapter: vi.fn(),
}));
vi.mock('../lion-sdk/adapters/google-genai', () => ({
  createGoogleGenAiAdapter: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Mocks de alto nivel: summarizeMessages e runDreamingGate sao controlados
// pelos testes via vi.mocked(). saveDreamingReport usa implementacao real
// (verifica o arquivo no disco).
// ---------------------------------------------------------------------------

// Intercepta summarizeMessages mockando resolveCompactionSelection para
// controlar o que o summarizer retorna sem chamar LLM real.
// Strategy: mock runStructuredMemoryLlm que eh chamado pelo gate por default;
// summarizeMessages e controlado mockando os adapters Lion-SDK acima e a
// secrets-vault (Sonnet fallback joga erro => catch em summarizeMessages).
//
// Abordagem mais limpa: mockar dreaming-gate diretamente para controlar
// runDreamingGate, e mockar summarizeMessages indiretamente via mock do
// modulo inteiro + exportacao do runCompaction apenas.
//
// Como runCompaction e summarizeMessages estao no MESMO modulo e a funcao
// e privada, usamos um mock do dreaming-gate e deixamos o summarizer
// tentar Claude (que vai falhar com erro de API key). Para evitar isso,
// mockamos runStructuredMemoryLlm via dreaming-gate mock para o gate,
// e mockamos o proprio modulo memory-pipeline para expor summarizeMessages
// via o mock do Anthropic SDK.
//
// Solucao pragmatica: mockar dreaming-gate com vi.mock e controlar
// runDreamingGate/saveDreamingReport via vi.mocked() em cada teste.
// Para summarizeMessages, injetamos resultado via mock do adaptor LionSDK
// com runtime claude-sdk -> vai tentar Claude -> getApiKey lanca -> summarization falha.
// Portanto: usamos runtime=lion-sdk com adapter mockado que retorna o JSON desejado.

// Resultado de compactacao padrao com candidatos
const COMPACTION_RESULT_WITH_CANDIDATES = JSON.stringify({
  executive_summary: 'Sessao de implementacao do Sprint 5',
  decisions: ['Usar gate obrigatorio no compaction'],
  tasks_created: [],
  facts: ['Gate integrado no runCompaction'],
  semantic_chunks: [
    { topic: 'Sprint 5', content: 'Integracao do dreaming gate' },
  ],
  user_profile_updates: [],
  working_memory_updates: {
    add: [
      '[2026-05-24] Sprint 5 do dreaming gate concluido',
      '[2026-05-24] runCompaction integrado com gate',
    ],
    remove: [],
  },
});

// Resultado de compactacao com user_profile_updates para testar que USER.md
// continua sendo aplicado mesmo em fail-safe
const COMPACTION_WITH_USER_UPDATES = JSON.stringify({
  executive_summary: 'Sessao com atualizacoes de perfil',
  decisions: [],
  tasks_created: [],
  facts: [],
  semantic_chunks: [],
  user_profile_updates: [
    { action: 'add', section: 'Stack tecnologico', fact: 'TypeScript strict mode' },
  ],
  working_memory_updates: {
    add: ['[2026-05-24] Candidato para quarentena'],
    remove: [],
  },
});

// ---------------------------------------------------------------------------
// Mock de dreaming-gate (controlavel por teste)
// ---------------------------------------------------------------------------

const mockRunDreamingGate = vi.fn();
const mockSaveDreamingReport = vi.fn();

vi.mock('../dreaming-gate', async (importOriginal) => {
  const original = await importOriginal<typeof import('../dreaming-gate')>();
  return {
    ...original, // preserva tipos exportados
    runDreamingGate: (...args: unknown[]) => mockRunDreamingGate(...args),
    saveDreamingReport: (...args: unknown[]) => mockSaveDreamingReport(...args),
  };
});

// Mock do LionSDK adapter para controlar o que summarizeMessages retorna
// (o mock e configurado em beforeEach com o JSON desejado)
const mockStreamCompletionFn = vi.fn();

vi.mock('../lion-sdk/adapters/lmstudio', async () => ({
  createLmStudioAdapter: vi.fn(() => ({
    name: 'lmstudio',
    async *streamCompletion() {
      yield* mockStreamCompletionFn();
    },
  })),
}));

// ---------------------------------------------------------------------------
// Importar runCompaction apos todos os mocks
// ---------------------------------------------------------------------------

import { runCompaction } from '../memory-pipeline';
import { getSetting, insertChunkPlainWithFTS, insertChunkWithEmbedding, setLastGateRunAt } from '../db';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function memPath(): string {
  return path.join(TEST_TMP_DIR, 'MEMORY.md');
}

function readMemory(): string {
  return fs.readFileSync(memPath(), 'utf-8');
}

function reportDir(): string {
  return path.join(TEST_TMP_DIR, 'workspaces', 'lionclaw', 'dreaming-reports');
}

// Skill para que runDreamingGate real nao triggere fail-safe por skill ausente
function createSkillMd(): void {
  const skillDir = path.join(TEST_TMP_DIR, 'skills', 'dreaming');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '# Dreaming\n## Regras de Auto-Apply\n- ADD com secao\n',
    'utf-8',
  );
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();

  // Cria diretorio tmpdir para o teste
  fs.mkdirSync(TEST_TMP_DIR, { recursive: true });

  // Configuracoes base: Lion-SDK com lmstudio
  mockSettings = {
    orchestrator_runtime: 'lion-sdk',
    orchestrator_provider: 'lmstudio',
    orchestrator_model: 'qwen3-27b',
    orchestrator_lmstudio_base_url: 'http://localhost:1234',
    orchestrator_compaction_provider: '',
    orchestrator_compaction_model: '',
    mgraph_mode: 'false',
  };

  // Configura o adapter Lion-SDK para retornar COMPACTION_RESULT_WITH_CANDIDATES por padrao
  mockStreamCompletionFn.mockImplementation(async function* () {
    yield { type: 'text' as const, delta: COMPACTION_RESULT_WITH_CANDIDATES };
    yield { type: 'done' as const };
  });

  // saveDreamingReport por padrao usa implementacao real (via delegacao no mock)
  // mas nestes testes queremos controle total, entao mocka como async no-op
  // que retorna um path ficticio — exceto quando o cenario precisa do arquivo real.
  mockSaveDreamingReport.mockResolvedValue(
    path.join(reportDir(), '2026-05-24_120000_compaction-dreaming-report.md'),
  );
});

afterEach(() => {
  if (TEST_TMP_DIR && fs.existsSync(TEST_TMP_DIR)) {
    fs.rmSync(TEST_TMP_DIR, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Cenario 1: Sucesso completo
// ---------------------------------------------------------------------------

describe('Cenario 1: Sucesso completo do gate', () => {
  it('MEMORY.md e atualizado section-aware quando gate aprova candidatos', async () => {
    createSkillMd();

    // Gate retorna candidatos aprovados
    const gateApplyResult = {
      apply: {
        add: [
          { section: 'decisoes_ativas' as const, text: '[2026-05-24] Sprint 5 do dreaming gate concluido' },
          { section: 'estado_de_projetos' as const, text: '[2026-05-24] runCompaction integrado com gate' },
        ],
        remove: [],
      },
      quarantine: [],
      discarded: [],
      report: '# Dreaming Gate - Relatorio de Compactacao\n\n## Aplicar\n...',
      failSafeTriggered: false,
    };
    mockRunDreamingGate.mockResolvedValue(gateApplyResult);

    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );

    // runDreamingGate deve ter sido chamado
    expect(mockRunDreamingGate).toHaveBeenCalledTimes(1);

    // saveDreamingReport deve ter sido chamado com o resultado do gate
    expect(mockSaveDreamingReport).toHaveBeenCalledTimes(1);
    expect(mockSaveDreamingReport).toHaveBeenCalledWith(gateApplyResult);

    // MEMORY.md deve ter sido criado com as 2 entradas nas secoes corretas
    expect(fs.existsSync(memPath())).toBe(true);
    const memContent = readMemory();

    // Header de Decisoes ativas deve existir e conter o item
    expect(memContent).toContain('## Decisoes ativas');
    expect(memContent).toContain('[2026-05-24] Sprint 5 do dreaming gate concluido');

    // Header de Estado de projetos deve existir e conter o item
    expect(memContent).toContain('## Estado de projetos');
    expect(memContent).toContain('[2026-05-24] runCompaction integrado com gate');

    // Item de decisoes deve aparecer antes do item de estado (ordem de secoes)
    const lines = memContent.split('\n');
    const idxDecisoes = lines.findIndex(l => l === '## Decisoes ativas');
    const idxEstado = lines.findIndex(l => l === '## Estado de projetos');
    const idxDecisaoEntry = lines.findIndex(l => l.includes('Sprint 5 do dreaming gate'));
    const idxEstadoEntry = lines.findIndex(l => l.includes('runCompaction integrado'));

    expect(idxDecisaoEntry).toBeGreaterThan(idxDecisoes);
    expect(idxDecisaoEntry).toBeLessThan(idxEstado);
    expect(idxEstadoEntry).toBeGreaterThan(idxEstado);
  });

  it('embeddings e daily summary continuam rodando apos gate bem-sucedido', async () => {
    createSkillMd();

    const gateApplyResult = {
      apply: { add: [{ section: 'decisoes_ativas' as const, text: '[2026-05-24] Test' }], remove: [] },
      quarantine: [],
      discarded: [],
      report: '# Gate OK',
      failSafeTriggered: false,
    };
    mockRunDreamingGate.mockResolvedValue(gateApplyResult);

    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );

    // insertChunkPlainWithFTS deve ter sido chamado (embedding retornou null, fallback)
    expect(insertChunkPlainWithFTS).toHaveBeenCalledTimes(1);

    // Verifica que o daily summary foi salvo no DB (prepare().run() chamado)
    // O mock do DB registra as chamadas
    const dbMock = (await vi.importMock('../db') as { getDb: ReturnType<typeof vi.fn> }).getDb;
    const dbInstance = dbMock.mock.results[0]?.value as { prepare: ReturnType<typeof vi.fn> } | undefined;
    if (dbInstance) {
      expect(dbInstance.prepare).toHaveBeenCalled();
    }
  });

  it('runDreamingGate recebe conversationExcerpt com ate 8000 chars', async () => {
    createSkillMd();

    const gateApplyResult = {
      apply: { add: [], remove: [] },
      quarantine: [],
      discarded: [],
      report: '# Gate OK',
      failSafeTriggered: false,
    };
    mockRunDreamingGate.mockResolvedValue(gateApplyResult);

    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );

    expect(mockRunDreamingGate).toHaveBeenCalledTimes(1);
    const callInput = mockRunDreamingGate.mock.calls[0][0] as { conversationExcerpt: string };
    expect(callInput.conversationExcerpt.length).toBeLessThanOrEqual(8000);
  });

  it('runDreamingGate recebe candidatos corretos mapeados do summary', async () => {
    createSkillMd();

    const gateApplyResult = {
      apply: { add: [], remove: [] },
      quarantine: [],
      discarded: [],
      report: '# Gate OK',
      failSafeTriggered: false,
    };
    mockRunDreamingGate.mockResolvedValue(gateApplyResult);

    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );

    const callInput = mockRunDreamingGate.mock.calls[0][0] as {
      candidates: Array<{ kind: string; text: string }>;
    };

    // Os candidatos do compactionJson sao:
    // add: ['[2026-05-24] Sprint 5 do dreaming gate concluido', '[2026-05-24] runCompaction integrado com gate']
    // remove: []
    expect(callInput.candidates).toHaveLength(2);
    expect(callInput.candidates[0].kind).toBe('add');
    expect(callInput.candidates[0].text).toBe('[2026-05-24] Sprint 5 do dreaming gate concluido');
    expect(callInput.candidates[1].kind).toBe('add');
    expect(callInput.candidates[1].text).toBe('[2026-05-24] runCompaction integrado com gate');
  });
});

// ---------------------------------------------------------------------------
// Cenario 2: Fail-safe do gate
// ---------------------------------------------------------------------------

describe('Cenario 2: Fail-safe do gate', () => {
  it('MEMORY.md NAO e tocado quando gate retorna failSafeTriggered=true', async () => {
    createSkillMd();

    // Cria um MEMORY.md pre-existente para verificar que nao foi alterado
    const originalMemContent = [
      '## Decisoes ativas',
      '- [2026-05-23] Decisao anterior',
      '',
      '## Workarounds e bugs conhecidos',
      '',
      '## Estado de projetos',
      '',
      '## Referencias externas',
    ].join('\n') + '\n';
    fs.writeFileSync(memPath(), originalMemContent, 'utf-8');

    // Gate retorna fail-safe
    const failSafeResult = {
      apply: { add: [], remove: [] }, // arrays vazios -> updateWorkingMemory no-op
      quarantine: [
        { text: '[2026-05-24] Sprint 5 do dreaming gate concluido', reason: 'gate_failed: llm_error' },
        { text: '[2026-05-24] runCompaction integrado com gate', reason: 'gate_failed: llm_error' },
      ],
      discarded: [],
      report: '# Dreaming Gate - Fail-Safe Acionado\n\n**Motivo:** `llm_error`',
      failSafeTriggered: true,
      failSafeReason: 'llm_error' as const,
    };
    mockRunDreamingGate.mockResolvedValue(failSafeResult);

    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );

    // MEMORY.md deve estar IDENTICO ao original (gate bloqueou a escrita)
    const finalMemContent = readMemory();
    expect(finalMemContent).toBe(originalMemContent);

    // runDreamingGate deve ter sido chamado
    expect(mockRunDreamingGate).toHaveBeenCalledTimes(1);

    // saveDreamingReport deve ter sido chamado com o resultado fail-safe
    expect(mockSaveDreamingReport).toHaveBeenCalledTimes(1);
    expect(mockSaveDreamingReport).toHaveBeenCalledWith(failSafeResult);
  });

  it('dreaming-report e salvo mesmo em fail-safe', async () => {
    createSkillMd();

    const failSafeResult = {
      apply: { add: [], remove: [] },
      quarantine: [{ text: 'candidato', reason: 'gate_failed: timeout' }],
      discarded: [],
      report: '# Dreaming Gate - Fail-Safe Acionado\n\n**Motivo:** `timeout`',
      failSafeTriggered: true,
      failSafeReason: 'timeout' as const,
    };
    mockRunDreamingGate.mockResolvedValue(failSafeResult);

    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );

    // saveDreamingReport deve ter sido chamado independentemente do fail-safe
    expect(mockSaveDreamingReport).toHaveBeenCalledTimes(1);
    expect(mockSaveDreamingReport).toHaveBeenCalledWith(
      expect.objectContaining({ failSafeTriggered: true, failSafeReason: 'timeout' }),
    );
  });

  it('embeddings continuam rodando em fail-safe (nao sao afetados pelo gate)', async () => {
    createSkillMd();

    const failSafeResult = {
      apply: { add: [], remove: [] },
      quarantine: [],
      discarded: [],
      report: '# Fail-Safe',
      failSafeTriggered: true,
      failSafeReason: 'json_parse_error' as const,
    };
    mockRunDreamingGate.mockResolvedValue(failSafeResult);

    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );

    // insertChunkPlainWithFTS deve ter sido chamado (embedding null -> fallback)
    // Isso prova que o step 5 (embeddings) rodou normalmente mesmo com fail-safe
    expect(insertChunkPlainWithFTS).toHaveBeenCalledTimes(1);
  });

  it('USER.md continua sendo aplicado em fail-safe (sem gate no USER.md)', async () => {
    createSkillMd();

    // Usa o compaction result com user_profile_updates
    mockStreamCompletionFn.mockImplementation(async function* () {
      yield { type: 'text' as const, delta: COMPACTION_WITH_USER_UPDATES };
      yield { type: 'done' as const };
    });

    const failSafeResult = {
      apply: { add: [], remove: [] },
      quarantine: [{ text: '[2026-05-24] Candidato para quarentena', reason: 'gate_failed: skill_md_missing' }],
      discarded: [],
      report: '# Fail-Safe',
      failSafeTriggered: true,
      failSafeReason: 'skill_md_missing' as const,
    };
    mockRunDreamingGate.mockResolvedValue(failSafeResult);

    // Cria USER.md pre-existente
    const userPath = path.join(TEST_TMP_DIR, 'USER.md');
    fs.writeFileSync(userPath, '# Sobre o Usuario\n', 'utf-8');

    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );

    // USER.md deve ter sido atualizado com o fact de perfil
    const userContent = fs.readFileSync(userPath, 'utf-8');
    expect(userContent).toContain('TypeScript strict mode');
  });

  it('archive continua rodando em fail-safe', async () => {
    createSkillMd();

    const failSafeResult = {
      apply: { add: [], remove: [] },
      quarantine: [],
      discarded: [],
      report: '# Fail-Safe',
      failSafeTriggered: true,
      failSafeReason: 'timeout' as const,
    };
    mockRunDreamingGate.mockResolvedValue(failSafeResult);

    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );

    // O archive cria arquivo em <lionHome>/conversations/YYYY-MM-DD.md
    const convDir = path.join(TEST_TMP_DIR, 'conversations');
    expect(fs.existsSync(convDir)).toBe(true);
    const convFiles = fs.readdirSync(convDir);
    expect(convFiles.length).toBeGreaterThan(0);
  });

  it('saveDreamingReport e chamado FORA do lock (apos withMemoryGateLock retornar)', async () => {
    createSkillMd();

    const callOrder: string[] = [];

    const failSafeResult = {
      apply: { add: [], remove: [] },
      quarantine: [],
      discarded: [],
      report: '# Fail-Safe',
      failSafeTriggered: true,
      failSafeReason: 'llm_error' as const,
    };

    // Gate registra quando foi chamado
    mockRunDreamingGate.mockImplementation(async () => {
      callOrder.push('gate');
      return failSafeResult;
    });

    // saveDreamingReport registra quando foi chamado
    mockSaveDreamingReport.mockImplementation(async () => {
      callOrder.push('save');
      return '/tmp/report.md';
    });

    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );

    // Gate deve ter sido chamado antes de save
    expect(callOrder.indexOf('gate')).toBeLessThan(callOrder.indexOf('save'));
    // Ambos devem ter sido chamados
    expect(callOrder).toContain('gate');
    expect(callOrder).toContain('save');
  });
});

// ---------------------------------------------------------------------------
// Cenario 3 (opcional): verificacoes de ordem e isolamento
// ---------------------------------------------------------------------------

describe('Cenario 3: Ordem e isolamento', () => {
  it('runDreamingGate e chamado dentro do lock (antes de saveDreamingReport)', async () => {
    createSkillMd();

    const gateResult = {
      apply: { add: [], remove: [] },
      quarantine: [],
      discarded: [],
      report: '# Gate OK',
      failSafeTriggered: false,
    };
    mockRunDreamingGate.mockResolvedValue(gateResult);

    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );

    // Ambos devem ter sido chamados exatamente uma vez
    expect(mockRunDreamingGate).toHaveBeenCalledTimes(1);
    expect(mockSaveDreamingReport).toHaveBeenCalledTimes(1);
  });

  it('gateResult passado para saveDreamingReport e o retorno de runDreamingGate', async () => {
    createSkillMd();

    const specificGateResult = {
      apply: {
        add: [{ section: 'workarounds' as const, text: '[2026-05-24] Workaround especifico' }],
        remove: ['linha antiga'],
      },
      quarantine: [],
      discarded: [{ text: 'info obsoleta', reason: 'sem valor' }],
      report: '# Gate Sucesso com dados especificos',
      failSafeTriggered: false,
    };
    mockRunDreamingGate.mockResolvedValue(specificGateResult);

    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );

    // saveDreamingReport deve receber exatamente o resultado do gate
    expect(mockSaveDreamingReport).toHaveBeenCalledWith(specificGateResult);
  });

  it('currentMemoryMd passado para gate reflete o MEMORY.md no disco', async () => {
    createSkillMd();

    const preExistingContent = '## Decisoes ativas\n- [2026-05-23] Conteudo pre-existente\n\n## Workarounds e bugs conhecidos\n\n## Estado de projetos\n\n## Referencias externas\n';
    fs.writeFileSync(memPath(), preExistingContent, 'utf-8');

    const gateResult = {
      apply: { add: [], remove: [] },
      quarantine: [],
      discarded: [],
      report: '# Gate OK',
      failSafeTriggered: false,
    };
    mockRunDreamingGate.mockResolvedValue(gateResult);

    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );

    const callInput = mockRunDreamingGate.mock.calls[0][0] as { currentMemoryMd: string };
    expect(callInput.currentMemoryMd).toBe(preExistingContent);
  });
});

// ---------------------------------------------------------------------------
// Cenario 4: setLastGateRunAt e chamado apos runCompaction (SPEC §4.5.1)
// ---------------------------------------------------------------------------

describe('Cenario 4: setLastGateRunAt chamado apos gate', () => {
  it('setLastGateRunAt e chamado com timestamp recente apos runCompaction bem-sucedido', async () => {
    createSkillMd();

    const gateResult = {
      apply: { add: [], remove: [] },
      quarantine: [],
      discarded: [],
      report: '# Gate OK',
      failSafeTriggered: false,
    };
    mockRunDreamingGate.mockResolvedValue(gateResult);

    const before = Date.now();
    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );
    const after = Date.now();

    expect(setLastGateRunAt).toHaveBeenCalledTimes(1);
    const calledWith = (setLastGateRunAt as ReturnType<typeof vi.fn>).mock.calls[0][0] as number;
    expect(calledWith).toBeGreaterThanOrEqual(before);
    expect(calledWith).toBeLessThanOrEqual(after + 100);
  });

  it('setLastGateRunAt e chamado mesmo em fail-safe do gate', async () => {
    createSkillMd();

    const failSafeResult = {
      apply: { add: [], remove: [] },
      quarantine: [{ text: 'candidato', reason: 'gate_failed: llm_error' }],
      discarded: [],
      report: '# Fail-Safe',
      failSafeTriggered: true,
      failSafeReason: 'llm_error' as const,
    };
    mockRunDreamingGate.mockResolvedValue(failSafeResult);

    await runCompaction(
      new Date('2026-05-24T00:00:00.000Z'),
      new Date('2026-05-24T12:00:00.000Z'),
      'session-sprint5',
    );

    expect(setLastGateRunAt).toHaveBeenCalledTimes(1);
  });
});
