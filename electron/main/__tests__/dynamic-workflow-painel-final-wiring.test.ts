/**
 * dynamic-workflow-painel-final-wiring.test.ts (SPEC-010, painel-final)
 *
 * Cobre a CLASSE de defeito "seam nao fiado" que os gates nao pegam: a UNIDADE
 * estava testada com fake, mas a FIACAO de PRODUCAO (runner-deps -> adapterDeps ->
 * backend claude-compat -> executor dedicado -> SDK) estava cega. Provas:
 *
 *  1. createDefaultRunnerDeps() (PRODUCAO, sem override) entrega
 *     `adapterDeps.claudeCompat` DEFINIDO - antes era undefined e todo node cloud
 *     batia no `defaultClaudeCompatBackend` que LANCA. (finding P1 #1/#3)
 *
 *  2. makeRealClaudeCompatBackend({runNode,resolveConfig}) mapeia ClaudeCompatRunInput
 *     -> runClaudeCompatNode com `allowedTools` = auto-aprovado da policy (SEM
 *     guard-gated), `mcpServers` filtrado e canUseTool composto. Prova que um node
 *     cloud CHEGA ao executor dedicado com a particao da policy preservada
 *     (AC-4/8.3) em vez de cair no throw. (finding P2)
 *
 *  3. makeRealCloserAgentTurn({runNode}) passa `allowedTools` SEM Bash/Write/Edit e
 *     canUseTool presente - o guard git-first e a autorizacao final, nunca
 *     auto-aprovado pelo SDK. (finding P1 #5 - closer guard)
 *
 *  4. O executor dedicado (runClaudeCompatNode) particiona a config: dado um agente
 *     cuja config inclui Write/Bash, as options REAIS do SDK (via builder
 *     exportado) tem allowedTools = SO o auto-aprovado, e canUseTool presente.
 *     Prova o pilar do AC-4/8.3 SEM editar o agent-runtime.
 *
 * ABI-safe: o backend/closer/executor recebem `runNode`/`query`/builders INJETADOS
 * (fakes), entao o agent-runtime/SDK nunca entra no grafo. `../db` e `ipc-emitter`
 * mockados para o load do workflow-runner-deps nao instanciar better-sqlite3.
 *
 * specRefs: 2.2, 8.2, 8.3, 8.8; AC-4, AC-20, AC-26, AC-28; risco 16.
 */

import { describe, it, expect, vi } from 'vitest';

// workflow-runner-deps importa db.ts ESTATICAMENTE; mock evita better-sqlite3.
vi.mock('../db', () => ({
  getDynamicWorkflowRun: vi.fn(() => null),
  getDynamicWorkflowDefinition: vi.fn(() => null),
  listDynamicWorkflowRunsByStatus: vi.fn(() => []),
  setDynamicWorkflowRunStatus: vi.fn(),
  updateDynamicWorkflowRun: vi.fn(),
  upsertDynamicWorkflowNodeRun: vi.fn(),
  updateDynamicWorkflowNodeRun: vi.fn(),
  listDynamicWorkflowNodeRuns: vi.fn(() => []),
  insertDynamicWorkflowEvent: vi.fn(() => ({})),
  listDynamicWorkflowRecentEvents: vi.fn(() => []),
  insertDynamicWorkflowGateDecision: vi.fn(() => ({})),
  insertDynamicWorkflowArtifact: vi.fn(() => ({})),
  insertDynamicWorkflowMessage: vi.fn(() => ({})),
  listDynamicWorkflowMessages: vi.fn(() => []),
  getDynamicWorkflowRunCostAggregate: vi.fn(() => ({})),
  // SPEC-010 redesign sec 5.1: CRUD de runtime (buildRunnerCrud as consome).
  createDynamicWorkflowNode: vi.fn(() => ({})),
  getDynamicWorkflowNodeByKey: vi.fn(() => null),
  updateDynamicWorkflowNodeSprintMeta: vi.fn(),
  updateDynamicWorkflowDefinition: vi.fn(),
  upsertDynamicWorkflowSprint: vi.fn(() => ({})),
  // F5b: estado de worktree/merge por sprint (buildRunnerCrud updateSprintMerge/listSprints).
  updateDynamicWorkflowSprint: vi.fn(),
  listDynamicWorkflowSprints: vi.fn(() => []),
  // FIX-F1: materializacao transacional + hidratacao do resume (buildRunnerCrud).
  materializeDynamicWorkflowSprintPlan: vi.fn(),
  getDynamicWorkflowPriorMaterialization: vi.fn(() => null),
  appendDynamicWorkflowJournalEntry: vi.fn(),
  listDynamicWorkflowJournalEntries: vi.fn(() => []),
  truncateDynamicWorkflowJournalFrom: vi.fn(),
  // F4b: edicao-ao-vivo transacional (createDefaultRunnerDeps liga estes defaults).
  createDynamicWorkflowDefinition: vi.fn(() => ({})),
  repointDynamicWorkflowRunDefinition: vi.fn(),
}));
vi.mock('../pipeline-shared/ipc-emitter', () => ({ emitIPC: vi.fn() }));

