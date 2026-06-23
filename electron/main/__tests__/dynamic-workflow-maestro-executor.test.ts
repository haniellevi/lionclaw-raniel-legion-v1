/**
 * SPEC-010 F4a - executor DEDICADO do Maestro (lean), sec 4.1/D-11.
 *
 * Prova as garantias de leanness do caminho dedicado SEM tocar a zona protegida:
 *  - `buildMaestroQueryConfig` monta um config MINIMO: systemPrompt = SO o do seed
 *    (sem prefixo de RULES.md global), SEM Knowledge-Base, SEM Skills MCP; MCP =
 *    SOMENTE o servidor do dominio dynamic-workflow; tools = leitura do seed + tools
 *    do MCP do dominio.
 *  - `intent: 'edit-coordinator'` promove o modelo para opus (D-11), configuravel.
 *  - `executeMaestro` despacha para o EXECUTOR do runtime do seed (injetado), NUNCA
 *    via `executeAgent` (que re-resolveria pelo injetor global).
 *
 * ABI-safe: mocka os 6 modulos de executor do agent-runtime, o watchdog, `../db` e
 * `../mcp-manager`. NAO toca SQLite/SDK. Tudo o mais entra por INJECAO de `deps`.
 */

import { describe, it, expect, vi } from 'vitest';
import type { AgentConfig } from '../../../src/types';
import type {
  AgentExecutionRequest,
  AgentExecutionResult,
  RuntimeExecutor,
} from '../agent-runtime/types';

// Mocks dos executores reais: o modulo SUT os importa estaticamente. Stub leve
// (run nunca e chamado por default - os testes injetam runtimeExecutors).
vi.mock('../agent-runtime/cloud-executor', () => ({ cloudExecutor: { run: vi.fn() } }));
vi.mock('../agent-runtime/zai-executor', () => ({ zaiExecutor: { run: vi.fn() } }));
vi.mock('../agent-runtime/minimax-tokenplan-executor', () => ({
  minimaxTokenplanExecutor: { run: vi.fn() },
}));
vi.mock('../agent-runtime/codex-executor', () => ({ codexExecutor: { run: vi.fn() } }));
vi.mock('../agent-runtime/local-executor', () => ({ localExecutor: { run: vi.fn() } }));
vi.mock('../agent-runtime/external-executor', () => ({ externalExecutor: { run: vi.fn() } }));

// Watchdog real e barato (so timers), mas mockamos para nao deixar timer vivo.
vi.mock('../agent-runtime/watchdog', () => ({
  WATCHDOG_TIMEOUT_MS: 180_000,
  createWatchdog: () => ({
    reset: vi.fn(),
    stop: vi.fn(),
    wrapOnText: (cb?: (c: string) => void) => cb ?? ((): void => {}),
    wrapOnThinking: (cb?: (c: string) => void) => cb ?? ((): void => {}),
    wrapOnToolUse: (cb?: (t: string) => void) => cb ?? ((): void => {}),
    wrapOnToolUseComplete: (cb?: (t: string, i: unknown) => void) =>
      cb ?? ((): void => {}),
    wrapOnActivity: (cb?: () => void) => cb ?? ((): void => {}),
  }),
}));