import {
  createDefaultRunnerDeps,
  makeRealClaudeCompatBackend,
  makeRealCloserAgentTurn,
  CLOSER_AUTO_APPROVED_TOOLS,
} from '../dynamic-workflows/workflow-runner-deps';
import {
  runClaudeCompatNode,
  type ClaudeCompatExecInput,
  type ClaudeCompatExecResult,
} from '../dynamic-workflows/workflow-claude-compat-executor';
import type {
  ClaudeCompatRunInput,
  ComposedToolInput,
  ToolDecision,
} from '../dynamic-workflows/workflow-agent-adapter';
import type { AgentQueryConfig } from '../agent-config-resolver';

/** Config resolvida fake (sem tocar DB). */
function fakeConfig(over: Partial<AgentQueryConfig> = {}): AgentQueryConfig {
  return {
    model: 'claude-test',
    systemPrompt: 'voce e um agente',
    allowedTools: ['Read', 'Grep'],
    mcpServers: [],
    maxTurns: undefined,
    effort: 'medium',
    thinking: 'adaptive',
    thinkingBudget: undefined,
    runtime: 'cloud',
    ...over,
  };
}

/** runNode fake: captura a entrada e devolve metrics fixas (nao toca SDK). */
function fakeRunNode(
  capture?: (input: ClaudeCompatExecInput) => void,
): typeof runClaudeCompatNode {
  return (async (input: ClaudeCompatExecInput): Promise<ClaudeCompatExecResult> => {
    capture?.(input);
    return {
      output: 'ok',
      model: input.config.model,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd: 0.01,
      apiRequests: 1,
      toolUses: 0,
    };
  }) as typeof runClaudeCompatNode;
}

/** ClaudeCompatRunInput minimo (ja particionado pelo adapter). */
function compatInput(over: Partial<ClaudeCompatRunInput> = {}): ClaudeCompatRunInput {
  return {
    agentId: 'scout',
    runtime: 'cloud',
    model: 'claude-test',
    systemPrompt: 'voce e o scout',
    prompt: 'mapeie o repo',
    cwd: '/repo',
    allowedTools: ['Read', 'Grep'],
    mcpServers: [],
    canUseTool: ((): ToolDecision => ({ behavior: 'allow' })) as unknown as (
      input: ComposedToolInput,
    ) => ToolDecision,
    abortSignal: new AbortController().signal,
    timeoutMs: 60_000,
    ...over,
  };
}

describe('SPEC-010 painel-final: backend claude-compat do node FIADO em producao', () => {
  it('createDefaultRunnerDeps() (producao, sem override) entrega adapterDeps.claudeCompat DEFINIDO', () => {
    // Antes do fix: createDefaultRunnerDeps montava {crud, emitIPC, closerDeps} e
    // NUNCA adapterDeps -> host-api caia em {} -> defaultClaudeCompatBackend (throw).
    const deps = createDefaultRunnerDeps();
    expect(deps.adapterDeps).toBeDefined();
    expect(typeof deps.adapterDeps?.claudeCompat).toBe('function');
  });

  it('o backend real do node CHEGA ao executor dedicado com a particao da policy', async () => {
    let captured: ClaudeCompatExecInput | null = null;
    const backend = makeRealClaudeCompatBackend({
      resolveConfig: async () => fakeConfig({ allowedTools: ['Read', 'Grep', 'Write', 'Bash'] }),
      runNode: fakeRunNode((i) => (captured = i)),
    });

    const raw = await backend(
      compatInput({
        allowedTools: ['Read', 'Grep'], // auto-aprovado particionado (sem Write/Bash)
        mcpServers: [{ 'kb-server': { type: 'stdio', command: 'x' } }] as ClaudeCompatRunInput['mcpServers'],
      }),
    );

    expect(raw.output).toBe('ok');
    expect(raw.costStatus).toBe('known');
    // O node REALMENTE atingiu o executor dedicado (nao a mensagem 'backend nao injetado').
    expect(captured).not.toBeNull();
    const inp = captured as unknown as ClaudeCompatExecInput;
    expect(inp.runtime).toBe('cloud');
    expect(inp.cwd).toBe('/repo');
    // A particao da policy (8.3) e PRESERVADA: SO o auto-aprovado, sem guard-gated.
    expect(inp.allowedTools).toEqual(['Read', 'Grep']);
    expect(inp.allowedTools).not.toContain('Write');
    expect(inp.allowedTools).not.toContain('Bash');
    expect(inp.mcpServers).toHaveLength(1);
    expect(typeof inp.canUseTool).toBe('function');
  });

  it('backend real propaga metrics (custo/tokens) para o adapter', async () => {
    const backend = makeRealClaudeCompatBackend({
      resolveConfig: async () => fakeConfig(),
      runNode: fakeRunNode(),
    });
    const raw = await backend(compatInput());
    expect(raw.inputTokens).toBe(10);
    expect(raw.outputTokens).toBe(5);
    expect(raw.costUsd).toBe(0.01);
    expect(raw.model).toBe('claude-test');
  });
});