vi.mock('../db', () => ({ getAgent: vi.fn(() => undefined) }));
vi.mock('../mcp-manager', () => ({
  buildMCPSpecForAgent: vi.fn(() => undefined),
  getMCPToolsFromRegistry: vi.fn(() => []),
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  buildMaestroQueryConfig,
  executeMaestro,
  MAESTRO_EDIT_MODEL_DEFAULT,
} from '../dynamic-workflows/workflow-maestro-executor';
import { DYNAMIC_WORKFLOW_MAESTRO_ID } from '../seed-agents/dynamic-workflow-builder';

/** Seed do Maestro como vem do DB (lean). systemPrompt sem RULES.md (o injetor que prefixaria). */
function maestroSeed(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: DYNAMIC_WORKFLOW_MAESTRO_ID,
    name: 'Dynamic Workflow Maestro',
    description: 'maestro',
    systemPrompt: 'PROMPT_DO_SEED_DO_MAESTRO',
    model: 'claude-sonnet-4-6',
    allowedTools: ['Read', 'Glob', 'Grep'],
    mcpServers: [],
    isActive: true,
    sortOrder: 0,
    effort: 'high',
    thinking: 'adaptive',
    thinkingBudget: 6000,
    maxTurns: 80,
    skills: [],
    runtime: 'cloud',
    localMode: 'simple',
    maxToolRounds: 40,
    squad: 'dynamic-workflow',
    ...overrides,
  };
}

const DOMAIN_TOOLS = ['mcp__lionclaw-dynamic-workflows__dynamic_workflow_inspect'];
const DOMAIN_SPEC = [
  { 'lionclaw-dynamic-workflows': { command: 'node', args: ['x'], env: {} } },
];

describe('buildMaestroQueryConfig - leanness (D-11)', () => {
  // editModel = '' (sem override do caller): o build honra agent.model (SM-11).
  const buildOpts = {
    intent: 'control' as const,
    editModel: '',
    buildDomainMcpSpec: () => DOMAIN_SPEC,
    domainMcpTools: () => DOMAIN_TOOLS,
  };

  it('systemPrompt = SO o do seed (sem prefixo de RULES.md global)', () => {
    const config = buildMaestroQueryConfig(maestroSeed(), buildOpts);
    expect(config.systemPrompt).toBe('PROMPT_DO_SEED_DO_MAESTRO');
  });

  it('NAO injeta Knowledge-Base nem Skills MCP: so o servidor do dominio', () => {
    const config = buildMaestroQueryConfig(maestroSeed(), buildOpts);
    const serverIds = config.mcpServers.flatMap((s) => Object.keys(s));
    expect(serverIds).toEqual(['lionclaw-dynamic-workflows']);
    expect(serverIds).not.toContain('knowledge-base');
    expect(serverIds).not.toContain('skills');
  });

  it('tools = leitura do seed + tools do MCP do dominio (dedupe)', () => {
    const config = buildMaestroQueryConfig(maestroSeed(), buildOpts);
    expect(config.allowedTools).toEqual([
      'Read',
      'Glob',
      'Grep',
      'mcp__lionclaw-dynamic-workflows__dynamic_workflow_inspect',
    ]);
  });

  it('intent control usa o modelo do seed (sonnet)', () => {
    const config = buildMaestroQueryConfig(maestroSeed(), buildOpts);
    expect(config.model).toBe('claude-sonnet-4-6');
  });

  it('intent edit-coordinator SEM override honra o model do agent (SM-11, configuravel)', () => {
    // editModel '' = sem override do caller: edicao usa o model do agent (editavel).
    const config = buildMaestroQueryConfig(maestroSeed(), {
      ...buildOpts,
      intent: 'edit-coordinator',
    });
    expect(config.model).toBe('claude-sonnet-4-6');

    // Se o dono editar o model do agent em SubAgents (ex: opus), a edicao acompanha.
    const opusAgent = buildMaestroQueryConfig(maestroSeed({ model: 'claude-opus-4-8' }), {
      ...buildOpts,
      intent: 'edit-coordinator',
    });
    expect(opusAgent.model).toBe('claude-opus-4-8');
  });

  it('intent edit-coordinator com override explicito usa o override (precede agent.model)', () => {
    const custom = buildMaestroQueryConfig(maestroSeed({ model: 'claude-sonnet-4-6' }), {
      ...buildOpts,
      intent: 'edit-coordinator',
      editModel: 'claude-opus-custom',
    });
    expect(custom.model).toBe('claude-opus-custom');
  });

  it('MAESTRO_EDIT_MODEL_DEFAULT continua exportado como rede de seguranca', () => {
    expect(typeof MAESTRO_EDIT_MODEL_DEFAULT).toBe('string');
    expect(MAESTRO_EDIT_MODEL_DEFAULT.length).toBeGreaterThan(0);
  });

  it('sobe sem tools MCP chamaveis se o registry ainda nao populou (degrada, nao quebra)', () => {
    const config = buildMaestroQueryConfig(maestroSeed(), {
      ...buildOpts,
      domainMcpTools: () => [],
      buildDomainMcpSpec: () => undefined,
    });
    expect(config.allowedTools).toEqual(['Read', 'Glob', 'Grep']);
    expect(config.mcpServers).toEqual([]);
  });
});

describe('executeMaestro - despacho dedicado (sem executeAgent)', () => {
  function fakeResult(model: string): AgentExecutionResult {
    return {
      output: 'ok',
      metrics: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        toolUses: 0,
        apiRequests: 0,
        costUsd: 0,
        durationMs: 0,
      },
      model,
      runtime: 'cloud',
      provider: 'anthropic',
    };
  }

  it('despacha para o executor do runtime do seed com o config MINIMO', async () => {
    const captured: { req?: AgentExecutionRequest; cfg?: unknown } = {};
    const cloud: RuntimeExecutor = {
      run: vi.fn(async (req, cfg) => {
        captured.req = req;
        captured.cfg = cfg;
        return fakeResult('claude-sonnet-4-6');
      }),
    };

    const res = await executeMaestro(
      { prompt: 'como esta o run?', cwd: '/tmp/run-1' },
      {
        getAgent: () => maestroSeed(),
        runtimeExecutors: { cloud },
        buildDomainMcpSpec: () => DOMAIN_SPEC,
        domainMcpTools: () => DOMAIN_TOOLS,
      },
    );

    expect(res.output).toBe('ok');
    expect(cloud.run).toHaveBeenCalledTimes(1);
    // config passado e o MINIMO (systemPrompt do seed, MCP so do dominio).
    expect((captured.cfg as { systemPrompt: string }).systemPrompt).toBe(
      'PROMPT_DO_SEED_DO_MAESTRO',
    );
    // prompt/cwd repassados; sem bypass (PERM_DEFAULT_NO_BYPASS).
    expect(captured.req?.prompt).toBe('como esta o run?');
    expect(captured.req?.cwd).toBe('/tmp/run-1');
  });

  it('edit-coordinator SEM override honra o model configurado no agent (SM-11)', async () => {
    const captured: { model?: string } = {};
    const cloud: RuntimeExecutor = {
      run: vi.fn(async (_req, cfg) => {
        captured.model = (cfg as { model: string }).model;
        return fakeResult(captured.model);
      }),
    };
    // Dono editou o model do Maestro para opus em SubAgents: a edicao acompanha.
    await executeMaestro(
      { prompt: 'muda o workflow pra X', cwd: '/tmp', intent: 'edit-coordinator' },
      {
        getAgent: () => maestroSeed({ model: 'claude-opus-4-8' }),
        runtimeExecutors: { cloud },
        buildDomainMcpSpec: () => DOMAIN_SPEC,
        domainMcpTools: () => DOMAIN_TOOLS,
      },
    );
    expect(captured.model).toBe('claude-opus-4-8');
  });

  it('edit-coordinator com input.editModel explicito usa o override', async () => {
    const captured: { model?: string } = {};
    const cloud: RuntimeExecutor = {
      run: vi.fn(async (_req, cfg) => {
        captured.model = (cfg as { model: string }).model;
        return fakeResult(captured.model);
      }),
    };
    await executeMaestro(
      {
        prompt: 'muda o workflow pra X',
        cwd: '/tmp',
        intent: 'edit-coordinator',
        editModel: 'claude-opus-custom',
      },
      {
        getAgent: () => maestroSeed({ model: 'claude-sonnet-4-6' }),
        runtimeExecutors: { cloud },
        buildDomainMcpSpec: () => DOMAIN_SPEC,
        domainMcpTools: () => DOMAIN_TOOLS,
      },
    );
    expect(captured.model).toBe('claude-opus-custom');
  });

  it('edit-coordinator cai na rede de seguranca se o agent vier sem model resolvido', async () => {
    const captured: { model?: string } = {};
    const cloud: RuntimeExecutor = {
      run: vi.fn(async (_req, cfg) => {
        captured.model = (cfg as { model: string }).model;
        return fakeResult(captured.model);
      }),
    };
    await executeMaestro(
      { prompt: 'muda o workflow', cwd: '/tmp', intent: 'edit-coordinator' },
      {
        getAgent: () => maestroSeed({ model: '   ' }),
        runtimeExecutors: { cloud },
        buildDomainMcpSpec: () => DOMAIN_SPEC,
        domainMcpTools: () => DOMAIN_TOOLS,
      },
    );
    expect(captured.model).toBe(MAESTRO_EDIT_MODEL_DEFAULT);
  });

  it('respeita o runtime do seed (codex usa o executor codex)', async () => {
    const codex: RuntimeExecutor = { run: vi.fn(async () => fakeResult('codex-model')) };
    const cloud: RuntimeExecutor = { run: vi.fn(async () => fakeResult('cloud-model')) };
    await executeMaestro(
      { prompt: 'p', cwd: '/tmp' },
      {
        getAgent: () => maestroSeed({ runtime: 'codex' }),
        runtimeExecutors: { codex, cloud },
        buildDomainMcpSpec: () => DOMAIN_SPEC,
        domainMcpTools: () => DOMAIN_TOOLS,
      },
    );
    expect(codex.run).toHaveBeenCalledTimes(1);
    expect(cloud.run).not.toHaveBeenCalled();
  });

  it('lanca se o seed do Maestro nao existir', async () => {
    await expect(
      executeMaestro({ prompt: 'p', cwd: '/tmp' }, { getAgent: () => undefined }),
    ).rejects.toThrow(/Maestro seed nao encontrado/);
  });
});