describe('SPEC-010 painel-final: closer NAO auto-aprova Bash/Write/Edit (guard git-first vivo)', () => {
  it('makeRealCloserAgentTurn passa allowedTools SEM Bash/Write/Edit e canUseTool presente', async () => {
    let captured: ClaudeCompatExecInput | null = null;
    const turn = makeRealCloserAgentTurn({
      resolveConfig: async () =>
        fakeConfig({ allowedTools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'], runtime: 'cloud' }),
      runNode: fakeRunNode((i) => (captured = i)),
    });

    const res = await turn({
      runId: 'run-1',
      agentId: 'dynamic-workflow-closer',
      prompt: 'feche o run',
      cwd: '/repo',
      canUseTool: async () => ({ behavior: 'allow' as const }),
    });

    expect(res.ok).toBe(true);
    expect(captured).not.toBeNull();
    const inp = captured as unknown as ClaudeCompatExecInput;
    // FUNDAMENTAL: Bash/Write/Edit NAO entram no allowedTools auto-aprovado do SDK
    // (do contrario o canUseTool git-first - inclusive o deny de push - nunca roda).
    expect(inp.allowedTools).toEqual(CLOSER_AUTO_APPROVED_TOOLS);
    expect(inp.allowedTools).not.toContain('Bash');
    expect(inp.allowedTools).not.toContain('Write');
    expect(inp.allowedTools).not.toContain('Edit');
    // canUseTool git-first ligado como autorizacao final.
    expect(typeof inp.canUseTool).toBe('function');
  });

  it('CLOSER_AUTO_APPROVED_TOOLS e SO o subset read-only seguro', () => {
    expect(CLOSER_AUTO_APPROVED_TOOLS).toEqual(['Read', 'Glob', 'Grep']);
    for (const dangerous of ['Bash', 'Write', 'Edit']) {
      expect(CLOSER_AUTO_APPROVED_TOOLS).not.toContain(dangerous);
    }
  });
});

describe('SPEC-010 painel-final: executor dedicado particiona o allowedTools no SDK (AC-4/8.3)', () => {
  it('runClaudeCompatNode passa SO o auto-aprovado ao builder de options (Bash/Write fora)', async () => {
    // Prova o pilar do AC-4 sem editar o agent-runtime: a config do agente inclui
    // Write/Bash, mas o que vai ao SDK (via builder REAL exportado) tem allowedTools
    // = SO o auto-aprovado da policy, e canUseTool presente para gatear o resto.
    let sdkOptions: Record<string, unknown> | null = null;
    const fakeBuilder = (
      _req: unknown,
      config: AgentQueryConfig,
      _cli: string,
      _abort: AbortController,
    ): Record<string, unknown> => {
      // Espelha o builder real: allowedTools vem de config.allowedTools.
      const opts = {
        allowedTools: config.allowedTools,
        canUseTool: (_req as { permission: { canUseTool: unknown } }).permission.canUseTool,
        mcpServers:
          config.mcpServers.length > 0
            ? Object.fromEntries(config.mcpServers.flatMap((s) => Object.entries(s)))
            : undefined,
      };
      sdkOptions = opts;
      return opts;
    };

    async function* fakeStream(): AsyncIterable<Record<string, unknown>> {
      // vazio: processStream fake nao itera de verdade.
    }

    const res = await runClaudeCompatNode(
      {
        runtime: 'cloud',
        config: fakeConfig({ allowedTools: ['Read', 'Grep', 'Write', 'Bash'] }),
        prompt: 'p',
        cwd: '/repo',
        // policy ja particionou: auto-aprovado = SO read-only.
        allowedTools: ['Read', 'Grep'],
        mcpServers: [],
        canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
        abortSignal: new AbortController().signal,
      },
      {
        buildCloudOptions: fakeBuilder as never,
        query: (() => fakeStream()) as never,
        processStream: (async () => ({
          output: 'done',
          metrics: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
        })) as never,
        calculateCost: () => 0,
        resolveCliPath: () => '/cli',
      },
    );

    expect(res.output).toBe('done');
    expect(sdkOptions).not.toBeNull();
    const opts = sdkOptions as unknown as { allowedTools: string[]; canUseTool: unknown };
    // allowedTools do SDK = SO o auto-aprovado da policy (Bash/Write FICARAM FORA).
    expect(opts.allowedTools).toEqual(['Read', 'Grep']);
    expect(opts.allowedTools).not.toContain('Write');
    expect(opts.allowedTools).not.toContain('Bash');
    // canUseTool presente: as guard-gated fora do allowedTools sao gateadas por ele.
    expect(typeof opts.canUseTool).toBe('function');
  });

  it('runClaudeCompatNode emite stream ao vivo do node (texto em lote + tool_call)', async () => {
    // Sem isto, a tela do run ficava "sem stream ativo" os 6+ min de um node
    // cloud (scout/coder), parecendo travada. O executor agora emite o texto do
    // agente em lotes e cada tool conforme completa, via input.onStreamChunk.
    const chunks: Array<{ type: string; content?: string; toolName?: string }> = [];
    async function* fakeStream(): AsyncIterable<Record<string, unknown>> {
      // vazio: o processStream fake e quem dispara os callbacks.
    }
    const res = await runClaudeCompatNode(
      {
        runtime: 'cloud',
        config: fakeConfig({ allowedTools: ['Read'] }),
        prompt: 'p',
        cwd: '/repo',
        allowedTools: ['Read'],
        mcpServers: [],
        canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
        abortSignal: new AbortController().signal,
        onStreamChunk: (c) => chunks.push(c),
      },
      {
        buildCloudOptions: ((_r: unknown, c: AgentQueryConfig) => ({
          allowedTools: c.allowedTools,
        })) as never,
        query: (() => fakeStream()) as never,
        processStream: (async (
          _q: unknown,
          opts: {
            onText?: (t: string) => void;
            onToolUseComplete?: (t: string, i: unknown) => void;
          },
        ) => {
          opts.onText?.('ola ');
          opts.onText?.('mundo');
          opts.onToolUseComplete?.('Read', { file_path: '/repo/src/x.ts' });
          return {
            output: 'done',
            metrics: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
          };
        }) as never,
        calculateCost: () => 0,
        resolveCliPath: () => '/cli',
      },
    );

    expect(res.output).toBe('done');
    const tool = chunks.find((c) => c.type === 'tool_call');
    expect(tool).toMatchObject({ type: 'tool_call', toolName: 'Read', content: '/repo/src/x.ts' });
    const text = chunks
      .filter((c) => c.type === 'text')
      .map((c) => c.content)
      .join('');
    expect(text).toContain('ola');
    expect(text).toContain('mundo');
  });
});
